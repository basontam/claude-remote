"""在配置所挂载的 Claude 容器中读取、校验和保存用户级 Advisor 默认值。"""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

CACHE_KEYS = ("cachedGrowthBookFeatures", "cachedGrowthBookFeaturesAt", "cachedFeatureFlags",
              "cachedFeatureFlagsAt", "cachedExperimentFeatures")
GATES = ("CLAUDE_CODE_DISABLE_ADVISOR_TOOL", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
         "DISABLE_TELEMETRY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
         "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS",
         "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")


class Unavailable(ValueError):
    pass


def read_file(path, limit):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None, None
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise Unavailable("远端配置文件类型或大小不支持安全读取")
        raw = f.read(limit + 1)
        if len(raw) > limit:
            raise Unavailable("远端配置过大")
        return raw, info


def unique(items):
    data = dict(items)
    if len(data) != len(items):
        raise Unavailable("远端 JSON 含有重名字段，请先在远端核对")
    return data


def settings(config):
    raw, info = read_file(config / "settings.json", 2 * 1024 * 1024)
    obj = {} if raw is None else json.loads(raw, object_pairs_hook=unique)
    if not isinstance(obj, dict):
        raise Unavailable("远端 settings.json 不是 JSON 对象")
    model = obj.get("advisorModel")
    if "advisorModel" in obj and (not isinstance(model, str) or not MODEL.fullmatch(model)):
        raise Unavailable("远端已有无法识别的 advisorModel，请在原生设置核对")
    digest = hashlib.sha256(str(config).encode() + b"\0" + (raw if raw is not None else b"\xff")).hexdigest()
    return obj, info, digest


def probe_env(config, obj, work):
    # 仅复制功能缓存和模型策略，不复制账号凭据、项目记录、插件或钩子。
    shadow = work / "config"
    shadow.mkdir()
    global_path = config / ".claude.json"
    if not global_path.exists() and config == Path.home() / ".claude":
        global_path = Path.home() / ".claude.json"
    raw, _ = read_file(global_path, 16 * 1024 * 1024)
    metadata = json.loads(raw) if raw is not None else {}
    (shadow / ".claude.json").write_text(json.dumps({k: metadata[k] for k in CACHE_KEYS if k in metadata}))
    (shadow / "settings.json").write_text(json.dumps({k: obj[k] for k in ("advisorModel", "availableModels", "model") if k in obj}))
    user_env = obj.get("env", {})
    if not isinstance(user_env, dict):
        raise Unavailable("远端 env 设置格式异常")
    env = {k: str(os.environ.get(k, user_env.get(k))) for k in GATES if k in os.environ or k in user_env}
    enabled = {k for k,v in env.items() if v.lower() in ("1", "true", "yes", "on")}
    if "CLAUDE_CODE_DISABLE_ADVISOR_TOOL" in enabled:
        raise Unavailable("远端环境通过 CLAUDE_CODE_DISABLE_ADVISOR_TOOL 禁用了 Advisor")
    if enabled.intersection(("CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY")):
        raise Unavailable("当前远端模型提供方不支持 Claude Code Advisor")
    if (enabled.intersection(("DISABLE_TELEMETRY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"))
            and not enabled.intersection(("CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"))):
        raise Unavailable("远端已关闭 Advisor 需要的功能标志获取")
    if "ANTHROPIC_MODEL" in os.environ or "ANTHROPIC_MODEL" in user_env:
        env["ANTHROPIC_MODEL"] = str(os.environ.get("ANTHROPIC_MODEL", user_env.get("ANTHROPIC_MODEL")))
    # 只运行本地斜杠命令。禁用外联，探测结果不会代表账号有权实际调用模型。
    env.update(PATH=os.environ["PATH"], HOME=str(work), CLAUDE_CONFIG_DIR=str(shadow), LANG="C.UTF-8",
               ANTHROPIC_BASE_URL="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               HTTP_PROXY="http://127.0.0.1:1", ALL_PROXY="http://127.0.0.1:1",
               DISABLE_AUTOUPDATER="1", API_TIMEOUT_MS="1500")
    return env


def command(work, env, choice=None):
    action = "/advisor" if choice is None else "/advisor " + choice
    args = ["claude", "-p", action, "--no-session-persistence", "--setting-sources", "user",
            "--strict-mcp-config", "--output-format", "json"]
    p = subprocess.run(args, cwd=work, env=env, capture_output=True, text=True, timeout=15)
    if p.returncode:
        raise Unavailable("远端 CLI 未能离线执行原生 /advisor 命令")
    try:
        result = json.loads(p.stdout)["result"]
    except (ValueError, KeyError, TypeError):
        raise Unavailable("远端 CLI 返回了无法识别的 Advisor 回执") from None
    return result if isinstance(result, str) else ""


def menu(work, env):
    result = command(work, env)
    choices = re.search(r"(?im)^Usage: /advisor <([a-z0-9.|_-]+)>", result)
    label = re.search(r"(?im)^Advisor: ([^\r\n]{1,150})", result)
    if not choices or not label or "off" not in choices[1].split("|"):
        raise Unavailable("该容器的原生 /advisor 未返回可用菜单；请核对提供方、功能标志和远端 CLI 版本")
    return [k for k in choices[1].split("|") if k != "off"], label[1]


def commit(config, data, revision, writable):
    if not writable:
        raise Unavailable("容器中的配置挂载为只读")
    directory = os.open(config, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        _, info, current = settings(config)
        if revision != current:
            raise Unavailable("远端设置已改变，请重新读取后再应用")
        file = config / "settings.json"
        if info and (info.st_uid != os.geteuid() or not os.access(file, os.W_OK)):
            raise Unavailable("远端设置文件不属于当前用户或不可写")
        fd, name = tempfile.mkstemp(dir=config, prefix=".ttmux-advisor-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as tmp:
                os.fchmod(tmp.fileno(), stat.S_IMODE(info.st_mode) if info else 0o600)
                json.dump(data, tmp, ensure_ascii=False, indent=2, allow_nan=False)
                tmp.write("\n")
                tmp.flush()
                os.fsync(tmp.fileno())
            if settings(config)[2] != current:
                raise Unavailable("远端配置在保存期间改变，请重新读取")
            os.replace(name, file)
            os.fsync(directory)
        finally:
            Path(name).unlink(missing_ok=True)
    finally:
        os.close(directory)


def local(req):
    config = Path(req["config"])
    if not config.is_absolute() or config.resolve() != config or not config.is_dir():
        raise Unavailable("远端用户配置目录不存在或包含路径链接")
    obj, _, revision = settings(config)
    view = dict(scope=req["scope"], model=obj.get("advisorModel"), revision=revision, supported=False, reason="")
    if not req["writable"]:
        return dict(view, reason="容器配置挂载为只读")
    if req["op"] == "read":
        # 打开设置只读取持久化默认值。原生菜单和写入校验由用户主动触发。
        return dict(view, snapshot=True)
    if req["op"] not in ("options", "save"):
        raise Unavailable("未知的 Advisor 操作")
    if req["op"] == "save" and revision != req["revision"]:
        return dict(view, reason="远端设置已改变，请重新读取后再应用")
    version = subprocess.run(["claude", "--version"], capture_output=True, text=True, timeout=6).stdout
    match = re.match(r"(\d+\.\d+\.\d+)", version)
    view.update(version=match[1] if match else "", choices=[], native="")
    try:
        if not match or tuple(map(int, match[1].split("."))) < (2, 1, 260):
            raise Unavailable("当前 CLI 无法用非交互 /advisor 核验设置，需要 2.1.260 或更高版本")
        with tempfile.TemporaryDirectory(prefix="ttmux-advisor-") as folder:
            work = Path(folder)
            env = probe_env(config, obj, work)
            choices, native = menu(work, env)
            view.update(choices=choices, native=native)
            if req["op"] == "save":
                desired = req["model"]
                if desired is not None and desired not in choices:
                    raise Unavailable("所选模型不在当前远端原生菜单中")
                receipt = command(work, env, desired or "off")
                if "consent" in receipt.lower() or "/model fable" in receipt.lower():
                    raise Unavailable("原生 CLI 要求先在远端 /model fable 确认用量授权")
                if not (receipt.startswith("Advisor set to ") if desired else receipt == "Advisor disabled"):
                    raise Unavailable("远端 CLI 拒绝此选择，请核对模型白名单、授权或提供方")
                verified = json.loads((work / "config/settings.json").read_text())
                if verified.get("advisorModel") != desired:
                    raise Unavailable("原生 CLI 未保存所选默认值")
                _, native = menu(work, env)
                if (native.lower() == "off") != (desired is None):
                    raise Unavailable("原生 CLI 对所选默认值的回读不一致")
                if desired != obj.get("advisorModel"):
                    if desired is None:
                        obj.pop("advisorModel", None)
                    else:
                        obj["advisorModel"] = desired
                    commit(config, obj, revision, req["writable"])
                actual, _, updated = settings(config)
                if actual.get("advisorModel") != desired:
                    raise Unavailable("远端设置回读不一致，请重新读取")
                view.update(model=actual.get("advisorModel"), revision=updated, native=native)
            view["supported"] = True
    except Unavailable as exc:
        view["reason"] = str(exc)
    return view


def container(req, source):
    path = Path(req["config"])
    if not path.is_absolute() or path.resolve() != path:
        raise Unavailable("请配置绝对、无链接的 Claude 用户目录")
    docker = ["docker"] if os.geteuid() == 0 else ["sudo", "-n", "docker"]
    def output(*args):
        return subprocess.check_output(docker + list(args), stderr=subprocess.DEVNULL, text=True, timeout=8)
    matches = []
    for cid in output("ps", "--no-trunc", "-q").split():
        mounts = json.loads(output("inspect", "--format", "{{json .Mounts}}", cid))
        for m in mounts:
            src = Path(m["Source"])
            if m["Type"] == "bind" and src != Path("/") and path.is_relative_to(src):
                mounted = Path(m["Destination"]) / path.relative_to(src)
                if any(Path(n["Destination"]) != Path(m["Destination"]) and
                       mounted.is_relative_to(Path(n["Destination"])) and
                       Path(n["Destination"]).is_relative_to(Path(m["Destination"])) for n in mounts):
                    continue
                matches.append((cid, str(mounted), m["RW"]))
    if len(matches) != 1:
        raise Unavailable("未找到唯一挂载所选 Claude 配置目录的运行容器")
    cid, dest, rw = matches[0]
    req.update(config=dest, scope=str(path / "settings.json"), writable=rw)
    arg = base64.b64encode(json.dumps(req).encode()).decode()
    p = subprocess.run(docker + ["exec", "-i", cid, "python3", "-I", "-B", "-", arg],
                       input=source, capture_output=True, text=True, timeout=75)
    if p.returncode:
        raise Unavailable("无法用容器用户运行 Advisor 检查，请核对 Python 和 Claude CLI")
    return json.loads(p.stdout)


def reply(fn):
    try:
        result = fn()
    except Unavailable as exc:
        result = {"reason": str(exc), "supported": False}
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError):
        result = {"reason": "无法读取或核验远端配置，请检查连接、容器权限及 JSON 格式", "supported": False}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    reply(lambda: local(json.loads(base64.b64decode(sys.argv[1]))))
