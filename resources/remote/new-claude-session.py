"""通过远端部署提供的容器入口，在独立的 tmux 终端里启动具名会话。"""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
import uuid
from itertools import islice
from pathlib import Path, PurePosixPath

WRAPPER = "/usr/local/bin/claude-managed"
MANAGED_WRAPPER = "/usr/local/bin/claude-managed"
SESSION_ENTRY = "/usr/local/bin/serversync-session"
DEFAULT_MANAGED_ROOT = "/opt/claude-code/workspace"


def session_names(sid):
    # 旧名称丢失了别名的大小写和部分标点。由 tmux 在远端比对启动参数，只回传匹配位。
    runtime = r"exec (/usr/local/bin/claude-managed|sudo -n /usr/local/bin/run-managed-claude [^;]+)"
    resume = runtime + " --resume '" + sid + "'"
    fmt = "#{m/ri:" + resume + ",#{pane_start_command}} #{session_name}"
    listing = subprocess.run(["tmux", "list-panes", "-a", "-F", fmt], capture_output=True, text=True,
                             env={**os.environ, "LC_ALL": "C"})
    if listing.returncode:
        error = listing.stderr.strip()
        if error.startswith("no server running on ") or (
                error.startswith("error connecting to ") and error.endswith(" (No such file or directory)")):
            return set()
        raise RuntimeError(error or "无法读取远端 tmux 列表")
    matches = set()
    for row in listing.stdout.splitlines():
        resumed, name = row.split(" ", 1)
        if not name.lower().endswith("--" + sid):
            old = re.fullmatch(r"serversync-([a-z0-9_-]+)-claude-([a-f0-9]{12})", name)
            if not old:
                continue
            digest = hashlib.sha256((old[1] + "\n" + sid).encode()).hexdigest()[:12]
            if resumed != "1" and digest != old[2]:
                continue
        matches.add(name)
    return matches


MODEL = re.compile(r"(?:claude-(?:opus|sonnet|haiku|fable)-[0-9]{1,2}(?:-[0-9]{1,2})?(?:(?:-|@)[0-9]{8})?|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?")
MODES = ("default", "manual", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk")
EFFORTS = ("low", "medium", "high", "xhigh", "max", "auto")


def read_settings(path):
    # 区分缺省和读取失败，避免把权限错误或无效 JSON 显示为默认。
    try:
        resolved = path.resolve(strict=True)
    except FileNotFoundError:
        if path.resolve() != path:
            raise ValueError("配置路径包含符号链接")
        return {}
    if resolved != path:
        raise ValueError("配置路径包含符号链接")
    with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("配置不是普通文件")
        raw = stream.read(131073)
    value = json.loads(raw) if len(raw) <= 131072 else None
    if not isinstance(value, dict):
        raise ValueError("无效的配置文档")
    return value


def configured_controls(config, project, managed, launch, env, read, mounted):
    # 只看公开设置，不读取认证文件、历史记录或终端内容。
    remote = read(config / "remote-settings.json")
    layers = [remote] if remote else []
    if managed and not remote:
        fragments = managed / "managed-settings.d"
        if fragments.is_symlink():
            return None
        if fragments.is_dir():
            files = list(islice(fragments.iterdir(), 33))
            if len(files) > 32:
                return None
            layers.extend(read(p) for p in sorted(files, reverse=True)
                          if not p.name.startswith(".") and p.suffix == ".json")
        layers.append(read(managed / "managed-settings.json"))
    managed_layers = tuple(layers)
    settings = launch.get("--settings")
    if settings:
        if settings.lstrip().startswith("{"):
            value = json.loads(settings)
        else:
            path = PurePosixPath(settings)
            # 启动参数可指向任意文件，只打开明确命名的设置 JSON。
            if ".." in path.parts or not re.fullmatch(r"(?:managed-)?settings(?:[.-][a-zA-Z0-9_-]+)*\.json", path.name):
                return None
            value = read(mounted(str(path.parent)) / path.name if path.is_absolute() else project / settings)
        if isinstance(value, dict):
            layers.append(value)
    sources = launch.get("--setting-sources", "local,project,user").split(",")
    user = read(config / "settings.json") if "user" in sources else None
    for scope, path in (("local", project / ".claude/settings.local.json"),
                        ("project", project / ".claude/settings.json")):
        if scope in sources:
            value = read(path)
            permissions = value.get("permissions")
            if isinstance(permissions, dict) and permissions.get("defaultMode") in ("auto", "bypassPermissions"):
                value["permissions"] = {k: v for k, v in permissions.items() if k != "defaultMode"}
            layers.append(value)
    if user is not None:
        layers.append(user)

    def mapping(value):
        return value if isinstance(value, dict) else {}

    result = {}
    # 受管清单优先且独立生效，普通层按顺序合并；空清单仍有明确含义。
    managed_lists = [layer["availableModels"] for layer in managed_layers
                     if isinstance(layer.get("availableModels"), list)]
    lists = managed_lists[:1] or [layer["availableModels"] for layer in layers
                                if isinstance(layer.get("availableModels"), list)]
    if lists:
        candidates = dict.fromkeys(value for items in lists for value in items
                                   if isinstance(value, str) and len(value) <= 64 and MODEL.fullmatch(value))
        result["modelOptions"] = list(islice(candidates, 32))
    permissions = [mapping(layer.get("permissions")) for layer in layers]
    mode = launch.get("--permission-mode") or next(
        (p["defaultMode"] for p in permissions if p.get("defaultMode") in MODES), None)
    if mode in MODES and not (
        mode == "bypassPermissions" and any(p.get("disableBypassPermissionsMode") == "disable" for p in permissions)
        or mode == "auto" and any(layer.get("disableAutoMode") == "disable" for layer in layers)
    ):
        result["mode"] = mode

    def setting(key):
        return next((layer[key] for layer in layers if key in layer), None)

    def environment(key):
        return env.get(key) or next((mapping(layer.get("env"))[key] for layer in layers
                                    if key in mapping(layer.get("env"))), None)

    model_sources = (launch.get("--model"), environment("ANTHROPIC_MODEL"), setting("model"),
                     environment("ANTHROPIC_DEFAULT_MODEL"))
    model = next((value for value in model_sources if value is not None), None)
    if isinstance(model, str) and MODEL.fullmatch(model):
        result["model"] = model
    elif all(value is None for value in model_sources):
        result["modelDefault"] = True
    effort = environment("CLAUDE_CODE_EFFORT_LEVEL")
    if effort is None:
        effort = launch.get("--effort")
    explicit_effort = effort is not None
    if not explicit_effort:
        canonical = re.sub(r"(?:(?:-|@)[0-9]{8})?(?:\[1m\])?$", "", result.get("model", ""))
        version = re.fullmatch(r"claude-(?:opus|sonnet|haiku|fable)-([0-9]+)(?:-([0-9]+))?", canonical)
        modern = version and (int(version[1]), int(version[2] or 0)) >= (5, 5)
        for layer in layers:
            entries = mapping(layer.get("modelSettings"))
            entry = mapping(entries.get(result.get("model"), entries.get(canonical)))
            explicit_effort |= ("effortLevel" in layer or "effortLevel" in entry
                                or (not canonical and bool(entries)))
            effort = entry.get("effortLevel")
            if effort not in EFFORTS and not (modern and layer is user):
                effort = layer.get("effortLevel")
            if effort in EFFORTS:
                break
    if effort in EFFORTS:
        result["effort"] = effort
    elif effort == "unset" or not explicit_effort:
        result["effortDefault"] = True
    return result


def docker_pane_process(pane_pid, session_id, runtime, proc=Path("/proc")):
    # sudo 可能派生监控进程，沿 pane 子进程树查找带同一新建标识的 docker exec。
    pending = [pane_pid]
    matches = []
    for _ in range(40):
        if not pending:
            break
        pid = pending.pop(0)
        try:
            pending.extend((proc / pid / "task" / pid / "children").read_text().split())
        except OSError:
            pass
        try:
            _, _, _, cli = runtime["docker_launch"](runtime["arguments"](pid))
            launch = runtime["effort_launch_options"](cli)
            if launch.get("--session-id") == session_id and "--resume" not in launch and "-r" not in launch:
                matches.append(pid)
        except (ValueError, OSError, IndexError):
            continue
    if not pending and len(matches) == 1:
        return matches[0]


def creation_catalog(req, pid, pane, runtime, inspected, expected_title=None):
    # 只提取版本和当前原生型号，终端内容及账户资料不随创建响应传回。
    try:
        pane_id, x, y = pane
        try:
            capture = runtime["tmux"]("capture-pane", "-e", "-p", "-t", pane_id)
        except subprocess.SubprocessError:
            capture = ""
        styled = capture.split("\n")
        lines = runtime["SGR"].sub("", capture).rstrip().split("\n")
        version = runtime["cli_version"](lines, {})
        scoped = runtime["deployment_catalog"](req, pid, version, launch_info=inspected)
        if not scoped or runtime["arguments"](pid) != inspected[0]:
            return {}
        result = {"catalogScope": scoped[0]}
        screen = runtime["analyze_screen"](lines, x, y, styled, expected_title=expected_title)
        prompt_y = y if screen.get("phase") == "idle" else None
        model = runtime["current_model"](lines, screen, {}, req["sid"], prompt_y=prompt_y)
        if model:
            result["catalogModel"] = model
        return result
    except (ValueError, OSError, IndexError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        return {}


def initial_controls(session_id, pane_pid, runtime, pane=None):
    if not runtime:
        return
    try:
        pid = docker_pane_process(pane_pid, session_id, runtime)
        if pid is None:
            return
        req = {"sid": session_id, "config": "/opt/claude-code/home/.claude"}
        _, _, _, cli = runtime["docker_launch"](runtime["arguments"](pid))
        # 自定义启动设置仍可提示配置，但现有 scope 规则不为它签发缓存范围。
        verify_catalog = pane is not None and "--settings" not in runtime["effort_launch_options"](cli)
        inspected = runtime["container_launch"](req, pid, effort_read=True, catalog=verify_catalog)
        args, (_, config, project), mounts = inspected[:3]
        _, options, _, cli = runtime["docker_launch"](args)
        launch = runtime["effort_launch_options"](cli)
        if launch.get("--session-id") != session_id or "--resume" in launch or "-r" in launch:
            return
        env = dict(value.split("=", 1) for flag, value in options if flag in ("-e", "--env"))
        try:
            controls = configured_controls(config, project, mounts.get("/etc/claude-code"), launch, env,
                                           read_settings, lambda path: runtime["mounted_path"](path, mounts))
        except (ValueError, OSError, TypeError, RuntimeError):
            controls = None
        reply = {"initialControls": controls} if controls is not None else {}
        if controls is not None and "--dangerously-skip-permissions" in cli:
            # 该标志与配置限制可能冲突，留给会话实测确认。
            controls.pop("mode", None)
        if verify_catalog:
            reply.update(creation_catalog(req, pid, pane, runtime, inspected, expected_title=launch.get("--name")))
        return reply
    except (ValueError, OSError, IndexError, TypeError, RuntimeError, subprocess.SubprocessError):
        # 配置提示失败时仍保留已成功启动的终端。
        return None


def create(session_id, title, runtime=None):
    if str(uuid.UUID(session_id)) != session_id or not 0 < len(title.strip()) <= 120 or not title.isprintable():
        raise ValueError("会话名称或标识无效")
    name = "ttmux-claude--" + session_id

    def live_pane(name):
        pane = subprocess.run(["tmux", "display-message", "-p", "-t", "=" + name + ":", "#{session_name}:#{pane_dead}:#{pane_pid}:#{pane_id}:#{cursor_x}:#{cursor_y}"],
                              capture_output=True, text=True, check=False)
        prefix = name + ":0:"
        row = pane.stdout.strip()
        match = re.fullmatch(r"(\d+):(%\d+):(\d+):(\d+)", row[len(prefix):]) if row.startswith(prefix) else None
        if pane.returncode == 0 and match:
            return match[1], (match[2], int(match[3]), int(match[4]))

    existing = session_names(session_id)
    if len(existing) > 1:
        raise RuntimeError("多个 tmux 匹配所选 Claude 会话，请明确选择")
    if existing:
        if not live_pane(existing.pop()):
            raise RuntimeError("原远端终端已退出")
        return
    started_via_v1 = False
    started = None
    if Path(SESSION_ENTRY).is_file() and os.access(SESSION_ENTRY, os.X_OK):
        v1 = subprocess.run(
            [SESSION_ENTRY, "new", "managed", session_id, DEFAULT_MANAGED_ROOT, "--name=" + title],
            capture_output=True, text=True,
        )
        if v1.returncode == 0:
            started_via_v1 = True
        elif "Invalid session command" not in (v1.stderr or ""):
            raise RuntimeError((v1.stderr or v1.stdout or "无法通过共享会话协议新建远端会话").strip())
    if not started_via_v1:
        wrapper = next((path for path in (MANAGED_WRAPPER, WRAPPER) if os.access(path, os.X_OK)), None)
        if wrapper is None:
            raise RuntimeError("未找到远端 Claude 容器入口")
        # 正式入口只调用一次；容器沿用直接启动时的配置，启动错误由终端存活检查报告。
        started = subprocess.run(["tmux", "new-session", "-d", "-s", name,
                                  wrapper, "--session-id", session_id, "--name=" + title],
                                 capture_output=True, text=True)
        if started.returncode and not live_pane(name):
            raise RuntimeError(started.stderr.strip() or "无法新建远端终端")
        time.sleep(1)
    pane = live_pane(name)
    if not pane:
        raise RuntimeError("容器入口已退出，请检查远端运行环境")
    if started_via_v1 or (started is not None and started.returncode == 0):
        # 隐藏独立会话底部绿条 tmux 状态栏，既与接回会话一致，又为小屏终端腾出 1 行可见高度。
        if not started_via_v1:
            subprocess.run(["tmux", "set-option", "-t", "=" + name, "status", "off"],
                           capture_output=True, text=True, check=False)
        if runtime:
            # 容器内 Claude 首屏常需 1.5~3.5s：短轮询等待 docker 进程与首屏就绪，降低首次附着与首读竞态。
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                ready_pid = docker_pane_process(pane[0], session_id, runtime)
                if ready_pid is not None:
                    try:
                        capture = runtime["tmux"]("capture-pane", "-e", "-p", "-t", pane[1][0])
                        styled = capture.split("\n")
                        lines = runtime["SGR"].sub("", capture).rstrip().split("\n")
                        current_pane = live_pane(name)
                        if current_pane:
                            pane = current_pane
                        if runtime["analyze_screen"](
                            lines, pane[1][1], pane[1][2], styled, expected_title=title.strip()
                        ).get("phase") != "unknown":
                            break
                    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
                        pass
                time.sleep(0.25)
                current_pane = live_pane(name)
                if not current_pane:
                    raise RuntimeError("容器入口已退出，请检查远端运行环境")
                pane = current_pane
        return initial_controls(session_id, pane[0], runtime, pane[1])


if __name__ == "__main__":
    try:
        reply = create(*sys.argv[1:], runtime=globals().get("control_runtime"))
        print(json.dumps(reply or {}))
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
