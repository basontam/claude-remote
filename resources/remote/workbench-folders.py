import errno
import json
import os
import stat
import sys


def main():
    parent = os.path.realpath(sys.argv[1])
    if len(sys.argv) == 2:
        children, files = [], []
        with os.scandir(parent) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    children.append(entry.name)
                elif entry.is_file(follow_symlinks=False):
                    files.append(entry.name)
        return dict(path=parent, parent=os.path.dirname(parent),
                    children=sorted(children, key=str.casefold), files=sorted(files, key=str.casefold))

    name = sys.argv[2]
    deleting = sys.argv[3:] == ['delete-file']
    if (not name or (not deleting and not name.strip()) or name in ('.', '..') or '/' in name
            or any(ord(c) < 32 or ord(c) == 127 for c in name)):
        sys.exit('请输入单个文件夹名称，不能包含路径或控制字符')
    # The picker sends the canonical path that was displayed to the user.
    if parent != sys.argv[1]:
        sys.exit('上级目录已变更，请重新打开目录')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for part in parent.split('/'):
            if part:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        if deleting:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                sys.exit('只能删除普通文件')
            os.unlink(name, dir_fd=fd)
        else:
            os.mkdir(name, dir_fd=fd)
    finally:
        os.close(fd)
    return os.path.join(parent, name)


if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except FileExistsError:
        sys.exit('此目录下已有同名文件或文件夹')
    except PermissionError:
        sys.exit('当前 SSH 用户没有操作此目录的权限')
    except FileNotFoundError:
        sys.exit('远端文件或目录不存在，请刷新')
    except OSError as error:
        sys.exit('文件夹名称过长' if error.errno == errno.ENAMETOOLONG else str(error))
