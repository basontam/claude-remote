"""在 root 私有临时目录中运行，使用缓存的两个真实镜像和受管控制器的升级、回滚函数。"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
MARK = ROOT.name
assert ROOT.parent == Path("/tmp") and re.fullmatch(r"ttmux-upgrade-qa-[a-zA-Z0-9]{8}", MARK)
assert ROOT.stat().st_uid == 0 and ROOT.stat().st_mode & 0o077 == 0
LABEL = "ttmux.upgrade.qa=" + MARK
DOCKER = "/usr/bin/docker"
SESSION = str(uuid.uuid5(uuid.NAMESPACE_OID, MARK))
HISTORY = ROOT / "profile/.claude/projects/-workspace" / (SESSION + ".jsonl")
PROJECT = ROOT / "workspace/项目.txt"


def docker(*args):
    return subprocess.check_output([DOCKER, *args], text=True, timeout=100).strip()


def load(name):
    spec = importlib.util.spec_from_file_location("fixture_" + name, ROOT / ("resources/remote/" + name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def owned(cid):
    assert re.fullmatch("[a-f0-9]{64}", cid)
    assert docker("inspect", "-f", '{{index .Config.Labels "ttmux.upgrade.qa"}}', cid) == MARK
    return cid


def containers(*args):
    return docker("ps", *args, "--no-trunc", "-q", "--filter", "label=" + LABEL).splitlines()


def create(image, work):
    return docker("create", "--label", LABEL, "--init", "--network", "none", "--read-only",
                  "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
                  "--entrypoint", "/bin/sleep", "-v", str(ROOT/"profile") + ":/home/node",
                  "-v", str(work) + ":/workspace", image, "infinity")


def version(cid):
    text = docker("exec", owned(cid), "/usr/local/bin/claude", "--version")
    return re.search(r"\b\d+\.\d+\.\d+\b", text)[0]


def init():
    for p in (HISTORY.parent, PROJECT.parent, ROOT/"wrong-work"):
        p.mkdir(parents=True)
    request = str(uuid.uuid4())
    common = dict(sessionId=SESSION, cwd="/workspace", isSidechain=False, timestamp="2026-11-30T00:00:00.000Z")
    history = [dict(common, uuid=request, parentUuid=None, type="user", message=dict(role="user",content="隔离验收")),
               dict(common, uuid=str(uuid.uuid4()), parentUuid=request, type="assistant",
                    message=dict(role="assistant",content=[dict(type="text",text="原会话记录")]))]
    HISTORY.write_text("".join(json.dumps(row,ensure_ascii=False)+"\n" for row in history),encoding="utf8")
    PROJECT.write_text("原项目\n", encoding="utf8")
    new = docker("image","inspect","-f","{{.Id}}","claude-code-uk:latest")
    tags = docker("image","ls","--filter","reference=claude-code-uk:rollback-*","--format","{{.Repository}}:{{.Tag}}").splitlines()
    old = next(image for tag in tags if (image := docker("image","inspect","-f","{{.Id}}",tag)) != new)
    cid = create(old, PROJECT.parent)
    docker("start",owned(cid))
    probe = docker("run","--rm","--label",LABEL,"--read-only","--tmpfs","/tmp","--user","1000:1000",
                   "--cap-drop","ALL","--network","none","--entrypoint","/usr/local/bin/claude",new,"--version")
    info = dict(cid=cid, old=old, new=new, before=version(cid), after=re.search(r"\b\d+\.\d+\.\d+\b",probe)[0])
    assert tuple(map(int,info["before"].split("."))) < tuple(map(int,info["after"].split(".")))
    (ROOT/"fixture.json").write_text(json.dumps(info))
    for action in ("release", "guard"):
        wrapper = ROOT / action
        wrapper.write_text(f'#!/bin/sh\nexec /usr/bin/python3 -BI {__file__} {action} "$@"\n')
        wrapper.chmod(0o700)
    return info


def snapshot():
    history_hash = hashlib.sha256(HISTORY.read_bytes()).hexdigest()
    project_hash = hashlib.sha256(PROJECT.read_bytes()).hexdigest()
    running = []
    for cid in containers():
        paths = ["/home/node/.claude/projects/-workspace/"+SESSION+".jsonl","/workspace/项目.txt"]
        rows = docker("exec",owned(cid),"sha256sum","--",*paths).splitlines()
        assert [row.split()[0] for row in rows] == [history_hash, project_hash]
        running.append(dict(id=cid, version=version(cid)))
    return dict(running=running, sessionId=SESSION, verifiedInside=len(running),
                historySha256=history_hash,projectSha256=project_hash,
                attempts=len((ROOT/"attempts").read_text().splitlines()) if (ROOT/"attempts").exists() else 0,
                backups=len(list((ROOT/"backups").glob("upgrade-*/mounts.tar"))))


def upgrade(guard, info, args, mode):
    ctl = guard.load_controller()
    previous = owned(info["cid"])
    with (ROOT/"attempts").open("a") as f:
        print(mode,file=f)
    # 部署侧的网络、标签、注册和服务命令全部替换，限制 Docker 写操作只能指向本次标签。
    def command(args, **kwargs):
        if args[:1] == ["tag"]:
            return ""
        if args[:2] == ["network","disconnect"]:
            owned(args[-1])
            return ""
        assert args[:-1] in (["stop","--time","30"], ["stop","--time","15"], ["start"], ["rm"],
                             ["pause"], ["unpause"], ["inspect","--format","{{.State.Status}}"]), args
        owned(args[-1])
        answer = docker(*args)
        if mode == "stop-interrupt" and args[:3] == ["stop","--time","30"]:
            os.kill(os.getpid(),signal.SIGTERM)
        return answer

    def run(args, **kwargs):
        if args == [ctl.RECOVERY_CHECK,"--check"]:
            return ""
        assert args[0] == ctl.DOCKER
        return command(args[1:], **kwargs)

    def verify(cid, required, ip):
        assert version(cid) == required
        if mode == "interrupt":
            os.kill(os.getpid(), signal.SIGTERM)
        if mode == "success":
            (ROOT/"verifying").touch()
            deadline = time.monotonic() + 60
            while not (ROOT/"release-job").exists():
                if time.monotonic() >= deadline:
                    raise RuntimeError("隔离验收等待重连超时")
                time.sleep(0.1)

    ctl.IMAGE, ctl.LOCK_PATH = info["new"], ROOT/"controller.lock"
    ctl.preflight = lambda: (ctl.RuntimeSnapshot(previous,info["old"],version(previous),{}),info["new"])
    ctl.expected_egress_ip = lambda: ""
    ctl.probe_candidate = lambda ref: info["after"] if ref == info["new"] else None
    ctl.stop_recovery = lambda: False
    ctl.start_recovery = lambda active: None
    ctl.service_is_active = lambda name: True
    ctl.preserve_rollback_image = lambda snap,tag: info["old"]
    ctl.disconnect_if_still_attached = lambda cid: False
    ctl.create_replacement = lambda snap,name: create(info["new"], ROOT/"wrong-work" if mode=="mount-failure" else PROJECT.parent)
    ctl.verify_replacement = verify
    ctl.observe_and_rebind = ctl.lifecycle_command = ctl.wait_for_bridge = lambda *args: None
    ctl.network_members = lambda: set(containers())
    ctl.read_json = lambda path: {"state":"ready"}
    ctl.docker, ctl.run = command, run
    guard.load_controller = lambda: ctl
    sys.argv[1:] = args
    raise SystemExit(guard.main())


def main():
    action, *args = sys.argv[1:]
    if action == "init":
        return init()
    if action == "cleanup":
        for cid in containers("-a"):
            docker("rm","-f",owned(cid))
        assert not containers("-a")
        return {"remainingContainers":0}
    info = json.loads((ROOT/"fixture.json").read_text())
    if action == "snapshot":
        return snapshot()
    if action == "mode":
        assert args[0] in ("success","mount-failure","interrupt","stop-interrupt")
        (ROOT/"mode").write_text(args[0])
        return args[0]
    if action == "continue":
        (ROOT/"release-job").touch()
        return True
    if action == "release":
        assert args == ["--check-release"]
        print("CRW_RESULT="+json.dumps(dict(from_version=info["before"],to_version=info["after"],status="update_available")))
        return
    if action == "guard":
        guard = load("workbench-guarded-upgrade")
        guard.HOME,guard.WORK,guard.BACKUPS = str(ROOT/"profile"),str(PROJECT.parent),ROOT/"backups"
        if args == ["--check"]:
            cid = owned(info["cid"])
            ctl = guard.load_controller()
            ctl.preflight = lambda: (ctl.RuntimeSnapshot(cid,info["old"],version(cid),{}),info["new"])
            guard.load_controller = lambda: ctl
            sys.argv[1:] = args
            raise SystemExit(guard.main())
        assert args == ["--upgrade-v2",info["after"]]
        return upgrade(guard, info, args, (ROOT/"mode").read_text())
    if action in ("job","hold-ack"):
        runtime = load("workbench-runtime")
        runtime.ROOT,runtime.HELPER,runtime.GUARD = ROOT/"jobs",str(ROOT/"release"),str(ROOT/"guard")
        sys.argv[1:] = args
        if args[0] == "start":
            sys.argv.extend([info["after"],str(ROOT/"profile/.claude")])
        result = runtime.main()
        if action == "hold-ack":
            print("已提交，测试连接暂缓回执",flush=True)
            # 客户端将在读回执前关闭这条 SSH，再用新连接按同一 ID 查询。
            for _ in range(600):
                if (ROOT/"release-job").exists():
                    break
                time.sleep(0.1)
        return result
    raise ValueError(action)


if __name__=="__main__":
    value=main()
    if value is not None:
        print(json.dumps(value,ensure_ascii=False))
