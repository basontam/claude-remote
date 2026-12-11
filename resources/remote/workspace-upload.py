"""把标准输入原子写入私有附件目录或用户选择的文件夹。"""
import base64
import hashlib
import json
import os
import sys
import uuid
from pathlib import Path

def main():
    spec = json.loads(base64.b64decode(sys.argv[1]))
    root = Path(spec["root"])
    name = spec["name"]
    if not root.is_absolute() or root.resolve(strict=True) != root or not name or name != os.path.basename(name) or name in (".",".."):
        raise ValueError("附件路径不安全")
    os.umask(0o077)
    if spec.get("op") == "delete":
        with_dir = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            try:
                target = os.open(".tmp", os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=with_dir)
            except FileNotFoundError:
                print(json.dumps({"deleted": False, "name": name}))
                return
        finally:
            os.close(with_dir)
        try:
            try:
                os.unlink(name, dir_fd=target)
                deleted = True
            except FileNotFoundError:
                deleted = False
            print(json.dumps({"deleted": deleted, "name": name}))
        finally:
            os.close(target)
        return
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    direct = spec.get("op") == "upload-file"
    if direct:
        target = os.open("/", flags)
        try:
            for part in root.parts[1:]:
                child = os.open(part, flags, dir_fd=target)
                os.close(target)
                target = child
        except OSError:
            os.close(target)
            raise
    else:
        with_dir = os.open(root, flags)
        try:
            try: os.mkdir(".tmp",0o700,dir_fd=with_dir)
            except FileExistsError: pass
            target = os.open(".tmp",flags,dir_fd=with_dir)
        finally: os.close(with_dir)
    key = ".partial-" + uuid.uuid4().hex
    count = 0
    digest = hashlib.sha256()
    try:
        fd = os.open(key,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=target)
        with os.fdopen(fd,"wb") as out:
            while chunk := sys.stdin.buffer.read(256*1024):
                count += len(chunk)
                if count > spec["size"]: raise ValueError("附件大小发生变化")
                digest.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        if count != spec["size"]: raise ValueError("附件传输中断")
        while True:
            try:
                os.link(key,name,src_dir_fd=target,dst_dir_fd=target,follow_symlinks=False)
                break
            except FileExistsError:
                if direct: sys.exit("远端目录中已有同名文件或文件夹")
                name = uuid.uuid4().hex[:12] + "-" + spec["name"]
        print(json.dumps({"name":name,"bytes":count,"sha256":digest.hexdigest()}))
    finally:
        try: os.unlink(key,dir_fd=target)
        except FileNotFoundError: pass
        os.close(target)

if __name__ == "__main__": main()
