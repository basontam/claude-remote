"""通过系统受管升级器查询、启动和恢复同一个升级作业。仅写入当前 SSH 用户的私有状态目录。"""
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

HELPER = os.environ.get("SERVERSYNC_RUNTIME_UPGRADE_HELPER", "/usr/local/sbin/claude-runtime-upgrade")
GUARD = "/usr/local/sbin/ttmux-guarded-upgrade"
REQUIRED_CAPABILITIES = {"interrupted-stop-rollback", "verified-tmp-bind"}
INSTALL_GUARD = ("请在「配置重建保护器」中导出随包的新版保护器，由管理员安装到 "
                 "/usr/local/sbin/ttmux-guarded-upgrade，属主 root:root、权限 0755，"
                 "允许 SSH 用户通过 sudo -n 执行 --check 和 --upgrade-v2 <版本号>，然后重新检查版本。")
ROOT = Path.home() / ".local/state/ttmux/runtime"
VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$")


def result_of(output):
    matches = [line[11:] for line in output.splitlines() if line.startswith("CRW_RESULT=")]
    if len(matches) != 1:
        raise RuntimeError("远端升级器未返回唯一结果")
    value = json.loads(matches[0])
    for k in ("from_version", "to_version"):
        if not VERSION.fullmatch(str(value.get(k, ""))):
            raise RuntimeError("远端升级器返回的版本无效")
    return value


def check():
    p = subprocess.run(["sudo", "-n", HELPER, "--check-release"], text=True, capture_output=True, timeout=180)
    if p.returncode:
        raise RuntimeError((p.stderr or p.stdout or "升级器未就绪")[-500:])
    value = result_of(p.stdout)
    if value.get("status") not in ("current", "update_available"):
        raise RuntimeError("版本检查返回未知状态")
    value.update(protected=False, guardProtocol=None, guardCapabilities=[])
    try:
        probe = subprocess.run(["sudo","-n",GUARD,"--check"],check=True,capture_output=True,text=True,timeout=120)
        report = json.loads(probe.stdout)
    except (subprocess.SubprocessError, json.JSONDecodeError):
        value["guardMessage"] = "保护器检查失败，跨版本重建已禁用。" + INSTALL_GUARD
        return value
    if (not isinstance(report, dict) or report.get("protected") is not True
            or type(report.get("busy")) is not bool or report.get("version") != value["from_version"]):
        value["guardMessage"] = "保护器未确认当前版本和忙闲状态，跨版本重建已禁用。" + INSTALL_GUARD
        return value
    value["busy"] = report["busy"]
    protocol, caps = report.get("protocol"), report.get("capabilities")
    if type(protocol) is int:
        value["guardProtocol"] = protocol
    if type(protocol) is int and protocol == 2 and isinstance(caps, list) and all(isinstance(c,str) for c in caps):
        value["guardCapabilities"] = sorted(REQUIRED_CAPABILITIES.intersection(caps))
        value["protected"] = REQUIRED_CAPABILITIES.issubset(caps)
    if not value["protected"]:
        value["guardMessage"] = "已保留版本查询。跨版本重建须由协议 2 保护器确认中断回滚和临时目录挂载校验。" + INSTALL_GUARD
    return value


def save(path, value):
    temp = path.with_suffix(".new")
    temp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf8")
    temp.replace(path)


def run_job(job, expected, config_dir):
    state = json.loads(job.read_text(encoding="utf8"))
    def event(stage, message):
        now = time.time()
        state.update(stage=stage, last=now)
        state["events"].append(dict(stage=stage, text=message[:480], at=now))
        state["events"] = state["events"][-150:]
        save(job, state)
    def sessions():
        root = Path(config_dir) / "projects"
        if not config_dir or not Path(config_dir).is_absolute() or not root.is_dir() or not os.access(root, os.R_OK|os.X_OK):
            raise RuntimeError("请指定 SSH 用户可读的持久化 Claude 配置目录，以便核验原会话")
        def failed(error):
            raise error
        return {hashlib.sha256(os.path.relpath(os.path.join(base, name),root).encode()).hexdigest()
                for base, _, files in os.walk(root,onerror=failed) for name in files if name.endswith(".jsonl")}
    try:
        event("preflight", "核实运行时与发布版本")
        checked = check()
        if checked["to_version"] != expected:
            raise RuntimeError("发布版本已变化，请重新检查并确认")
        if checked["status"] == "current":
            state.update(status="current", result=checked)
        else:
            if not checked.get("protected"):
                raise RuntimeError(checked.get("guardMessage","升级保护器不可用"))
            if checked.get("busy"):
                raise RuntimeError("远端还有活跃进程，保留现有容器，请在任务结束后重试")
            original = sessions()
            event("preflight", "已记录持久化会话清单，等待升级器核验挂载")
            # 即使检查后保护器被换回旧版，旧入口也会因参数不匹配而拒绝执行。
            proc = subprocess.Popen(["sudo","-n",GUARD,"--upgrade-v2",expected], stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True, errors="replace")
            summary = []
            tail = ""
            for line in proc.stdout:
                line = line.strip()
                if line.startswith("CRW_STAGE="):
                    stage, _, msg = line[10:].partition("|")
                    event(stage, msg)
                elif line.startswith("CRW_RESULT="):
                    summary.append(line)
                elif line:
                    tail=line[-480:]
            if proc.wait():
                raise RuntimeError(tail or "受管升级器退出失败，请核对运行状态")
            result = result_of("\n".join(summary))
            if result.get("status") not in ("current","updated") or result["to_version"] != expected:
                raise RuntimeError("升级结果与确认的版本不一致")
            if original - sessions():
                raise RuntimeError("升级后会话清单不完整，请保留回滚环境并检查持久化挂载")
            state.update(status=result["status"], result=result, verifiedSessions=len(original))
    except Exception as error:
        state.update(status="failed", error=str(error))
    state["finished"]=time.time()
    save(job,state)


def main():
    op, *args = sys.argv[1:]
    if op in ("check","--check"):
        return check()
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    key = str(uuid.UUID(args[0]))
    job = ROOT / (key+".json")
    def read_job():
        if not job.is_file():
            return dict(id=key,status="failed",error="远端尚未收到此升级请求，请重新检查版本后重试")
        value=json.loads(job.read_text(encoding="utf8"))
        if value.get("status")=="running":
            # 旧作业只持有全局锁，新作业按自己的锁判活。
            lease = job.with_suffix(".lock")
            with open(lease if lease.exists() else ROOT/"lock","a") as lock:
                try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                except BlockingIOError: return value
                value=json.loads(job.read_text(encoding="utf8"))
                if value.get("status")=="running":
                    value.update(status="failed",error="远端升级进程已退出，请重新检查运行时",finished=time.time())
                    save(job,value)
        return value
    if op=="status":
        return read_job()
    if op!="start" or len(args)!=3 or not VERSION.fullmatch(args[1]):
        raise ValueError("升级请求无效")
    if job.is_file():
        return read_job()
    with open(ROOT/"lock","a") as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            if job.is_file():
                return read_job()
            raise RuntimeError("此运行时已有升级作业")
        if job.is_file():
            return read_job()
        with open(job.with_suffix(".lock"),"a") as lease:
            fcntl.flock(lease,fcntl.LOCK_EX)
            save(job,dict(id=key,status="running",stage="preflight",started=time.time(),events=[]))
            if not os.fork():
                try:
                    os.setsid()
                    with open(os.devnull,"r+b",buffering=0) as null:
                        for fd in (0,1,2):
                            os.dup2(null.fileno(),fd)
                    run_job(job,args[1],args[2])
                finally:
                    os._exit(0)
    return json.loads(job.read_text(encoding="utf8"))


if __name__=="__main__":
    try:
        print(json.dumps(main(),ensure_ascii=False))
    except Exception as e:
        print(str(e),file=sys.stderr)
        sys.exit(1)

