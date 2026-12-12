import errno
import json
import os
import stat
import sys


def main(args):
    if len(args) not in (1, 2, 3) or (len(args) == 3 and args[2] != 'delete-file'):
        sys.exit('目录操作参数无效')
    requested = args[0]
    if (not requested.startswith('/') or '..' in requested.split('/')
            or any(ord(c) < 32 or ord(c) == 127 for c in requested)):
        sys.exit('远端路径无效')
    parent = os.path.realpath(requested)
    listing = len(args) == 1
    deleting = len(args) == 3
    if not listing:
        name = args[1]
        if (not name or (not deleting and not name.strip()) or name in ('.', '..') or '/' in name
                or any(ord(c) < 32 or ord(c) == 127 for c in name)):
            sys.exit('请输入单个名称，不能包含路径或控制字符')
        # 写操作只接受选择器展示的规范路径。
        if parent != requested:
            sys.exit('上级目录已变更，请重新打开目录')

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for part in filter(None, parent.split('/')):
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        if listing:
            children, files = [], []
            with os.scandir(fd) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False):
                        children.append(entry.name)
                    elif entry.is_file(follow_symlinks=False):
                        files.append(entry.name)
            return dict(path=parent, parent=os.path.dirname(parent),
                        children=sorted(children, key=str.casefold), files=sorted(files, key=str.casefold))
        if deleting:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                sys.exit('只能删除普通文件')
            os.unlink(name, dir_fd=fd)
        else:
            os.mkdir(name, dir_fd=fd)
        return os.path.join(parent, name)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        print(json.dumps(main(sys.argv[1:])))
    except FileExistsError:
        sys.exit('此目录下已有同名文件或文件夹')
    except PermissionError:
        sys.exit('当前 SSH 用户没有操作此目录的权限')
    except FileNotFoundError:
        sys.exit('远端文件或目录不存在，请刷新')
    except OSError as error:
        sys.exit('名称过长' if error.errno == errno.ENAMETOOLONG else str(error))
