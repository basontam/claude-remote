"""核对当前 tmux 客户端和前台 Claude，只操作已识别的会话级原生菜单。"""
import contextlib
import errno
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import json
import os
import re
import secrets
import shlex
import stat
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath


class NativeOnly(ValueError):
    pass


class Unsent(NativeOnly):
    pass


EFFORTS = ("low", "medium", "high", "xhigh", "max")
MODES = {"auto mode on": "auto", "manual mode on": "manual", "accept edits on": "acceptEdits",
         "plan mode on": "plan", "bypass permissions on": "bypassPermissions"}
ALLOWED_TARGET_MODES = ("default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk")
MAX_MODE_STEPS = 6
PEER_QUIET_SECONDS = 3
MENU_END = "s to use this session only · Enter to save · Esc to cancel"
MENU_END_SESSION_ONLY = "Enter to use this session only · Esc to cancel"
MENU_END_EXPAND = "Enter to expand · Esc to cancel"
MENU_END_COLLAPSE = "Enter to collapse · Esc to cancel"
MENU_HEADINGS = {"model": "Select model", "effort": "Effort"}
MORE_MODELS_ROW = re.compile(
    r"^\s*(?:([❯↑↓])\s+)?(?:([▸▶►▹▾▼▽])\s+)?(?:(\d+)\.\s+)?(?:([▸▶►▹▾▼▽])\s+)?More models(?:,\s*(collapsed|expanded))?(?:\s+([▸▶►▹▾▼▽]))?\s*$"
)


def normalize_mode(mode):
    return "manual" if mode == "default" else mode


def cli_version_tuple(version):
    if not isinstance(version, str) or not re.fullmatch(r"2\.\d+\.\d+", version):
        return None
    return tuple(int(part) for part in version.split("."))


def supports_mode_cycle(version):
    parsed = cli_version_tuple(version)
    return parsed is not None and (2, 1, 275) <= parsed < (3, 0, 0)


class WorkerCache:
    """常驻 Worker 进程级缓存：按 (pid, generation) 缓存 docker inspect 结果，零改动安全校验语义。"""
    def __init__(self):
        self.containers = {}
        self.extended_keys = None
        self.session_file_meta = {}

    def get_container(self, key, expected_args):
        cached = self.containers.get(key)
        if cached and cached[0] == expected_args:
            return cached
        return None

    def put_container(self, key, value):
        if len(self.containers) >= 8:
            generation = key[1]
            self.containers = {k: v for k, v in self.containers.items() if k[1] == generation}
        self.containers[key] = value
LIFECYCLE = Path("/opt/claude-code/runtime/lifecycle/status.json")
MACHINE_ID = Path("/etc/machine-id")
MOUNTS = {"/workspace": Path("/opt/claude-code/workspace"), "/home/node": Path("/opt/claude-code/home")}
ACTIVE = ("prompt", "pre_tool", "post_tool", "approval")
PERCENT = r"(100|[1-9]?[0-9])%"
STATUS_ROW = re.compile(r"(?:(?P<model>(?:opus|sonnet|haiku|fable)-\d+(?:-\d+)+(?:\[1m\])?)"
                        r"(?: · ctx " + PERCENT + r")?|ctx " + PERCENT + r")"
                        r"(?: · \$\d+\.\d{2})?(?: · 5h (?:100|[1-9]?[0-9])%)?", re.I)
BTW_HINT = re.compile(r"\s*❯\s+/btw\s+Ask a side question without interrupting Claude\s*")
QUERY_BYTES = 16 * 1024
REQUEST_BYTES = 128 * 1024


def send_now_text(text):
    if not isinstance(text, str) or not text.strip():
        raise NativeOnly("没有可立即送出的正文")
    if text.lstrip().startswith(("/", "!")):
        raise NativeOnly("斜杠命令或 Shell 输入请使用普通排队")
    if text != text.strip() or any(ch != "\n" and not ch.isprintable() for ch in text):
        raise NativeOnly("立即送出无法核对首尾空白或不可打印字符，请使用普通排队")
    if re.search(r"\[(?:Pasted text|Image|\.\.\.Truncated text) #", text):
        raise NativeOnly("正文含有和原生粘贴标记相同的文字，请使用普通排队")
    return text


def btw_query(value):
    if (not isinstance(value, str) or not value.strip()
            or any(unicodedata.category(ch) in ("Cc", "Cf", "Cs", "Zl", "Zp") for ch in value)
            or len(value.encode("utf-8")) > QUERY_BYTES):
        raise NativeOnly("旁问须为非空单行，最多 16 KiB，且不含控制字符")
    return value


def btw_overlay(rows, expected):
    if not rows or not rows[-1].strip().endswith("Esc to close"):
        return False
    for i, row in enumerate(rows):
        if not row.startswith("  /btw "):
            continue
        text = row[2:]
        while expected.startswith(text):
            if text == expected:
                return True
            i += 1
            if i >= len(rows)-1 or not rows[i].startswith("  ") or not rows[i].strip():
                break
            text += rows[i][2:]
    return False


def read_request(args, stream):
    if args == ["-"]:
        raw = stream.read(REQUEST_BYTES + 1)
        if len(raw) > REQUEST_BYTES:
            raise NativeOnly("远端请求过长")
        req = json.loads(raw.decode("utf-8"))
    elif len(args) == 1:
        req = json.loads(args[0])
    else:
        raise NativeOnly("远端请求格式无效")
    if not isinstance(req, dict):
        raise NativeOnly("远端请求格式无效")
    if req.get("op") == "btw":
        if args != ["-"]:
            raise NativeOnly("旁问必须通过标准输入发送")
        btw_query(req.get("query"))
    if req.get("op") == "send-now":
        if args != ["-"]:
            raise NativeOnly("立即送出必须通过标准输入发送")
        send_now_text(req.get("text"))
        if (not isinstance(req.get("sid"), str)
                or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", req["sid"])):
            raise NativeOnly("立即送出会话标识无效")
    return req


def tmux(*args):
    return subprocess.check_output(["tmux", *args], text=True, stderr=subprocess.DEVNULL, timeout=2).rstrip("\n")


def arguments(pid):
    return Path("/proc", pid, "cmdline").read_bytes().rstrip(b"\0").decode(errors="replace").split("\0")


def docker_launch(args):
    if not args or os.path.basename(args[0]) != "docker" or args[1:2] != ["exec"]:
        raise ValueError()
    options, i = [], 2
    while i < len(args) and args[i].startswith("-"):
        flag = args[i]
        i += 1
        if flag in ("-it","-ti","-t","-i","--tty","--interactive"):
            continue
        key, sep, val = flag.partition("=")
        if key not in ("--user","-u","--workdir","-w","--env","-e"):
            raise ValueError()
        if not sep:
            if i >= len(args):
                raise ValueError()
            val = args[i]
            i += 1
        options.append((key,val))
    if i+1 >= len(args):
        raise ValueError()
    ref, cli = args[i], args[i+1:]
    project = None
    # 兼容 serversync-session v1 启动命令：env SERVERSYNC_TMUX=... SERVERSYNC_PANE=... sh -c 'cd -- "$1" && exec claude --resume "$2"' session <cwd> <uuid>
    if cli and cli[0] in ("env", "/usr/bin/env"):
        j = 1
        while j < len(cli) and re.fullmatch(r"(?:SERVERSYNC_TMUX|SERVERSYNC_PANE)=[^\x00\n\r]*", cli[j]):
            j += 1
        cli = cli[j:]
    if cli and cli[0] in ("bash","/bin/bash","sh","/bin/sh"):
        if (len(cli) == 6 and cli[1] == "-c"
                and cli[2] in ('cd -- "$1" && exec claude --resume "$2"', 'cd -- "$1" && exec claude --session-id "$2"')
                and cli[3] == "session"):
            flag = "--resume" if "--resume" in cli[2] else "--session-id"
            project, cli = cli[4], ["claude", flag, cli[5]]
        elif (len(cli) == 7 and cli[1] == "-c"
                and cli[2] == 'cd -- "$1" && exec claude --session-id "$2" --name="$3"'
                and cli[3] == "session"):
            project, cli = cli[4], ["claude", "--session-id", cli[5], "--name=" + cli[6]]
        elif (len(cli) >= 6 and cli[1] == "-c"
                and cli[2] == 'cd -- "$1" && shift && exec claude "$@"'
                and cli[3] == "session"):
            project, cli = cli[4], ["claude", *cli[5:]]
        else:
            if len(cli) != 3 or cli[1] not in ("-c","-lc") or any(c in cli[2] for c in "\n\r$`*?[]<>#"):
                raise ValueError()
            lex = shlex.shlex(cli[2],posix=True,punctuation_chars=True)
            lex.whitespace_split = True
            lex.commenters = ""
            cli = list(lex)
            if len(cli) >= 4 and cli[0] == "cd" and cli[2:4] == ["&&","exec"]:
                project, cli = cli[1], cli[4:]
            elif cli[:1] == ["exec"]:
                cli = cli[1:]
            else:
                raise ValueError()
            if any(re.fullmatch(r"[;&|()]+", word) for word in cli):
                raise ValueError()
    if not cli or cli[0] not in ("claude","/usr/local/bin/claude"):
        raise ValueError()
    return ref,options,project,cli[1:]


def claude_process(pid, sid):
    # 只认活进程参数里紧随 --session-id / --resume 的完整标识，不依赖 tmux 名称。
    pending, wrapper = [pid], None
    for _ in range(40):
        if not pending:
            break
        current = pending.pop()
        try:
            args = arguments(current)
            exe = os.path.basename(args[0])
            if exe == "docker":
                try:
                    _, _, _, args = docker_launch(args)
                except ValueError:
                    args = []
            if exe in ("claude", "claude-managed", "docker", "node", "run-managed-claude"):
                for pos, arg in enumerate(args):
                    flag, sep, value = arg.partition("=")
                    if not sep and pos + 1 < len(args):
                        value = args[pos + 1]
                    if flag in ("--session-id", "--resume", "-r") and value == sid:
                        if exe == "node" and not any("claude" in a for a in args[1:pos]):
                            continue
                        if exe in ("claude-managed", "run-managed-claude"):
                            wrapper = current
                            break
                        return current
            pending.extend(Path("/proc", current, "task", current, "children").read_text().split())
        except (OSError, IndexError):
            continue
    if wrapper:
        return wrapper
    raise NativeOnly("未核实当前前台 Claude 的会话标识")


def _client_proof_detail(req, target):
    fmt = "#{pid}:#{session_id}:#{session_created}|#{session_name}|#{client_pid}|#{pane_id}|#{client_tty}|#{client_activity}"
    rows = tmux("list-clients", "-t", target, "-F", fmt).splitlines()
    sid_lower = str(req.get("sid") or "").lower()
    raw_priors = req.get("priorTokens")
    self_tok_lower = str(req.get("token") or "").lower()
    prior_tokens = {
        tok.lower() for tok in (raw_priors[:12] if isinstance(raw_priors, list) else [])
        if isinstance(tok, str) and re.fullmatch(r"[0-9a-fA-F-]{16,64}", tok) and tok.lower() != self_tok_lower
    }
    matched_pane = None
    matched_pid = None
    matched_tty = ""
    peers = []
    stale_self_ttys = []
    for row in rows:
        parts = row.split("|")
        if len(parts) < 4:
            continue
        identity, name, pid, pane = parts[:4]
        tty = parts[4] if len(parts) >= 5 else ""
        activity_raw = parts[5] if len(parts) >= 6 else ""
        activity = int(activity_raw) if activity_raw.isdigit() else None
        if identity != req["identity"] or name != req["session"]:
            continue
        is_self = False
        is_stale_self = False
        try:
            parent = Path("/proc", pid, "status").read_text().split("PPid:")[1].split()[0]
            parent_args = arguments(parent)
            ss_idx = next((i for i, a in enumerate(parent_args) if os.path.basename(a) == "serversync-session"), -1)
            ss_tail = parent_args[ss_idx + 1:] if ss_idx >= 0 else []
            if matched_pane is None:
                v1_match = (
                    (len(ss_tail) == 4 and ss_tail in (["attach", "managed", sid_lower, req["token"]], ["attach", "native", sid_lower, req["token"]]))
                    or (len(ss_tail) in (5, 6) and ss_tail[:4] in (["launch", "managed", sid_lower, req["token"]], ["launch", "native", sid_lower, req["token"]]))
                )
                is_self = ("serversync-client:" + req["token"] in parent_args) or v1_match
            if not is_self and prior_tokens:
                tok_val = ss_tail[3].lower() if (len(ss_tail) in (4, 5, 6) and ss_tail[0] in ("attach", "launch")
                                                 and ss_tail[1] in ("managed", "native") and ss_tail[2].lower() == sid_lower) else ""
                lowered_args = [a.lower() for a in parent_args]
                if tok_val in prior_tokens or any(("serversync-client:" + t) in lowered_args for t in prior_tokens):
                    is_stale_self = True
        except (OSError, IndexError):
            is_self = False
        if is_self:
            matched_pane = pane
            matched_pid = pid
            matched_tty = tty
        elif is_stale_self:
            if tty and re.fullmatch(r"/dev/(?:pts/\d+|tty[\w/-]+)", tty):
                stale_self_ttys.append(tty)
        else:
            peers.append({"pid": pid, "tty": tty, "activity": activity})
    if matched_pane is None:
        raise NativeOnly("原终端连接已更换")
    for stale_tty in stale_self_ttys:
        if stale_tty != matched_tty:
            try:
                tmux("detach-client", "-t", stale_tty)
            except (NativeOnly, OSError, subprocess.SubprocessError):
                pass
    total = 1 + len(peers)
    now = int(time.time())
    peer_idle_sec = None
    peers_quiet = total == 1
    if total > 1:
        if peers and len(peers) == total - 1 and all(isinstance(p["activity"], int) and p["activity"] > 0 for p in peers):
            peer_idle_sec = min(max(0, now - p["activity"]) for p in peers)
            peers_quiet = peer_idle_sec >= PEER_QUIET_SECONDS
        else:
            peers_quiet = False
    return matched_pane, total, {
        "self_pid": matched_pid,
        "self_tty": matched_tty,
        "peers": peers,
        "peer_idle_sec": peer_idle_sec,
        "peers_quiet": peers_quiet,
    }


def client_proof(req, target):
    pane, total, _ = _client_proof_detail(req, target)
    return pane, total


_REAL_CLIENT_PROOF = client_proof


@contextlib.contextmanager
def control_lock(sid):
    """每会话排他控制锁：防止多台设备同时向同一会话发送原生菜单按键产生串位。"""
    if fcntl is None or not isinstance(sid, str) or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", sid):
        yield
        return
    lock_dir = Path.home() / ".local" / "state" / "serversync" / "control-locks"
    try:
        lock_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock_file = (lock_dir / sid.lower()).open("a")
    except OSError:
        yield
        return
    locked = False
    try:
        deadline = time.monotonic() + 2.5
        while True:
            try:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise NativeOnly("另一台设备正在切换会话配置，请稍后再试") from None
                time.sleep(0.08)
        yield
    finally:
        if locked:
            try:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        lock_file.close()


def small_json(path):
    try:
        with path.open("rb") as f:
            raw = f.read(8193)
        return json.loads(raw) if len(raw) <= 8192 else {}
    except (OSError, ValueError):
        return {}


def read_samples(req):
    sid = req["sid"]
    folder = Path(req["config"]).parent / ".ttmux" / "usage"
    path = folder / (sid + ".json")
    # 旧版只有文件名标识会话。用同一个普通文件句柄核对修改时间，保留用量的原始时间语义。
    sample = {}
    try:
        if path.resolve(strict=True) == path:
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            with os.fdopen(os.open(path, flags), "rb") as stream:
                info = os.fstat(stream.fileno())
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    raw = stream.read(8193)
                    if len(raw) <= 8192:
                        sample = json.loads(raw)
    except (OSError, ValueError):
        pass
    hook = small_json(folder / (sid + ".hook.json"))
    if (isinstance(sample, dict) and isinstance(sample.get("ctx"), dict)
            and sample.keys() <= {"model","ctx","cost","limits"}):
        # 老版只按完整 UUID 命名，无法从文件内容确定采样时间。
        sample = {"model": sample.get("model"), "ctx": sample["ctx"], "legacy_model_ts": info.st_mtime}
    elif not isinstance(sample, dict) or sample.get("sid") != sid:
        sample = {}
    else:
        sample.pop("legacy_model_ts", None)
    if not isinstance(hook, dict) or hook.get("sid") != sid:
        hook = {}
    return sample, hook


def read_lifecycle_quota():
    """读取受管宿主机实时额度快照（与桌面端 lifecycleQuota 校验规则一致，零额外往返）。"""
    root = "/opt/claude-code/runtime/lifecycle/"
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)

    def read_file_json(name, limit):
        try:
            fd = os.open(root + name, flags)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                    return None
                raw = stream.read(limit + 1)
            if len(raw) <= limit:
                return json.loads(raw.decode("utf-8"))
        except (OSError, ValueError):
            return None
        return None

    def parse_iso_sec(value):
        if not isinstance(value, str) or len(value) > 40:
            return None
        try:
            iso = value[:-1] + "+00:00" if value.endswith("Z") else value
            # Python 3.8+ fromisoformat supports +00:00 and microseconds (strip nanoseconds if >6 digits)
            iso = re.sub(r"(\.\d{6})\d+", r"\1", iso)
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                return None
            return dt.timestamp()
        except (ValueError, OverflowError):
            return None

    def check_ready(st):
        if not isinstance(st, dict):
            return None
        if st.get("schema_version") != 1 or st.get("state") != "ready" or st.get("auth_ready") is not True:
            return None
        if parse_iso_sec(st.get("observed_at")) is None:
            return None
        binding = st.get("binding_sha256")
        cid = st.get("container_id")
        if (isinstance(binding, str) and re.fullmatch(r"[0-9a-fA-F]{64}", binding)
                and isinstance(cid, str) and re.fullmatch(r"[0-9a-fA-F]{64}", cid)):
            return (binding.lower(), cid.lower())
        return None

    before = check_ready(read_file_json("status.json", 8192))
    raw = read_file_json("quota-status.json", 32768)
    after = check_ready(read_file_json("status.json", 8192))
    if not isinstance(raw, dict) or raw.get("schema_version") != 1 or parse_iso_sec(raw.get("published_at")) is None:
        return None
    binding = raw.get("runtime_binding_sha256")
    entry = raw.get("entry")
    if (not isinstance(binding, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", binding)
            or not isinstance(entry, dict) or entry.get("provider") != "claude"
            or entry.get("source") != "claude_cli_usage" or entry.get("billing_mode") != "subscription"
            or entry.get("status") != "available"):
        return None
    sampled_ts = parse_iso_sec(entry.get("observed_at"))
    windows = entry.get("windows")
    if sampled_ts is None or not isinstance(windows, list) or len(windows) > 16:
        return None

    def pick_win(kind, expected_mins):
        matches = [w for w in windows if isinstance(w, dict) and w.get("kind") == kind]
        if len(matches) != 1:
            return None
        w = matches[0]
        used = w.get("used_percent")
        resets_ts = parse_iso_sec(w.get("resets_at"))
        if (w.get("duration_minutes") != expected_mins or w.get("status") != "available"
                or type(used) not in (int, float) or not 0 <= used <= 100 or resets_ts is None):
            return None
        return {"used_pct": float(used), "resets_at": int(round(resets_ts))}

    five_h = pick_win("five_hour", 300)
    seven_d = pick_win("seven_day", 10080)
    if not five_h and not seven_d:
        return None
    matched = bool(before and after and before[0] == binding.lower() and after[0] == binding.lower() and before[1] == after[1])
    out = {"sampled_ts": sampled_ts, "matched": matched, "source": "服务器快照", "limits": {}}
    if five_h:
        out["limits"]["five_hour"] = five_h
    if seven_d:
        out["limits"]["seven_day"] = seven_d
    return out


def read_pending_approvals(req, now=None):
    """只读扫描宿主机挂载目录中的待审批请求（防符号链接与越界，严格按会话 UUID 过滤）。"""
    sid = req.get("sid")
    config = req.get("config")
    if not sid or not config:
        return []
    folder = Path(config).parent / ".ttmux" / "approvals"
    try:
        if folder.is_symlink() or not folder.is_dir():
            return []
    except OSError:
        return []
    now_ts = time.time() if now is None else now
    items = []
    try:
        with os.scandir(folder) as entries:
            count = 0
            for entry in entries:
                if count >= 32:
                    break
                match = re.fullmatch(r"([a-f0-9]{32})\.req\.json", entry.name)
                if not match:
                    continue
                count += 1
                req_id = match[1]
                if (folder / (req_id + ".res.json")).exists():
                    continue
                req_path = folder / entry.name
                try:
                    if req_path.resolve(strict=True) != req_path:
                        continue
                    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
                    with os.fdopen(os.open(req_path, flags), "rb") as stream:
                        info = os.fstat(stream.fileno())
                        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 40960:
                            continue
                        raw = stream.read(40961)
                    if len(raw) > 40960:
                        continue
                    doc = json.loads(raw.decode("utf-8"))
                except (OSError, ValueError, UnicodeDecodeError):
                    continue
                if not isinstance(doc, dict) or doc.get("v") != 1 or doc.get("id") != req_id or doc.get("sid") != sid:
                    continue
                ts = doc.get("ts")
                if not isinstance(ts, (int, float)) or now_ts - ts > 315:
                    continue
                item = {
                    "id": req_id,
                    "sid": sid,
                    "tool": str(doc.get("tool") or "Unknown")[:128],
                    "toolInput": doc.get("tool_input") if isinstance(doc.get("tool_input"), dict) else {},
                    "cwd": str(doc.get("cwd") or "")[:512],
                    "ts": ts,
                }
                if isinstance(doc.get("permission_suggestions"), list):
                    item["permissionSuggestions"] = doc["permission_suggestions"]
                items.append(item)
    except OSError:
        return []
    items.sort(key=lambda x: x["ts"])
    return items


def write_approval_response(req):
    req_id = req.get("requestId")
    action = req.get("action")
    reason = req.get("reason") or ""
    if not isinstance(req_id, str) or not re.fullmatch(r"[a-f0-9]{32}", req_id):
        raise NativeOnly("无效的审批请求标识")
    if action not in ("allow", "always_allow", "deny", "fallback"):
        raise NativeOnly("未知的审批动作")
    if not isinstance(reason, str) or len(reason) > 500 or any(ord(c) < 32 and c not in ("\n", "\t") for c in reason):
        raise NativeOnly("审批说明包含无效字符或过长")
    folder = Path(req["config"]).parent / ".ttmux" / "approvals"
    if folder.parent.is_symlink() or folder.is_symlink() or not folder.is_dir():
        raise NativeOnly("远端未启用审批收件箱或请求已失效")
    req_path = folder / (req_id + ".req.json")
    try:
        resolved_folder = folder.resolve(strict=True)
        if req_path.resolve(strict=True) != resolved_folder / req_path.name:
            raise NativeOnly("审批请求路径无效")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(req_path, flags), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 40960:
                raise NativeOnly("审批请求文件无效")
            req_uid, req_gid = info.st_uid, info.st_gid
            doc = json.loads(stream.read(40960).decode("utf-8"))
    except FileNotFoundError:
        raise NativeOnly("审批请求已完成或已超时回退到终端") from None
    except (OSError, ValueError, UnicodeDecodeError):
        raise NativeOnly("无法核验远端审批请求") from None
    ts = doc.get("ts") if isinstance(doc, dict) else None
    if (not isinstance(doc, dict) or doc.get("v") != 1 or doc.get("id") != req_id
            or doc.get("sid") != req["sid"]):
        raise NativeOnly("审批请求与当前会话不匹配")
    if not isinstance(ts, (int, float)) or time.time() - ts > 315:
        raise NativeOnly("审批请求已过期并回退到终端")
    res_path = folder / (req_id + ".res.json")
    tmp_path = folder / (".res-" + req_id + "-" + secrets.token_hex(6) + ".tmp")
    payload = {
        "v": 1,
        "id": req_id,
        "sid": req["sid"],
        "action": action,
        "reason": reason,
        "ts": time.time(),
    }
    wflags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    try:
        with os.fdopen(os.open(tmp_path, wflags, 0o600), "w", encoding="utf-8") as out:
            json.dump(payload, out, ensure_ascii=False)
            out.write("\n")
            out.flush()
            try:
                os.fchmod(out.fileno(), 0o600)
            except (AttributeError, OSError):
                pass
            if (hasattr(os, "geteuid") and hasattr(os, "fchown")
                    and os.geteuid() == 0 and (req_uid, req_gid) != (0, 0)):
                try:
                    os.fchown(out.fileno(), req_uid, req_gid)
                except OSError:
                    pass
        try:
            os.link(tmp_path, res_path)
            tmp_path.unlink(missing_ok=True)
        except FileExistsError:
            raise NativeOnly("该审批请求已被处理") from None
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EXDEV, getattr(errno, "ENOTSUP", -1), getattr(errno, "EOPNOTSUPP", -1)):
                if res_path.exists():
                    raise NativeOnly("该审批请求已被处理") from None
                os.replace(tmp_path, res_path)
            else:
                raise
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
    return {"receipt": action, "id": req_id}


def mounted_path(path, mounts=None):
    inside = PurePosixPath(path)
    if not inside.is_absolute() or ".." in inside.parts:
        raise ValueError()
    for dest, source in (mounts or MOUNTS).items():
        if inside.is_relative_to(dest):
            host = source.joinpath(*inside.relative_to(dest).parts)
            if host.resolve(strict=True) == host and host.is_dir():
                return host
    raise ValueError()


def launch_paths(args, deployment, sid, mounts=None, effort_read=False, catalog=False):
    ref, options, project, cli = docker_launch(args)
    cid = deployment["container_id"]
    if not (ref == deployment.get("container_name","").lstrip("/") or
            re.fullmatch("[a-f0-9]{12,64}",ref) and cid.startswith(ref)):
        raise ValueError()
    if effort_read or catalog:
        parsed = effort_launch_options(cli)
        if catalog and "--settings" in parsed:
            raise ValueError()
        if [value for key, value in parsed.items() if key in ("--resume", "-r", "--session-id")] != [sid]:
            raise ValueError()
        cli = ["--session-id", sid]
    if len(cli)==3 and cli[2].startswith("--name="):
        cli = cli[:2]
    if len(cli)!=2 or cli[0] not in ("--resume","-r","--session-id") or cli[1]!=sid:
        raise ValueError()
    home, config, user, cwd = deployment.get("launch_defaults", ("/home/node", None, "1000:1000", "/workspace"))
    for flag,value in options:
        if flag in ("--user", "-u"):
            user = value
        elif flag in ("--workdir", "-w"):
            cwd = value
        elif flag in ("--env", "-e"):
            key, sep, val = value.partition("=")
            if not sep:
                raise ValueError()
            if key == "HOME":
                home = val
            elif key == "CLAUDE_CONFIG_DIR":
                config = val
            elif (effort_read or catalog) and key == "CLAUDE_CODE_EFFORT_LEVEL":
                continue
            elif key not in ("TERM","COLORTERM","TMUX","TMUX_PANE","SERVERSYNC_TMUX","SERVERSYNC_PANE","TZ","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY",
                             "TMPDIR","SQLITE_TMPDIR","CLAUDE_CODE_TMPDIR"):
                raise ValueError()
        else:
            raise ValueError()
    if user not in ("1000", "1000:1000") or not (home and (project or cwd)):
        raise ValueError()
    return (mounted_path(home, mounts), mounted_path(config or home + "/.claude", mounts),
            mounted_path(project or cwd, mounts))


def container_launch(req, pid, effort_read=False, catalog=False, cache=None, generation=None):
    # 验证当前 docker exec 的运行容器和绑定目录，只查询必要的容器元数据。
    args = arguments(pid)
    cache_key = (pid, generation, bool(effort_read), bool(catalog), req.get("sid"), req.get("config")) if (cache is not None and generation) else None
    if cache_key is not None:
        cached = cache.get_container(cache_key, args)
        if cached is not None:
            return cached
    ref, _, _, _ = docker_launch(args)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", ref):
        raise ValueError()
    runtime_format = (' {{.Image}} {{.State.StartedAt}}\n{{json .Config.User}}\n{{json .Config.WorkingDir}}'
                      '{{range .Config.Env}}{{if or (eq (printf "%.5s" .) "HOME=") '
                      '(eq (printf "%.18s" .) "CLAUDE_CONFIG_DIR=")}}{{println}}{{json .}}{{end}}{{end}}') if catalog else ''
    fmt = ('{{.Id}} {{.Name}} {{.State.Running}} {{.State.Paused}} {{.State.Restarting}}'
           + runtime_format + '\n'
           '{{range .Mounts}}{{if and (eq .Type "bind") (or (eq .Destination "/home/node") '
           '(eq .Destination "/workspace") (eq .Destination "/etc/claude-code"))}}'
           '{{.Destination}} {{json .Source}}{{println}}{{end}}{{end}}')
    cmd = ["docker", "inspect", "--type", "container", "--format", fmt, ref]
    for prefix in ([], ["sudo", "-n"]):
        result = subprocess.run(prefix + cmd, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2)
        if result.returncode == 0:
            break
    else:
        raise ValueError()
    identity, *rows = result.stdout.strip().splitlines()
    cid, name, running, paused, restarting, *runtime = identity.split()
    if not re.fullmatch("[a-f0-9]{64}", cid) or (running, paused, restarting) != ("true","false","false"):
        raise ValueError()
    deployment = {"container_id":cid, "container_name":name}
    if catalog:
        # docker exec 未显式指定时继承容器的工作目录、用户和配置目录。
        user, cwd = map(json.loads, rows[:2])
        rows = rows[2:]
        env = {}
        while rows and rows[0].startswith('"'):
            key, value = json.loads(rows.pop(0)).split("=", 1)
            env[key] = value
        deployment["launch_defaults"] = (env.get("HOME", "/home/node"), env.get("CLAUDE_CONFIG_DIR"), user, cwd)
    mounts = {}
    for row in rows:
        dest, source = row.split(" ", 1)
        mounts[dest] = Path(json.loads(source))
    if not {"/home/node", "/workspace"} <= mounts.keys():
        raise ValueError()
    paths = launch_paths(args, deployment, req["sid"], mounts, effort_read, catalog)
    if paths[0] != Path(req["config"]).parent:
        raise ValueError()
    if catalog:
        image, started = runtime
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image) or not re.fullmatch(r"[0-9T:.Z-]{20,40}", started):
            raise ValueError()
        result = (args, paths, mounts, (cid, image, started))
        if cache_key is not None:
            cache.put_container(cache_key, result)
        return result
    result = (args, paths, mounts)
    if cache_key is not None:
        cache.put_container(cache_key, result)
    return result


def btw_container(req, pid):
    container_launch(req, pid)


def effort_settings(path):
    try:
        if path.resolve(strict=True) != path:
            return {}
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return {}
            raw = stream.read(131073)
        value = json.loads(raw) if len(raw) <= 131072 else None
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError, RuntimeError):
        return {}


def effort_launch_options(cli):
    values = {}
    args = iter(cli)
    for item in args:
        key, sep, value = item.partition("=")
        if key in ("--dangerously-skip-permissions", "--allow-dangerously-skip-permissions") and not sep:
            continue
        if key not in ("--resume", "-r", "--session-id", "--name", "--model", "--permission-mode",
                       "--effort", "--settings", "--setting-sources") or key in values:
            raise ValueError()
        value = value if sep else next(args, "")
        if not value or value.startswith("--"):
            raise ValueError()
        values[key] = value
    return values


def configured_effort(req, pid, model, launch_info=None, cache=None, generation=None):
    try:
        args, (_, config, project), mounts = launch_info or container_launch(req, pid, effort_read=True, cache=cache, generation=generation)
        _, options, _, cli = docker_launch(args)
        allowed = (*EFFORTS, "auto")
        def result(value, source):
            return {"level":value, "source":source, "model":model}

        env = [val.partition("=")[2] for flag, val in options
               if flag in ("-e", "--env") and val.startswith("CLAUDE_CODE_EFFORT_LEVEL=")]
        if env and env[-1] in (*allowed, "unset"):
            return result("auto" if env[-1] == "unset" else env[-1], "environment")
        launch = effort_launch_options(cli)
        flag = launch.get("--effort")
        if flag in allowed:
            return result(flag, "argument")

        sources = launch.get("--setting-sources")
        sources = {"user", "project", "local"} if sources is None else set(sources.split(","))
        settings = launch.get("--settings")
        layers = [(effort_settings(config / "remote-settings.json"), "managed")]
        managed = mounts.get("/etc/claude-code")
        if managed:
            fragments = managed / "managed-settings.d"
            if not fragments.is_symlink() and fragments.is_dir():
                files = []
                for i, path in enumerate(fragments.iterdir()):
                    if i >= 32:
                        return
                    if not path.name.startswith(".") and path.suffix == ".json":
                        files.append(path)
                layers.extend((effort_settings(path), "managed") for path in sorted(files, reverse=True))
            layers.append((effort_settings(managed / "managed-settings.json"), "managed"))
        if settings:
            if settings.lstrip().startswith("{"):
                value = json.loads(settings)
            else:
                inside = PurePosixPath(settings)
                if ".." in inside.parts:
                    return
                if inside.is_absolute():
                    value = effort_settings(mounted_path(str(inside.parent), mounts) / inside.name)
                else:
                    value = effort_settings(project.joinpath(*inside.parts))
            if isinstance(value, dict):
                layers.append((value, "settings"))
        layers.extend((effort_settings(path), source) for scope, path, source in (
            ("local", project / ".claude" / "settings.local.json", "local"),
            ("project", project / ".claude" / "settings.json", "project"),
            ("user", config / "settings.json", "user"),
        ) if scope in sources)

        builtin = re.fullmatch(r"claude-(?:opus|sonnet|haiku|fable)-\d+(?:-\d{1,2})?(?:(?:-|@)\d{8})?(?:\[1m\])?", model)
        canonical = re.sub(r"(?:(?:-|@)\d{8})?(?:\[1m\])?$", "", model) if builtin else model
        for settings, source in layers:
            entries = settings.get("modelSettings")
            if isinstance(entries, dict):
                entry = entries.get(model, entries.get(canonical))
                if isinstance(entry, dict) and entry.get("effortLevel") in allowed:
                    return result(entry["effortLevel"], source)
            # 新一代模型忽略旧用户级通用字段；版本和型号不明时仍仅展示有来源的配置。
            modern = re.fullmatch(r"claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?", canonical)
            if source == "user" and modern and (int(modern[1]), int(modern[2] or 0)) >= (5, 5):
                continue
            if settings.get("effortLevel") in allowed:
                return result(settings["effortLevel"], source)
        return result("auto", "default")
    except (OSError, ValueError, IndexError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def metadata(path):
    # 只 stat 文件，不打开配置和认证材料。无法读取、符号链接或特殊文件均不参与缓存。
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError()
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def deployment_status():
    info = LIFECYCLE.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError()
    deployment = small_json(LIFECYCLE)
    observed = datetime.fromisoformat(deployment["observed_at"])
    if not -5 <= (datetime.now(timezone.utc) - observed).total_seconds() <= 300:
        raise ValueError()
    return deployment


def deployment_catalog(req, pid, observed_version, anonymous=False, *, launch_info=None, cache=None, generation=None):
    try:
        # 普通部署没有 lifecycle 文件。只在文件缺失时核对实际运行容器。
        try:
            deployment = deployment_status()
        except FileNotFoundError:
            deployment = None
        if observed_version is not None and not re.fullmatch(r"2\.\d+\.\d+", observed_version):
            return
        verified_launch = None
        if deployment is None:
            # 仅复用本次请求、同一已核验前台进程的容器元数据。
            args, paths, mounts, runtime = launch_info or container_launch(req, pid, catalog=True, cache=cache, generation=generation)
            home, config, project = paths
            verified_launch = (args, paths, mounts)
            version = observed_version
        else:
            cid, binding, image = (deployment[k] for k in ("container_id","binding_sha256","active_image_id"))
            version = deployment["claude_version"]
            if (deployment.get("schema_version") != 1 or deployment.get("state") != "ready"
                    or deployment.get("auth_ready") is not True or not re.fullmatch(r"2\.\d+\.\d+", version)
                    or (observed_version is not None and observed_version != version)
                    or not all(re.fullmatch("[0-9a-f]{64}", v) for v in (cid,binding))
                    or not re.fullmatch("sha256:[0-9a-f]{64}", image)):
                return
            runtime = (cid, image, binding)
            mounts = MOUNTS
            args = arguments(pid)
            home, config, project = launch_paths(args, deployment, req["sid"], catalog=True)
        if Path(req["config"]) != config or not project.is_relative_to(mounts["/workspace"]):
            return
        _, options, _, cli = docker_launch(args)
        launch = effort_launch_options(cli)
        # 会话标识和标题可变，影响选项的显式 CLI 参数及环境必须隔离。
        launch_context = [(k, v) for k, v in sorted(launch.items())
                          if k not in ("--resume", "-r", "--session-id", "--name")]
        launch_context.extend((k, v) for k, v in options if k in ("--env", "-e")
                              and v.startswith(("CLAUDE_CODE_EFFORT_LEVEL=", "HTTP_PROXY=", "HTTPS_PROXY=", "ALL_PROXY=")))
        auth = metadata(config/".credentials.json")
        if home == mounts["/home/node"] and config == home / ".claude":
            if not auth or anonymous:
                return
        elif (anonymous and not auth and home.is_relative_to(mounts["/workspace"])
              and config.is_relative_to(home)):
            # 独立配置没有认证材料，并由同一 Claude 窗格的原生登录提示确认匿名身份。
            auth = "native-anonymous"
        else:
            return
        paths = {config/f for f in ("settings.json","settings.local.json","managed-settings.json",
                                    "remote-settings.json","policy-limits.json")}
        managed = mounts.get("/etc/claude-code")
        for directory in (config, managed) if managed else (config,):
            paths.add(directory/"managed-settings.json")
            fragments = directory/"managed-settings.d"
            if fragments.is_symlink():
                return
            if fragments.is_dir():
                for pos,path in enumerate(fragments.iterdir()):
                    if pos >= 32:
                        return
                    if path.suffix == ".json":
                        paths.add(path)
        current = project
        for _ in range(12):
            folder = current/".claude"
            if folder.is_symlink():
                return
            paths.update((folder/"settings.json",folder/"settings.local.json"))
            if current == mounts["/workspace"]:
                break
            current = current.parent
        else:
            return
        machine = MACHINE_ID.read_text().strip()
        if not re.fullmatch("[0-9a-f]{32}",machine):
            return
        context = [machine, os.getuid(),runtime,version,str(home),str(config),str(project),auth,launch_context,
                   [(str(path),metadata(path)) for path in sorted(paths)]]
        return hashlib.sha256(json.dumps(context,ensure_ascii=True).encode()).hexdigest(), version, verified_launch
    except (KeyError, IndexError, StopIteration, OSError, TypeError, ValueError, subprocess.SubprocessError):
        return None


SGR = re.compile(r"\x1b\[([0-9;:]*)m")
INTERRUPT_HINT = re.compile(r"(?:^|·\s*|\s{2,})esc to interrupt(?:$|\s*·)", re.I)
PROMPT_TOP_LEGACY = re.compile(r"─{5,} 会话 [1-9][0-9]* ─")
PROMPT_TOP_NAMED = re.compile(r"─{5,} ([^\x00-\x1f\x7f]+) ─")


def display_width(text):
    width = 0
    for ch in text:
        if unicodedata.category(ch) in ("Mn", "Me"):
            continue
        width += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return width


def launch_session_name(pid):
    """从已核验的 Claude / docker 进程命令行读取 --name 启动标题（只读，失败返回 None）。"""
    try:
        args = arguments(pid)
        if not isinstance(args, list) or not args or not isinstance(args[0], str):
            return None
        exe = os.path.basename(args[0])
        if exe == "docker":
            _, _, _, cli = docker_launch(args)
        else:
            cli = args[1:]
        for pos, item in enumerate(cli):
            if not isinstance(item, str):
                continue
            key, sep, val = item.partition("=")
            if key == "--name":
                value = val if sep else (cli[pos + 1] if pos + 1 < len(cli) else "")
                return value.strip() or None
    except (OSError, ValueError, IndexError, TypeError, AttributeError):
        pass
    return None


def title_matches(label, expected_title):
    if not expected_title or not label:
        return False
    if label == expected_title:
        return True
    if label.endswith("…") and len(label) > 1 and expected_title.startswith(label[:-1]):
        return True
    return False


def has_native_footer_evidence(controls):
    for line in controls:
        stripped = line.rstrip()
        if re.search(
            r"(?:^|·\s*|\s{2,})(?:\? for shortcuts|esc to interrupt|esc to deny|tab to amend|"
            r"esc to (?:cancel|close)|esc to cancel[^·]*\brunning\b)(?:$|\s*·)|"
            r"^\s*(?:do you want to proceed|allow this tool)\b|"
            r"^\s*[⏵⏸⏩▶►]+.*\(shift\+tab to cycle\)\s*$|"
            r"^\s*❯\s+/(?:model|effort|btw)\s+\S",
            stripped,
            re.I,
        ):
            return True
        for label in MODES:
            if re.search(r"^\s*[⏵⏸⏩▶►]+\s*" + label + r"\b", stripped, re.I):
                return True
        cell = re.sub(r"\s{2,}Not logged in · run /login\s*$", "", stripped).strip()
        if STATUS_ROW.fullmatch(cell):
            return True
        if re.search(r"\b(low|medium|high|xhigh|max) · /effort\s*$", stripped):
            return True
    return False


def is_prompt_top(top, bottom, expected_title=None, footer_evidence=False):
    top = top.strip()
    bottom = bottom.strip()
    if not re.fullmatch("─{5,}", bottom):
        return False
    if re.fullmatch("─{5,}", top):
        return True
    match = PROMPT_TOP_NAMED.fullmatch(top)
    if not match:
        return False
    label = match[1].strip()
    if not label or "─" in label or len(label) > 120:
        return False
    if display_width(top) != len(bottom):
        return False
    if expected_title and title_matches(label, expected_title):
        return True
    if expected_title is None and PROMPT_TOP_LEGACY.fullmatch(top):
        return True
    return bool(footer_evidence)


def _muted_gray_fg(code_parts, idx):
    code = code_parts[idx]
    if code == "90":
        return True, ("90",), idx + 1
    if code == "38" and idx + 2 < len(code_parts) and code_parts[idx + 1] == "5" and code_parts[idx + 2].isdigit():
        val = int(code_parts[idx + 2])
        if val == 8 or 238 <= val <= 252:
            return True, ("38;5", val), idx + 3
        return False, ("38;5", val), idx + 3
    if (code == "38" and idx + 4 < len(code_parts) and code_parts[idx + 1] == "2"
            and all(p.isdigit() for p in code_parts[idx + 2:idx + 5])):
        r, g, b = (int(code_parts[idx + 2]), int(code_parts[idx + 3]), int(code_parts[idx + 4]))
        hi, lo = max(r, g, b), min(r, g, b)
        is_gray = (hi - lo) <= 24 and 72 <= lo and hi <= 212
        return is_gray, ("38;2", r, g, b), idx + 5
    return None, None, idx


def dim_prompt_suggestion(styled, plain):
    # 接受单个完整淡色（SGR 2）或灰阶前景色建议段，容忍段内无样式空格与首字反色方块光标，
    # 拒绝混入普通色、加粗/下划线或中途切回常规文本的真实草稿。
    if SGR.sub("", styled).rstrip() != plain:
        return False
    lead = re.match(r"^(?:\x1b\[[0-9;:]*m)*❯((?:\x1b\[[0-9;:]*m)*)[ \xa0](.*)$", styled)
    if not lead:
        return False
    body = lead[2]
    if not SGR.sub("", body).strip():
        return False
    dim = False
    inverse = False
    fg = None
    fg_muted = False

    def apply_sgr(seq):
        nonlocal dim, inverse, fg, fg_muted
        parts = seq.split(";") if seq else ["0"]
        i = 0
        while i < len(parts):
            code = parts[i]
            if code in ("", "0"):
                dim = False
                inverse = False
                fg = None
                fg_muted = False
            elif code == "2":
                dim = True
            elif code == "22":
                dim = False
            elif code == "7":
                inverse = True
            elif code == "27":
                inverse = False
            elif code == "39":
                fg = None
                fg_muted = False
            elif code in ("90", "38"):
                muted, token, next_i = _muted_gray_fg(parts, i)
                if token is None:
                    return False
                fg = token
                fg_muted = bool(muted)
                i = next_i
                continue
            elif re.fullmatch(r"(?:3[0-7]|9[1-7])", code):
                fg = (code,)
                fg_muted = False
            else:
                return False
            i += 1
        return True

    for seq in SGR.findall(lead[1]):
        if not apply_sgr(seq):
            return False

    seen_style = None
    muted_chars = 0
    non_space_index = 0
    pos = 0
    while pos < len(body):
        if body[pos] == "\x1b":
            m = re.match(r"\x1b\[([0-9;:]*)m", body[pos:])
            if not m:
                return False
            if not apply_sgr(m[1]):
                return False
            pos += len(m[0])
            continue
        ch = body[pos]
        pos += 1
        if ord(ch) < 32 or 0x7f <= ord(ch) <= 0x9f:
            return False
        if ch.isspace():
            if inverse and non_space_index > 0:
                return False
            continue
        if inverse:
            if non_space_index != 0:
                return False
            non_space_index += 1
            continue
        if not (dim or fg_muted):
            return False
        # 普通彩色（如红色/绿色）即使用 dim 叠加也不允许中途变色。
        if fg is not None and not fg_muted and not dim:
            return False
        cur_style = (dim, fg)
        if seen_style is not None and seen_style != cur_style:
            return False
        seen_style = cur_style
        muted_chars += 1
        non_space_index += 1
    return muted_chars > 0


BG_OVERLAY_HINT = re.compile(
    r"(?:←\s*to go back|x\s+to\s+(?:stop|kill)|enter/space\s+to\s+close|"
    r"↑/↓\s*to\s+select.*(?:x\s+to\s+(?:stop|kill)|enter\s+to\s+view))",
    re.I,
)
STICKY_NOTICE_ABOVE = re.compile(
    r"^\s*(?:[✘✗✖⚠]\s*(?:auto-update\b|update\b|failed\b|error\b)|new task\?\s*/clear\b|"
    r"\d+%\s+until\s+auto-compact\b|.*until\s+auto-compact\b|context\s+(?:left|low)\b|"
    r"auto-compact(?:ing)?\b|compacting\s+conversation\b|auto-updat(?:e|ing)\b|"
    r"update (?:available|installed)\b|press (?:ctrl-c|esc) again\b|⎿\s+\S)",
    re.I,
)
QUEUED_SCREEN_HINT = re.compile(
    r"^\s*(?:Queued\b|Press up to (?:edit|select)\b)|\bto edit the selected message\b",
    re.I,
)
SEND_NOW_HINT_RE = re.compile(
    r"(ctrl\+x\s+ctrl\+s|ctrl\+(?:enter|⏎)|(?:alt|meta|opt|option)\+(?:enter|⏎)|ctrl\+s)\s+to\s+(?:send\s+now|steer)\b",
    re.I,
)


def _detect_send_now_hint(rows):
    for row in rows:
        match = SEND_NOW_HINT_RE.search(row)
        if not match:
            continue
        hint = re.sub(r"\s+", " ", match[1].lower())
        if hint == "ctrl+x ctrl+s":
            return "ctrl+x ctrl+s"
        if hint in ("ctrl+enter", "ctrl+⏎"):
            return "ctrl+enter"
        if hint.startswith(("alt+", "meta+", "opt+", "option+")):
            return "alt+enter"
        if hint == "ctrl+s":
            return "ctrl+s"
    return None


def _parse_bg_task_overlay(lines):
    non_empty = [l.strip() for l in lines[-28:] if l.strip()]
    if len(non_empty) < 2:
        return None
    tail = non_empty[-6:]
    has_overlay_footer = any(BG_OVERLAY_HINT.search(l) for l in tail)
    status_line = next(
        (l for l in non_empty if re.match(r"^Status:\s*(running|pending|queued|completed|failed|stopped|killed|done)\b", l, re.I)),
        None,
    )
    has_detail_meta = bool(status_line) and any(re.match(r"^(?:Runtime|Command|Output):", l, re.I) for l in non_empty)
    has_task_list_header = any(re.match(r"^Background tasks?\b", l, re.I) for l in non_empty)
    if not has_overlay_footer and not has_detail_meta:
        return None
    if not has_detail_meta and not has_task_list_header and not any(
        re.fullmatch(r"(?:shell|local_bash|bash|local_agent|agent)", l, re.I) for l in non_empty
    ):
        return None
    status_match = re.match(r"^Status:\s*([a-z]+)", status_line, re.I) if status_line else None
    status_val = status_match[1].lower() if status_match else ""
    running = (
        status_val in ("running", "pending", "queued")
        if status_val
        else any(re.search(r"\b(?:running|still running)\b|\bx\s+to\s+(?:stop|kill)\b", l, re.I) for l in non_empty)
    )
    is_shell = any(re.fullmatch(r"(?:shell|local_bash|bash)", l, re.I) or re.match(r"^Command:", l, re.I) for l in non_empty)
    is_agent = (not is_shell) and any(re.fullmatch(r"(?:local_agent|agent)", l, re.I) for l in non_empty)
    kind = "shell" if is_shell else ("agent" if is_agent else "task")
    return {"kind": kind, "running": running}


def _locate_prompt_box(lines, y, expected_title=None):
    if 0 < y < len(lines) - 1 and lines[y].startswith("❯"):
        footer_lines = lines[y + 2:]
        if is_prompt_top(lines[y - 1], lines[y + 1], expected_title, has_native_footer_evidence(footer_lines)):
            return y, y - 1, y + 1, False
    if 0 <= y < len(lines):
        # Ink 忙碌渲染流式输出或子代理树时可能将硬件光标停在底栏，向上定位真实忙碌输入框。
        for py in range(len(lines) - 2, max(0, len(lines) - 16), -1):
            if not lines[py].startswith("❯"):
                continue
            cand_footer = lines[py + 2:]
            if not is_prompt_top(lines[py - 1], lines[py + 1], expected_title, has_native_footer_evidence(cand_footer)):
                continue
            cand_tail = [l.strip() for l in cand_footer if l.strip()]
            cand_wrapped = (
                re.sub(r"\s+", " ", cand_tail[-2] + " " + cand_tail[-1])
                if len(cand_tail) >= 2 and ("·" in cand_tail[-2] or cand_tail[-2].startswith(("←/→", "Enter to ", "s to ", "Esc to ")))
                else ""
            )
            if any(INTERRUPT_HINT.search(l.strip()) for l in cand_footer) or (cand_wrapped and INTERRUPT_HINT.search(cand_wrapped)):
                return py, py - 1, py + 1, True
    return None


def analyze_screen(lines, x, y, styled=None, expected_title=None):
    # 具名会话标题出现在上边框右端，下边框仍须为完整纯横线且与上边框同宽。
    located = _locate_prompt_box(lines, y, expected_title)
    fenced = located is not None
    prompt_y = located[0] if located else y
    top_y = located[1] if located else y - 1
    bottom_y = located[2] if located else y + 1
    parked = located[3] if located else False
    footer_lines = lines[bottom_y + 1:] if fenced else []
    # 排除外层 tmux 绿色底栏（[ttmux-...）避免干扰底栏控制与后台任务扫描。
    clean_footer = []
    for fl in footer_lines:
        if fl.lstrip().startswith("[ttmux-"):
            break
        clean_footer.append(fl)
    prompt = lines[prompt_y].rstrip() if fenced else ""
    footer = "\n".join(clean_footer).strip() if fenced else ""
    # 有输入框时，框上方可能是上一轮输出或文档中的快捷键说明。
    controls = clean_footer if fenced else lines[-8:]
    tail_controls = [line.strip() for line in controls if line.strip()]
    wrapped_control_tail = (
        re.sub(r"\s+", " ", tail_controls[-2] + " " + tail_controls[-1])
        if len(tail_controls) >= 2 and ("·" in tail_controls[-2] or tail_controls[-2].startswith(("←/→", "Enter to ", "s to ", "Esc to ")))
        else ""
    )
    bg_overlay = None if fenced else _parse_bg_task_overlay(lines)
    state = "unknown"
    if bg_overlay is not None:
        state = "busy" if bg_overlay["running"] else "unknown"
    elif any(re.search(r"(?:^|·\s*|\s{2,})(?:esc to deny|tab to amend)(?:$|\s*·)|^\s*(?:do you want to proceed|allow this tool)\b",
                       line.rstrip(), re.I) for line in controls):
        state = "approval"
    elif (any(re.search(r"(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)", line.strip(), re.I)
              for line in controls)
          or (wrapped_control_tail and re.search(r"(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)", wrapped_control_tail, re.I))):
        state = "menu"
    elif (any(INTERRUPT_HINT.search(line.strip()) or
              re.search(r"(?:^|·\s*|\s{2,})esc to cancel[^·]*\brunning\b", line.strip(), re.I)
              for line in controls)
          or (wrapped_control_tail and INTERRUPT_HINT.search(wrapped_control_tail))):
        state = "busy"
    elif fenced:
        state = "idle" if (parked or x == 2) and prompt == "❯" else "draft"
    elif lines and ("Esc to " in lines[-1] or "Enter to " in lines[-1] or "Esc to " in wrapped_control_tail):
        state = "menu"
    result = {"phase": state}
    above_bg = []
    if fenced and top_y > 0:
        idx = top_y - 1
        checked = 0
        while idx >= 0 and checked < 8:
            txt = lines[idx]
            if not txt.strip():
                idx -= 1
                continue
            checked += 1
            above_bg.append(txt)
            if STICKY_NOTICE_ABOVE.search(txt):
                idx -= 1
                continue
            if checked >= 2:
                break
            idx -= 1
    bg_scan = list(controls) + above_bg + ([] if fenced else list(lines[-6:]))
    shell_count = 0
    for row in bg_scan:
        m = re.search(
            r"\b(\d+)\s+(?:(?:background|local)\s+)?(shells?|bashes?)\s+(?:still\s+)?running\b|"
            r"\b(\d+)\s+background\s+(shells?|commands?)\b|"
            r"\b(\d+)\s+(background\s+tasks?|background\s+agents?|local\s+agents?|agents?\s+(?:still\s+)?running|tasks?\s+(?:still\s+)?running)\b|"
            r"\bwaiting\s+for\s+(\d+)\s+(?:background\s+)?(agents?|shells?|bashes?|tasks?)\b|"
            r"(?:^|[·,]\s*|\s{2,})(\d+)\s+(?:(?:background|local)\s+)?(shells?|bashes?|agents?|tasks?|commands?)(?:\s+(?:still\s+)?running)?(?=\s*(?:$|·|,|↓|\(|to\s+(?:view|manage)))",
            row,
            re.I,
        )
        if m:
            groups = m.groups()
            count, kind = 0, ""
            for gi in range(0, len(groups), 2):
                if groups[gi]:
                    count = int(groups[gi])
                    kind = (groups[gi + 1] or "").lower()
                    break
            if count > 0:
                if "agent" in kind:
                    result["backgroundTasks"] = f"{count} 个后台子 Agent 运行中"
                elif "shell" in kind or "bash" in kind or "command" in kind:
                    result["backgroundTasks"] = f"{count} 个后台命令运行中"
                    shell_count = max(shell_count, count)
                else:
                    result["backgroundTasks"] = f"{count} 个后台任务运行中"
                break
    if "backgroundTasks" not in result:
        for row in bg_scan:
            if re.search(r"\b(?:stop\s+background\s+agents?|background\s+agents?\s+running)\b", row, re.I):
                result["backgroundTasks"] = "后台子 Agent 运行中"
                break
            if re.search(r"\b(?:stop\s+background\s+tasks?|background\s+tasks?\s+running)\b", row, re.I):
                result["backgroundTasks"] = "后台任务运行中"
                break
    if "backgroundTasks" not in result and bg_overlay is not None and bg_overlay["running"]:
        if bg_overlay["kind"] == "shell":
            result["backgroundTasks"] = "1 个后台命令运行中"
            shell_count = max(shell_count, 1)
        elif bg_overlay["kind"] == "agent":
            result["backgroundTasks"] = "后台子 Agent 运行中"
        else:
            result["backgroundTasks"] = "后台任务运行中"
    if "backgroundTasks" not in result and fenced:
        for row in controls:
            if re.search(r"↓\s*to\s+(?:view|manage)\b", row, re.I):
                result["backgroundTasks"] = "后台任务运行中"
                break
    if shell_count > 0:
        result["backgroundShellCount"] = shell_count
    busy_interrupt = (
        any(INTERRUPT_HINT.search(line.strip()) for line in controls)
        or (bool(wrapped_control_tail) and bool(INTERRUPT_HINT.search(wrapped_control_tail)))
    )
    busy_empty = (parked or x == 2) and (prompt == "❯" or (
        styled is not None and prompt_y < len(styled) and dim_prompt_suggestion(styled[prompt_y], prompt)))
    strong_footer = any(
        STATUS_ROW.fullmatch(re.sub(r"\s{2,}Not logged in · run /login\s*$", "", line.rstrip()).strip())
        or re.search(r"(?:^|·\s*|\s{2,})\? for shortcuts(?:$|\s*·)|^\s*[⏵⏸⏩▶►]+\s*(?:auto|manual|accept edits|plan|bypass permissions|don[’']t ask)\b", line.rstrip(), re.I)
        for line in clean_footer
    )
    if (state == "busy" and fenced
            and (expected_title is not None or re.fullmatch("─{5,}", lines[top_y].strip()) or strong_footer)
            and busy_empty and busy_interrupt
            and not any(re.fullmatch(r"\s*--\s*(?:NORMAL|VISUAL(?: LINE)?)\s*--\s*", line, re.I) for line in controls)):
        result["nativeInput"] = "busy"
        send_hint = _detect_send_now_hint(controls)
        if send_hint:
            result["sendNowHint"] = send_hint
        above_queue_scan = lines[max(0, top_y - 10):max(0, top_y)]
        if any(QUEUED_SCREEN_HINT.search(r) for r in above_queue_scan) or any(QUEUED_SCREEN_HINT.search(r) for r in controls):
            result["queuedOnScreen"] = True
    if state in ("idle", "draft"):
        idle_controls = any(
            re.search(r"(?:^|·\s*|\s{2,})\? for shortcuts(?:$|\s*·)|^\s*[⏵⏸⏩▶►]+.*\(shift\+tab to cycle\)\s*$",
                      line.rstrip(), re.I) for line in controls)
        seen_modes = set()
        for label, value in MODES.items():
            if re.search(r"(?:^|\n)\s*[⏵⏸⏩▶►]+\s*" + label + r"\b", footer, re.I):
                result["mode"] = value
                seen_modes.add(value)
        effort = re.search(r"\b(low|medium|high|xhigh|max) · /effort\s*$", footer, re.M)
        if not effort and fenced and top_y >= 1:
            # Claude Code v2.1.332 将强度徽标（如 ◈ max · /effort）画在输入框上边框上方，且可能后接其他状态提示。
            effort = re.search(r"(?:^|\s|[○◔◐◕●◈◇])\s*(low|medium|high|xhigh|max) · /effort(?:\s*$|\s+·\s+)", lines[top_y - 1])
        if effort:
            result["effort"] = effort[1]
        # 仅采纳包围当前输入光标的横线下方、唯一且完整匹配中继格式的一行。
        # CLI 会把这个固定的登录提示右对齐在同一行。
        cells = [re.sub(r"\s{2,}Not logged in · run /login\s*$", "", row).strip() for row in footer.splitlines()]
        matches = [m for cell in cells if (m := STATUS_ROW.fullmatch(cell))]
        empty_suggestion = (state == "draft" and (parked or x == 2) and (idle_controls or len(seen_modes) == 1 or len(matches) == 1)
                            and styled is not None and prompt_y < len(styled) and dim_prompt_suggestion(styled[prompt_y], prompt))
        if empty_suggestion:
            result["phase"] = "idle"
        if result["phase"] == "idle":
            result["nativeInput"] = "idle"
            # 由快捷键提示或当前空输入的原生建议反证较旧的运行 hook。
            result["idleControls"] = idle_controls or empty_suggestion
        if len(matches) == 1:
            model, with_model, without_model = matches[0].groups()
            if model:
                result["footerModel"] = "claude-" + model
            percent = with_model or without_model
            if percent is not None:
                result["screenContext"] = {"percent":int(percent), "observedAt":time.time()*1000}
        banner = next((line for line in lines if line.startswith("▝▜") and " · " in line), "")
        model = re.search(r"▀\s+(.+?)(?: with \w+ effort)? · ", banner)
        if model:
            result["model"] = model[1][:64]
    return result


def cli_version(lines, sample):
    pattern = r"^\s*▐▛███▛█\s+Claude Code v(\d+\.\d+\.\d+)(?:\s|$)"
    banners = [m[1] for row in lines if (m := re.match(pattern, row))]
    sampled = sample.get("version")
    if banners and sampled and banners[-1] != sampled:
        return ""
    return banners[-1] if banners else sampled


def sudo_pty_chain(pid, pane_pid, pane_device, inner_device):
    """Recognize sudo(use_pty) -> sudo monitor -> foreground docker exec."""
    def process_stat(pid):
        name, tail = Path("/proc", pid, "stat").read_text().rsplit(")", 1)
        return name.partition("(")[2], tail.split()

    name, child = process_stat(pid)
    if name != "docker" or int(child[4]) != inner_device or child[2] != child[5]:
        return
    monitor_pid = child[1]
    for parent, device in ((monitor_pid, inner_device), (pane_pid, pane_device)):
        name, fields = process_stat(parent)
        if name != "sudo" or int(fields[4]) != device:
            return
        if not re.search(r"^Uid:\s+\d+\s+0\s", Path("/proc", parent, "status").read_text(), re.M):
            return
        if parent == monitor_pid:
            if fields[1] != pane_pid or fields[3] != monitor_pid or child[3:6] != fields[3:6]:
                return
        elif fields[2] != fields[5]:
            return
    return (pid, child[19], monitor_pid, pane_pid, fields[19])


def nested_sudo_tty_raw(pid, pane_pid, pane_device, inner_device):
    if not pane_pid:
        return False
    chain = sudo_pty_chain(pid, pane_pid, pane_device, inner_device)
    if not chain:
        return False
    inner = "/dev/pts/" + str(os.minor(inner_device))
    info = os.lstat(inner)
    if not stat.S_ISCHR(info.st_mode) or info.st_rdev != inner_device:
        return False
    # The monitor owns the inner tty. Query only its settings, without opening it for input.
    settings = subprocess.check_output(["sudo", "-n", "--", "/usr/bin/stty", "-F", inner, "-a"],
                                       stderr=subprocess.DEVNULL, text=True, timeout=2)
    flags = set(settings.replace(";", " ").split())
    return {"-ixon", "-icanon"} <= flags and sudo_pty_chain(pid, pane_pid, pane_device, inner_device) == chain


def default_send_now(req, pid, version, tty, tty_device, verify_pane, pane_pid=None):
    # 当前值班版本与已核实进程的配置目录须一致。存在自定义文件时一律保留普通 Enter。
    if not isinstance(version, str) or not re.fullmatch(r"2\.\d+\.\d+", version):
        return False
    if tuple(map(int, version.split("."))) < (2, 1, 275):
        return False
    if not re.fullmatch(r"/dev/pts/(?:0|[1-9][0-9]*)", tty) or tty_device <= 0:
        return False
    try:
        deployment = deployment_status()
        if deployment.get("state") != "ready" or deployment.get("claude_version") != version:
            return False
        home, config, _ = launch_paths(arguments(pid), deployment, req["sid"])
        if Path(req["config"]).parent != home or not config.is_dir() or metadata(config/"keybindings.json") is not None:
            return False
        # 使用已核验窗格的伪终端。Ctrl+S 须由编辑器接收，不能被流控或行缓冲截留。
        import termios
        fd = os.open(tty, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if not stat.S_ISCHR(info.st_mode):
                return False
            attrs = termios.tcgetattr(fd)
            if attrs[0] & termios.IXON or attrs[3] & termios.ICANON:
                return False
            return (info.st_rdev == tty_device or nested_sudo_tty_raw(pid, pane_pid, info.st_rdev, tty_device)) and verify_pane()
        except termios.error:
            return False
        finally:
            os.close(fd)
    except (OSError, ValueError, KeyError, TypeError, ImportError, subprocess.SubprocessError):
        return False


def native_queue_snapshot(path, sid, previous=None):
    # 只打开已绑定工作目录的会话账本。首次取尾部，之后只从原偏移读取。
    try:
        if path.resolve(strict=True) != path:
            return
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            st = os.fstat(stream.fileno())
            identity = (st.st_dev, st.st_ino)
            # A single tool call can append more than 256 KiB after the last completed turn.
            # Expand the initial read only when its tail lacks a checkpoint; rechecks stay small.
            limit = 64*1024 if previous else 8*1024*1024
            start = previous[2] if previous else max(0, st.st_size-256*1024)
            if (not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size == 0
                    or not 0 <= st.st_size-start <= limit or previous and previous[:2] != identity):
                return
            stream.seek(start)
            data = stream.read(st.st_size-start+1)
            if not previous and start and b'"turn_duration"' not in data:
                earlier = max(0, st.st_size-limit)
                stream.seek(earlier)
                data = stream.read(start-earlier) + data
                start = earlier
            after = os.fstat(stream.fileno())
            if (len(data) != st.st_size-start or data and not data.endswith(b"\n")
                    or (st.st_size, st.st_mtime_ns, st.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
                return
        if not previous and start:
            data = data.partition(b"\n")[2]
        pending = 0
        boundary = start == 0 or previous is not None
        session_seen = previous is not None
        for line in data.splitlines():
            row = json.loads(line)
            if row.get("sessionId") == sid:
                session_seen = True
                if row.get("type") == "system" and row.get("subtype") == "turn_duration" and pending == 0:
                    boundary = True
            if row.get("type") != "queue-operation":
                continue
            if previous or row.get("sessionId") != sid:
                return
            op = row.get("operation")
            if op == "enqueue":
                pending += 1
            elif op in ("dequeue", "remove") and pending:
                pending -= 1
            else:
                return
        if boundary and session_seen and pending == 0:
            return (*identity, st.st_size)
    except (OSError, ValueError, TypeError, AttributeError):
        return


def native_queue_screen_clear(lines, top, bottom, allow_draft_hint=False):
    # 需要可见的输入框、上方活动区和下方原生底栏，同时排除队列及审批的原生提示。
    if (top < 3 or bottom >= len(lines)-1
            or not any(re.match(r"^\s*[✢✳✶✻✽·*]\s+\S", row) for row in lines[:top])):
        return False
    blocked = (
        r"^\s*(?:Queued\b|Press up to (?:edit|select)\b)|"
        r"\bto edit the selected message\b|taking your message back|do you want to proceed|"
        r"allow this tool|esc to deny|tab to amend|\[[0-9]+ (?:lines?|blocks?) (?:hidden|truncated)"
    )
    if any(re.search(blocked + r"|\bto send now\b", row, re.I) for row in lines[:top]):
        return False
    footer_pattern = blocked if allow_draft_hint else blocked + r"|\bto send now\b"
    return not any(re.search(footer_pattern, row, re.I) for row in lines[bottom+1:])


def ensure_extended_keys():
    # 幂等开启 tmux extended-keys（3.2+）以透传 Ctrl+Enter / Shift+Enter CSI-u 组合键。
    try:
        tmux("set-option", "-s", "extended-keys", "on")
        try:
            feats = tmux("show-option", "-sv", "terminal-features")
        except (OSError, subprocess.SubprocessError):
            feats = ""
        if "xterm*:extkeys" not in feats:
            tmux("set-option", "-as", "terminal-features", "xterm*:extkeys")
        value = tmux("show-option", "-sv", "extended-keys").strip()
        return value in ("on", "always")
    except (OSError, subprocess.SubprocessError):
        return False


def detect_send_now_keys(rows, bottom):
    # 优先适配原生底栏实时标注的插队快捷键；未标注时回落到兼容 tmux 的默认组合键。
    footer = rows[bottom+1:] if 0 <= bottom < len(rows) - 1 else []
    for row in footer:
        match = re.search(
            r"(ctrl\+x\s+ctrl\+s|ctrl\+(?:enter|⏎)|(?:alt|meta|opt|option)\+(?:enter|⏎)|ctrl\+s)\s+to\s+(?:send\s+now|steer)\b",
            row,
            re.I,
        )
        if not match:
            continue
        hint = re.sub(r"\s+", " ", match[1].lower())
        if hint == "ctrl+x ctrl+s":
            return ("C-x", "C-s")
        if hint in ("ctrl+enter", "ctrl+⏎"):
            return ("C-Enter",)
        if hint in ("alt+enter", "meta+enter", "opt+enter", "option+enter", "alt+⏎", "meta+⏎", "opt+⏎", "option+⏎"):
            return ("M-Enter",)
        if hint == "ctrl+s":
            return ("C-s",)
    return ("C-x", "C-s")


def native_draft_matches(lines, cursor, text, expected_title=None):
    x, y = cursor
    if y + 1 >= len(lines) or not re.fullmatch("─{5,}", lines[y + 1].strip()):
        return False
    bottom = lines[y + 1]
    footer_ev = has_native_footer_evidence(lines[y + 2:])
    top = next(
        (i for i in range(y - 1, -1, -1) if is_prompt_top(lines[i], bottom, expected_title, footer_ev)),
        -1,
    )
    if top < 0:
        return False
    return native_queue_screen_clear(lines, top, y+1, allow_draft_hint=True) and draft_echo_matches(lines, cursor, text, top)


def draft_echo_matches(lines, cursor, text, top):
    """Match the pasted text inside verified prompt borders, including wrapped rows."""
    x, y = cursor
    if top+1 == y:
        collapsed = re.fullmatch(r"❯[ \xa0]\[Pasted text #[1-9][0-9]*(?: \+([1-9][0-9]*) lines)?\]", lines[y])
        if collapsed and int(collapsed[1] or 0) == text.count("\n"):
            return x == len(lines[y])
    remaining = text
    for i in range(top+1, y+1):
        prefix = "❯ " if i == top+1 else "  "
        row = lines[i].replace("\xa0", " ")
        if i != y and i != top+1 and not row and remaining.startswith("\n"):
            row = prefix
        if not row.startswith(prefix) or not remaining.startswith(row[2:]) or row == prefix and not remaining.startswith("\n"):
            return False
        remaining = remaining[len(row)-2:]
        if i != y and remaining.lstrip(" ").startswith("\n"):
            remaining = remaining.lstrip(" ")[1:]
    width = sum(0 if unicodedata.combining(ch) else 2 if unicodedata.east_asian_width(ch) in ("W","F") else 1
                for ch in row)
    return not remaining and x == width


def sample_time(sample, sid):
    if "sid" in sample:
        return sample.get("sample_ts") if sample["sid"] == sid else None
    return sample.get("legacy_model_ts")


def native_context(screen, sample, sid, since):
    reading = {"source":"screen", "sampledAt":screen["observedAt"], "percent":screen["percent"]} if screen else None
    ts = sample_time(sample, sid)
    if sample.get("sid") == sid and sample.get("ctx_ts") is not None:
        ts = sample["ctx_ts"]
    ctx = sample.get("ctx")
    percent = ctx.get("used_pct") if isinstance(ctx, dict) else None
    if type(ts) in (int, float) and since <= ts <= time.time() and (not reading or ts*1000 > reading["sampledAt"]):
        return {"source":"status", "sampledAt":ts*1000,
                "percent":percent if type(percent) in (int,float) and 0 <= percent <= 100 else None}
    return reading


def current_model(lines, view, sample, sid, started=0, confirmation=None, prompt_y=None):
    # 型号持续有效，直到当前进程切换型号。用量和额度各自的时效不参与判断。
    name = sample.get("model")
    ts = sample_time(sample, sid)
    valid = (sid and type(ts) in (float, int) and started <= ts <= time.time()
             and isinstance(name, str) and re.fullmatch(r"[\w][\w.:/@+\[\]-]{0,95}", name, re.ASCII))
    if confirmation and (not valid or ts < confirmation["at"]):
        if not view.get("footerModel") or view["footerModel"] == name:
            return confirmation["model"]
    if view.get("footerModel"):
        return view["footerModel"]
    if valid:
        return name
    skip_row = prompt_y if (prompt_y is not None and 0 < prompt_y < len(lines) - 1) else None
    if (view.get("model") and cli_version(lines, {}) and view.get("phase") == "idle"
            and not any(row.startswith("❯") and row[1:].strip()
                        for idx, row in enumerate(lines) if idx != skip_row)):
        return view["model"]


def model_type(label, description):
    # 只接受原生行明确标出的型号。计费、上下文、推荐语和其他型号的比较均不作为型号。
    head = re.split(r"\s+·\s+", description, maxsplit=1)[0].strip()
    default = re.fullmatch(r"Use the default model \(currently ([^()]+)\)", head)
    if default:
        head = default[1]
    for name in (head, label):
        if re.fullmatch(r"(?:Claude )?[A-Z][A-Za-z]{1,23} \d+(?:\.\d+){0,2}", name):
            return name
        if (len(name) <= 96 and re.fullmatch(r"(?:[a-z0-9-]+[./])*claude-[a-z0-9.-]+(?::\d+)?", name)
                and re.search(r"\d", name)):
            return name
        explicit = re.fullmatch(r"(?:Model ID|ID):\s*([A-Za-z0-9][A-Za-z0-9._:/-]{0,95})", name)
        if explicit:
            return explicit[1]


def model_notice(lines, y):
    for row in lines[y+2:]:
        match = re.search(r"(?:^|\s{2,})Model set to (.{1,96}?) for this session only\s*$", row)
        if match:
            return match[1]


def model_name(text):
    return re.sub(r"[. -]+", " ", re.sub(r"^claude[ -]", "", text.casefold()))


def receipt_model(receipt, label, offered):
    alias = model_name(label.removesuffix(" (recommended)"))
    exact = model_name(offered) if offered else alias
    parts = re.fullmatch(r"([^()]+?)(?: \(([^()]+)\))?", receipt)
    if not parts:
        return
    names = [model_name(part) for part in parts.groups() if part]
    if parts[2] and names[0] == alias and re.fullmatch(r"[\w][\w.:/@+\[\]-]{0,95}", parts[2], re.ASCII):
        if not offered or names[1] == exact:
            return parts[2]
    if all(name in (alias, exact) for name in names):
        return offered or parts[1]


def _match_menu_footer(tail):
    if tail.endswith(MENU_END):
        return "commit", "s"
    if tail.endswith(MENU_END_SESSION_ONLY):
        return "commit", "Enter"
    if tail.endswith(MENU_END_EXPAND):
        return "expand", None
    if tail.endswith(MENU_END_COLLAPSE):
        return "collapse", None
    if tail == "Esc to cancel":
        return "disabled", None
    return None, None


def _is_menu_divider(line):
    s = line.strip()
    if "▲" in s:
        return False
    # 兼容纯横线/上横线及带嵌入式提示或会话标题的边框（如 ▔▔...▔ ctrl+y to paste deleted text ▔、──...─ test ─），同一行须使用一种字形。
    return bool(re.fullmatch(r"(?:─{5,}(?: [^\r\n]+ ─+)?|▔{5,}(?: [^\r\n]+ ▔+)?)", s))


def menu_body_with_commit(lines):
    if not lines:
        return None, None, None
    tail = lines[-1].replace("\xa0", " ").strip()
    footer_kind, commit_key = _match_menu_footer(tail)
    footer_lines = 1
    if footer_kind is None and len(lines) >= 2:
        prev = lines[-2].replace("\xa0", " ").strip()
        if prev and ("·" in prev or prev.startswith(("←/→", "Enter to ", "s to ", "Esc to "))):
            joined = re.sub(r"\s+", " ", prev + " " + tail).strip()
            footer_kind, commit_key = _match_menu_footer(joined)
            if footer_kind is not None:
                footer_lines = 2
    if footer_kind is None:
        return None, None, None
    start = next((i for i in range(len(lines) - footer_lines - 1, -1, -1)
                  if _is_menu_divider(lines[i])), -1)
    return lines[start+1:], footer_kind, commit_key


def menu_body(lines):
    return menu_body_with_commit(lines)[0]


def menu_window(lines, kind):
    body, footer_kind, commit_key = menu_body_with_commit(lines)
    if not body:
        return
    heading = next((line.strip() for line in body if line.strip()), "")
    if heading != MENU_HEADINGS.get(kind):
        return
    if kind == "model":
        entries = []
        more_above, more_below = 0, 0
        parsed_above, parsed_below = 0, 0
        has_above, has_below = False, False
        for row in body:
            normalized = row.replace("\xa0", " ")
            more_match = MORE_MODELS_ROW.match(normalized)
            if more_match:
                gutter, m1, num_txt, m2, state_word, m3 = more_match.groups()
                markers = [m for m in (m1, m2, m3) if m]
                if len(markers) > 1:
                    return
                marker = markers[0] if markers else None
                if state_word == "expanded" or (marker in ("▾", "▼", "▽")):
                    row_kind = "more_expanded"
                elif state_word == "collapsed" or (marker in ("▸", "▶", "►", "▹")):
                    row_kind = "more_collapsed"
                else:
                    return
                num = int(num_txt) if num_txt else None
                if num is not None and not 1 <= num <= 24:
                    return
                if gutter == "↑":
                    has_above = True
                elif gutter == "↓":
                    has_below = True
                entries.append({
                    "kind": row_kind,
                    "num": num,
                    "focused": gutter == "❯",
                    "checked": False,
                })
                continue
            match = re.match(r"^\s*(?:([❯↑↓▲▼▴▾])\s+)?(\d+)\.\s+(.+?)\s*$", normalized)
            if match:
                gutter = match[1]
                num = int(match[2])
                if num < 1 or num > 24:
                    return
                columns = re.split(r"\s{2,}", match[3], maxsplit=1)
                label = columns[0]
                if gutter in ("↑", "▲", "▴"):
                    has_above = True
                elif gutter in ("↓", "▼", "▾"):
                    has_below = True
                checked_row = False
                if label.endswith("✔"):
                    checked_row = True
                    label = label[:-1].rstrip()
                if not label or len(label) > 80 or not label.isprintable() or "✔" in label:
                    return
                entries.append({
                    "kind": "model",
                    "num": num,
                    "label": label,
                    "modelType": model_type(label, columns[1] if len(columns) == 2 else ""),
                    "focused": gutter == "❯",
                    "checked": checked_row,
                })
                continue
            above_hint = re.match(r"^\s*[↑▲▴]\s*(\d+)\s+(?:more|above)(?:\b|\s)", normalized, re.I)
            if above_hint and not entries:
                parsed_above = max(parsed_above, int(above_hint[1]))
                more_above = max(more_above, parsed_above)
                has_above = True
                continue
            below_hint = (re.match(r"^\s*[↓▼▾]\s*(\d+)\s+(?:more|below)(?:\b|\s)", normalized, re.I)
                          or re.match(r"^\s*(?:…|\.{3})\s*\+\s*(\d+)\s+models?\b", normalized, re.I))
            if below_hint and entries:
                parsed_below = max(parsed_below, int(below_hint[1]))
                more_below = max(more_below, parsed_below)
                has_below = True
        if not entries or len(entries) > 24:
            return
        # 核验编号单调一致：普通相邻模型编号差 1；跨过 More models 折叠行时编号差允许为 1 或 2（兼容是否对折叠行编号）。
        prev_model = None
        for idx, entry in enumerate(entries):
            if entry["kind"] != "model":
                continue
            if prev_model is not None:
                p_idx, p_num = prev_model
                gap = idx - p_idx
                has_toggle_between = any(e["kind"] != "model" for e in entries[p_idx + 1:idx])
                diff = entry["num"] - p_num
                allowed_diffs = (gap, gap - 1) if has_toggle_between else (gap,)
                if diff not in allowed_diffs:
                    return
            prev_model = (idx, entry["num"])
        focused_positions = [i for i, e in enumerate(entries) if e["focused"]]
        checked_positions = [i for i, e in enumerate(entries) if e["checked"]]
        if len(focused_positions) != 1 or len(checked_positions) > 1:
            return
        # 计算首行在 Select 选项数组中的 0-based 导航下标：优先采用 ↑ N more 提供的精确 visibleFromIndex。
        if parsed_above > 0:
            nav_start = parsed_above
        else:
            first_numbered = next(((i, e["num"]) for i, e in enumerate(entries) if e["num"] is not None), None)
            if first_numbered is None:
                return
            nav_start = first_numbered[1] - 1 - first_numbered[0]
            if nav_start < 0:
                return
        for pos, entry in enumerate(entries):
            entry["nav"] = nav_start + pos
        focused_entry = entries[focused_positions[0]]
        selected = focused_entry["nav"]
        selected_kind = focused_entry["kind"]
        # 严格校验页脚与当前焦点行的契约：仅允许在 More models 行接受 expand/collapse 页脚。
        if footer_kind == "expand" and selected_kind != "more_collapsed":
            return
        if footer_kind == "collapse" and selected_kind != "more_expanded":
            return
        if footer_kind == "commit" and selected_kind != "model":
            return
        checked = entries[checked_positions[0]]["nav"] if checked_positions else None
        model_entries = [e for e in entries if e["kind"] == "model"]
        choices = [e["label"] for e in model_entries]
        model_types = [e["modelType"] for e in model_entries]
        if len(set(choices)) != len(choices):
            return
        has_more_toggle = any(e["kind"] in ("more_collapsed", "more_expanded") for e in entries)
        collapsed_more = next((e["nav"] for e in entries if e["kind"] == "more_collapsed"), None)
        if not choices and not has_more_toggle:
            return
        window_start = nav_start
        more_above = max(more_above, window_start, 1 if has_above else 0)
        more_below = max(more_below, 1 if has_below else 0)
        at_tail = selected == window_start + len(entries) - 1
        exact_total = (parsed_below > 0) or (not has_below and not at_tail)
        total_count = window_start + len(entries) + more_below
        if total_count > 24:
            return
    elif kind == "effort":
        if footer_kind != "commit":
            return
        pair = next(((row, after) for row, after in zip(body, body[1:]) if "▲" in row), None)
        if not pair or sum(row.count("▲") for row in body) != 1:
            return
        ticks = re.sub(r"\s+Tab to toggle\s*$", "", pair[1].replace("\xa0", " "))
        positions = list(re.finditer(r"\b(low|medium|high|xhigh|max)\b", ticks))
        choices = [m[0] for m in positions]
        if not choices or ticks.split() != choices or choices != [e for e in EFFORTS if e in choices]:
            return
        pointer = pair[0].index("▲")
        selected = next((i for i,m in enumerate(positions) if m.start() <= pointer < m.end()), None)
        checked = selected
        selected_kind = "effort"
        has_more_toggle, collapsed_more, entries = False, None, []
        window_start, more_above, more_below, total_count, exact_total = 0, 0, 0, len(choices), True
    else:
        return
    if selected is None or (kind == "effort" and (not choices or len(set(choices)) != len(choices))):
        return
    return {
        "choices": choices,
        "selected": selected,
        "checked": checked,
        **({"modelTypes": model_types} if kind == "model" else {}),
        "revision": hashlib.sha256("\n".join(body).encode()).hexdigest(),
        "windowStart": window_start,
        "moreAbove": more_above,
        "moreBelow": more_below,
        "totalCount": total_count,
        "exactTotal": exact_total,
        "commitKey": commit_key,
        "footerKind": footer_kind,
        "selectedKind": selected_kind,
        **({"hasMoreToggle": True} if has_more_toggle else {}),
        **({"collapsedMoreNav": collapsed_more} if collapsed_more is not None else {}),
        **({"entries": entries} if kind == "model" else {}),
    }


def public_menu(menu):
    return {k: v for k, v in menu.items() if k in ("choices", "selected", "checked", "modelTypes", "revision")}


def menu_data(lines, kind):
    window = menu_window(lines, kind)
    if not window:
        return
    result = public_menu(window)
    is_special_model = kind == "model" and (
        window["windowStart"] > 0 or window["moreAbove"] > 0 or window["moreBelow"] > 0
        or window.get("hasMoreToggle") or window.get("footerKind") != "commit"
    )
    if is_special_model:
        result["windowStart"] = window["windowStart"]
        result["moreAbove"] = window["moreAbove"]
        result["moreBelow"] = window["moreBelow"]
        result["totalCount"] = window["totalCount"]
        if not window.get("exactTotal", True):
            result["exactTotal"] = False
        if window.get("hasMoreToggle"):
            result["hasMoreToggle"] = True
        if window.get("collapsedMoreNav") is not None:
            result["collapsedMoreNav"] = window["collapsedMoreNav"]
        result["entries"] = window["entries"]
        result["footerKind"] = window["footerKind"]
        result["selectedKind"] = window["selectedKind"]
    if window.get("commitKey") != "s":
        result["commitKey"] = window.get("commitKey")
    return result


class Control:
    def __init__(self, req, cache=None):
        self.req = req
        self.cache = cache
        self.target = "=" + req["session"] + ":"
        self.self_tty = ""
        self.peers = []
        self.peer_idle_sec = None
        self.peers_quiet = False
        self._peer_activity_baseline = None
        self._allow_shared_control = False
        self.pane, self.clients = self._probe_clients()
        self.instance = None

    def _probe_clients(self):
        if client_proof is _REAL_CLIENT_PROOF:
            pane, total, info = _client_proof_detail(self.req, self.target)
            self.self_tty = info["self_tty"]
            self.peers = info["peers"]
            self.peer_idle_sec = info["peer_idle_sec"]
            self.peers_quiet = info["peers_quiet"]
            return pane, total
        pane, total = client_proof(self.req, self.target)
        self.self_tty = ""
        self.peers = []
        self.peer_idle_sec = None
        self.peers_quiet = total == 1
        return pane, total

    def can_control(self, *, allow_shared=True):
        if self.clients == 1:
            return True
        if not allow_shared:
            return False
        return bool(getattr(self, "peers_quiet", False))

    def _capture_peer_baseline(self):
        if self.clients <= 1:
            self._peer_activity_baseline = None
            return
        peers = getattr(self, "peers", None)
        if not peers or not getattr(self, "peers_quiet", False):
            raise NativeOnly("其他客户端正在活跃输入，请稍候或先断开其他连接")
        self._peer_activity_baseline = {p["pid"]: p["activity"] for p in peers if p.get("pid")}

    def _verify_peers_still_quiet(self):
        if self.clients <= 1 or client_proof is not _REAL_CLIENT_PROOF:
            return
        prev_clients = self.clients
        prev_pane = self.pane
        pane, total = self._probe_clients()
        if pane != prev_pane or total != prev_clients or not self.peers_quiet:
            raise Unsent("检测到其他客户端正在操作，已中止本次按键")
        baseline = getattr(self, "_peer_activity_baseline", None)
        if baseline is not None:
            for p in self.peers:
                old_act = baseline.get(p.get("pid"))
                if old_act is None or p.get("activity") != old_act:
                    raise Unsent("检测到其他客户端刚刚有输入活动，已中止本次按键")

    def screen(self, writing=False):
        req = self.req
        captured = req["op"] in ("read", "send-now")
        fmt = "#{pid}:#{session_id}:#{session_created}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_in_mode}|#{window_panes}|#{session_windows}|#{cursor_x}|#{cursor_y}"
        if captured:
            fmt += "|#{pane_tty}"
        snapshot = tmux("display", "-p", "-t", self.target, fmt)
        identity, pane, pid, dead, mode, panes, windows, x, y, *tty = snapshot.split("|")
        if (identity, pane, dead, mode, panes, windows) != (req["identity"], self.pane, "0", "0", "1", "1"):
            raise NativeOnly("请在终端模式中核对当前窗格")
        process = claude_process(pid, req["sid"])
        if self.instance and process != self.instance:
            raise NativeOnly("远端会话进程已更换")
        process_stat = Path("/proc", process, "stat").read_text().rsplit(")", 1)[1].split()
        ticks = int(process_stat[19])
        generation = process + ":" + str(ticks)
        if self.instance and self.generation != generation:
            raise NativeOnly("远端会话进程已更换")
        if not self.instance:
            self.generation = generation
            self.started = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME) + ticks / os.sysconf("SC_CLK_TCK")
            self.session_name = launch_session_name(process)
        self.instance = process
        if writing:
            allow_shared = getattr(self, "_allow_shared_control", False) and req.get("op") in ("open", "apply", "select", "cancel", "set-mode")
            if allow_shared and self.clients > 1:
                self._verify_peers_still_quiet()
                pane = self.pane
            else:
                pane, count = self._probe_clients()
                if pane != self.pane or count != 1:
                    raise NativeOnly("其他客户端也在使用此会话，请在终端模式中操作")
            flags = tmux("display", "-p", "-t", pane, "#{session_grouped}:#{window_linked}:#{pane_synchronized}")
            stat = Path("/proc", pid, "stat").read_text().rsplit(")", 1)[1].split()
            if flags != "0:0:0" or stat[2] != stat[5] or stat[4] == "0":
                raise NativeOnly("终端正在共享或前台进程已变化")
        self.cursor = (int(x), int(y))
        # 全读写路径均采集 ANSI 样式（-e），避免新会话淡色占位建议（❯ Try "..."）在 open/select/set-mode 时被误判为草稿。
        capture = tmux("capture-pane", "-e", "-p", "-t", pane)
        styled = capture.split("\n")
        self.last_styled = styled
        if captured:
            lines = SGR.sub("", capture).rstrip().split("\n")
            def same_pane():
                return tmux("display", "-p", "-t", self.target, fmt) == snapshot

            if not same_pane():
                raise NativeOnly("读取期间窗格或光标已变化，请重试")
            proof_pane, self.clients = self._probe_clients()
            if proof_pane != pane:
                raise NativeOnly("读取期间连接窗格已变化，请重试")
            process_stat = Path("/proc", process, "stat").read_text().rsplit(")", 1)[1].split()
            if int(process_stat[19]) != ticks:
                raise NativeOnly("读取期间远端会话进程已更换")
            self.tty_proof = (tty[0], int(process_stat[4]), same_pane, pid)
            self.screen_binding = (identity, pid, tty[0])
        else:
            stripped = SGR.sub("", capture).rstrip()
            lines = stripped.splitlines() if stripped else []
        view = analyze_screen(lines, int(x), int(y), styled, expected_title=getattr(self, "session_name", None))
        if captured:
            self.foreground_input = process_stat[4] != "0" and process_stat[2] == process_stat[5]
        if captured and not self.foreground_input:
            view.pop("nativeInput", None)
            if view["phase"] == "idle":
                view["phase"] = "unknown"
        if view["phase"] in ("idle","draft"):
            self.anonymous = any(re.search(r"(?:^|\s{2,})Not logged in · run /login\s*$", row)
                                 for row in lines[int(y)+2:])
        return lines, view

    def keys(self, *keys):
        self.guarded_command("send-keys -t " + self.pane + " " + " ".join(keys))

    def guarded_command(self, command):
        # 在 tmux 执行按键的同一条命令里再核对连接数、窗格和光标；多端静默受控时再复核对端零新输入。
        allow_shared = getattr(self, "_allow_shared_control", False) and self.req.get("op") in ("open", "apply", "select", "cancel", "set-mode")
        if allow_shared and self.clients > 1:
            self._verify_peers_still_quiet()
        x, y = self.cursor
        expected_clients = self.clients if allow_shared else 1
        expected = f"{expected_clients}:0:0:0:0:0:{x}:{y}"
        actual = "#{session_attached}:#{pane_dead}:#{pane_in_mode}:#{window_linked}:#{session_grouped}:#{pane_synchronized}:#{cursor_x}:#{cursor_y}"
        if self.req["op"] == "send-now":
            actual += ":#{bracket_paste_flag}:#{pid}:#{session_id}:#{session_created}:#{pane_pid}:#{pane_tty}"
            expected += ":1:" + ":".join(self.screen_binding)
        result = tmux("if-shell", "-F", "-t", self.pane, "#{==:" + actual + "," + expected + "}",
                      command, "display-message -p changed")
        if result == "changed":
            raise Unsent("远端连接或光标已变化，请在终端模式中核对")

    def btw_input(self, *, before_prefix=False):
        lines, view = self.screen(True)
        x, y = self.cursor
        _, hook = read_samples(self.req)
        if view["phase"] in ("approval", "menu") or hook.get("kind") == "approval":
            raise NativeOnly("原生终端正在审批，请在终端模式中核对")
        if hook.get("mode"):
            if getattr(self, "hook_mode", hook["mode"]) != hook["mode"]:
                raise NativeOnly("远端权限模式已变化，请在终端模式中核对")
            self.hook_mode = hook["mode"]
        bottom = next((i for i in range(y + 1, len(lines)) if re.fullmatch("─{5,}", lines[i].strip())), -1)
        top = max(
            (i for i in range(y - 1, -1, -1)
             if bottom >= 0 and is_prompt_top(
                 lines[i], lines[bottom], getattr(self, "session_name", None),
                 has_native_footer_evidence(lines[bottom + 1:]),
             )),
            default=-1,
        )
        if (top < 0 or bottom < 0 or y != bottom-1 or not lines[top+1].startswith("❯")
                or any(not row.startswith("  ") for row in lines[top+2:bottom])):
            raise NativeOnly("无法核实原生输入框，请在终端模式中使用 /btw")
        footer = lines[bottom+1:]
        if re.search(r"esc to deny|tab to amend|allow this tool|do you want to proceed", "\n".join(footer), re.I):
            raise NativeOnly("原生终端正在审批，请在终端模式中核对")
        row = lines[top+1]
        if (row.rstrip() == "❯" or view.get("nativeInput") == "idle") and top+2 == bottom and x == 2:
            draft = ""
        elif row.startswith(("❯ ", "❯\xa0")):
            draft = row[2:] + "".join(line[2:] for line in lines[top+2:bottom])
            width = sum(0 if unicodedata.category(ch) in ("Mn","Me") else
                        2 if unicodedata.east_asian_width(ch) in ("W","F") else 1 for ch in lines[y])
            if x != width:
                raise NativeOnly("输入光标不在已核实的末尾，旁问未提交")
        else:
            raise NativeOnly("无法核实输入光标，请在终端模式中使用 /btw")
        if not draft and (x != 2 or top+2 != bottom or view["phase"] not in ("idle","busy")):
            raise NativeOnly("未核实空白输入框及光标，请在终端模式中使用 /btw")
        busy = any(re.search(r"(?:^\s*|\s{2,}|·\s*)esc to interrupt(?:\s*$|\s*·)", line, re.I)
                   for line in footer)
        if (hook.get("kind") in ACTIVE or view["phase"] == "busy") and not (busy or getattr(self,"btw_busy",False) and draft):
            raise NativeOnly("未核实运行中的可编辑输入框，请在终端模式中使用 /btw")
        if not draft:
            self.btw_busy = busy
        if before_prefix:
            self.btw_upper_clear = not any(BTW_HINT.fullmatch(r) for r in lines[:top])
        self.btw_upper_row = lines[top-1] if top else ""
        return draft, footer

    def deployment_version(self):
        try:
            deployment = deployment_status()
            if deployment.get("state") != "ready":
                return None
            version = deployment.get("claude_version")
            if isinstance(version, str) and re.fullmatch(r"2\.\d+\.\d+", version):
                return version
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def send_now_allowed(self, version):
        if not (self.clients == 1 and self.foreground_input):
            return False
        # 启动横幅滚出屏幕且旧版中继未上报版本时，从已就绪的受管部署清单回落版本，
        # 仍由 default_send_now 核对进程所属容器、keybindings.json 与 raw TTY。
        # 若横幅与中继版本冲突（version == ""），保持拒绝，不回落。
        if version is None:
            version = self.deployment_version()
        return default_send_now(self.req, self.instance, version, *self.tty_proof)

    def send_now_log(self):
        # 工作目录与会话 UUID 来自已核验的启动参数，直接定位日志，不遍历其他项目或会话。
        _, config, project = launch_paths(arguments(self.instance), deployment_status(), self.req["sid"])
        for target, source in MOUNTS.items():
            if project.is_relative_to(source):
                directory = str(PurePosixPath(target, *project.relative_to(source).parts))
                name = re.sub(r"[^a-zA-Z0-9]", "-", directory)
                if len(name) > 200:
                    break
                return config/"projects"/name/(self.req["sid"] + ".jsonl")
        raise NativeOnly("未核实当前会话的原生队列账本")

    def send_now(self):
        text = send_now_text(self.req.get("text"))
        lines, view = self.screen(True)
        sample, hook = read_samples(self.req)
        version = cli_version(lines, sample)
        expected_title = getattr(self, "session_name", None)
        located = _locate_prompt_box(lines, self.cursor[1], expected_title)
        top_y, bottom_y = (located[1], located[2]) if located else (self.cursor[1] - 1, self.cursor[1] + 1)
        if (view.get("nativeInput") != "busy" or hook.get("kind") == "approval"
                or self.req.get("generation") != self.generation or not self.send_now_allowed(version)
                or not native_queue_screen_clear(lines, top_y, bottom_y)):
            raise NativeOnly("无法核实独占、空队列及可编辑的原生输入框")
        log = self.send_now_log()
        ledger = native_queue_snapshot(log, self.req["sid"])
        if not ledger:
            raise NativeOnly("无法核实原生队列为空")
        buf = "ttmux-send-now-" + secrets.token_hex(16)
        payload = text.encode("utf-8")
        may_have_pasted = False
        try:
            subprocess.run(["tmux","load-buffer","-b",buf,"-"], input=payload,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=2)
            if subprocess.check_output(["tmux","save-buffer","-b",buf,"-"], stderr=subprocess.DEVNULL, timeout=2) != payload:
                raise NativeOnly("本次原生粘贴缓冲区与待发正文不一致")
            before, current = self.screen(True)
            _, hook = read_samples(self.req)
            located_before = _locate_prompt_box(before, self.cursor[1], expected_title)
            b_top, b_bottom = (located_before[1], located_before[2]) if located_before else (self.cursor[1] - 1, self.cursor[1] + 1)
            if (current.get("nativeInput") != "busy" or hook.get("kind") == "approval"
                    or not native_queue_screen_clear(before, b_top, b_bottom) or not self.send_now_allowed(version)
                    or not (ledger := native_queue_snapshot(log, self.req["sid"], ledger))):
                raise NativeOnly("发送前原生输入或队列已变化")
            may_have_pasted = True
            try:
                self.guarded_command("paste-buffer -p -d -b " + buf + " -t " + self.pane)
            except Unsent:
                may_have_pasted = False
                raise
            for _ in range(12):
                time.sleep(.06)
                rows, state = self.screen(True)
                if state["phase"] != "busy":
                    break
                if not native_draft_matches(rows, self.cursor, text, expected_title):
                    continue
                _, hook = read_samples(self.req)
                if (hook.get("kind") == "approval" or not self.send_now_allowed(version)
                        or not native_queue_snapshot(log, self.req["sid"], ledger)):
                    break
                # 同一个 tmux 命令发送完整组合键，避免只留下半个组合键。
                self.keys(*detect_send_now_keys(rows, self.cursor[1] + 1))
                return {"submission":"written"}
            return {"submission":"uncertain"}
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            if may_have_pasted:
                return {"submission":"uncertain"}
            raise
        finally:
            try:
                tmux("delete-buffer","-b",buf)
            except (OSError, subprocess.SubprocessError):
                pass

    def btw_ready(self):
        draft, footer = self.btw_input()
        if draft not in ("", "/btw"):
            raise NativeOnly("原生草稿已变化，旁问未提交")
        selected = r"\s*❯\s+/btw(?:\s|$)"
        hints = [row for row in footer if re.match(selected, row)]
        # 靠近屏幕底部时，CLI 将补全紧贴输入框上边框绘制。排除输入前已有的历史行。
        if re.match(selected, self.btw_upper_row):
            if not getattr(self, "btw_upper_clear", False):
                return False
            hints.append(self.btw_upper_row)
        return draft == "/btw" and self.cursor[0] == 6 and len(hints) == 1 and bool(BTW_HINT.fullmatch(hints[0]))

    def btw(self):
        query = btw_query(self.req.get("query"))
        draft, _ = self.btw_input()
        if self.clients != 1 or draft:
            raise NativeOnly("需要独占终端及空白输入框，已保留原生草稿")
        try:
            btw_container(self.req, self.instance)
        except (KeyError, OSError, TypeError, ValueError):
            raise NativeOnly("未核实受管容器及本次会话，请在终端模式中使用 /btw") from None
        if self.btw_input(before_prefix=True)[0]:
            raise NativeOnly("原生草稿已变化，旁问未提交")
        self.keys("-l", "/btw")
        # 输入回显与补全可分次重绘。首次仍快速检查，随后降低采样频率等候原生选中行。
        deadline = time.monotonic() + 4.0
        delay = .08
        while (remaining := deadline - time.monotonic()) > 0:
            time.sleep(min(delay, remaining))
            if self.btw_ready():
                break
            delay = .2
        else:
            raise NativeOnly("未识别 CLI 原生 /btw 补全，旁问未提交")
        # 查询仅写入本次调用的命名缓冲区。tmux 条件表达式和命令仅含内部标识。
        buf = "ttmux-btw-" + secrets.token_hex(16)
        try:
            subprocess.run(["tmux", "load-buffer", "-b", buf, "-"], input=(" " + query).encode("utf-8"),
                           check=True, timeout=2, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if not self.btw_ready():
                raise NativeOnly("原生补全或输入已变化，旁问未提交")
            self.guarded_command("paste-buffer -p -d -b " + buf + " -t " + self.pane)
        finally:
            subprocess.run(["tmux", "delete-buffer", "-b", buf], timeout=2,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        expected = "/btw " + query
        for _ in range(24):
            time.sleep(.08)
            if self.btw_input()[0] == expected:
                break
        else:
            raise NativeOnly("无法完整核实原生草稿，旁问未提交，请在终端模式中检查")
        try:
            self.keys("Enter")
            for _ in range(20):
                time.sleep(.08)
                rows, _ = self.screen(True)
                if btw_overlay(rows, expected):
                    return {"receipt": "btw"}
        except Unsent:
            raise NativeOnly("连接或光标已变化，提交键未发送") from None
        except (OSError, ValueError, subprocess.SubprocessError):
            raise NativeOnly("旁问提交状态待核实，请在终端模式中查看，请勿重发") from None
        raise NativeOnly("已发送一次提交键，未核实旁问窗口，请在终端模式中查看，请勿重发")

    def read_menu(self, *, opening=False, command=None):
        lines, view = self.screen(True)
        if opening:
            x, y = self.cursor
            if view["phase"] == "approval":
                raise NativeOnly("等待期间原生输入或状态已变化，请在终端模式中核对")
            if view["phase"] == "busy":
                busy_frames = getattr(self, "_opening_busy_frames", 0) + 1
                self._opening_busy_frames = busy_frames
                if command is None or busy_frames >= 4:
                    raise NativeOnly("等待期间原生输入或状态已变化，请在终端模式中核对")
                return None
            self._opening_busy_frames = 0
            if view["phase"] == "draft":
                # 回车触发 /effort 或 /model 后，Ink 清空输入框或重绘期间光标可能短暂离开末列，
                # 只要输入框仍为空或仍是本次命令前缀，就继续等候菜单完整渲染，避免误判并滞留在原生菜单。
                typed = lines[y].replace("\xa0", " ").rstrip() if 0 <= y < len(lines) else ""
                expected = ("❯ " + command) if command is not None else None
                transient = (
                    typed == "❯"
                    or (expected is not None and (typed == expected or expected.startswith(typed)))
                )
                if not transient:
                    raise NativeOnly("等待期间原生输入或状态已变化，请在终端模式中核对")
                return None
            if view["phase"] == "menu":
                body = menu_body(lines) or ()
                heading = next((row.strip() for row in body if row.strip()), "")
                if (heading and heading != MENU_HEADINGS[self.req["field"]]
                        or lines and lines[-1].rstrip().endswith("Esc to close")):
                    raise NativeOnly("已进入其他原生菜单，请在终端模式中核对")
        if view["phase"] != "menu":
            return None
        menu = menu_data(lines, self.req["field"])
        if menu:
            menu["revision"] = hashlib.sha256((self.generation + self.pane + menu["revision"]).encode()).hexdigest()
        return menu

    def step_menu_once(self, current, delta, field):
        key = ("Down" if delta > 0 else "Up") if field == "model" else ("Right" if delta > 0 else "Left")
        self.menu_key(current, key)
        expected = current["selected"] + (1 if delta > 0 else -1)
        nxt = current
        for step in range(10):
            time.sleep((0.03, 0.05, 0.07)[step] if step < 3 else .08)
            nxt = self.read_menu()
            if nxt != current:
                break
        return nxt, expected

    def collect_full_model_menu(self, initial, *, restore_cursor=True):
        # 当 Select model 分页（↓ N more / … +N models / 行首 ↓）或含折叠项（▸ More models）时，
        # 自动翻页并在核实焦点为 ▸ More models + Enter to expand 后展开，采集完整模型清单与真实导航下标。
        is_paged = (initial.get("windowStart", 0) > 0 or initial.get("moreAbove", 0) > 0
                    or initial.get("moreBelow", 0) > 0)
        needs_scan = is_paged or bool(initial.get("hasMoreToggle"))
        if not needs_scan:
            nav_indices = list(range(len(initial["choices"])))
            return public_menu(initial), initial, nav_indices, len(initial["choices"])
        by_nav = {}
        checked_nav = None
        exact_total = None
        min_total = 0
        start_selected = initial["selected"]
        expanded_more = False

        def win_entries(win):
            if "entries" in win:
                return win["entries"]
            ws = win.get("windowStart", 0)
            mtypes = win.get("modelTypes") or [None] * len(win["choices"])
            return [{
                "nav": ws + offset,
                "kind": "model",
                "label": label,
                "modelType": mtypes[offset] if offset < len(mtypes) else None,
                "checked": win.get("checked") == ws + offset,
            } for offset, label in enumerate(win["choices"])]

        def record(win):
            nonlocal checked_nav, exact_total, min_total
            entries = win_entries(win)
            ws = win.get("windowStart", 0)
            win_total = win.get("totalCount", ws + len(entries) + win.get("moreBelow", 0))
            if win.get("exactTotal", True) and win_total >= min_total:
                if exact_total is not None and exact_total != win_total:
                    raise NativeOnly("远端菜单已变化，请在终端模式中核对")
                exact_total = win_total
            elif win.get("exactTotal", True) and exact_total is not None and exact_total != win_total:
                raise NativeOnly("远端菜单已变化，请在终端模式中核对")
            min_total = max(min_total, win_total)
            for item in entries:
                nav = item["nav"]
                if item["kind"] == "model":
                    rec = ("model", item["label"], item.get("modelType"))
                else:
                    rec = ("toggle", item["kind"], None)
                prev = by_nav.get(nav)
                if prev is not None and prev != rec:
                    # 折叠行在按 Enter 展开后会从 more_collapsed 变为 more_expanded，其余变更均视为菜单漂移。
                    if not (prev[0] == "toggle" and rec[0] == "toggle"):
                        raise NativeOnly("远端菜单已变化，请在终端模式中核对")
                by_nav[nav] = rec
                if item.get("checked"):
                    if checked_nav is not None and checked_nav != nav:
                        raise NativeOnly("远端菜单已变化，请在终端模式中核对")
                    checked_nav = nav

        def maybe_expand(cur):
            nonlocal expanded_more, exact_total, min_total
            if expanded_more:
                return cur, False
            if cur.get("selectedKind") != "more_collapsed" or cur.get("footerKind") != "expand":
                return cur, False
            self.check_hook()
            # 仅在已核验焦点位于 ▸ More models 且页脚为 Enter to expand 时发送 Enter，绝不触发模型全局保存。
            self.menu_key(cur, "Enter")
            nxt = cur
            for poll in range(14):
                time.sleep((0.03, 0.05, 0.07)[poll] if poll < 3 else .08)
                nxt = self.read_menu()
                if nxt and nxt != cur and nxt.get("collapsedMoreNav") is None:
                    break
            if not nxt or nxt == cur or nxt.get("collapsedMoreNav") is not None:
                raise NativeOnly("未能展开更多模型列表，请在终端模式中核对")
            expanded_more = True
            exact_total = None
            min_total = 0
            # 展开后位于折叠行之后的旧项（若有）重新采集，保留折叠行及之前已核实的条目。
            toggle_nav = cur["selected"]
            for k in [key for key in list(by_nav) if key > toggle_nav]:
                by_nav.pop(k, None)
            record(nxt)
            return nxt, True

        current = initial
        record(current)
        steps = 0
        # 若初始窗口在中部，先上移至顶部以采集上方隐藏项。
        while (current.get("windowStart", 0) > 0 or current.get("moreAbove", 0) > 0) and steps < 24:
            self.check_hook()
            nxt, expected = self.step_menu_once(current, -1, "model")
            if not nxt or nxt["selected"] != expected:
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            current = nxt
            record(current)
            steps += 1
        # 若当前直接停在折叠行（极端小屏），先尝试展开。
        current, _ = maybe_expand(current)
        # 向下遍历全部项；一旦遇到 ▸ More models 折叠行则自动展开并继续采集新增模型。
        glyph_only = exact_total is None
        while steps < 56:
            collapsed_nav = current.get("collapsedMoreNav") if not expanded_more else None
            if collapsed_nav is not None and current["selected"] == collapsed_nav:
                current, expanded = maybe_expand(current)
                if expanded:
                    glyph_only = exact_total is None
                    continue
            entries = win_entries(current)
            need_more = (
                collapsed_nav is not None
                or current.get("moreBelow", 0) > 0
                or len(by_nav) < min_total
            )
            at_visible_tail = current["selected"] == current.get("windowStart", 0) + len(entries) - 1
            if not need_more and not (glyph_only and at_visible_tail):
                break
            delta = -1 if (collapsed_nav is not None and collapsed_nav < current["selected"]) else 1
            self.check_hook()
            nxt, expected = self.step_menu_once(current, delta, "model")
            if not nxt:
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            if delta > 0 and glyph_only and not need_more and (nxt == current or nxt["selected"] == 0):
                current = nxt
                record(current)
                break
            if nxt["selected"] != expected:
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            current = nxt
            record(current)
            if exact_total is not None:
                glyph_only = False
            steps += 1
            current, expanded = maybe_expand(current)
            if expanded:
                glyph_only = exact_total is None
        final_total = exact_total if exact_total is not None else len(by_nav)
        if (current.get("moreBelow", 0) > 0
                or (not expanded_more and current.get("collapsedMoreNav") is not None)
                or not by_nav
                or sorted(by_nav.keys()) != list(range(len(by_nav)))
                or len(by_nav) != final_total):
            raise NativeOnly("无法完整读取远端模型列表，请在终端模式中核对")
        model_navs = [nav for nav in range(final_total) if by_nav[nav][0] == "model"]
        if not model_navs:
            raise NativeOnly("无法完整读取远端模型列表，请在终端模式中核对")
        full_choices = [by_nav[nav][1] for nav in model_navs]
        full_types = [by_nav[nav][2] for nav in model_navs]
        if len(set(full_choices)) != len(full_choices):
            raise NativeOnly("远端模型列表存在重复项，请在终端模式中核对")
        if restore_cursor:
            rest = checked_nav if checked_nav is not None else (start_selected if start_selected in model_navs else model_navs[0])
            while current["selected"] != rest and steps < 84:
                self.check_hook()
                delta = rest - current["selected"]
                nxt, expected = self.step_menu_once(current, delta, "model")
                if not nxt or nxt["selected"] != expected:
                    raise NativeOnly("远端选项未定位，请在终端模式中核对")
                current = nxt
                record(current)
                steps += 1
        checked_choice = model_navs.index(checked_nav) if checked_nav in model_navs else None
        selected_choice = model_navs.index(current["selected"]) if current["selected"] in model_navs else 0
        full_menu = {
            "choices": full_choices,
            "modelTypes": full_types,
            "selected": selected_choice,
            "checked": checked_choice,
            "revision": current["revision"],
        }
        return full_menu, current, model_navs, final_total

    def menu_key(self, menu, key):
        # tmux 明确报告未发送时，重新核验原菜单、选中行与连接。已经发送的按键不会重发。
        for attempt in range(3):
            try:
                return self.keys(key)
            except Unsent:
                if attempt == 2:
                    raise
                time.sleep(.08)
                self.check_hook()
                if self.read_menu() != menu:
                    raise NativeOnly("原生菜单已变化，请在终端模式中核对")

    def context(self, lines, view, sample):
        version = cli_version(lines, sample)
        cache = getattr(self, "cache", None)
        scoped = (deployment_catalog(
            self.req, self.instance, version, getattr(self, "anonymous", False),
            cache=cache, generation=getattr(self, "generation", None),
        ) if cache is not None else deployment_catalog(
            self.req, self.instance, version, getattr(self, "anonymous", False),
        ))
        scope, resolved_version, launch_info = scoped or (None, None, None)
        data = {"scope": scope} if scope else {}
        model = self.model(lines, view, sample)
        if model:
            data["model"] = model
        return resolved_version if version is None else version, data, launch_info

    def model(self, lines, view, sample):
        confirmation = self.confirmation()
        cursor = getattr(self, "cursor", None)
        prompt_y = cursor[1] if cursor and view.get("phase") == "idle" else None
        return current_model(lines, view, sample, self.req.get("sid"), getattr(self, "started", 0), confirmation, prompt_y=prompt_y)

    def confirmation(self):
        confirmation = self.req.get("confirmation")
        if confirmation and confirmation["generation"] == self.generation:
            return confirmation

    def check_hook(self):
        sample, hook = read_samples(self.req)
        if hook.get("kind") in ACTIVE:
            raise NativeOnly("远端任务或审批尚未结束")
        if hook.get("mode"):
            if getattr(self, "hook_mode", hook["mode"]) != hook["mode"]:
                raise NativeOnly("当前会话权限模式已变化，请刷新选项")
            self.hook_mode = hook["mode"]
        return sample

    def open_menu(self, field, version, before_lines):
        if version is not None and not re.fullmatch(r"2\.\d+\.\d+", version):
            raise NativeOnly("请在终端模式中确认 CLI 版本和空闲输入状态")
        command = None
        if field == "model" and version == "2.1.332":
            self.keys("M-p")
        else:
            command = "/" + field
            hint_prefix = r"\s*❯\s+" + command + r"\s+"
            self.keys("-l", command)
            pattern = (r"Set the model's effort level" if field == "effort"
                       else r"Switch model(?: \(currently [^()\r\n]+\))?")
            for step in range(24):
                time.sleep((0.04, 0.06, 0.08)[step] if step < 3 else .1)
                lines, view = self.screen(True)
                if view["phase"] in ("idle", "unknown"):
                    continue
                y = self.cursor[1]
                typed = lines[y].replace("\xa0", " ").rstrip() if 0 <= y < len(lines) else ""
                expected_prompt = "❯ " + command
                if view["phase"] != "draft":
                    raise NativeOnly("当前输入已变化，请在终端模式中继续")
                if typed != expected_prompt:
                    if typed == "❯" or expected_prompt.startswith(typed):
                        continue
                    raise NativeOnly("当前输入已变化，请在终端模式中继续")
                hints = [row for row in lines[y+2:] if re.match(hint_prefix + r"\S", row)]
                # 底部空间不足时，原生补全可出现在上边框前多行（含折行的相邻命令）。旧输出不能作为提交依据。
                hints.extend(row for row in lines[max(0, y-8):max(0, y-1)]
                             if re.match(hint_prefix + r"\S", row) and row not in before_lines)
                if hints:
                    if len(hints) != 1 or not re.fullmatch(hint_prefix + pattern + r"\s*", hints[0]):
                        raise NativeOnly("原生命令提示未被识别，请在终端模式中继续")
                    self.check_hook()
                    try:
                        self.keys("Enter")
                    except Unsent:
                        continue
                    break
            else:
                raise NativeOnly("未读到原生命令提示，请在终端模式中继续")
        # 回车或快捷键已发送。等待原生界面完成重绘，期间只读取并复核窗格。
        self._opening_busy_frames = 0
        deadline = time.monotonic() + 3.5
        for step in range(18):
            if (remaining := deadline - time.monotonic()) <= 0:
                break
            delay = (0.04, 0.07, 0.10)[step] if step < 3 else .16
            time.sleep(min(delay, remaining))
            menu = self.read_menu(opening=True, command=command)
            if menu:
                return menu
        raise NativeOnly("请在终端模式中查看可用选项")

    def close_opened(self, menu):
        self.check_hook()
        if self.read_menu() != menu:
            raise NativeOnly("菜单或会话已变化，请在终端模式中核对")
        self.menu_key(menu, "Escape")
        for _ in range(12):
            time.sleep(.08)
            if self.screen(True)[1]["phase"] == "idle":
                return
        raise NativeOnly("未核实原生菜单已关闭，请在终端模式中核对")

    def menu_context(self, version, before):
        sample = self.check_hook()
        # 菜单和自动补全会遮住登录提示，沿用同次独占打开时的核验，并重查认证材料及策略。
        cache = getattr(self, "cache", None)
        scoped = (deployment_catalog(
            self.req, self.instance, sample.get("version") or version, self.menu_anonymous,
            cache=cache, generation=getattr(self, "generation", None),
        ) if cache is not None else deployment_catalog(
            self.req, self.instance, sample.get("version") or version, self.menu_anonymous,
        ))
        context = {"scope": scoped[0]} if scoped else {}
        model = self.model([], {"phase":"menu"}, sample)
        if context.get("scope") == before.get("scope"):
            model = model or before.get("model")
        if model:
            context["model"] = model
        return context

    def updated_choices(self, menu, version, before, *, full_menu=None):
        self.close_opened(menu)
        context = self.menu_context(version, before)
        source = full_menu or menu
        return {"choices": source["choices"], "reason": "远端选项已更新，请重新选择",
                **({"modelTypes":source["modelTypes"]} if "modelTypes" in source else {}), **context}

    def build_read_payload(self, lines, view, sample, hook, read_started):
        req = self.req
        view = dict(view)
        if view.get("phase") == "menu":
            for candidate in ("model", "effort"):
                if menu_window(lines, candidate):
                    view["openMenuField"] = candidate
                    break
        idle_controls = view.pop("idleControls", False)
        resolved_version, context, launch_info = self.context(lines, view, sample)
        can_ctrl = self.can_control(allow_shared=True)
        view["canCycle"] = (supports_mode_cycle(resolved_version) and view["phase"] == "idle"
                            and bool(view.get("mode")) and can_ctrl)
        view["canControl"] = can_ctrl
        if self.clients > 1:
            view["attachedClients"] = self.clients
            if getattr(self, "peer_idle_sec", None) is not None:
                view["peerIdleSeconds"] = self.peer_idle_sec
        view.pop("footerModel", None)
        view.pop("model", None)
        confirmed = self.confirmation()
        since = confirmed["at"] if confirmed else getattr(self, "started", 0)
        view["modelSince"] = 1000 * since
        view["generation"] = self.generation
        if view.get("effort"):
            view["effortSampledAt"] = read_started * 1000
        context_reading = native_context(view.pop("screenContext", None), sample, req["sid"], since)
        if context_reading:
            view["nativeContext"] = context_reading
        if context.get("scope"):
            view["catalogScope"] = context["scope"]
        if context.get("model"):
            model = view["model"] = context["model"]
            at = sample_time(sample, req["sid"])
            measured = (sample.get("sid") == req["sid"] and sample.get("model") == model
                        and type(at) in (int, float) and since <= at <= time.time()
                        and sample.get("effort") in EFFORTS)
            if not view.get("effort") and not measured:
                # 普通部署已有同一次读取核验的路径时复用，避免再次启动 docker inspect。
                cache = getattr(self, "cache", None)
                evidence = (configured_effort(
                    req, self.instance, model, launch_info,
                    cache=cache, generation=getattr(self, "generation", None),
                ) if cache is not None else configured_effort(req, self.instance, model, launch_info))
                if evidence:
                    view["effortConfig"] = evidence
        # 回传样本的时间精度为秒，用本次已核验进程的起始秒排除上一进程的额度文件。
        # 上一进程遗留的 hook 不代表当前终端仍在执行。写操作保留原有检查。
        hook_at = hook.get("ts")
        if type(hook_at) in (int, float) and hook_at < int(getattr(self, "started", 0)):
            hook = {}
        elif view["phase"] in ("draft", "approval", "menu") and hook.get("kind") in ACTIVE and hook["kind"] != "approval":
            hook = {k:v for k,v in hook.items() if k != "kind"}
        elif (idle_controls and hook.get("kind") in ("prompt", "pre_tool", "post_tool")
              and type(hook_at) in (int, float) and 0 < hook_at <= read_started - 2):
            # 采集前已存在的忙碌记录与完整的原生闲置底栏冲突。保留权限模式等元数据。
            hook = {k:v for k,v in hook.items() if k != "kind"}
        if hook.get("kind") == "approval":
            view.update(phase="approval", canCycle=False)
            view.pop("nativeInput", None)
        if view.get("nativeInput") == "busy":
            view["sendNow"] = self.send_now_allowed(cli_version(lines, sample))
        cache = getattr(self, "cache", None)
        if req.get("enableExtendedKeys") is True:
            enabled = cache.extended_keys if (cache is not None and cache.extended_keys is not None) else ensure_extended_keys()
            if cache is not None:
                cache.extended_keys = enabled
            if enabled:
                view["extendedKeys"] = True
        elif cache is not None and cache.extended_keys is True:
            view["extendedKeys"] = True
        pending_approvals = read_pending_approvals(req)
        if pending_approvals:
            view["pendingApprovalCount"] = len(pending_approvals)
            if view["phase"] != "approval":
                view.update(phase="approval", canCycle=False)
                view.pop("nativeInput", None)
        payload = {"view": view, "sample": sample, "hook": hook, "exclusive": self.clients == 1,
                   "quotaStartedAt": int(getattr(self, "started", 0)) * 1000}
        lifecycle_quota = read_lifecycle_quota()
        if lifecycle_quota:
            payload["lifecycleQuota"] = lifecycle_quota
        return payload

    def attach_snapshot(self, reply, lines, view):
        if self.req.get("includeSnapshot") is not True:
            return reply
        try:
            latest_sample, latest_hook = read_samples(self.req)
            reply["snapshot"] = self.build_read_payload(lines, view, latest_sample, latest_hook, time.time())
        except (NativeOnly, OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
            pass
        return reply

    def run(self):
        req = self.req
        if req["op"] == "btw":
            return self.btw()
        if req["op"] == "send-now":
            return self.send_now()
        if req["op"] == "detach-peers" and req.get("force") is True and req.get("includeSnapshot") is not True:
            if client_proof is _REAL_CLIENT_PROOF:
                self._probe_clients()
            peers = list(getattr(self, "peers", ()))
            if self.clients <= 1 or not peers:
                return {"receipt": "detached:0", "detached": 0}
            self_tty = getattr(self, "self_tty", "")
            detached = 0
            for peer in peers:
                tty = peer.get("tty") or ""
                if not tty or tty == self_tty or not re.fullmatch(r"/dev/(?:pts/\d+|tty[\w/-]+)", tty):
                    continue
                tmux("detach-client", "-t", tty)
                detached += 1
            if client_proof is _REAL_CLIENT_PROOF:
                self.pane, self.clients = self._probe_clients()
            return {"receipt": f"detached:{detached}", "detached": detached}
        read_started = time.time() if req["op"] == "read" else 0
        lines, view = self.screen()
        sample, hook = read_samples(req)
        version = cli_version(lines, sample)
        if req["op"] == "read":
            return self.build_read_payload(lines, view, sample, hook, read_started)
        if req["op"] == "approval-read":
            items = read_pending_approvals(req)
            exclusive = self.clients == 1
            return {"approvals": [{**item, "exclusive": exclusive} for item in items], "exclusive": exclusive}
        if req["op"] == "approval-respond":
            self.screen(True)
            if self.clients != 1:
                raise NativeOnly("其他客户端也在使用此会话，请在终端模式中审批")
            return write_approval_response(req)
        if req["op"] == "detach-peers":
            force = req.get("force") is True
            if client_proof is _REAL_CLIENT_PROOF:
                self._probe_clients()
            peers = list(getattr(self, "peers", ()))
            if self.clients <= 1 or not peers:
                return self.attach_snapshot({"receipt": "detached:0", "detached": 0}, lines, view)
            if not force and not getattr(self, "peers_quiet", False):
                raise NativeOnly("其他客户端刚刚有输入活动，请稍候 3 秒再断开")
            self_tty = getattr(self, "self_tty", "")
            detached = 0
            for peer in peers:
                tty = peer.get("tty") or ""
                if not tty or tty == self_tty or not re.fullmatch(r"/dev/(?:pts/\d+|tty[\w/-]+)", tty):
                    continue
                tmux("detach-client", "-t", tty)
                detached += 1
            if client_proof is _REAL_CLIENT_PROOF:
                self.pane, self.clients = self._probe_clients()
            after_lines, after_view = self.screen()
            return self.attach_snapshot({"receipt": f"detached:{detached}", "detached": detached}, after_lines, after_view)
        if req["op"] == "interrupt":
            if self.clients != 1:
                raise NativeOnly("其他客户端也在使用此会话，请在终端模式中停止")
            if view["phase"] in ("menu", "approval") or hook.get("kind") == "approval":
                raise NativeOnly("当前终端处于审批或菜单状态，请在终端中核对")
            if view["phase"] != "busy" and hook.get("kind") not in ("prompt", "pre_tool", "post_tool"):
                raise NativeOnly("当前没有正在执行的任务")
            _, live_view = self.screen(True)
            if live_view["phase"] in ("menu", "approval"):
                raise NativeOnly("当前终端状态已变化，请在终端中核对")
            if live_view["phase"] != "busy" and hook.get("kind") not in ("prompt", "pre_tool", "post_tool"):
                raise NativeOnly("当前任务似乎已结束")
            self.keys("Escape")
            return {"receipt": "interrupted"}
        if req["op"] == "cycle":
            if (view["phase"] != "idle" or not view.get("mode") or self.clients != 1
                    or req.get("confirmed") is not True or hook.get("kind") in ACTIVE):
                raise NativeOnly("当前无法核实安全的原生模式切换条件")
            # 仅在屏幕和样本都缺少版本时复用已核验的部署信息，保留冲突版本的拒绝语义。
            if version is None:
                version, _, _ = self.context(lines, view, sample)
            if not supports_mode_cycle(version):
                raise NativeOnly("当前无法核实安全的原生模式切换条件")
            _, before = self.screen(True)
            if before["phase"] != "idle" or before.get("mode") != req.get("expectedMode"):
                raise NativeOnly("远端状态或模式已变化，请重新核对")
            self.keys("BTab")
            for step in range(16):
                time.sleep((0.03, 0.05, 0.07)[step] if step < 3 else .09)
                after_lines, after = self.screen(True)
                if after["phase"] == "idle" and after.get("mode") and after["mode"] != before["mode"]:
                    return self.attach_snapshot({"receipt": after["mode"], "mode": after["mode"]}, after_lines, after)
            raise NativeOnly("已发送一次 Shift+Tab，尚未读到新模式，请在终端模式中核对或取消")
        if req["op"] == "set-mode":
            target = req.get("targetMode")
            if target not in ALLOWED_TARGET_MODES:
                raise NativeOnly("未知的目标运行模式")
            if target == "bypassPermissions" and req.get("confirmedHighRisk") is not True:
                raise NativeOnly("切换至完全访问模式需要先确认高风险提示")
            if target == "bypassPermissions" and self.clients != 1:
                raise NativeOnly("多端共享时禁止直接切换完全访问，请先断开其他连接或在终端模式操作")
            if (view["phase"] != "idle" or not view.get("mode") or not self.can_control(allow_shared=True)
                    or hook.get("kind") in ACTIVE):
                raise NativeOnly("当前无法核实安全的原生模式切换条件")
            if version is None:
                version, _, _ = self.context(lines, view, sample)
            if not supports_mode_cycle(version):
                raise NativeOnly("当前远端 CLI 版本暂不支持安全模式切换")
            with control_lock(req.get("sid")):
                self._allow_shared_control = self.clients > 1
                self._capture_peer_baseline()
                before_lines, before = self.screen(True)
                start_mode = before.get("mode")
                expected = req.get("expectedMode")
                if before["phase"] != "idle" or not start_mode:
                    raise NativeOnly("远端状态已变化，请重新核对")
                if expected and normalize_mode(start_mode) != normalize_mode(expected):
                    raise NativeOnly("远端当前模式已变化，请重新核对")
                if normalize_mode(start_mode) == normalize_mode(target):
                    return self.attach_snapshot({"receipt": start_mode, "mode": start_mode}, before_lines, before)
                visited = [start_mode]
                current_mode = start_mode
                last_observed_mode = start_mode
                last_lines, last_view = before_lines, before
                try:
                    for _ in range(MAX_MODE_STEPS):
                        self.check_hook()
                        self.keys("BTab")
                        changed_mode = None
                        for step in range(16):
                            time.sleep((0.03, 0.05, 0.07)[step] if step < 3 else .09)
                            after_lines, after = self.screen(True)
                            if after.get("mode"):
                                last_observed_mode = after["mode"]
                            if after["phase"] == "idle" and after.get("mode") and after["mode"] != current_mode:
                                changed_mode = after["mode"]
                                last_lines, last_view = after_lines, after
                                break
                        if not changed_mode:
                            if ((last_observed_mode == "bypassPermissions" or current_mode == "bypassPermissions")
                                    and start_mode != "bypassPermissions" and target != "bypassPermissions"):
                                return {"reason": "切换中断且终端停留在完全访问模式，请立即核对",
                                        "mode": "bypassPermissions", "landedOnHighRisk": True, "availableModes": visited}
                            raise NativeOnly("已发送 Shift+Tab，尚未读到新模式，请在终端模式中核对")
                        current_mode = changed_mode
                        last_observed_mode = changed_mode
                        if normalize_mode(current_mode) == normalize_mode(target):
                            if current_mode not in visited:
                                visited.append(current_mode)
                            return self.attach_snapshot(
                                {"receipt": current_mode, "mode": current_mode, "availableModes": visited},
                                last_lines, last_view,
                            )
                        if current_mode in visited:
                            if current_mode == "bypassPermissions" and start_mode != "bypassPermissions" and target != "bypassPermissions":
                                return {"reason": "当前远端会话未启用所选模式，且终端停留在完全访问模式，请立即核对",
                                        "mode": "bypassPermissions", "landedOnHighRisk": True, "availableModes": visited}
                            return {"reason": "当前远端会话未启用所选运行模式",
                                    "mode": current_mode, "availableModes": visited}
                        visited.append(current_mode)
                except (NativeOnly, OSError, ValueError, subprocess.SubprocessError) as exc:
                    if ((last_observed_mode == "bypassPermissions" or current_mode == "bypassPermissions")
                            and start_mode != "bypassPermissions" and target != "bypassPermissions"):
                        return {"reason": str(exc) or "切换中断且终端停留在完全访问模式，请立即核对",
                                "mode": "bypassPermissions", "landedOnHighRisk": True, "availableModes": visited}
                    raise
                if ((last_observed_mode == "bypassPermissions" or current_mode == "bypassPermissions")
                        and start_mode != "bypassPermissions" and target != "bypassPermissions"):
                    return {"reason": "未找到目标模式且当前停留在完全访问模式，请立即核对",
                            "mode": "bypassPermissions", "landedOnHighRisk": True, "availableModes": visited}
                return {"reason": "未能在模式循环中到达目标模式，请在终端模式核对",
                        "mode": current_mode, "availableModes": visited}
        field = req["field"]
        if field not in ("model", "effort"):
            raise NativeOnly("请使用原生运行模式切换")
        with control_lock(req.get("sid")):
            return self._run_menu_op(req, field, lines, view)

    def _run_menu_op(self, req, field, lines, view):
        selecting = req["op"] == "select"
        prior_receipt = req.get("priorReceipt")
        self._allow_shared_control = self.clients > 1
        if self.clients > 1 and not self.can_control(allow_shared=True):
            raise NativeOnly("其他客户端正在活跃输入，请稍候或先断开其他连接")
        if self.clients > 1:
            self._capture_peer_baseline()
        if req["op"] == "open" or selecting:
            lines, view = self.screen(True)
            can_ctrl = self.can_control(allow_shared=True)
            adopting = view["phase"] == "menu" and can_ctrl
            if not adopting and (view["phase"] != "idle" or not can_ctrl):
                raise NativeOnly("请在终端模式中确认独占空闲输入状态" if self.clients == 1 else "其他客户端正在活跃输入或终端非空闲，请稍候重试")
            version, before, _ = self.context(lines, view, self.check_hook())
            self.menu_anonymous = getattr(self, "anonymous", False)
            if adopting and not selecting:
                menu = self.read_menu()
                if not menu:
                    raise NativeOnly("请在终端模式中确认独占空闲输入状态")
                nav_meta = {}
                if field == "model":
                    full_menu, _, nav_indices, total_nav = self.collect_full_model_menu(menu, restore_cursor=True)
                    if nav_indices != list(range(len(full_menu["choices"]))) or total_nav != len(full_menu["choices"]):
                        nav_meta = {"navIndices": nav_indices, "totalNav": total_nav}
                else:
                    full_menu = public_menu(menu)
                return {"menu": full_menu, **nav_meta, **before}
            if field == "model":
                prior_receipt = model_notice(lines, self.cursor[1]) if not adopting else None
            if selecting:
                previous, label = req.get("choices"), req.get("label")
                if (not before.get("scope") or req.get("scope") != before["scope"]
                        or field == "effort" and req.get("model") and (not adopting or before.get("model")) and req["model"] != before.get("model")):
                    raise NativeOnly("会话环境或模型已变化，请刷新选项")
                if not isinstance(previous,list) or not isinstance(label,str) or label not in previous:
                    raise NativeOnly("未核实前次选项，请刷新选项")
            if adopting:
                opened = self.read_menu()
                if not opened:
                    raise NativeOnly("请在终端模式中确认独占空闲输入状态")
            else:
                opened = self.open_menu(field, version, lines)
            nav_indices, total_nav = None, None
            if field == "model":
                full_menu, menu, nav_indices, total_nav = self.collect_full_model_menu(opened, restore_cursor=(not selecting))
            else:
                full_menu, menu = public_menu(opened), opened
            context = self.menu_context(version, before)
            if (context.get("scope") != before.get("scope")
                    or field == "effort" and context.get("model") != before.get("model")):
                self.close_opened(menu)
                raise NativeOnly("会话环境或模型已变化，请刷新选项")
            if not selecting:
                nav_meta = (
                    {"navIndices": nav_indices, "totalNav": total_nav}
                    if field == "model" and nav_indices is not None
                    and (nav_indices != list(range(len(full_menu["choices"]))) or total_nav != len(full_menu["choices"]))
                    else {}
                )
                return {"menu": full_menu, **nav_meta, **({"priorReceipt":prior_receipt} if prior_receipt else {}), **context}
            if (previous != full_menu["choices"] or label not in full_menu["choices"]
                    or req.get("modelTypes") != full_menu.get("modelTypes")):
                return self.updated_choices(menu, version, before, full_menu=full_menu)
            choice_index = full_menu["choices"].index(label)
            index = nav_indices[choice_index] if nav_indices is not None else choice_index
        else:
            menu = self.read_menu()
            if not menu or menu["revision"] != req.get("revision"):
                raise NativeOnly("远端菜单已变化，请在终端模式中核对")
            full_menu, nav_indices, total_nav = None, None, None
        if req["op"] == "cancel":
            self.menu_key(menu, "Escape")
            return {}
        before_lines = lines
        req_total_nav = (
            req.get("totalNav") if (not selecting and type(req.get("totalNav")) is int and 1 <= req["totalNav"] <= 24)
            else req.get("totalChoices") if (not selecting and type(req.get("totalChoices")) is int and 1 <= req["totalChoices"] <= 24)
            else 0
        )
        is_nav_model = (field == "model" and (
            menu.get("windowStart", 0) > 0 or menu.get("moreAbove", 0) > 0 or menu.get("moreBelow", 0) > 0
            or bool(menu.get("hasMoreToggle"))
            or (nav_indices is not None and nav_indices != list(range(len(full_menu["choices"]))))
            or (not selecting and (
                req_total_nav > len(menu["choices"])
                or (type(req.get("targetNav")) is int and req.get("targetNav") != req.get("index"))
            ))
        ))
        total_count = (total_nav if total_nav is not None
                       else len(full_menu["choices"]) if full_menu is not None
                       else max(menu.get("totalCount", len(menu["choices"])), req_total_nav if is_nav_model else 0))
        options = full_menu["choices"] if full_menu is not None else menu["choices"]
        if not selecting:
            raw_index = req.get("index")
            target_nav = req.get("targetNav") if (field == "model" and type(req.get("targetNav")) is int) else raw_index
            if req["op"] != "apply" or type(raw_index) is not int or type(target_nav) is not int or not 0 <= target_nav < total_count:
                raise NativeOnly("远端未提供此选项")
            index = target_nav
        self.check_hook()
        current = self.read_menu()

        seen_items = {}

        def window_entries(win):
            if "entries" in win:
                return win["entries"]
            ws = win.get("windowStart", 0)
            mtypes = win.get("modelTypes") or [None] * len(win["choices"])
            return [{
                "nav": ws + offset,
                "kind": "model",
                "label": item_label,
                "modelType": mtypes[offset] if offset < len(mtypes) else None,
            } for offset, item_label in enumerate(win["choices"])]

        def record_seen(win):
            for item in window_entries(win):
                nav = item["nav"]
                rec = ("model", item["label"], item.get("modelType")) if item["kind"] == "model" else ("toggle", item["kind"], None)
                if nav in seen_items and seen_items[nav] != rec:
                    return False
                seen_items[nav] = rec
            return True

        record_seen(menu)
        expected_by_nav = {}
        if full_menu is not None and nav_indices is not None:
            full_types_list = full_menu.get("modelTypes") or [None] * len(full_menu["choices"])
            for ci, nav in enumerate(nav_indices):
                expected_by_nav[nav] = ("model", full_menu["choices"][ci], full_types_list[ci])

        def changed(cur):
            if not cur:
                return False
            if is_nav_model:
                entries = window_entries(cur)
                ws = cur.get("windowStart", 0)
                cur_total = cur.get("totalCount", ws + len(entries) + cur.get("moreBelow", 0))
                if cur.get("exactTotal", True) and menu.get("exactTotal", True) and cur_total != total_count:
                    return True
                if expected_by_nav:
                    for item in entries:
                        nav = item["nav"]
                        if item["kind"] == "model":
                            if expected_by_nav.get(nav) != ("model", item["label"], item.get("modelType")):
                                return True
                        elif nav in expected_by_nav:
                            return True
                return not record_seen(cur)
            return cur["choices"] != options or cur.get("modelTypes") != menu.get("modelTypes")

        if selecting and changed(current):
            if is_nav_model:
                self.close_opened(current)
                raise NativeOnly("远端菜单已变化，请在终端模式中核对")
            return self.updated_choices(current, version, before)
        if current != menu:
            raise NativeOnly("远端菜单已变化，请在终端模式中核对")
        selected = menu
        while selected["selected"] != index:
            delta = index - selected["selected"]
            selected, expected = self.step_menu_once(selected, delta, field)
            if selecting and changed(selected):
                if is_nav_model:
                    self.close_opened(selected)
                    raise NativeOnly("远端菜单已变化，请在终端模式中核对")
                return self.updated_choices(selected, version, before)
            if not selected or changed(selected) or selected["selected"] != expected:
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            self.check_hook()
        if selecting and self.menu_context(version, before) != context:
            self.close_opened(selected)
            raise NativeOnly("会话环境或模型已变化，请刷新选项")
        self.check_hook()
        current = self.read_menu()
        if selecting and changed(current):
            if is_nav_model:
                self.close_opened(current)
                raise NativeOnly("远端菜单已变化，请在终端模式中核对")
            return self.updated_choices(current, version, before)
        if current != selected:
            raise NativeOnly("菜单已变化，请重新核对")
        if field == "model":
            target_entry = next((item for item in window_entries(selected) if item["nav"] == index), None)
            if not target_entry or target_entry["kind"] != "model":
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            target_label = target_entry["label"]
            target_model_type = target_entry.get("modelType")
        else:
            target_offset = index - selected.get("windowStart", 0)
            if not 0 <= target_offset < len(selected["choices"]):
                raise NativeOnly("远端选项未定位，请在终端模式中核对")
            target_label = selected["choices"][target_offset]
            target_model_type = None
        if not selecting and req.get("expectedLabel") is not None and target_label != req["expectedLabel"]:
            raise NativeOnly("远端菜单已变化，请在终端模式中核对")
        if (not selecting and field == "model" and "expectedModelType" in req
                and target_model_type != req["expectedModelType"]):
            raise NativeOnly("远端菜单已变化，请在终端模式中核对")
        commit_key = selected.get("commitKey", "s")
        if commit_key not in ("s", "Enter"):
            raise NativeOnly("当前模型不可切换，请在终端模式中核对")
        switched_at = time.time()
        self.menu_key(selected, commit_key)
        checked_type = None
        if field == "model":
            if full_menu is not None and full_menu.get("modelTypes") and full_menu["checked"] is not None:
                checked_type = full_menu["modelTypes"][full_menu["checked"]]
            elif not is_nav_model and menu.get("modelTypes") and menu["checked"] is not None:
                checked_type = menu["modelTypes"][menu["checked"]]
            elif isinstance(req.get("checkedModelType"), str):
                checked_type = req["checkedModelType"]
        for step in range(16):
            time.sleep((0.03, 0.05, 0.07)[step] if step < 3 else .09)
            lines, view = self.screen()
            if view["phase"] != "idle":
                continue
            if field == "model":
                notice = model_notice(lines, self.cursor[1])
                model = None
                if notice and notice != prior_receipt:
                    model = receipt_model(notice, target_label, target_model_type)
                elif not notice and checked_type and target_model_type:
                    # 通知可被原生重绘遮住。只有原勾选与目标型号不同、按键后的文件明确改为目标型号才确认。
                    if model_name(checked_type) != model_name(target_model_type):
                        latest, _ = read_samples(req)
                        actual = current_model([], {}, latest, req["sid"], switched_at)
                        if actual and model_name(actual) == model_name(target_model_type):
                            model = actual
                if model:
                    confirmation = {"model":model, "at":switched_at, "generation":self.generation}
                    self.req = {**self.req, "confirmation": confirmation}
                    return self.attach_snapshot(
                        {"receipt":notice or model, "model":model, "confirmation":confirmation,
                         **({"scope":context["scope"]} if selecting else {})},
                        lines, view,
                    )
            else:
                prompt_y = self.cursor[1] if 0 <= self.cursor[1] < len(lines) else None
                commands = [i for i,row in enumerate(lines)
                            if i != prompt_y and row.startswith("❯") and row[1:].strip()]
                if commands and lines[commands[-1]][1:].strip() == "/effort":
                    reply = lines[commands[-1]+1:commands[-1]+3]
                    for row in reply:
                        receipt = re.match(r"\s*⎿\s*Set effort level to (\w+) \(this session only\)", row)
                        if receipt and receipt[1] == target_label:
                            if selecting and lines.count(row) <= before_lines.count(row):
                                before_cmds = [i for i,r in enumerate(before_lines) if r.startswith("❯") and r[1:].strip()]
                                if lines == before_lines or (before_cmds and commands[-1] == before_cmds[-1] and view.get("effort") != target_label):
                                    continue
                            base = {"receipt":receipt[1], **context} if selecting else {"receipt":receipt[1]}
                            return self.attach_snapshot(base, lines, view)
        raise NativeOnly("未收到此次会话级切换的回执，请在终端模式中核对")


SESSION_ENTRY_BIN = "/usr/local/bin/serversync-session"


def _read_host_defaults(config_dir):
    """只读读取宿主机挂载的公开 settings.json，为新建会话即时回显默认模式/模型/强度（不读取凭据或历史）。"""
    out = {}
    try:
        base = Path(config_dir or "/opt/claude-code/home/.claude")
        settings_path = base / "settings.json"
        if settings_path.resolve(strict=True) != settings_path:
            return out
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(settings_path, flags), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return out
            raw = stream.read(131073)
        if len(raw) > 131072:
            return out
        data = json.loads(raw)
        if not isinstance(data, dict):
            return out
        perms = data.get("permissions")
        if isinstance(perms, dict) and perms.get("defaultMode") in ALLOWED_TARGET_MODES:
            out["mode"] = perms["defaultMode"]
        env = data.get("env") if isinstance(data.get("env"), dict) else {}
        model = env.get("ANTHROPIC_MODEL") or data.get("model") or env.get("ANTHROPIC_DEFAULT_MODEL")
        if isinstance(model, str) and re.fullmatch(
            r"(?:claude-(?:opus|sonnet|haiku|fable)-[0-9]{1,2}(?:-[0-9]{1,2})?(?:(?:-|@)[0-9]{8})?|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?",
            model,
        ):
            out["model"] = model
        effort = env.get("CLAUDE_CODE_EFFORT_LEVEL") or data.get("effortLevel")
        if effort in EFFORTS or effort == "auto":
            out["effort"] = effort
    except (OSError, ValueError, TypeError):
        pass
    return out


def _safe_read_text(path, limit=16384):
    try:
        resolved = path.resolve(strict=True)
        if resolved != path:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            raw = raw[:limit]
        return raw.decode("utf-8", "replace")
    except OSError:
        return None


def _parse_md_frontmatter(path, fallback_name):
    text = _safe_read_text(path, 16384)
    if text is None:
        return None
    lines = text.lstrip("\ufeff").splitlines()
    meta = {}
    body_start = 0
    if lines and lines[0].strip() == "---":
        end_idx = next((i for i in range(1, min(len(lines), 120)) if lines[i].strip() in ("---", "...")), -1)
        if end_idx > 0:
            body_start = end_idx + 1
            fm_lines = lines[1:end_idx]
            i = 0
            while i < len(fm_lines):
                line = fm_lines[i]
                m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
                if not m:
                    i += 1
                    continue
                key = m[1].lower()
                val = m[2].strip()
                if val in (">", "|", ">-", "|-", ">+", "|+"):
                    chunks = []
                    i += 1
                    while i < len(fm_lines) and (fm_lines[i].startswith((" ", "\t")) or not fm_lines[i].strip()):
                        stripped = fm_lines[i].strip()
                        if stripped:
                            chunks.append(stripped)
                        i += 1
                    meta[key] = " ".join(chunks)
                    continue
                if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
                    val = val[1:-1]
                meta[key] = val
                i += 1
    name = (meta.get("name") or fallback_name).strip()
    if not name or len(name) > 80 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,79}", name):
        name = fallback_name
    desc = re.sub(r"\s+", " ", (meta.get("description") or "")).strip()
    if not desc:
        for row in lines[body_start:body_start + 20]:
            s = row.strip()
            if s and not s.startswith(("#", "---", "```", "<")):
                desc = re.sub(r"\s+", " ", s)
                break
    if len(desc) > 160:
        desc = desc[:157].rstrip() + "…"
    return {"name": name, "description": desc}


def _map_container_path(raw_path, home_base):
    if not isinstance(raw_path, str) or not raw_path.startswith("/") or ".." in PurePosixPath(raw_path).parts:
        return None
    if raw_path == "/home/node" or raw_path.startswith("/home/node/"):
        rel = raw_path[len("/home/node"):].lstrip("/")
        return home_base / rel if rel else home_base
    if raw_path == "/workspace" or raw_path.startswith("/workspace/"):
        rel = raw_path[len("/workspace"):].lstrip("/")
        return MOUNTS["/workspace"] / rel if rel else MOUNTS["/workspace"]
    return Path(raw_path)


def _iter_skill_files(root, max_depth=3, max_count=120):
    found = []
    if not root or not root.is_dir() or root.is_symlink():
        return found
    stack = [(root, 0)]
    while stack and len(found) < max_count:
        cur, depth = stack.pop()
        try:
            entries = sorted(cur.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if len(found) >= max_count:
                break
            if entry.name.startswith(".") or entry.is_symlink():
                continue
            if entry.is_file() and entry.name == "SKILL.md" and depth >= 1:
                found.append(entry)
            elif entry.is_dir() and depth < max_depth:
                stack.append((entry, depth + 1))
    return found


def _iter_command_files(root, max_depth=2, max_count=80):
    found = []
    if not root or not root.is_dir() or root.is_symlink():
        return found
    stack = [(root, 0, [])]
    while stack and len(found) < max_count:
        cur, depth, parts = stack.pop()
        try:
            entries = sorted(cur.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if len(found) >= max_count:
                break
            if entry.name.startswith(".") or entry.is_symlink():
                continue
            if entry.is_file() and entry.suffix.lower() == ".md":
                slug = ":".join([*parts, entry.stem])
                found.append((slug, entry))
            elif entry.is_dir() and depth < max_depth:
                stack.append((entry, depth + 1, [*parts, entry.name]))
    return found


def discover_commands(config_dir=None, project_dir=None):
    """只读扫描远端用户级、已启用插件级与项目级的 Claude 技能（SKILL.md）与自定义命令（commands/*.md）。"""
    config_base = Path(config_dir or "/opt/claude-code/home/.claude")
    home_base = config_base.parent
    project_base = _map_container_path(project_dir, home_base) if project_dir else None

    skills_by_cmd = {}
    commands_by_cmd = {}

    def add_skill(cmd_name, desc, source, plugin=None):
        key = cmd_name.lower()
        if key in skills_by_cmd:
            return
        entry = {"name": cmd_name, "command": "/" + cmd_name, "description": desc, "source": source}
        if plugin:
            entry["plugin"] = plugin
        skills_by_cmd[key] = entry

    def add_command(cmd_name, desc, source, plugin=None):
        key = cmd_name.lower()
        if key in commands_by_cmd or key in skills_by_cmd:
            return
        entry = {"name": cmd_name, "command": "/" + cmd_name, "description": desc, "source": source}
        if plugin:
            entry["plugin"] = plugin
        commands_by_cmd[key] = entry

    # 1. 项目级技能与命令（最高优先级）
    if project_base and project_base.is_dir() and not project_base.is_symlink():
        proj_claude = project_base / ".claude"
        for sf in _iter_skill_files(proj_claude / "skills", max_depth=2, max_count=60):
            parsed = _parse_md_frontmatter(sf, sf.parent.name)
            if parsed:
                add_skill(parsed["name"], parsed["description"], "project")
        for slug, cf in _iter_command_files(proj_claude / "commands", max_depth=2, max_count=60):
            parsed = _parse_md_frontmatter(cf, slug)
            if parsed:
                add_command(slug, parsed["description"], "project")

    # 2. 用户级技能（~/.claude/skills 与 ~/.agents/skills）与命令（~/.claude/commands）
    user_skills_dir = config_base / "skills"
    if user_skills_dir.is_dir() and not user_skills_dir.is_symlink():
        # 先扫直接子目录技能，再扫 synced 同步目录，保持用户自定义优先
        for sf in _iter_skill_files(user_skills_dir, max_depth=1, max_count=80):
            parsed = _parse_md_frontmatter(sf, sf.parent.name)
            if parsed:
                add_skill(parsed["name"], parsed["description"], "user")
        synced_dir = user_skills_dir / "synced"
        if synced_dir.is_dir() and not synced_dir.is_symlink():
            for sf in _iter_skill_files(synced_dir, max_depth=3, max_count=80):
                parsed = _parse_md_frontmatter(sf, sf.parent.name)
                if parsed:
                    add_skill(parsed["name"], parsed["description"], "synced")
    agents_skills = home_base / ".agents" / "skills"
    if agents_skills.is_dir() and not agents_skills.is_symlink():
        for sf in _iter_skill_files(agents_skills, max_depth=1, max_count=40):
            parsed = _parse_md_frontmatter(sf, sf.parent.name)
            if parsed:
                add_skill(parsed["name"], parsed["description"], "user")
    for slug, cf in _iter_command_files(config_base / "commands", max_depth=2, max_count=60):
        parsed = _parse_md_frontmatter(cf, slug)
        if parsed:
            add_command(slug, parsed["description"], "user")

    # 3. 已启用插件的技能与命令（只读取 settings.json enabledPlugins + installed_plugins.json）
    try:
        settings_raw = _safe_read_text(config_base / "settings.json", 131072)
        installed_raw = _safe_read_text(config_base / "plugins" / "installed_plugins.json", 262144)
        settings_data = json.loads(settings_raw) if settings_raw else {}
        installed_data = json.loads(installed_raw) if installed_raw else {}
        enabled = settings_data.get("enabledPlugins") if isinstance(settings_data, dict) else {}
        plugins_map = installed_data.get("plugins") if isinstance(installed_data, dict) else {}
        if isinstance(enabled, dict) and isinstance(plugins_map, dict):
            for plugin_key, is_on in sorted(enabled.items()):
                if is_on is not True:
                    continue
                entries = plugins_map.get(plugin_key)
                if not isinstance(entries, list) or not entries:
                    continue
                install_raw = entries[0].get("installPath") if isinstance(entries[0], dict) else None
                install_dir = _map_container_path(install_raw, home_base)
                if not install_dir or not install_dir.is_dir() or install_dir.is_symlink():
                    continue
                plugin_name = plugin_key.split("@", 1)[0].strip()
                pjson_raw = _safe_read_text(install_dir / ".claude-plugin" / "plugin.json", 8192)
                if pjson_raw:
                    try:
                        pj = json.loads(pjson_raw)
                        if isinstance(pj, dict) and isinstance(pj.get("name"), str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,48}", pj["name"]):
                            plugin_name = pj["name"]
                    except ValueError:
                        pass
                for sf in _iter_skill_files(install_dir / "skills", max_depth=1, max_count=60):
                    parsed = _parse_md_frontmatter(sf, sf.parent.name)
                    if parsed:
                        full_name = f"{plugin_name}:{parsed['name']}" if plugin_name else parsed["name"]
                        add_skill(full_name, parsed["description"], "plugin", plugin=plugin_name)
                for slug, cf in _iter_command_files(install_dir / "commands", max_depth=2, max_count=40):
                    parsed = _parse_md_frontmatter(cf, slug)
                    if parsed:
                        full_name = f"{plugin_name}:{slug}" if plugin_name else slug
                        add_command(full_name, parsed["description"], "plugin", plugin=plugin_name)
    except (OSError, ValueError, TypeError):
        pass

    skills = sorted(skills_by_cmd.values(), key=lambda x: ({"project": 0, "user": 1, "plugin": 2, "synced": 3}.get(x["source"], 9), x["name"].lower()))
    commands = sorted(commands_by_cmd.values(), key=lambda x: ({"project": 0, "user": 1, "plugin": 2}.get(x["source"], 9), x["name"].lower()))
    return {"skills": skills[:160], "commands": commands[:80]}


_SESSION_UUID_RE = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
_SESSION_WRAPPER_RE = re.compile(
    r"<(system-reminder|local-command-[\w-]+|command-(?:name|message|args)|user-prompt-submit-hook|bash-(?:input|stdout|stderr))\b[^>]*>.*?</\1>",
    re.I | re.S,
)
_SESSION_DIALOG_SKIP_RE = re.compile(
    r"^(?:<[/!\w-]+(?:\s|>)|/[\w-]+(?:\s|$)|\[(?:Request interrupted|Pasted text|Image #)|This session is being continued from)",
    re.I,
)


def _session_clean(text):
    return " ".join(text.split())[:512] if isinstance(text, str) else ""


def _session_stamp(value):
    try:
        t = float(value) / 1000.0
        return t if (t == t and t != float("inf") and t != float("-inf")) else 0.0
    except (ValueError, TypeError, OverflowError):
        try:
            return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
        except (ValueError, OSError, OverflowError):
            return 0.0


def _session_extract_text(value):
    if isinstance(value, list):
        return " ".join(
            str(v["text"]) for v in value
            if isinstance(v, dict) and v.get("type") == "text" and isinstance(v.get("text"), str)
        )
    return value if isinstance(value, str) else ""


def _session_dialog(text):
    cleaned = re.sub(r"<system-reminder\b[^>]*>.*?</system-reminder>", "", _session_extract_text(text), flags=re.I | re.S).strip()
    if _SESSION_DIALOG_SKIP_RE.match(cleaned):
        return ""
    return _session_clean(cleaned)


def _session_has_user_content(value):
    if isinstance(value, list) and any(isinstance(v, dict) and v.get("type") in ("image", "document") for v in value):
        return True
    stripped = _SESSION_WRAPPER_RE.sub("", _session_extract_text(value)).strip()
    if not stripped or re.match(r"^(?:/[\w-]+(?:\s|$)|\[Request interrupted)", stripped, re.I):
        return False
    return bool(_session_clean(stripped))


def _session_has_assistant_content(value):
    if isinstance(value, str):
        return bool(_session_clean(value))
    if not isinstance(value, list):
        return False
    return any(
        isinstance(v, dict) and (
            (v.get("type") == "text" and bool(_session_clean(v.get("text")))) or v.get("type") == "tool_use"
        )
        for v in value
    )


def _session_events(path, head, tail):
    with path.open("rb") as f:
        size = os.fstat(f.fileno()).st_size
        ranges = [(0, size)] if size <= head + tail else [(0, head), (size - tail, tail)]
        for offset, length in ranges:
            if not length:
                continue
            f.seek(offset)
            for line in f.read(length).splitlines():
                try:
                    value = json.loads(line)
                    if isinstance(value, dict):
                        yield value
                except (ValueError, UnicodeError):
                    pass


def _parse_session_jsonl(path, st, sid, cache):
    sig = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
    cache_key = str(path)
    file_cache = cache.session_file_meta if cache is not None else None
    if file_cache is not None:
        hit = file_cache.get(cache_key)
        if hit and hit[0] == sig:
            return hit[1]
    meta = dict(
        custom="", ai="", nativeSummary="", prompt="", latest="", reply="", cwd="",
        hasConversation=False, truncated=st.st_size > (256 + 512) * 1024, aliases=[],
    )
    for e in _session_events(path, 256 * 1024, 512 * 1024):
        if str(e.get("sessionId", sid)).lower() != sid or e.get("isSidechain"):
            continue
        typ = e.get("type")
        meta["cwd"] = meta["cwd"] or _session_clean(e.get("cwd"))
        for kind, prop, key in (
            ("custom-title", "customTitle", "custom"),
            ("ai-title", "aiTitle", "ai"),
            ("summary", "summary", "nativeSummary"),
        ):
            val = _session_clean(e.get(prop)) if typ == kind else ""
            if val:
                if meta[key]:
                    meta["aliases"].append(meta[key])
                meta[key] = val
                if kind == "summary":
                    meta["hasConversation"] = True
        msg = e["message"] if isinstance(e.get("message"), dict) else {}
        if typ == "user" and not e.get("isMeta") and not e.get("isCompactSummary"):
            if not meta["hasConversation"] and _session_has_user_content(msg.get("content")):
                meta["hasConversation"] = True
            text = _session_dialog(msg.get("content"))
            meta["prompt"] = meta["prompt"] or text
            if len(text) >= 8:
                meta["latest"] = text
        if typ == "last-prompt" and _session_dialog(e.get("lastPrompt")):
            meta["latest"] = _session_dialog(e["lastPrompt"])
            meta["hasConversation"] = True
        if typ == "assistant" and not e.get("isApiErrorMessage") and msg.get("model") != "<synthetic>":
            if not meta["hasConversation"] and _session_has_assistant_content(msg.get("content")):
                meta["hasConversation"] = True
            text = _session_dialog(msg.get("content"))
            if len(text) >= 8:
                meta["reply"] = text
    if file_cache is not None:
        if len(file_cache) >= 600:
            file_cache.clear()
        file_cache[cache_key] = (sig, meta)
    return meta


def list_sessions_on_host(config_dir=None, known=None, cache=None):
    """通过常驻宿主机通道快速增量列出远端 Claude 会话，消除冷 .NET + 冷 SSH + 重复全盘扫描。"""
    cfg = Path(config_dir) if isinstance(config_dir, str) and config_dir.startswith("/") else Path(
        os.environ.get("CLAUDE_CONFIG_DIR") or "/opt/claude-code/home/.claude"
    )
    if not cfg.is_dir():
        fallback = Path.home() / ".claude"
        if fallback.is_dir():
            cfg = fallback
    projects = cfg / "projects"
    known_map = known if isinstance(known, dict) else {}
    rows = {}
    logs = {}

    def get_row(sid):
        if isinstance(sid, str) and _SESSION_UUID_RE.fullmatch(sid):
            return rows.setdefault(
                sid.lower(),
                dict(
                    id=sid.lower(), mtime=0.0, hasHistory=False, hasConversation=False, truncated=False,
                    registry=[], aliases=[], cwd="", prompt="", latest="", ai="", custom="", nativeSummary="",
                ),
            )
        return None

    def read_json_safe(p):
        try:
            return json.loads(p.read_bytes())
        except (OSError, ValueError):
            return {}

    sessions_dir = cfg / "sessions"
    if sessions_dir.is_dir():
        for p in sessions_dir.glob("*.json"):
            e = read_json_safe(p)
            if not isinstance(e, dict) or (r := get_row(e.get("sessionId"))) is None:
                continue
            t = _session_stamp(e.get("updatedAt") or e.get("nameSince") or e.get("startedAt"))
            r["registry"].append((e.get("nameSource") == "derived", -t, _session_clean(e.get("name")), _session_clean(e.get("cwd"))))
            r["mtime"] = max(r["mtime"], t)

    if projects.is_dir():
        for directory, dirs, files in os.walk(projects):
            dirs[:] = [d for d in dirs if d != "subagents"]
            for name in files:
                p = Path(directory) / name
                if name == "sessions-index.json":
                    index = read_json_safe(p)
                    entries = index.get("entries") if isinstance(index, dict) else None
                    for e in entries if isinstance(entries, list) else []:
                        if isinstance(e, dict) and (r := get_row(e.get("sessionId"))) is not None:
                            r["index"] = e
                            r["mtime"] = max(r["mtime"], _session_stamp(e.get("modified") or e.get("created")))
                if p.suffix != ".jsonl" or not _SESSION_UUID_RE.fullmatch(p.stem):
                    continue
                try:
                    st = p.stat()
                    r = get_row(p.stem)
                    if not st.st_size or r is None:
                        continue
                    logs.setdefault(r["id"], []).append((p, st))
                except OSError:
                    pass

    history_file = cfg / "history.jsonl"
    try:
        if history_file.is_file():
            for e in _session_events(history_file, 0, 2 * 1024 * 1024):
                text = _session_dialog(e.get("display"))
                if text and (r := get_row(e.get("sessionId"))) is not None:
                    r["input"] = text
                    r["inputCwd"] = _session_clean(e.get("project"))
                    r["mtime"] = max(r["mtime"], _session_stamp(e.get("timestamp")))
    except OSError:
        pass

    result = []
    for r in rows.values():
        files = logs.get(r["id"], [])
        versions = [(str(p), st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns) for p, st in files]
        rev = hashlib.sha256(json.dumps([r, versions], sort_keys=True).encode()).hexdigest()[:24]
        if known_map and known_map.get(r["id"]) == rev:
            result.append({"id": r["id"], "rev": rev, "u": 1})
            continue
        for p, st in files:
            if st.st_mtime < r.get("fileTime", 0):
                continue
            try:
                meta = _parse_session_jsonl(p, st, r["id"], cache)
                r["aliases"].extend(meta.get("aliases") or [])
                for k in ("custom", "ai", "nativeSummary", "prompt", "latest", "reply", "cwd", "hasConversation", "truncated"):
                    r[k] = meta[k]
                r["hasHistory"] = True
                r["fileTime"] = st.st_mtime
                r["mtime"] = max(r["mtime"], st.st_mtime)
            except OSError:
                rev = ""
        reg = sorted(r["registry"])
        idx = r.get("index", {})
        if not (reg or idx or r["hasHistory"] or r.get("input")):
            continue
        titles = [r["custom"], _session_clean(idx.get("customTitle")), r["ai"], _session_clean(idx.get("aiTitle"))] + [n for d, t, n, c in reg if not d]
        names = list(dict.fromkeys(filter(None, titles + [n for d, t, n, c in reg if d])))
        title = next(iter(names), "")
        brief = next((v for v in (r["nativeSummary"], _session_clean(idx.get("summary"))) if v and v != title), "")
        text_list = list(dict.fromkeys(v[:160] for v in (r["prompt"], r["latest"], r.get("input"), _session_dialog(idx.get("firstPrompt"))) if v and v != title))
        reply = r.get("reply")
        excerpt = "\n".join(text_list[:1] + ["Claude: " + reply[:160]]) if reply and reply != title and reply[:160] not in text_list else " · ".join(text_list[:2])
        idx_count = idx.get("messageCount") if isinstance(idx, dict) else 0
        has_conversation = bool(r["hasHistory"] and (r.get("hasConversation") or (
            r.get("truncated") and ((isinstance(idx_count, (int, float)) and idx_count > 0) or bool(r.get("input"))))))
        if not has_conversation:
            continue
        cwd = r["cwd"] or next((c for d, t, n, c in reg if c), "") or (idx.get("projectPath") if isinstance(idx, dict) else "") or r.get("inputCwd") or ""
        result.append({
            "id": r["id"],
            "rev": rev,
            "mtime": r["mtime"],
            "summary": title,
            "conversationSummary": brief,
            "conversationExcerpt": excerpt,
            "cwd": cwd,
            "hasHistory": bool(r["hasHistory"]),
            "hasConversation": True,
            "usesFallbackName": not any(titles),
        })
    return {"sessions": result}


def _host_clients():
    try:
        listed = subprocess.run(
            ["tmux", "-L", "default", "list-clients", "-F", "#{client_pid}\t#{pid}:#{session_id}:#{session_created}\t#{session_name}\t#{client_tty}"],
            text=True, capture_output=True, timeout=4,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if listed.returncode != 0:
        return None
    clients = []
    for row in listed.stdout.splitlines():
        parts = row.split("\t")
        if len(parts) != 4 or not parts[0].isdigit() or not re.fullmatch(r"\d+:\$\d+:\d+", parts[1]) or not parts[2]:
            return None
        clients.append(tuple(parts))
    return clients


def host_probe(req, cache=None):
    """常驻宿主机控制通道的轻量探测：合并 version / confirm / ensure / inspect / list-commands / list-sessions，消除重复冷 SSH 握手。"""
    op = req.get("op")
    if op == "list-commands":
        return discover_commands(req.get("config"), req.get("project"))
    if op == "list-sessions":
        return list_sessions_on_host(req.get("config"), req.get("known"), cache=cache)
    if op == "host-inspect":
        runtime = req.get("runtime")
        sid = str(req.get("sid") or "").lower()
        if runtime not in ("managed", "native") or not _SESSION_UUID_RE.fullmatch(sid):
            raise NativeOnly("无效的会话 UUID")
        r = subprocess.run([SESSION_ENTRY_BIN, "inspect", runtime, sid], text=True, capture_output=True, timeout=8)
        return {"returncode": r.returncode, "stdout": r.stdout, "stderr": r.stderr}
    if op == "host-ensure":
        runtime = req.get("runtime")
        sid = str(req.get("sid") or "").lower()
        directory = str(req.get("directory") or "").strip()
        if runtime not in ("managed", "native") or not _SESSION_UUID_RE.fullmatch(sid):
            raise NativeOnly("无效的会话 UUID")
        if not directory.startswith("/") or ".." in directory.split("/") or any(ord(c) < 32 or ord(c) == 127 for c in directory):
            raise NativeOnly("无效的远端项目目录")
        r = subprocess.run([SESSION_ENTRY_BIN, "ensure", runtime, sid, directory], text=True, capture_output=True, timeout=18)
        return {"returncode": r.returncode, "stdout": r.stdout, "stderr": r.stderr}
    if op == "host-version":
        entry = Path(SESSION_ENTRY_BIN)
        if not entry.is_file() or not os.access(entry, os.X_OK):
            raise NativeOnly("远端缺少 /usr/local/bin/serversync-session（需要协议 v1），已停止操作")
        r = subprocess.run([SESSION_ENTRY_BIN, "version"], text=True, capture_output=True, timeout=4)
        if r.returncode != 0:
            raise NativeOnly((r.stderr or r.stdout or "无法校验远端共享会话协议版本").strip())
        supports_launch = False
        supports_new = False
        try:
            entry_text = entry.read_text(encoding="utf-8", errors="ignore")
            supports_launch = 'action == "launch"' in entry_text
            supports_new = 'action == "new"' in entry_text
        except OSError:
            pass
        defaults = _read_host_defaults(req.get("config"))
        return {"version": r.stdout.strip(), "supportsLaunch": supports_launch, "supportsNew": supports_new, "defaults": defaults}
    if op == "host-confirm":
        runtime = req.get("runtime")
        sid = str(req.get("sid") or "").lower()
        token = str(req.get("token") or "").lower()
        if (runtime not in ("managed", "native")
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", sid)
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", token)):
            raise NativeOnly("无效的会话或连接 UUID")
        r = subprocess.run([SESSION_ENTRY_BIN, "confirmed", runtime, sid, token], text=True, capture_output=True, timeout=4)
        if r.returncode != 0:
            return {"confirmed": False}
        reply = {"confirmed": True}
        detach = req.get("detachPeers") is True
        if detach:
            reply.update(detachedPeers=0, peersDetachComplete=False)
        clients = _host_clients()
        if not clients:
            return reply
        own = []
        entry = os.path.realpath(SESSION_ENTRY_BIN)
        for client in clients:
            try:
                parent = (Path("/proc") / client[0] / "stat").read_text().rsplit(") ", 1)[1].split()[1]
                args = arguments(parent)
            except (OSError, IndexError):
                continue
            if entry not in args:
                continue
            tail = args[args.index(entry) + 1:]
            if tail == ["attach", runtime, sid, token] or (len(tail) in (5, 6) and tail[:4] == ["launch", runtime, sid, token]):
                own.append(client)
        if len(own) != 1:
            return reply
        me = own[0]
        reply.update(identity=me[1], session=me[2])
        if not detach:
            return reply
        same = [c for c in clients if c[1] == me[1]]
        ttys = {c[3] for c in same}
        if (any(c[2] != me[2] for c in same) or len(ttys) != len(same)
                or not all(re.fullmatch(r"/dev/(?:pts/\d+|tty[\w/-]+)", tty) for tty in ttys)):
            return reply
        peers = [c for c in same if c != me]
        for peer in peers:
            try:
                result = subprocess.run(["tmux", "-L", "default", "detach-client", "-t", peer[3]],
                                        text=True, capture_output=True, timeout=4)
            except (OSError, subprocess.SubprocessError):
                continue
            if result.returncode == 0:
                reply["detachedPeers"] += 1
        if reply["detachedPeers"] == len(peers):
            if peers:
                # A successful detach command is not proof that the same client is now alone.
                after = _host_clients()
                reply["peersDetachComplete"] = after is not None and [c for c in after if c[1] == me[1]] == [me]
            else:
                reply["peersDetachComplete"] = True
        return reply
    raise NativeOnly("未知的宿主机探测请求")


def serve(stream=None, out=None):
    """常驻单向出向 SSH NDJSON-RPC 循环；复用进程级容器缓存，空闲阻塞等待 stdin。"""
    reader = stream or sys.stdin.buffer
    writer = out or sys.stdout
    cache = WorkerCache()
    while True:
        raw = reader.readline(REQUEST_BYTES + 640)
        if not raw:
            break
        if len(raw) > REQUEST_BYTES + 512 or not raw.endswith(b"\n"):
            while raw and not raw.endswith(b"\n"):
                raw = reader.readline(65536)
            writer.write(json.dumps({"id": None, "ok": False, "data": {"reason": "远端请求过长"}}, ensure_ascii=False) + "\n")
            writer.flush()
            continue
        req_id = None
        try:
            envelope = json.loads(raw.decode("utf-8"))
            if not isinstance(envelope, dict):
                raise NativeOnly("远端请求格式无效")
            req_id = envelope.get("id")
            req = envelope.get("req") if isinstance(envelope.get("req"), dict) else envelope
            if not isinstance(req, dict):
                raise NativeOnly("远端请求格式无效")
            if req.get("op") in ("host-version", "host-confirm", "list-commands", "list-sessions", "host-ensure", "host-inspect"):
                data = host_probe(req, cache=cache)
                ok = True
                writer.write(json.dumps({"id": req_id, "ok": ok, "data": data}, ensure_ascii=False) + "\n")
                writer.flush()
                continue
            if req.get("op") == "btw":
                btw_query(req.get("query"))
            elif req.get("op") == "send-now":
                send_now_text(req.get("text"))
                if (not isinstance(req.get("sid"), str)
                        or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", req["sid"])):
                    raise NativeOnly("立即送出会话标识无效")
            data = Control(req, cache=cache).run()
            ok = True
        except (NativeOnly, OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as error:
            data = {"reason": str(error) if isinstance(error, NativeOnly) else "无法核实当前远端界面"}
            ok = False
        writer.write(json.dumps({"id": req_id, "ok": ok, "data": data}, ensure_ascii=False) + "\n")
        writer.flush()


def main(args, stream):
    try:
        return Control(read_request(args, stream)).run()
    except (NativeOnly, OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError) as error:
        return {"reason": str(error) if isinstance(error, NativeOnly) else "无法核实当前远端界面"}


if __name__ == "__main__":
    args = sys.argv[1:]
    if args == ["--serve"]:
        serve()
    elif args == ["--effort-probe"]:
        try:
            request = read_request(["-"], sys.stdin.buffer)
            if (request.get("op") != "read"
                    or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", request["sid"])):
                raise NativeOnly("请传入只读请求和 Claude 会话 UUID")
            request.pop("confirmation", None)
            report = main([json.dumps(request)], sys.stdin.buffer)
            view, sample = report.get("view", {}), report.get("sample", {})
            report = {key:view[key] for key in ("generation","model","modelSince","effort","effortConfig") if key in view} | {
                "status": {key:sample[key] for key in ("sid","model","effort","sample_ts","version") if key in sample}
            } if "view" in report else report
        except (ValueError, KeyError, TypeError):
            report = {"reason":"只读探测请求格式无效"}
        print(json.dumps(report))
    else:
        print(json.dumps(main(args, sys.stdin.buffer)))
