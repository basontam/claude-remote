namespace ServerSync.Core.Bootstrap;

public sealed partial class BootstrapService
{
    // 远端只在私有归档目录内处理固定文件。目录与归档均拒绝链接，串行处理断线后可能滞留的写入。
    private const string RemoteFirstPackage = """
        import fcntl, fnmatch, hashlib, json, os, re, select, shutil, signal, stat, subprocess, sys

        parent, ident, op, project, *args = sys.argv[1:]
        if parent not in ('/tmp', project) or not re.fullmatch('[0-9a-f]{32}', ident):
            raise ValueError('无效的首包归档路径')
        flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY

        def directory(path):
            if not path.startswith('/') or '..' in path.split('/'):
                raise ValueError('无效的首包目录')
            fd = os.open('/', flags)
            for part in filter(None, path.split('/')):
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            return fd

        try:
            root = directory(parent)
        except FileNotFoundError:
            if op == 'clean':
                sys.exit()
            raise
        if op == 'space':
            space = os.fstatvfs(root)
            print(space.f_bavail * space.f_frsize if os.access('.', os.W_OK | os.X_OK, dir_fd=root) else 0)
            sys.exit()

        name = '.serversync-tmp-' + ident
        archive = 'archive.tar.gz'
        if op in ('pack', 'append'):
            try:
                os.mkdir(name, 0o700, dir_fd=root)
            except FileExistsError:
                if op == 'pack':
                    raise
        try:
            folder = os.open(name, flags, dir_fd=root)
        except FileNotFoundError:
            if op == 'size':
                print(0)
            elif op != 'clean':
                raise
            sys.exit()
        st = os.fstat(folder)
        # 共享目录可继承 setgid，但不能授予组或其他用户访问权限。
        if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) not in (0o700, 0o2700):
            raise ValueError('首包归档目录不是当前用户的私有目录')
        fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)

        if op == 'clean':
            try:
                item = os.stat(archive, dir_fd=folder, follow_symlinks=False)
                if not stat.S_ISREG(item.st_mode) or item.st_uid != os.geteuid() or item.st_nlink != 1:
                    raise ValueError('首包归档身份已变化')
                os.unlink(archive, dir_fd=folder)
            except FileNotFoundError:
                pass
            if not os.path.samestat(st, os.stat(name, dir_fd=root, follow_symlinks=False)):
                raise ValueError('首包归档目录身份已变化')
            os.rmdir(name, dir_fd=root)
            sys.exit()

        def open_archive(access):
            fd = os.open(archive, access | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=folder)
            item = os.fstat(fd)
            if not stat.S_ISREG(item.st_mode) or item.st_uid != os.geteuid() or item.st_nlink != 1:
                raise ValueError('首包归档身份已变化')
            return fd

        def digest(file, remaining):
            hash = hashlib.sha256()
            while remaining:
                data = file.read(min(remaining, 1024 * 1024))
                if not data:
                    raise EOFError('首包归档长度已变化')
                hash.update(data)
                remaining -= len(data)
            return hash.hexdigest()

        def bounded_tar(seconds, args, **io):
            # 连接断开时服务端进程也有独立上限，避免持锁的归档作业无限运行。
            subprocess.run(['timeout', '-k', '5s', seconds + 's', 'tar', *args], check=True, **io)

        if op == 'pack':
            budget, encoded, insensitive = args
            rules = json.loads(encoded)
            insensitive = set(json.loads(insensitive))
            root_fd = directory(project)
            root_dev = os.fstat(root_fd).st_dev
            os.fchdir(root_fd)
            os.close(root_fd)
            comp = 'pigz -p 2 -1' if shutil.which('pigz') else 'gzip -1'
            items = []
            pending = ['.']
            while pending:
                rel = pending.pop()
                with os.scandir(rel) as scan:
                    for child in scan:
                        child_name = child.name
                        if any(fnmatch.fnmatchcase(child_name.lower() if r in insensitive else child_name, r) for r in rules):
                            continue
                        info = child.stat(follow_symlinks=False)
                        child_rel = './' + child_name if rel == '.' else rel + '/' + child_name
                        if stat.S_ISDIR(info.st_mode):
                            if info.st_dev != root_dev:
                                continue
                            items.append(child_rel)
                            pending.append(child_rel)
                        elif stat.S_ISREG(info.st_mode):
                            items.append(child_rel)
            items.sort()
            if not items:
                items = ['.']
            with os.fdopen(open_archive(os.O_RDWR | os.O_CREAT | os.O_EXCL), 'w+b') as file:
                proc = subprocess.Popen(
                    ['timeout', '-k', '5s', budget + 's', 'tar', '--checkpoint=8192', '--checkpoint-action=echo',
                     '-I', comp, '--no-recursion', '--null', '-T', '-', '-cf', '-'],
                    stdin=subprocess.PIPE, stdout=file, pass_fds=(folder,))
                try:
                    for entry in items:
                        proc.stdin.write(os.fsencode(entry) + b'\0')
                    proc.stdin.close()
                except BrokenPipeError:
                    try:
                        proc.stdin.close()
                    except OSError:
                        pass
                if proc.wait() != 0:
                    raise subprocess.CalledProcessError(proc.returncode, proc.args)
                size = os.fstat(file.fileno()).st_size
                file.seek(0)
                print(size, digest(file, size))
            sys.exit()

        if op == 'append':
            offset, total, budget = map(int, args)
            signal.alarm(budget)
            with os.fdopen(open_archive(os.O_WRONLY | os.O_CREAT | os.O_APPEND), 'ab', buffering=0) as file:
                if os.fstat(file.fileno()).st_size != offset or not 0 <= offset < total:
                    raise ValueError('上传续传位置已变化')
                remaining = total - offset
                while remaining:
                    if not select.select([0], [], [], 130)[0]:
                        raise TimeoutError('远端接收首包连续超过两分钟没有进展')
                    data = os.read(0, min(remaining, 1024 * 1024))
                    if not data:
                        raise EOFError('上传中断，保留已接收前缀')
                    written = file.write(data)
                    if written != len(data):
                        raise OSError('远端首包写入不完整，请检查磁盘空间')
                    remaining -= written
            sys.exit()

        try:
            handle = open_archive(os.O_WRONLY if op == 'reset' else os.O_RDONLY)
        except FileNotFoundError:
            if op != 'size':
                raise
            print(0)
            sys.exit()

        size = os.fstat(handle).st_size
        if op == 'size':
            print(size)
        elif op == 'reset':
            if size != int(args[0]):
                raise ValueError('待重置的首包归档长度已变化')
            os.ftruncate(handle, 0)
        else:
            with os.fdopen(handle, 'rb') as file:
                if op == 'hash':
                    count, budget = map(int, args)
                    signal.alarm(budget)
                    print(digest(file, count))
                elif op == 'read':
                    offset, total, budget = map(int, args)
                    signal.alarm(budget)
                    if size != total or not 0 <= offset < total:
                        raise ValueError('下载续传位置或归档大小已变化')
                    file.seek(offset)
                    shutil.copyfileobj(file, sys.stdout.buffer, 1024 * 1024)
                elif op == 'extract':
                    stage_name, identity, budget, expected_size, expected_hash = args
                    if not re.fullmatch(r'\.serversync-tmp-[0-9a-f]{32}', stage_name) or stage_name == name:
                        raise ValueError('无效的首包解压目录')
                    stage = os.open(stage_name, flags, dir_fd=directory(project))
                    staged = os.fstat(stage)
                    if identity != f'{staged.st_dev}:{staged.st_ino}':
                        raise ValueError('首包暂存目录身份已变化')
                    fcntl.flock(stage, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    signal.alarm(int(budget) + 10)
                    if size != int(expected_size) or digest(file, size) != expected_hash.lower():
                        raise ValueError('解压前首包归档 SHA-256 或长度已变化')
                    file.seek(0)
                    os.fchdir(stage)
                    bounded_tar(budget, ['-xzf', '-', '--no-same-owner', '--no-overwrite-dir'], stdin=file, pass_fds=(folder, stage))
                else:
                    raise ValueError('未知的首包归档操作')
        """;
}

