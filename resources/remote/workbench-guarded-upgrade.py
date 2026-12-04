#!/usr/bin/python3 -I
"""由管理员安装，与受管升级器共用锁和回滚流程。只接受版本号。"""
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

CONTROLLER = Path(os.environ.get("SERVERSYNC_RUNTIME_UPGRADE_HELPER", "/usr/local/sbin/claude-runtime-upgrade"))
BACKUPS = Path("/opt/claude-code/.runtime-backups")
HOME = "/opt/claude-code/home"
WORK = "/opt/claude-code/workspace"
TMP = "/data-disk/claude-tmp"


def call(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True).stdout


def idle(cid):
    rows = call("/usr/bin/docker", "top", cid, "-eo", "pid,args").splitlines()[1:]
    commands = [line.strip().split(maxsplit=1)[1] for line in rows]
    # 此受管容器的常驻进程只有 init 和 sleep；其它命令可能是别的设备在工作。
    if not (len(commands) == 2 and any(c in ("sleep infinity", "/bin/sleep infinity") for c in commands)
            and any(re.fullmatch(r"(?:/[^ ]*/)?(?:docker-init|tini) -- (?:/bin/)?sleep infinity", c) for c in commands)):
        raise RuntimeError("远端存在活跃任务或无法识别的进程，请在任务结束后重试")


def mounts(cid):
    raw = call("/usr/bin/docker", "inspect", "--format", "{{json .Mounts}}", cid)
    mounted = json.loads(raw)
    binds = {m["Destination"]: m["Source"] for m in mounted if m["Type"] == "bind" and m["RW"]}
    if (binds.get("/home/node") != HOME or binds.get("/workspace") != WORK
            or (any(m["Destination"] == "/tmp" for m in mounted) and binds.get("/tmp") != TMP)):
        raise RuntimeError("项目、会话或临时目录挂载异常")
    return binds


def take_backup(binds):
    BACKUPS.mkdir(mode=0o700,exist_ok=True)
    perms = BACKUPS.lstat()
    if not stat.S_ISDIR(perms.st_mode) or perms.st_uid or perms.st_mode & 0o077:
        raise RuntimeError("回滚目录必须由 root 私有")
    sources = [x.lstrip("/") for x in binds.values()]
    size = sum(int(call("/usr/bin/du","-sb","--","/"+p).split()[0]) for p in sources)
    if shutil.disk_usage(BACKUPS).free < size * 1.04 + 1024**3:
        raise RuntimeError("备份空间不足，旧容器仍可继续使用")
    folder = Path(tempfile.mkdtemp(prefix="upgrade-",dir=BACKUPS))
    archive = folder / "mounts.tar"
    call("/usr/bin/tar","--acls","--xattrs","--sparse","--numeric-owner","-cf",str(archive),"-C","/","--",*sources)
    verify_archive(archive)
    with archive.open("rb") as fd:
        os.fsync(fd.fileno())
    return archive


def verify_archive(archive):
    call("/usr/bin/tar","--acls","--xattrs","--numeric-owner","-df",str(archive),"-C","/")


def load_controller():
    for p in (CONTROLLER, *CONTROLLER.parents):
        st = p.lstat()
        if st.st_uid or st.st_mode & 0o022 or stat.S_ISLNK(st.st_mode):
            raise RuntimeError("受管升级器所有者或权限不正确")
    # 只在已经核实停机和回滚调用顺序的受管实现上插入保护。
    known = {"0c953f6e0de8f01b9eb16f1976dd2fdf1f9d6789e385fad10115cdb30a0249fc",
             "1cb33a50cc99dbc676122005a3ee977eaf349096c1fe38c6aa476a741ace72cc"}
    if hashlib.sha256(CONTROLLER.read_bytes()).hexdigest() not in known:
        raise RuntimeError("此受管升级器版本需要核实停机保护兼容性")
    sys.dont_write_bytecode = True
    loader = importlib.machinery.SourceFileLoader("claude_managed_upgrade",str(CONTROLLER))
    spec = importlib.util.spec_from_loader(loader.name,loader)
    module = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = module
    loader.exec_module(module)
    return module


def install_guards(controller, expected):
    original_docker = controller.docker
    original_verify = controller.verify_replacement
    original_candidate = controller.probe_candidate
    saved = {}
    def candidate(ref):
        version = original_candidate(ref)
        if version != expected:
            raise RuntimeError("实际候选镜像版本与用户确认的版本不同")
        return version
    def docker(args, **kwargs):
        if args[:3] == ["stop","--time","30"] and not saved.get("stopped"):
            cid = args[3]
            binds = mounts(cid)
            idle(cid)
            controller.stage("backup","正在备份项目与会话并逐项比对")
            archive = take_backup(binds)
            idle(cid)
            try:
                original_docker(["pause",cid])
                idle(cid)
                verify_archive(archive)
                saved.update(archive=archive,binds=binds,original=cid)
                # 暂停期间 Docker 拒绝新 exec，停止操作交给 Docker 原子处理。
                result = original_docker(args,**kwargs)
                saved["stopped"] = True
                return result
            finally:
                if not saved.get("stopped"):
                    # 信号可能在 Docker 已经暂停或停止原容器、控制器尚未收到回执时抵达。
                    state = original_docker(["inspect","--format","{{.State.Status}}",cid]).strip()
                    if state == "paused":
                        original_docker(["unpause",cid])
                    elif state == "exited":
                        controller.stage("rollback","停止回执中断，正在恢复原容器")
                        original_docker(["start",cid])
        return original_docker(args,**kwargs)
    def verify(cid,version,ip):
        original_verify(cid,version,ip)
        if cid == saved.get("original"):
            return
        if not saved.get("stopped") or saved["binds"] != mounts(cid):
            raise RuntimeError("替换后的持久化挂载与原容器不一致")
        verify_archive(saved["archive"])
        controller.stage("verify","项目、历史和持久化目录已与备份复核")
    controller.probe_candidate = candidate
    controller.docker = docker
    controller.verify_replacement = verify


def main():
    args = sys.argv[1:]
    checking = args == ["--check"]
    if len(args) == 2 and args[0] == "--upgrade-v2":
        expected = args[1]
    elif len(args) == 1:
        expected = args[0]
    else:
        expected = ""
    if os.geteuid() or (not checking and not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+",expected)):
        raise ValueError("需要由受管安装以 root 身份执行，并指定已确认的版本号")
    os.umask(0o077)
    controller = load_controller()
    if checking:
        snapshot,_=controller.preflight()
        mounts(snapshot.container_id)
        try:
            idle(snapshot.container_id)
            busy=False
        except RuntimeError:
            busy=True
        print(json.dumps({"protected":True,"busy":busy,"version":snapshot.version,
                          "protocol":2,"capabilities":["interrupted-stop-rollback","verified-tmp-bind"]}))
        return 0
    install_guards(controller,expected)
    sys.argv[1:] = ["--upgrade"]
    return controller.main()


if __name__ == "__main__":
    sys.exit(main())
