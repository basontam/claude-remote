"""把标准输入原子写入私有附件目录或用户选择的文件夹。"""
import base64
import errno
import hashlib
import json
import os
import stat
import sys
import uuid
from pathlib import Path

def open_project_directory(root):
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    try:
        for part in root.parts[1:]:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


def valid_name(name):
    return (isinstance(name, str) and bool(name) and name not in (".", "..")
            and name == os.path.basename(name) and chr(92) not in name
            and all(ord(c) >= 32 and ord(c) != 127 for c in name))


def receive_files(target, stream):
    header = stream.readline(512 * 1024)
    if not header.endswith(b"\n"):
        raise ValueError("上传清单过大或不完整")
    entries = json.loads(header)
    if not isinstance(entries, list) or not 1 <= len(entries) <= 512:
        raise ValueError("每次请选择 1 至 512 个文件")
    names = set()
    for entry in entries:
        name, size = entry["name"], entry["size"]
        if (not valid_name(name) or name in names or type(size) is not int or size < 0):
            raise ValueError("上传文件名或大小无效")
        names.add(name)
        try:
            os.stat(name, dir_fd=target, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise ValueError("目标目录已有同名文件或文件夹：" + name)
    for entry in entries:
        key = ".partial-" + uuid.uuid4().hex
        fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=target)
        try:
            remaining = entry["size"]
            digest = hashlib.sha256()
            with os.fdopen(fd, "wb") as out:
                while remaining:
                    chunk = stream.read(min(remaining, 256 * 1024))
                    if not chunk:
                        raise ValueError("上传中断")
                    remaining -= len(chunk)
                    digest.update(chunk)
                    out.write(chunk)
                if stream.read(32) != digest.digest():
                    raise ValueError("上传内容校验失败：" + entry["name"])
                out.flush()
                os.fsync(out.fileno())
            os.link(key, entry["name"], src_dir_fd=target, dst_dir_fd=target, follow_symlinks=False)
            print(json.dumps({"saved": entry["name"]}), flush=True)
        finally:
            os.unlink(key, dir_fd=target)


def main():
    spec = json.loads(base64.b64decode(sys.argv[1]))
    root = Path(spec["root"])
    operation = spec.get("op")
    if operation in ("upload-files", "create-folder", "delete-file"):
        if root == Path("/") or not root.is_absolute() or root.resolve(strict=True) != root:
            raise ValueError("远端目录无效或已变更")
        target = open_project_directory(root)
        try:
            if operation == "upload-files":
                receive_files(target, sys.stdin.buffer)
            else:
                name = spec["name"]
                if not valid_name(name) or (operation == "create-folder" and not name.strip()):
                    raise ValueError("名称无效，不能包含路径或控制字符")
                if operation == "create-folder":
                    os.mkdir(name, dir_fd=target)
                else:
                    info = os.stat(name, dir_fd=target, follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError("只能删除普通文件")
                    os.unlink(name, dir_fd=target)
        finally:
            os.close(target)
        return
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
    with_dir = open_project_directory(root)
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
                name = uuid.uuid4().hex[:12] + "-" + spec["name"]
        print(json.dumps({"name":name,"bytes":count,"sha256":digest.hexdigest()}))
    finally:
        try: os.unlink(key,dir_fd=target)
        except FileNotFoundError: pass
        os.close(target)

if __name__ == "__main__":
    try:
        main()
    except FileExistsError as error:
        sys.exit("此目录下已有同名文件或文件夹" + (("：" + error.filename) if error.filename else ""))
    except FileNotFoundError:
        sys.exit("远端文件或目录不存在，请刷新")
    except PermissionError:
        sys.exit("当前 SSH 用户没有操作此目录的权限")
    except OSError as error:
        sys.exit("名称过长" if error.errno == errno.ENAMETOOLONG else str(error))
    except ValueError as error:
        sys.exit(str(error))
