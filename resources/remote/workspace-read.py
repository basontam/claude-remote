"""Read-only Linux workspace helper. Sent inline; never installed on the host."""
from collections import deque
import errno
import hashlib
import base64
import json
import os
import stat
import subprocess
import sys
import time
import zlib


HOST_WORKSPACE = "/opt/claude-code/workspace"
INLINE_PREVIEW_MAX = 1024 * 1024


def host_path(path):
    if path and (path == "/workspace" or path.startswith("/workspace/")):
        return HOST_WORKSPACE + path[len("/workspace"):]
    return path


def known_project(path):
    path = host_path(path)
    prefix = HOST_WORKSPACE + "/claude/"
    if path and path.startswith(prefix) and ".." not in path.split("/"):
        name = path[len(prefix):].split("/")[0]
        if name not in ("", "."):
            return prefix + name
    return None


FIND_SKIP_DIRS = frozenset({
    ".git", "node_modules", "__pycache__", ".venv", "venv", ".cache", ".pytest_cache",
})


def find_paths(fd, name, directory):
    # 广度优先（BFS）查询：只在已经打开的项目目录描述符内进行，不跟随符号链接。
    # 优先扫描浅层目录，避免先扎入大型依赖/资源目录耗尽预算；单个深层或不可读子目录不中断其余分支。
    matches = []
    remaining = 50000
    deadline = time.monotonic() + 3
    skip_dirs = () if (name in FIND_SKIP_DIRS or name.startswith(".")) else FIND_SKIP_DIRS
    queue = deque([((), "", 0)])
    complete = True
    stopped = False

    while queue and not stopped:
        parts, prefix, depth = queue.popleft()
        opened = []
        parent = fd
        try:
            for part in parts:
                parent = os.open(part, directory, dir_fd=parent)
                opened.append(parent)
        except OSError:
            complete = False
            for handle in reversed(opened):
                os.close(handle)
            continue
        try:
            try:
                with os.scandir(parent) as entries:
                    subdirs = []
                    for entry in entries:
                        remaining -= 1
                        if remaining < 0 or time.monotonic() >= deadline:
                            complete = False
                            stopped = True
                            break
                        if any(ord(c) < 32 or c == "\\" for c in entry.name):
                            continue
                        path = prefix + entry.name
                        is_dir = entry.is_dir(follow_symlinks=False)
                        if entry.name == name and (is_dir or entry.is_file(follow_symlinks=False)):
                            matches.append(path)
                            if len(matches) >= 20:
                                complete = False
                                stopped = True
                                break
                        if is_dir:
                            if entry.name in skip_dirs:
                                continue
                            if depth >= 12:
                                complete = False
                                continue
                            subdirs.append((parts + (entry.name,), path + "/", depth + 1))
                    if not stopped and subdirs:
                        queue.extend(subdirs)
            except OSError:
                complete = False
        finally:
            for handle in reversed(opened):
                os.close(handle)

    return {"matches": sorted(matches), "complete": complete}


SEARCH_SKIP_DIRS = frozenset({
    ".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", "target", ".next", ".nuxt", ".cache",
})


def search_paths(fd, query, directory):
    """在已打开的项目目录描述符内按子串不区分大小写广度优先检索相对路径（零软链、限深限条限时长）。"""
    q = (query or "").strip().strip("/").casefold()
    exact_or_prefix = []
    substrings = []
    remaining = 30000
    deadline = time.monotonic() + 2.5
    queue = deque([((), "", 0)])
    complete = True
    stopped = False

    while queue and not stopped:
        parts, prefix, depth = queue.popleft()
        opened = []
        parent = fd
        try:
            for part in parts:
                parent = os.open(part, directory, dir_fd=parent)
                opened.append(parent)
        except OSError:
            complete = False
            for handle in reversed(opened):
                os.close(handle)
            continue
        try:
            try:
                with os.scandir(parent) as entries:
                    subdirs = []
                    for entry in entries:
                        remaining -= 1
                        if remaining < 0 or time.monotonic() >= deadline:
                            complete = False
                            stopped = True
                            break
                        if any(ord(c) < 32 or c == "\\" for c in entry.name):
                            continue
                        is_dir = entry.is_dir(follow_symlinks=False)
                        if is_dir and entry.name in SEARCH_SKIP_DIRS:
                            continue
                        path = prefix + entry.name
                        if is_dir or entry.is_file(follow_symlinks=False):
                            lower_name = entry.name.casefold()
                            lower_path = path.casefold()
                            if not q:
                                if depth <= 2:
                                    exact_or_prefix.append(path)
                            elif lower_name.startswith(q) or lower_path.startswith(q):
                                exact_or_prefix.append(path)
                            elif q in lower_path:
                                substrings.append(path)
                            if len(exact_or_prefix) >= 20 or len(exact_or_prefix) + len(substrings) >= 40:
                                complete = False
                                stopped = True
                                break
                        if is_dir and depth < 8:
                            subdirs.append((parts + (entry.name,), path + "/", depth + 1))
                    if not stopped and subdirs:
                        queue.extend(subdirs)
            except OSError:
                complete = False
        finally:
            for handle in reversed(opened):
                os.close(handle)

    exact_or_prefix.sort(key=lambda p: (p.count("/"), len(p), p.casefold()))
    substrings.sort(key=lambda p: (p.count("/"), len(p), p.casefold()))
    matches = (exact_or_prefix + substrings)[:20]
    return {"matches": matches, "complete": complete}


def path_exists_at(root_fd, rel_path, directory):
    """在已打开的项目目录描述符内安全校验单个相对路径是否存在（拒绝软链与越界）。"""
    if not isinstance(rel_path, str):
        return False
    clean = rel_path.strip("/")
    if not clean:
        return False
    parts = clean.split("/")
    if any(p in ("", ".", "..") or "\\" in p or any(ord(c) < 32 for c in p) for p in parts):
        return False
    opened = []
    cur = root_fd
    try:
        for part in parts[:-1]:
            cur = os.open(part, directory, dir_fd=cur)
            opened.append(cur)
        st = os.stat(parts[-1], dir_fd=cur, follow_symlinks=False)
        return stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)
    except OSError:
        return False
    finally:
        for handle in reversed(opened):
            os.close(handle)


def exists_batch(fd, items, directory, allow_bfs):
    """批量校验引用文件是否真实存在：先 O(1) 直查所有候选路径，未命中项共享一次 BFS（命中即早停）。"""
    exists = {}
    unresolved = {}
    if not isinstance(items, list):
        return {"exists": exists}
    for item in items[:60]:
        if not isinstance(item, dict):
            continue
        key = item.get("key")
        if not isinstance(key, str) or not key or len(key) > 512:
            continue
        paths = item.get("paths")
        hit = False
        if isinstance(paths, list):
            for candidate in paths[:8]:
                if path_exists_at(fd, candidate, directory):
                    hit = True
                    break
        exists[key] = hit
        if not hit and allow_bfs:
            name = item.get("name")
            if isinstance(name, str) and name and "/" not in name and name not in (".", "..") and "\\" not in name and not any(ord(c) < 32 for c in name):
                unresolved.setdefault(name, []).append(key)

    if not unresolved:
        return {"exists": exists}

    remaining = 50000
    deadline = time.monotonic() + 2.0
    need_hidden = any(n in FIND_SKIP_DIRS or n.startswith(".") for n in unresolved)
    skip_dirs = () if need_hidden else FIND_SKIP_DIRS
    queue = deque([((), 0)])
    stopped = False

    while queue and unresolved and not stopped:
        parts, depth = queue.popleft()
        opened = []
        parent = fd
        try:
            for part in parts:
                parent = os.open(part, directory, dir_fd=parent)
                opened.append(parent)
        except OSError:
            for handle in reversed(opened):
                os.close(handle)
            continue
        try:
            try:
                with os.scandir(parent) as entries:
                    subdirs = []
                    for entry in entries:
                        remaining -= 1
                        if remaining < 0 or time.monotonic() >= deadline:
                            stopped = True
                            break
                        if any(ord(c) < 32 or c == "\\" for c in entry.name):
                            continue
                        is_dir = entry.is_dir(follow_symlinks=False)
                        if entry.name in unresolved and (is_dir or entry.is_file(follow_symlinks=False)):
                            for k in unresolved.pop(entry.name):
                                exists[k] = True
                            if not unresolved:
                                stopped = True
                                break
                        if is_dir and entry.name not in skip_dirs and depth < 12:
                            subdirs.append((parts + (entry.name,), depth + 1))
                    if not stopped and subdirs:
                        queue.extend(subdirs)
            except OSError:
                pass
        finally:
            for handle in reversed(opened):
                os.close(handle)

    return {"exists": exists}


def handle(req, allow_stream=False):
    if req["op"] == "directory":
        def existing(candidate):
            if not candidate or not os.path.isabs(candidate) or ".." in candidate.split("/"):
                return None
            if not os.path.isdir(candidate):
                return None
            # Resolve the selected root once; subsequent traversal still disallows symlink entries.
            resolved = os.path.realpath(candidate)
            return resolved if resolved != "/" else None

        launch, hint = req.get("root"), req.get("hint")
        # 旧绑定可能把同步目录同时写进启动目录字段。有明确会话线索时优先使用会话项目。
        synced = req.get("projectRoot")
        started_project = known_project(launch) if host_path(launch) != host_path(synced) else None
        project = started_project or known_project(hint)
        path = existing(project) if project else None
        pane_path = None
        # 会话上报可能还未到达，先从 tmux 面板获取项目线索。
        if not project and req.get("session") and (not hint or host_path(hint) in (HOST_WORKSPACE, HOST_WORKSPACE + "/claude") or not existing(host_path(hint))):
            try:
                line = subprocess.check_output([
                    "tmux", "display-message", "-p", "-t", "=" + req["session"] + ":",
                    "#{pid}:#{session_id}:#{session_created} #{pane_current_path}\n#{pane_start_path}\n#{pane_start_command}",
                ], timeout=4, stderr=subprocess.DEVNULL).decode().rstrip("\n")
            except (OSError, subprocess.SubprocessError):
                line = ""
            identity, _, pane_paths = line.partition(" ")
            pane_lines = pane_paths.split("\n")
            pane_path = pane_lines[0] if pane_lines else ""
            start_path = pane_lines[1] if len(pane_lines) > 1 else ""
            start_cmd = pane_lines[2] if len(pane_lines) > 2 else ""
            if line and req.get("identity") and identity != req["identity"]:
                raise ValueError("tmux identity changed")
            project = known_project(start_path) or known_project(pane_path)
            is_managed_cmd = any(
                token in start_cmd for token in ("/usr/local/bin/claude-managed", "/usr/local/bin/run-managed-claude")
            )
            host_pane_path = host_path(pane_path)
            if not project and is_managed_cmd and host_pane_path != HOST_WORKSPACE and not (host_pane_path or "").startswith(HOST_WORKSPACE + "/"):
                path = existing(HOST_WORKSPACE) or existing(host_pane_path)
            else:
                path = existing(project or host_pane_path)
        if project and path != project:
            raise ValueError("session project directory unavailable")
        if not project:
            reported, started = existing(host_path(hint)), existing(host_path(launch))
            if started and reported and reported.startswith(started + "/"):
                reported = started
            path = reported or started or path or existing(host_path(synced))
        fallback = False
        if not path and not project and req.get("manual"):
            path, fallback = existing(os.getcwd()), True
        if not path:
            raise ValueError("workspace directory unavailable")
        cwd = host_path(hint or pane_path or launch)
        if not cwd or ".." in cwd.split("/") or not (cwd == path or cwd.startswith(path + "/")):
            cwd = path
        return {"root": path, "cwd": cwd, "loginFallback": fallback}
    root, path, op = host_path(req["root"]), req["path"], req["op"]
    parts = path.split("/") if path else []
    if not root.startswith("/") or not any(p not in ("", ".") for p in root.split("/")) or any(
        p in ("", ".", "..") or "\\" in p or any(ord(c) < 32 for c in p) for p in parts
    ) or ".." in root.split("/"):
        raise ValueError("路径无效或超出远端目录范围")
    scope = ""
    if op == "search":
        query = req.get("query", "")
        if not isinstance(query, str) or len(query) > 256 or ".." in query.split("/") or "\\" in query or any(ord(c) < 32 for c in query):
            raise ValueError("路径无效或超出远端目录范围")
        base = root.rstrip("/")
        if any(candidate == base or candidate.startswith(base + "/") for candidate in (
            HOST_WORKSPACE + "/claude", os.path.expanduser("~")
        )):
            raise ValueError("尚未定位到具体项目，请使用完整项目路径")
    if op == "find":
        # 退化到总目录时，仅允许查询明确指定的挂载项目，绝不遍历总目录。
        base = root.rstrip("/")
        if len(parts) > 1:
            candidate = base + "/" + "/".join(parts[:-1])
            if base not in (HOST_WORKSPACE, HOST_WORKSPACE + "/claude") or known_project(candidate) != candidate:
                raise ValueError("查询范围超出当前项目")
            scope = candidate[len(base) + 1:] + "/"
            root, parts = candidate, parts[-1:]
        elif len(parts) != 1 or any(candidate == base or candidate.startswith(base + "/") for candidate in (
            HOST_WORKSPACE + "/claude", os.path.expanduser("~")
        )):
            raise ValueError("尚未定位到具体项目，请使用完整项目路径")
    directory = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open("/", directory)
    try:
        try:
            for part in [p for p in root.split("/") if p]:
                child = os.open(part, directory, dir_fd=fd)
                os.close(fd)
                fd = child
        except OSError as exc:
            raise ValueError("远端项目目录不可访问，请检查挂载和目录权限") from exc
        if op == "search":
            return search_paths(fd, req.get("query", ""), directory)
        if op == "exists-batch":
            base = root.rstrip("/")
            allow_bfs = not any(candidate == base or candidate.startswith(base + "/") for candidate in (
                HOST_WORKSPACE + "/claude", os.path.expanduser("~")
            ))
            return exists_batch(fd, req.get("items") or [], directory, allow_bfs)
        if op == "find":
            found = find_paths(fd, parts[0], directory)
            found["matches"] = [scope + match for match in found["matches"]]
            return found
        try:
            for part in parts[:-1]:
                child = os.open(part, directory, dir_fd=fd)
                os.close(fd)
                fd = child
            if parts:
                flags = directory if op == "list" else os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                child = os.open(parts[-1], flags, dir_fd=fd)
                os.close(fd)
                fd = child
        except FileNotFoundError as exc:
            if path and exc.errno == errno.ENOENT:
                raise ValueError("TTMUX_PATH_MISSING") from exc
            raise
        except OSError as exc:
            if exc.errno in (errno.ENOTDIR, errno.ELOOP):
                raise ValueError("路径不可访问：存在符号链接或中间路径不是目录") from exc
            if exc.errno in (errno.EACCES, errno.EPERM):
                raise ValueError("没有权限读取远端路径") from exc
            raise
        if op == "list":
            offset = max(0, int(req.get("offset", 0)))
            with os.scandir(fd) as scan:
                names = [e.name for e in sorted(scan, key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.casefold(), e.name))]
            entries = []
            for name in names[offset:offset + 200]:
                try:
                    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                kind = "dir" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "unsupported"
                entries.append({"name": name, "kind": kind, "size": info.st_size})
            return {"entries": entries, "more": offset + 200 < len(names)}
        def metadata():
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("not a regular file")
            return {"size": info.st_size, "version": "%s:%s:%s:%s" %
                    (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)}
        if op == "inspect":
            st = os.fstat(fd)
            mode = st.st_mode
            return {"kind": "dir" if stat.S_ISDIR(mode) else "file" if stat.S_ISREG(mode) else "unsupported", "size": st.st_size}
        if op == "open-preview":
            st = os.fstat(fd)
            mode = st.st_mode
            if stat.S_ISDIR(mode):
                return {"kind": "dir", "size": st.st_size}
            if not stat.S_ISREG(mode):
                return {"kind": "unsupported", "size": st.st_size}
            info = metadata()
            if req.get("cachedVersion") and req.get("cachedVersion") == info["version"]:
                return {"kind": "file", "size": info["size"], "version": info["version"], "unchanged": True}
            limit = min(max(0, int(req.get("inlineLimit", 0))), INLINE_PREVIEW_MAX)
            if limit > 0 and info["size"] <= limit:
                for attempt in range(2):
                    if attempt:
                        os.lseek(fd, 0, os.SEEK_SET)
                        info = metadata()
                        if info["size"] > limit:
                            return {"kind": "file", "size": info["size"], "version": info["version"]}
                    chunks = []
                    remaining = info["size"]
                    while remaining > 0:
                        block = os.read(fd, min(65536, remaining))
                        if not block:
                            break
                        chunks.append(block)
                        remaining -= len(block)
                    raw = b"".join(chunks)
                    if len(raw) == info["size"] and metadata() == info:
                        encoded = base64.b64encode(zlib.compress(raw, 1)).decode("ascii")
                        return {
                            "kind": "file",
                            "size": info["size"],
                            "version": info["version"],
                            "encoding": "zlib+b64",
                            "data": encoded,
                        }
                raise ValueError("file changed during transfer")
            return {"kind": "file", "size": info["size"], "version": info["version"]}
        info = metadata()
        if op == "hash":
            digest = hashlib.sha256()
            cr = b""
            while True:
                chunk = os.read(fd, 1024*1024)
                if not chunk:
                    break
                if req.get("textMode"):
                    chunk = cr + chunk
                    cr = b"\r" if chunk.endswith(b"\r") else b""
                    if cr:
                        chunk = chunk[:-1]
                    chunk = chunk.replace(b"\r\n", b"\n")
                digest.update(chunk)
            digest.update(cr)
            if metadata() != info:
                raise ValueError("文件在校验期间发生变化")
            return {"digest": digest.hexdigest()}
        if op == "stat":
            return info
        elif allow_stream and op == "read" and req["version"] == info["version"]:
            remaining = info["size"]
            while remaining:
                block = os.read(fd, min(262144, remaining))
                if not block:
                    raise ValueError("incomplete file")
                sys.stdout.buffer.write(block)
                remaining -= len(block)
            sys.stdout.buffer.flush()
            if metadata() != info:
                raise ValueError("file changed during transfer")
            return None
        else:
            raise ValueError("file changed; refresh and retry")
    finally:
        os.close(fd)


def perform(req):
    result = handle(req, allow_stream=True)
    if result is not None:
        print(json.dumps(result))


def serve():
    """常驻只读 NDJSON 响应循环：单向出站 SSH 复用，拒绝流式二进制 read。"""
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = None
        try:
            envelope = json.loads(line)
            if not isinstance(envelope, dict) or not isinstance(envelope.get("req"), dict):
                raise ValueError("无效文件请求")
            req_id = envelope.get("id")
            req = envelope["req"]
            if req.get("op") == "read":
                raise ValueError("不支持的操作")
            data = handle(req, allow_stream=False)
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "data": data}, ensure_ascii=False) + "\n")
        except (ValueError, KeyError, OSError) as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        perform(json.loads(base64.b64decode(sys.argv[1])))
    except (ValueError, KeyError, OSError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
