"""手工运行的隔离联调，仅访问随机创建的临时目录，不启动 Claude。"""
import argparse
import json
from pathlib import Path
import re
import hashlib
import secrets
import shlex
import subprocess
import tempfile
import time
import uuid


def verify(host, engine, background=False, cancel=False):
    assert re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@-]*",host)
    remote="/tmp/cr-win-sync-"+uuid.uuid4().hex
    def ssh(code):
        cmd="python3 -I -c "+shlex.quote("import os,sys,shutil\nfrom pathlib import Path\np=Path("+repr(remote)+")\n"+code)
        return subprocess.check_output(["ssh","-T","-o","BatchMode=yes","-o","ConnectTimeout=8","--",host,cmd],
                                       encoding="utf-8",timeout=30).strip()
    with tempfile.TemporaryDirectory(prefix="cr-win-") as root:
        local=Path(root)/"本地 项目"
        local.mkdir()
        (local/"base.txt").write_bytes(b"base\r\n")
        (local/"remove.txt").write_bytes(b"local only")
        (local/"updated.txt").write_bytes(b"old")
        db=str(Path(root)/"pairs.db")
        def call(op, direction="download", fail=False, batch=False, **options):
            start=time.monotonic()
            req=dict(host=host,local=str(local),remote=remote,op=op,direction=direction,database=db,**options)
            r=subprocess.run([engine],input=json.dumps(req),capture_output=True,encoding="utf-8",timeout=110)
            events=[json.loads(s) for s in r.stdout.splitlines()]
            assert events, r.stderr
            last=events[-1]
            phases=[v["data"].get("message","") for v in events if v["type"]=="progress"]
            print(op,direction,round(time.monotonic()-start,2),last["type"],[v for v in phases if "批量" in v][:4],flush=True)
            if fail:
                assert r.returncode and last["type"]=="error",last
                return last["data"]
            assert not r.returncode and last["type"]=="result",last
            if batch:
                assert any("批量" in v for v in phases),phases[:4]
            return last["data"]
        def interrupt(plan):
            # 在暂存区已就绪、任何发布操作发生前取消本次传输。
            stop=Path(root)/"cancel"
            req=dict(host=host,local=str(local),remote=remote,op="execute",direction="upload",
                     database=db,token=plan["token"],confirmDelete=True,confirmOverwrite=True,cancelPath=str(stop))
            with subprocess.Popen([engine],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                                  text=True,encoding="utf-8") as child:
                child.stdin.write(json.dumps(req))
                child.stdin.close()
                for line in child.stdout:
                    last=json.loads(line)
                    if last["type"]=="progress" and "批量上传 ·" in last["data"].get("message",""):
                        stop.touch()
                assert child.wait(timeout=25)!=0 and stop.exists() and last["type"]=="error",last
                assert "取消" in last["data"],last
            ssh("""
assert (p/'updated.txt').read_bytes()==b'newer'
assert (p/'资料 A'/'test & 1.txt').is_file()
assert not list(p.glob('.serversync-tmp-*'))
""")
            print("暂存期间取消成功，目标及待删除文件完好，暂存已清理",flush=True)

        def aligned(plan):
            assert [c["path"] for c in plan["changes"]]==[".env"],plan["changes"]
            assert plan["sensitive"]==[".env"]

        def run(direction, plan):
            assert not plan["bootstrap"]
            result=call("execute",direction,batch=True,token=plan["token"],confirmDelete=True,confirmOverwrite=True)
            assert result["differences"]==0,result
            aligned(call("preview",direction))
        key=ssh("p.mkdir(mode=0o700);print(p.stat().st_ino)")
        try:
            ssh("""
(p/'base.txt').write_bytes(b'base\\n')
(p/'updated.txt').write_bytes(b'new')
(p/'.env').write_text('fake')
(p/'空目录').mkdir()
(p/'资料 A').mkdir()
for i in range(16): (p/'资料 A'/f"test & {i}.txt").write_text(str(i))
(p/'binary.bin').write_bytes(bytes(range(256))*16)
(p/'空.txt').touch()
(p/'.serversync-recovery').mkdir()
(p/'.serversync-recovery'/'old').write_text('ignore')
""")
            first=call("preview")
            assert ".env" in first["sensitive"]
            assert all(c["path"]!="base.txt" and "recovery" not in c["path"] for c in first["changes"])
            ssh("(p/'updated.txt').write_bytes(b'newer')")
            err=call("execute",token=first["token"],confirmDelete=True,confirmOverwrite=True,fail=True)
            assert "预览" in err,err
            assert (local/"remove.txt").is_file()
            run("download",call("preview"))
            assert not (local/"remove.txt").exists() and not (local/".env").exists()
            assert (local/"base.txt").read_bytes()==b"base\r\n"
            assert (local/"binary.bin").read_bytes()==bytes(range(256))*16
            assert (local/"updated.txt").read_bytes()==b"newer" and (local/"空目录").is_dir()
            assert all((local/"资料 A"/f"test & {i}.txt").read_text()==str(i) for i in range(16))
            assert not list(local.glob(".serversync-tmp-*"))
            (local/"updated.txt").write_bytes(b"outgoing")
            payload=secrets.token_bytes(190000)
            (local/"binary.bin").write_bytes(payload)
            (local/"资料 A"/"test & 1.txt").unlink()
            (local/"中文 ' abc").mkdir()
            for i in range(12):
                (local/"中文 ' abc"/f"x {i}.txt").write_bytes(f"row {i}\r\n".encode())
            if cancel:
                interrupt(call("preview","upload"))
            run("upload",call("preview","upload"))
            ssh("""
assert not list(p.glob('.serversync-tmp-*'))
assert (p/'.env').read_text()=='fake'
assert (p/'updated.txt').read_bytes()==b'outgoing'
assert not (p/'资料 A'/'test & 1.txt').exists()
assert (p/'资料 A'/'test & 2.txt').read_text()=='2'
assert all((p/"中文 ' abc"/f"x {i}.txt").read_bytes()==f"row {i}\\r\\n".encode() for i in range(12))
""")
            assert ssh("import hashlib;print(hashlib.sha256((p/'binary.bin').read_bytes()).hexdigest())")==hashlib.sha256(payload).hexdigest()
            if background:
                call("set-mode",mode="realtime")
                (local/"client.txt").write_bytes(b"client")
                ssh("(p/'server.txt').write_text('server')")
                result=call("tick",batch=True)
                assert not result.get("lastError"),result
                assert (local/"server.txt").read_text()=="server"
                ssh("assert (p/'client.txt').read_text()=='client' and not list(p.glob('.serversync-tmp-*'))")
                aligned(call("preview"))
            print("批量传输及重试验证通过")
        finally:
            assert key.isdigit() and re.fullmatch(r"/tmp/cr-win-sync-[0-9a-f]{32}",remote)
            ssh(f"assert p.parent==Path('/tmp') and p.resolve()==p and p.lstat().st_ino=={key} and p.stat().st_uid==os.geteuid();shutil.rmtree(p)")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--host",required=True)
    parser.add_argument("--engine",default="dist/engine/Workbench.Engine.exe")
    parser.add_argument("--background",action="store_true")
    parser.add_argument("--cancel",action="store_true")
    args=parser.parse_args()
    verify(args.host,Path(args.engine).resolve(strict=True),args.background,args.cancel)
