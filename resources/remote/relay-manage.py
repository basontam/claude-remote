"""在远端宿主机或挂载 Claude 配置的容器中查询、安装和卸载 ttmux-relay.py。"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import zlib

CORE_HOOK_EVENTS = ("UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PermissionRequest", "PostCompact")
PREVIOUS_KEY = "_ttmux_previous_statusLine"
BOOTSTRAP = "import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))"


class Unavailable(ValueError):
    pass


def _read_regular(path: Path, limit: int):
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        fd = os.open(path, flags)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise Unavailable("远端配置文件类型或大小不支持安全读取")
        raw = f.read(limit + 1)
        if len(raw) > limit:
            raise Unavailable("远端配置文件过大")
        return raw


def _hook_is_ours(entry, command: str) -> bool:
    wait_cmd = command + " --approval-wait"
    return isinstance(entry, dict) and any(
        isinstance(h, dict) and h.get("command") in (command, wait_cmd)
        for h in entry.get("hooks", [])
    )


def _our_command(home_dir: Path) -> str:
    return "python3 " + shlex.quote(str(home_dir / ".ttmux" / "ttmux-relay.py"))


def inspect_local(home_dir: Path, expected_sha256: str = "", mode: str = "host", scope: str = "") -> dict:
    if not home_dir.is_absolute() or not home_dir.is_dir():
        raise Unavailable("远端用户目录不存在")
    relay_file = home_dir / ".ttmux" / "ttmux-relay.py"
    settings_file = home_dir / ".claude" / "settings.json"
    command = _our_command(home_dir)
    relay_raw = _read_regular(relay_file, 256 * 1024)
    settings_raw = _read_regular(settings_file, 2 * 1024 * 1024)
    if settings_raw is None:
        settings = {}
    else:
        try:
            settings = json.loads(settings_raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise Unavailable("远端 settings.json 格式异常，未作修改") from None
        if not isinstance(settings, dict):
            raise Unavailable("远端 settings.json 不是 JSON 对象")
    status_line = settings.get("statusLine")
    status_ok = isinstance(status_line, dict) and status_line.get("command") == command
    hooks = settings.get("hooks") if isinstance(settings.get("hooks"), dict) else {}
    hook_hits = sum(
        1 for ev in CORE_HOOK_EVENTS
        if isinstance(hooks.get(ev), list) and any(_hook_is_ours(e, command) for e in hooks[ev])
    )
    installed = bool(relay_raw is not None and status_ok and hook_hits >= 2)
    outdated = False
    if installed and expected_sha256 and relay_raw is not None:
        actual_sha = hashlib.sha256(relay_raw).hexdigest()
        outdated = actual_sha != expected_sha256 or hook_hits < len(CORE_HOOK_EVENTS)
    return {
        "supported": True,
        "installed": installed,
        "outdated": outdated,
        "mode": mode,
        "scope": scope or str(settings_file),
        "reason": "",
    }


def _atomic_write_text(path: Path, content: str, file_mode: int = 0o644):
    parent = path.parent
    if parent.is_symlink():
        raise Unavailable("目标目录为符号链接，拒绝写入")
    parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise Unavailable("目标文件为符号链接，拒绝写入")
    fd, tmp_name = tempfile.mkstemp(dir=parent, prefix=".ttmux-relay-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as tmp:
            if hasattr(os, "fchmod"):
                os.fchmod(tmp.fileno(), file_mode)
            tmp.write(content)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp_name, path)
    finally:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass


def _fallback_uninstall_settings(home_dir: Path):
    settings_file = home_dir / ".claude" / "settings.json"
    raw = _read_regular(settings_file, 2 * 1024 * 1024)
    if raw is None:
        return
    try:
        settings = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise Unavailable("远端 settings.json 格式异常，未作修改") from None
    if not isinstance(settings, dict):
        raise Unavailable("远端 settings.json 不是 JSON 对象")
    command = _our_command(home_dir)
    hooks = settings.get("hooks")
    if isinstance(hooks, dict):
        for ev in CORE_HOOK_EVENTS:
            entries = hooks.get(ev)
            if not isinstance(entries, list):
                continue
            kept = [e for e in entries if not _hook_is_ours(e, command)]
            if kept:
                hooks[ev] = kept
            else:
                hooks.pop(ev, None)
    current = settings.get("statusLine")
    if isinstance(current, dict) and current.get("command") == command:
        previous = settings.pop(PREVIOUS_KEY, None)
        if previous:
            settings["statusLine"] = previous
        else:
            settings.pop("statusLine", None)
    _atomic_write_text(settings_file, json.dumps(settings, indent=2, ensure_ascii=False) + "\n", 0o600)


def local_op(req: dict) -> dict:
    op = req.get("op")
    mode = req.get("mode") or "host"
    scope = req.get("scope") or ""
    expected_sha = req.get("relaySha256") or ""
    home_raw = req.get("home")
    home_dir = Path(home_raw) if home_raw else Path.home()
    if not home_dir.is_absolute() or home_dir.resolve() != home_dir or not home_dir.is_dir():
        raise Unavailable("远端用户目录不存在或包含符号链接")
    if op == "status":
        return inspect_local(home_dir, expected_sha, mode, scope)
    if req.get("writable") is False:
        raise Unavailable("远端 Claude 配置目录挂载为只读，无法自动修改")
    env = dict(os.environ, HOME=str(home_dir))
    relay_file = home_dir / ".ttmux" / "ttmux-relay.py"
    if op == "install":
        source = req.get("relaySource")
        if not isinstance(source, str) or not source.strip():
            raise Unavailable("缺少中继脚本内容")
        _atomic_write_text(relay_file, source if source.endswith("\n") else source + "\n", 0o644)
        p = subprocess.run([sys.executable or "python3", str(relay_file), "--install"], env=env, capture_output=True, text=True, timeout=15)
        if p.returncode != 0:
            msg = (p.stderr or p.stdout or "").strip().splitlines()
            raise Unavailable(msg[-1][:180] if msg else "远端中继安装命令执行失败")
        res = inspect_local(home_dir, expected_sha, mode, scope)
        if not res["installed"]:
            raise Unavailable("远端设置回读未确认中继生效，请检查 settings.json 权限")
        return res
    if op == "uninstall":
        if relay_file.is_file() and not relay_file.is_symlink():
            p = subprocess.run([sys.executable or "python3", str(relay_file), "--uninstall"], env=env, capture_output=True, text=True, timeout=15)
            if p.returncode != 0:
                msg = (p.stderr or p.stdout or "").strip().splitlines()
                raise Unavailable(msg[-1][:180] if msg else "远端中继卸载命令执行失败")
        else:
            _fallback_uninstall_settings(home_dir)
        res = inspect_local(home_dir, expected_sha, mode, scope)
        if res["installed"]:
            raise Unavailable("远端设置回读仍包含中继配置，请手动核对 settings.json")
        return res
    raise Unavailable("未知的中继管理操作")


def _tmux_version_supports_passthrough() -> bool:
    if not shutil.which("tmux"):
        return False
    try:
        out = subprocess.check_output(["tmux", "-V"], stderr=subprocess.DEVNULL, text=True, timeout=3).strip()
    except (OSError, subprocess.SubprocessError):
        return False
    m = re.search(r"(\d+)\.(\d+)", out)
    if not m:
        return False
    major, minor = int(m.group(1)), int(m.group(2))
    return major > 3 or (major == 3 and minor >= 3)


def _check_tmux_conf() -> str:
    conf = Path.home() / ".tmux.conf"
    try:
        raw = _read_regular(conf, 256 * 1024)
    except Unavailable:
        return "unknown"
    if raw is None:
        return "missing"
    text = raw.decode("utf-8", errors="ignore")
    state = "missing"
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m = re.search(r"\ballow-passthrough\s+(on|all|off)\b", stripped)
        if m:
            state = "on" if m.group(1) in ("on", "all") else "off"
    return state


def handle_tmux_passthrough(enable: bool) -> tuple[str, str]:
    if not shutil.which("tmux"):
        return "unknown", ""
    supported = _tmux_version_supports_passthrough()
    if not supported:
        return "unknown", "当前远端 tmux 版本低于 3.3，不支持 allow-passthrough"
    live_state = "unknown"
    try:
        p = subprocess.run(["tmux", "show-options", "-gv", "allow-passthrough"], capture_output=True, text=True, timeout=3)
        if p.returncode == 0:
            val = p.stdout.strip().lower()
            if val in ("on", "all"):
                live_state = "on"
            elif val == "off":
                live_state = "off"
    except (OSError, subprocess.SubprocessError):
        pass
    conf_state = _check_tmux_conf()
    if not enable:
        if live_state in ("on", "off"):
            return live_state, ""
        if conf_state in ("on", "off"):
            return conf_state, ""
        return "unknown", ""
    # enable == True: best-effort enable on active tmux server + persist to ~/.tmux.conf when unset
    live_enabled = live_state == "on"
    try:
        p = subprocess.run(["tmux", "set-option", "-g", "allow-passthrough", "on"], capture_output=True, text=True, timeout=3)
        if p.returncode == 0:
            live_enabled = True
    except (OSError, subprocess.SubprocessError):
        pass
    note = ""
    if conf_state == "missing":
        conf = Path.home() / ".tmux.conf"
        try:
            if not conf.is_symlink():
                with open(conf, "a", encoding="utf-8") as f:
                    f.write("\n# Claude Remote usage relay\nset -g allow-passthrough on\n")
                conf_state = "on"
                note = "已自动为 tmux 开启 allow-passthrough"
        except OSError:
            if live_enabled:
                note = "已为当前 tmux 开启 allow-passthrough（未能写入 ~/.tmux.conf）"
    elif conf_state == "off":
        note = "~/.tmux.conf 中显式关闭了 allow-passthrough，建议改为 on"
    elif live_enabled:
        note = "tmux allow-passthrough 已开启"
    final_state = "on" if (live_enabled or conf_state == "on") else ("off" if conf_state == "off" else "unknown")
    return final_state, note


def _find_container(config_path: Path):
    is_root = hasattr(os, "geteuid") and os.geteuid() == 0
    docker = ["docker"] if is_root else ["sudo", "-n", "docker"]
    def output(*args):
        return subprocess.check_output(docker + list(args), stderr=subprocess.DEVNULL, text=True, timeout=8)
    try:
        cids = output("ps", "--no-trunc", "-q").split()
    except (OSError, subprocess.SubprocessError):
        return None, docker
    matches = []
    if config_path.is_absolute() and config_path.exists() and config_path.resolve() == config_path:
        for cid in cids:
            try:
                mounts = json.loads(output("inspect", "--format", "{{json .Mounts}}", cid))
            except (OSError, ValueError, subprocess.SubprocessError):
                continue
            for m in mounts:
                src = Path(m.get("Source", ""))
                if m.get("Type") == "bind" and src != Path("/") and config_path.is_relative_to(src):
                    mounted = Path(m["Destination"]) / config_path.relative_to(src)
                    if any(
                        Path(n["Destination"]) != Path(m["Destination"])
                        and mounted.is_relative_to(Path(n["Destination"]))
                        and Path(n["Destination"]).is_relative_to(Path(m["Destination"]))
                        for n in mounts
                    ):
                        continue
                    matches.append((cid, str(mounted), bool(m.get("RW", True))))
    if len(matches) > 1:
        raise Unavailable("找到多个挂载同一 Claude 配置目录的运行容器，请使用手动安装命令")
    if len(matches) == 1:
        return matches[0], docker
    net = os.environ.get("TTMUX_RELAY_DOCKER_NETWORK")
    if net:
        try:
            net_cids = [c for c in output("ps", "--no-trunc", "-q", "--filter", f"network={net}").split() if c]
            if len(net_cids) == 1:
                cid = net_cids[0]
                home = output("exec", "--user", "1000:1000", cid, "sh", "-lc", 'printf %s "$HOME"').strip() or "/home/node"
                return (cid, str(Path(home) / ".claude"), True), docker
        except (OSError, subprocess.SubprocessError):
            pass
    return None, docker


def run_host(req: dict, self_source: bytes) -> dict:
    config_raw = req.get("config") or ""
    config_path = Path(config_raw) if config_raw else Path.home() / ".claude"
    match, docker = _find_container(config_path)
    if match is not None:
        cid, mounted_config, rw = match
        inner_home = str(Path(mounted_config).parent)
        inner_req = {
            "inner": True,
            "op": req.get("op"),
            "home": inner_home,
            "mode": "container",
            "scope": str(config_path / "settings.json") if config_path.exists() else str(Path(mounted_config) / "settings.json"),
            "writable": rw,
            "relaySha256": req.get("relaySha256") or "",
            "relaySource": req.get("relaySource") or "",
        }
        payload = base64.b64encode(zlib.compress(self_source)) + b"\n" + json.dumps(inner_req).encode("utf-8")
        p = subprocess.run(
            docker + ["exec", "-i", cid, "python3", "-I", "-B", "-c", BOOTSTRAP],
            input=payload,
            capture_output=True,
            timeout=25,
        )
        if p.returncode != 0:
            raise Unavailable("无法在远端 Claude 容器内执行中继管理，请检查容器与 Python3 环境")
        try:
            res = json.loads(p.stdout.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise Unavailable("远端容器未返回有效的中继状态") from None
    else:
        if config_path.exists() and Path("/usr/local/bin/run-managed-claude").exists() and str(config_path).startswith("/opt/claude-code/"):
            raise Unavailable("未检测到正在运行的托管 Claude 容器，请先打开或连接一个远端会话后再开启")
        home_dir = config_path.parent if (config_path.exists() and config_path.name == ".claude") else Path.home()
        res = local_op({
            "op": req.get("op"),
            "home": str(home_dir),
            "mode": "host",
            "scope": str(home_dir / ".claude" / "settings.json"),
            "writable": True,
            "relaySha256": req.get("relaySha256") or "",
            "relaySource": req.get("relaySource") or "",
        })
    if res.get("supported"):
        pt, note = handle_tmux_passthrough(enable=(req.get("op") == "install" and bool(res.get("installed"))))
        res["passthrough"] = pt
        if note:
            res["tmuxNote"] = note
    return res


def main():
    try:
        raw = sys.stdin.buffer.read()
        req = json.loads(raw.decode("utf-8"))
        if req.get("inner"):
            result = local_op(req)
        else:
            self_b64 = req.pop("_self", "")
            self_source = base64.b64decode(self_b64) if self_b64 else b""
            result = run_host(req, self_source)
    except Unavailable as exc:
        result = {"supported": False, "installed": False, "reason": str(exc)}
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError):
        result = {"supported": False, "installed": False, "reason": "远端用量中继检查失败，请确认 SSH 连接与 Python3 环境"}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
