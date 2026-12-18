"""按当前 Claude 会话增量读取可展示的事件；保持原终端独立运行。"""
import difflib
import base64
import hashlib
from html import unescape
import json
import os
import re
import select
import stat
import sys
import time
from contextlib import contextmanager
from datetime import datetime


@contextmanager
def directory(path):
    """逐段打开目录，拒绝沿符号链接离开选定目录。"""
    if not os.path.isabs(path) or ".." in path.split("/"):
        raise ValueError("目录无效")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for part in path.split("/"):
            if part:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        yield fd
    finally:
        os.close(fd)


def signature(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def digest_at(fd, name, budget, deadline):
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > budget[0]:
            raise ValueError("文件类型或大小超出核对范围")
        digest = hashlib.sha256()
        while True:
            if time.monotonic() > deadline:
                raise ValueError("核对超时")
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            budget[0] -= len(chunk)
            if budget[0] < 0:
                raise ValueError("文件超过核对上限")
            digest.update(chunk)
        if signature(st) != signature(os.fstat(f.fileno())):
            raise ValueError("读取期间文件已变动")
        return digest.hexdigest()


def project_manifest(root, boundary_ns):
    files, marks = {}, {}
    budget, deadline = [256 * 1024 * 1024], time.monotonic() + 3
    with directory(root) as base:
        device = os.fstat(base).st_dev

        path_bytes = 0
        def walk(fd, prefix, verify=False):
            nonlocal path_bytes
            if time.monotonic() > deadline or len(marks) > 16000 or len(prefix) > 2048:
                raise ValueError("目录超过核对上限")
            with os.scandir(fd) as scan:
                for entry in scan:
                    if entry.name == ".git":
                        continue
                    path = prefix + entry.name
                    st = entry.stat(follow_symlinks=False)
                    if st.st_dev != device or not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)):
                        continue
                    if stat.S_ISREG(st.st_mode) and st.st_nlink != 1:
                        continue
                    if st.st_ctime_ns > boundary_ns or (verify and marks.get(path) != signature(st)):
                        raise ValueError("采样期间目录已变动")
                    if not verify:
                        path_bytes += len(os.fsencode(path))
                        if len(marks) >= 16000 or path_bytes > 1024 * 1024 or time.monotonic() > deadline:
                            raise ValueError("目录超过核对上限")
                        marks[path] = signature(st)
                    if stat.S_ISDIR(st.st_mode):
                        child = os.open(entry.name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                        try:
                            walk(child, path + "/", verify)
                        finally:
                            os.close(child)
                    elif not verify:
                        files[path] = digest_at(fd, entry.name, budget, deadline)
        start = signature(os.fstat(base))
        if start[-1] > boundary_ns:
            raise ValueError("边界事件之后目录已有写入")
        walk(base, "")
        walk(base, "", True)
        if start != signature(os.fstat(base)):
            raise ValueError("采样期间项目已变动")
        return dict(files=files, directory="%s:%s" % start[:2])


def mapped(path):
    if path == "/workspace" or path.startswith("/workspace/"):
        return "/opt/claude-code" + path
    return path


def bounded(value, limit=24000):
    if not isinstance(value, str):
        return ""
    return value if len(value) <= limit else value[:limit] + "\n…（过长输出已截取）"


def identifier(value):
    return value if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,96}", value) else None


def agent_phase(status):
    if not isinstance(status, str):
        return None
    if status in ("stopped", "killed", "cancelled", "canceled", "interrupted"):
        return "stopped"
    if status == "async_launched":
        return "running"
    return status if status in ("queued", "running", "completed", "failed") else None


def agent_notice(row):
    role = row.get("type")
    if role == "queue-operation" and row.get("operation") == "enqueue":
        body = row.get("content")
    elif role == "attachment" and (row.get("attachment") or {}).get("type") == "queued_command":
        body = row["attachment"].get("prompt")
    elif role == "user" and row.get("promptSource") == "system" and isinstance(row.get("origin"), dict):
        body = (row.get("message") or {}).get("content")
    else:
        return
    if isinstance(body, list):
        body = next((b.get("text") for b in body if isinstance(b, dict) and b.get("type") == "text"), "")
    if not isinstance(body, str) or not body.lstrip().startswith("<task-notification>"):
        return
    def field(label):
        m = re.search(r"<" + label + r">([\s\S]*?)</" + label + ">", body[:160000])
        return m[1].strip() if m else ""
    tool, task = identifier(field("tool-use-id")), identifier(field("task-id"))
    phase = agent_phase(field("status"))
    if not (tool or task) or not phase:
        return
    agent = dict(key=tool or "", record="notice", taskId=task, phase=phase,
                 activity=bounded(field("summary"), 600), result=bounded(field("result")))
    # 同一通知可先后出现在队列和主记录里，两次读取共用事件标识。
    marker = hashlib.sha256(json.dumps([task, tool, phase, agent["result"], agent["activity"]]).encode()).hexdigest()
    return dict(kind="agent", agent=agent, id="agent-notice:"+marker, time=row.get("timestamp",""), cwd=row.get("cwd",""), text="")


def link_agents(parent, sid, requested):
    requested = set(filter(identifier, requested))
    if not requested or not os.path.isdir(os.path.join(parent, sid, "subagents")):
        return []
    linked = []
    try:
        with directory(os.path.join(parent, sid, "subagents")) as fd, os.scandir(fd) as entries:
            for entry in entries:
                match = re.fullmatch(r"agent-([A-Za-z0-9_-]{1,96})\.meta\.json", entry.name)
                if not match or not entry.is_file(follow_symlinks=False):
                    continue
                try:
                    with os.fdopen(os.open(entry.name, os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW, dir_fd=fd),"rb") as f:
                        st = os.fstat(f.fileno())
                        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 131072:
                            continue
                        meta = json.loads(f.read(131073))
                except (OSError, ValueError):
                    continue
                tool = meta.get("toolUseId") if isinstance(meta, dict) else None
                if not isinstance(tool, str) or tool not in requested:
                    continue
                child = match[1]
                linked.append(dict(kind="agent", id="agent-link:"+tool+":"+child, time="", cwd="", text="",
                                   agent=dict(key=tool, record="link", childId=child, phase="unknown")))
                requested.remove(tool)
                if not requested:
                    break
    except (FileNotFoundError, NotADirectoryError):
        pass
    return linked


TERMINAL_AGENT_PHASES = ("completed", "failed", "stopped")


def unresolved_agents_in(evts):
    """返回页内尚未进入终态的子智能体映射：unresolved_keys, unresolved_tasks, task_to_key。"""
    phases = {}
    key_to_child = {}
    child_to_keys = {}
    task_stops = set()
    for e in evts:
        if e.get("kind") == "start" and e.get("name") == "TaskStop" and identifier(e.get("tool")):
            task_stops.add(e["tool"])
        ag = e.get("agent")
        if e.get("kind") == "agent" and isinstance(ag, dict):
            key = identifier(ag.get("key"))
            child = identifier(ag.get("childId"))
            if key and child and ag.get("record") != "notice" and not key_to_child.get(key):
                key_to_child[key] = child
                child_to_keys.setdefault(child, set()).add(key)
    by_child = {c: next(iter(ks)) for c, ks in child_to_keys.items() if len(ks) == 1}
    for e in evts:
        ag = e.get("agent")
        if e.get("kind") == "agent" and isinstance(ag, dict):
            rec = ag.get("record")
            if rec == "link":
                continue
            key = identifier(ag.get("key"))
            task = identifier(ag.get("taskId"))
            if rec == "notice":
                linked = by_child.get(task) if task else None
                key = key if (key and (not linked or linked == key)) else linked
            if not key:
                continue
            if phases.get(key) not in TERMINAL_AGENT_PHASES:
                phases[key] = ag.get("phase")
        elif e.get("kind") == "result":
            tool = identifier(e.get("tool"))
            stopped = identifier(e.get("stoppedAgentTask"))
            if stopped and not e.get("failed") and tool in task_stops:
                linked = by_child.get(stopped)
                if linked and phases.get(linked) not in TERMINAL_AGENT_PHASES:
                    phases[linked] = "stopped"
            elif tool in phases and phases.get(tool) not in TERMINAL_AGENT_PHASES:
                ap = e.get("agentPhase") or ("failed" if e.get("failed") else None)
                if ap in TERMINAL_AGENT_PHASES:
                    phases[tool] = ap
    unresolved_keys = {k for k, p in phases.items() if p in ("queued", "running")}
    unresolved_tasks = set()
    task_to_key = {}
    for k in unresolved_keys:
        c = key_to_child.get(k)
        if c:
            unresolved_tasks.add(c)
            if by_child.get(c) == k:
                task_to_key[c] = k
    return unresolved_keys, unresolved_tasks, task_to_key


def terminal_resolved_in(evts, wanted_keys, wanted_tasks):
    """返回本页输出中已确认进入终态的 key 与 taskId 集合。"""
    resolved_keys, resolved_tasks = set(), set()
    task_stops = set()
    for e in evts:
        if e.get("kind") == "start" and e.get("name") == "TaskStop" and identifier(e.get("tool")):
            task_stops.add(e["tool"])
    for e in evts:
        ag = e.get("agent")
        if e.get("kind") == "agent" and isinstance(ag, dict):
            if ag.get("record") == "link" or ag.get("phase") not in TERMINAL_AGENT_PHASES:
                continue
            key = identifier(ag.get("key"))
            task = identifier(ag.get("taskId")) or identifier(ag.get("childId"))
            if key and key in wanted_keys:
                resolved_keys.add(key)
            if task and task in wanted_tasks:
                resolved_tasks.add(task)
        elif e.get("kind") == "result":
            tool = identifier(e.get("tool"))
            stopped = identifier(e.get("stoppedAgentTask"))
            if stopped and stopped in wanted_tasks and not e.get("failed") and tool in task_stops:
                resolved_tasks.add(stopped)
            elif tool and tool in wanted_keys:
                ap = e.get("agentPhase") or ("failed" if e.get("failed") else None)
                if ap in TERMINAL_AGENT_PHASES:
                    resolved_keys.add(tool)
    return resolved_keys, resolved_tasks


def reconcile_agent_notices(f, scan_start, scan_end, sid, wanted_keys, wanted_tasks, task_to_key, deadline):
    """在指定字节区间按字节预过滤扫描，补齐跨分页或重连遗漏的子智能体终态事件。"""
    if scan_start >= scan_end or not (wanted_keys or wanted_tasks):
        return []
    wanted_keys = set(wanted_keys)
    wanted_tasks = set(wanted_tasks)
    task_to_key = dict(task_to_key)
    key_bytes = [k.encode("ascii") for k in wanted_keys]
    task_bytes = [t.encode("ascii") for t in wanted_tasks]
    f.seek(scan_start)
    found = {}
    task_stop_tools = set()
    while f.tell() < scan_end and time.monotonic() < deadline:
        pos = f.tell()
        line = f.readline(16 * 1024 * 1024)
        if not line or not line.endswith(b"\n"):
            break
        has_notice = b"<task-notification>" in line
        has_stop_call = b'"TaskStop"' in line
        has_local_agent = b'"local_agent"' in line
        has_tool_result = b'"tool_result"' in line and any(kb in line for kb in key_bytes)
        if not (has_notice or has_stop_call or has_local_agent or has_tool_result):
            continue
        if has_notice and not (any(kb in line for kb in key_bytes) or any(tb in line for tb in task_bytes)):
            if not (has_stop_call or has_local_agent or has_tool_result):
                continue
        if has_local_agent and not any(tb in line for tb in task_bytes):
            if not (has_notice or has_stop_call or has_tool_result):
                continue
        try:
            row = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(row, dict) or row.get("sessionId", sid) != sid or row.get("isSidechain") or row.get("isMeta"):
            continue
        if has_notice:
            notice = agent_notice(row)
            if notice:
                ag = notice["agent"]
                phase = ag.get("phase")
                tool = identifier(ag.get("key"))
                task = identifier(ag.get("taskId"))
                if phase in TERMINAL_AGENT_PHASES and ((tool and tool in wanted_keys) or (task and task in wanted_tasks)):
                    if not tool and task and task in task_to_key:
                        ag["key"] = task_to_key[task]
                    # 队列通知之后可能延迟写入主记录，必须沿用首次通知时间。
                    found.setdefault(notice["id"], notice)
                continue
        role = row.get("type")
        msg_obj = row.get("message") if isinstance(row.get("message"), dict) else {}
        blocks = msg_obj.get("content", [])
        if not isinstance(blocks, list):
            continue
        if role == "assistant" and has_stop_call:
            for b in blocks:
                if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "TaskStop":
                    tid = identifier(b.get("id"))
                    if tid:
                        task_stop_tools.add(tid)
        elif role == "user" and (has_local_agent or has_tool_result):
            payload = row.get("toolUseResult")
            meta = payload if isinstance(payload, dict) else {}
            for index, b in enumerate(blocks):
                if not isinstance(b, dict) or b.get("type") != "tool_result":
                    continue
                tool = identifier(b.get("tool_use_id"))
                common = dict(id=str(row.get("uuid") or pos) + ":" + str(index), parent=row.get("parentUuid"),
                              time=row.get("timestamp") or "", cwd=bounded(row.get("cwd"), 3000))
                if has_local_agent and meta.get("task_type") == "local_agent" and not b.get("is_error"):
                    stopped_task = identifier(meta.get("task_id"))
                    if stopped_task in wanted_tasks and (scan_start > 0 or (tool and tool in task_stop_tools)):
                        ev_id = common["id"] + ":agent-stop"
                        key = task_to_key.get(stopped_task, "")
                        found[ev_id] = dict(common, id=ev_id, kind="agent", text="",
                                            agent=dict(key=key, taskId=stopped_task, record="notice", phase="stopped"))
                        continue
                if has_tool_result and tool in wanted_keys:
                    child = identifier(meta.get("agentId"))
                    if child and child not in wanted_tasks:
                        wanted_tasks.add(child)
                        task_bytes.append(child.encode("ascii"))
                        task_to_key.setdefault(child, tool)
                    phase = agent_phase(meta.get("status"))
                    if meta.get("interrupted") or phase == "stopped":
                        phase = "stopped"
                    elif b.get("is_error"):
                        phase = "failed"
                    if phase in TERMINAL_AGENT_PHASES:
                        content = b.get("content", "")
                        if isinstance(content, list):
                            content = "\n".join(bounded(i.get("text")) for i in content if isinstance(i, dict) and i.get("type") == "text")
                        content = bounded(content or "\n".join(filter(None, [bounded(meta.get("stdout")), bounded(meta.get("stderr"))])))
                        if child:
                            ev = dict(common, kind="agent", text="",
                                      agent=dict(key=tool, childId=child, record="update", phase=phase, result=content))
                            found[ev["id"]] = ev
                        else:
                            ev_id = "agent-result:" + common["id"]
                            ev = dict(common, id=ev_id, kind="agent", text="",
                                      agent=dict(key=tool, record="update", phase=phase, result=content))
                            found[ev_id] = ev
    return list(found.values())


def prompt_text(content):
    if isinstance(content, str):
        return content
    return "\n".join(block["text"] for block in content if isinstance(block, dict)
                     and block.get("type") == "text" and isinstance(block.get("text"), str)
                     and block["text"].strip()) if isinstance(content, list) else ""


# CLI 为整段粘贴附加两行空白和成对的临时 ID。只解开完整的用户输入封套，
# 同一份内容用于展示、发件箱回执和长文本摘要，不改写原始日志。
_PASTED_PROMPT = re.compile(
    r'\A\r?\n\r?\n<pasted_content id="([0-9a-fA-F]{4})">\r?\n'
    r'(.+?)\r?\n</pasted_content id="\1">\r?\n\Z', re.DOTALL)


def user_prompt_body(text):
    if not text.startswith(("\n\n<pasted_content ", "\r\n\r\n<pasted_content ")):
        return text
    match = _PASTED_PROMPT.fullmatch(text)
    if match and '<pasted_content ' not in match[2] and match[2].strip():
        return match[2]
    return text


def prompt_fields(text, position, kind):
    fields = dict(history=kind, logOffset=position)
    if len(text) > 64000:
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        fields["historyDigest"] = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    else:
        fields["historyText"] = text
    return fields


def human_prompt(value, text):
    origin = value.get("origin")
    return (not value.get("isMeta") and value.get("humanTurn") is not False
            and value.get("promptSource") != "system"
            and (origin is None or isinstance(origin, dict) and origin.get("kind") == "human")
            and bool(text.strip())
            and not text.lstrip().startswith(("<task-notification", "<cross-session-message", "<teammate-message",
                                             "<local-command-", "<command-name>", "<command-message>", "[Request interrupted by user")))


def native_queue_record(row, position):
    operation = row.get("operation")
    if row["type"] == "queue-operation" and operation in ("enqueue", "dequeue"):
        value = row
        text = prompt_text(row.get("content"))
        command_id, delivery_id = identifier(row.get("commandUuid")), identifier(row.get("deliveryId"))
        history = "native_queued" if operation == "enqueue" else "native_dequeue"
    elif row["type"] == "attachment" and isinstance(row.get("attachment"), dict) and row["attachment"].get("type") == "queued_command":
        value = row["attachment"]
        operation = "queued_command"
        text = prompt_text(value.get("prompt"))
        command_id, delivery_id = identifier(value.get("source_uuid")), identifier(value.get("delivery_id"))
        origin = value.get("origin")
        if not (isinstance(origin, dict) and origin.get("kind") == "human" or origin is None and value.get("humanTurn") is True):
            return
        if value.get("commandMode") != "prompt" or not (command_id or delivery_id or identifier(row.get("uuid"))):
            return
        history = "queued_command"
    else:
        return
    if value.get("commandMode") not in (None, "prompt") or not human_prompt(value, text) or not human_prompt(row, text):
        return
    text = user_prompt_body(text)
    native = dict(operation=operation)
    if command_id:
        native["commandId"] = command_id
    if delivery_id:
        native["deliveryId"] = delivery_id
    # 同一命令的消费附件可能重写，使用来源标识去重；有相同正文的不同命令仍然独立。
    key = (command_id or delivery_id) if operation == "queued_command" else None
    return dict(kind="user" if operation == "queued_command" else "native-queue",
                id="native:" + operation + ":" + str(key or row.get("uuid") or position), nativeQueue=native,
                parent=row.get("parentUuid"), time=row.get("timestamp") or "", cwd=bounded(row.get("cwd"), 3000),
                text=bounded(text, 64000), **prompt_fields(text, position, history))


def monitor_events(row, position):
    # 只读已消费的系统通知。enqueue 没有可靠的来源标记，同一事件稍后会作为消息或附件出现。
    if row.get("type") == "user" and row.get("promptSource") == "system":
        source = row
        content = (row.get("message") or {}).get("content")
    elif row.get("type") == "attachment" and (row.get("attachment") or {}).get("type") == "queued_command":
        source = row["attachment"]
        content = source.get("prompt")
    else:
        return None
    origin = source.get("origin")
    if not isinstance(origin, dict) or origin.get("kind") != "task-notification":
        return None
    body = prompt_text(content).strip()
    event = re.search(r"<event>(.*?)</event>", body, re.S)
    if not event or not event[1].strip():
        return []
    summary = re.search(r"<summary>(.*?)</summary>", body, re.S)
    title = unescape(summary[1]).strip() if summary else ""
    title = re.sub(r"^Monitor event:\s*", "", title).strip('"')
    return [dict(kind="monitor", id=str(row.get("uuid") or position) + ":0",
                 time=row.get("timestamp") or "", cwd=bounded(row.get("cwd"), 3000),
                 description=bounded(title, 600), text=bounded(unescape(event[1].strip())))]


def events(row, sid, position, config="", backup_cache=None, budget=None, deadline=None, root=None, skip_snapshots=False):
    if row.get("sessionId", sid) != sid or row.get("isSidechain") or row.get("isMeta"):
        return []
    notice = agent_notice(row)
    if notice:
        return [notice]
    monitor = monitor_events(row, position)
    if monitor is not None:
        return monitor
    role = row.get("type")
    if role in ("queue-operation", "attachment"):
        queued = native_queue_record(row, position)
        return [queued] if queued else []
    if role == "file-history-snapshot" and not row.get("isSnapshotUpdate"):
        if skip_snapshots:
            return []
        snapshot = row.get("snapshot") or {}
        message = snapshot.get("messageId") or row.get("messageId")
        files = {}
        budget = budget if budget is not None else [64 * 1024 * 1024]
        deadline = deadline if deadline is not None else time.monotonic() + 2
        cache = {} if backup_cache is None else backup_cache
        for path, backup in (snapshot.get("trackedFileBackups") or {}).items():
            if root is not None:
                if not root or ".." in path.split("/") or (path.startswith("/") and not mapped(path).startswith(root + "/")):
                    continue
            if len(files) >= 16000 or len(path) > 2048:
                continue
            if not isinstance(backup, dict) or "backupFileName" not in backup:
                continue
            name = backup["backupFileName"]
            if name is None:
                files[path] = None
            elif isinstance(name, str) and re.fullmatch(r"[\w.-]+@v[0-9]+", name) and config:
                try:
                    if name not in cache:
                        with directory(os.path.join(config, "file-history", sid)) as fd:
                            cache[name] = digest_at(fd, name, budget, deadline)
                    files[path] = cache[name]
                except (OSError, ValueError):
                    continue
        return [dict(kind="snapshot", id="snapshot:"+str(message), snapshotMessage=message, files=files,
                     time=snapshot.get("timestamp", ""), cwd="", text="")] if message else []
    if role == "system" and row.get("subtype") == "turn_duration":
        dur = row.get("durationMs")
        extra = {"durationMs": int(dur)} if type(dur) in (int, float) and dur >= 0 else {}
        return [dict(kind="end", id=str(row.get("uuid") or position)+":end", cwd=row.get("cwd", ""),
                     time=row.get("timestamp", ""), text="", logOffset=position, history="turn_duration", **extra)]
    if role not in ("assistant", "user") or row.get("isApiErrorMessage"):
        return []
    msg_obj = row.get("message") if isinstance(row.get("message"), dict) else {}
    blocks = msg_obj.get("content", [])
    usage_info = None
    if role == "assistant" and isinstance(msg_obj.get("usage"), dict):
        u = msg_obj["usage"]
        inp_tok = u.get("input_tokens")
        out_tok = u.get("output_tokens")
        cc_tok = u.get("cache_creation_input_tokens")
        cr_tok = u.get("cache_read_input_tokens")
        if any(type(v) is int and v > 0 for v in (inp_tok, out_tok, cc_tok, cr_tok)):
            usage_info = {
                "input": inp_tok if type(inp_tok) is int and inp_tok > 0 else 0,
                "output": out_tok if type(out_tok) is int and out_tok > 0 else 0,
                "cacheCreate": cc_tok if type(cc_tok) is int and cc_tok > 0 else 0,
                "cacheRead": cr_tok if type(cr_tok) is int and cr_tok > 0 else 0,
            }
            mid = msg_obj.get("id")
            if isinstance(mid, str) and 1 <= len(mid) <= 128:
                usage_info["messageId"] = mid
    if isinstance(blocks, str):
        blocks = [{"type": "text", "text": blocks}]
    if not isinstance(blocks, list):
        blocks = []
    full_text = prompt_text(blocks) if role == "user" else ""
    if role == "user" and row.get("isCompactSummary"):
        body = bounded(full_text, 64000)
        if body.strip():
            common = dict(id=str(row.get("uuid") or position) + ":0", parent=row.get("parentUuid"),
                          time=row.get("timestamp") or "", cwd=bounded(row.get("cwd"), 3000))
            return [dict(common, kind="user", text=body, compactSummary=True)]
        return []
    prompt = role == "user" and human_prompt(row, full_text) and not any(
        row.get(flag) for flag in ("isCompactSummary", "isVisibleInTranscriptOnly", "isSynthetic", "toolUseResult", "sourceToolAssistantUUID")
    ) and not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in blocks)
    if prompt and "<pasted_content " in full_text:
        blocks = [dict(block, text=user_prompt_body(block["text"]))
                  if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
                  else block for block in blocks]
        full_text = prompt_text(blocks)
    result = []
    for index, b in enumerate(blocks):
        if not isinstance(b, dict):
            continue
        common = dict(id=str(row.get("uuid") or position) + ":" + str(index), parent=row.get("parentUuid"),
                      time=row.get("timestamp") or "", cwd=bounded(row.get("cwd"), 3000))
        kind = b.get("type")
        if kind == "text":
            body = bounded(b.get("text"), 64000)
            if body.strip():
                result.append(dict(common, kind=role, text=body))
                if prompt and len(result) == 1:
                    result[-1].update(prompt_fields(full_text, position, "user_message"))
        elif role == "assistant" and kind == "thinking":
            thought = bounded(b.get("thinking") or b.get("text"), 24000)
            if thought.strip():
                # Claude Code 新版 thinkingDisplay="updates" / staysIfReplyIsCut=True 在终端直接展示为
                # `● ... · summary`（包括主会话对子智能体结果的评价与阶段推进），必须作为可见正文输出而非隐藏进思考折叠。
                if row.get("thinkingDisplay") == "updates" or row.get("staysIfReplyIsCut") is True:
                    result.append(dict(common, kind="assistant", text=thought.strip(), thinkingSummary=True))
                else:
                    result.append(dict(common, kind="thinking", text=thought))
        elif role == "assistant" and kind == "redacted_thinking":
            result.append(dict(common, kind="thinking", text="", redacted=True))
        elif role == "assistant" and kind == "tool_use":
            inp = b.get("input") or {}
            path = bounded(inp.get("file_path") or inp.get("notebook_path"), 3000)
            name = bounded(b.get("name"), 128)
            if name in ("Agent", "Task") and identifier(b.get("id")):
                agent = dict(key=b["id"], record="spawn", phase="queued",
                             name=bounded(inp.get("name") or inp.get("description") or inp.get("subagent_type") or "子智能体", 180),
                             task=bounded(inp.get("prompt") or inp.get("description")))
                result.append(dict(common, kind="agent", agent=agent, text=""))
                continue
            todos = None
            if name == "TodoWrite" and isinstance(inp.get("todos"), list):
                parsed_todos = [
                    dict(content=bounded(t.get("content"), 160), status=bounded(t.get("status") or "pending", 24))
                    for t in inp["todos"][:20]
                    if isinstance(t, dict) and isinstance(t.get("content"), str) and t["content"].strip()
                ]
                if parsed_todos:
                    todos = parsed_todos
            is_bg_shell = name == "Bash" and inp.get("run_in_background") is True
            shell_description = bounded(inp.get("description"), 200) if name == "Bash" else ""
            result.append(dict(common, kind="start", tool=b.get("id"), name=name, path=path,
                               text=bounded(inp.get("command") or path or inp.get("description") or name),
                               before=bounded(inp.get("old_string")), after=bounded(inp.get("new_string")),
                               **({"todos": todos} if todos else {}),
                               **({"background": True} if is_bg_shell else {}),
                               **({"description": shell_description} if shell_description else {})))
        elif role == "user" and kind == "tool_result":
            payload = row.get("toolUseResult")
            meta = payload if isinstance(payload, dict) else {}
            content = b.get("content", "")
            if isinstance(content, list):
                content = "\n".join(bounded(i.get("text")) for i in content if isinstance(i, dict) and i.get("type") == "text")
            content = bounded(content or "\n".join(filter(None, [bounded(meta.get("stdout")), bounded(meta.get("stderr"))])))
            child, tool = identifier(meta.get("agentId")), identifier(b.get("tool_use_id"))
            resumed_child = identifier(meta.get("resumedAgentId")) or identifier(meta.get("revivedAgentId"))
            phase = agent_phase(meta.get("status"))
            if meta.get("interrupted") or phase == "stopped":
                phase = "stopped"
            elif b.get("is_error"):
                phase = "failed"
            if tool and child:
                phase = phase or ("running" if meta.get("isAsync") is True else "unknown")
                agent = dict(key=tool, childId=child, record="update", phase=phase)
                if phase in ("completed","failed","stopped"):
                    agent["result"] = content
                result.append(dict(common, kind="agent", agent=agent, text=""))
                continue
            if tool and resumed_child and meta.get("success") is not False and not b.get("is_error"):
                resumed_name = bounded(meta.get("message") or ("恢复子任务 " + resumed_child[:7]), 180)
                agent = dict(key=tool, childId=resumed_child, record="spawn", phase="running", name=resumed_name)
                result.append(dict(common, id=common["id"] + ":agent", kind="agent", agent=agent, text=""))
            stopped_task = identifier(meta.get("task_id")) if meta.get("task_type") == "local_agent" and not b.get("is_error") else None
            stopped_shell = identifier(meta.get("task_id")) if meta.get("task_type") in ("local_bash", "shell", "bash", "local_shell") and not b.get("is_error") else None
            bg_task_id = identifier(meta.get("backgroundTaskId")) if not b.get("is_error") else None
            code = meta.get("exitCode", meta.get("exit_code"))
            hunks = meta.get("structuredPatch") or []
            patch = "\n".join(str(line) for h in hunks if isinstance(h, dict) for line in
                              (["@@ -" + str(h.get("oldStart")) + " +" + str(h.get("newStart")) + " @@"] + list(h.get("lines", []))))
            if not patch and isinstance(meta.get("content"), str):
                old = meta.get("originalFile")
                new = meta["content"]
                if meta.get("type") == "create":
                    old = ""
                if isinstance(old, str) and len(old) + len(new) <= 48000:
                    patch = "\n".join(difflib.unified_diff(old.splitlines(), new.splitlines(), lineterm=""))
            result.append(dict(common, kind="result", tool=b.get("tool_use_id"), text=content, patch=bounded(patch),
                               failed=bool(b.get("is_error") or meta.get("interrupted") or (type(code) is int and code != 0)),
                               code=code if type(code) is int else None, **({"agentPhase": phase} if phase else {}),
                               **({"stoppedAgentTask": stopped_task} if stopped_task else {}),
                               **({"stoppedShellTask": stopped_shell} if stopped_shell else {}),
                               **({"backgroundTaskId": bg_task_id} if bg_task_id else {})))
    if usage_info is not None and result:
        result[0]["usage"] = usage_info
    if role == "assistant" and msg_obj.get("stop_reason") in ("end_turn", "stop_sequence", "max_tokens") and not any(
        isinstance(block, dict) and block.get("type") == "tool_use" for block in blocks
    ):
        end_ev = dict(kind="end", id=str(row.get("uuid") or position)+":end", cwd=row.get("cwd", ""),
                      time=row.get("timestamp", ""), text="", logOffset=position, history="end_turn")
        if usage_info is not None and not result:
            end_ev["usage"] = usage_info
        result.append(end_ev)
    return result


@contextmanager
def open_transcript(parent, sid, child):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if child:
        with directory(os.path.join(parent, sid, "subagents")) as fd:
            handle = os.open("agent-"+child+".jsonl", flags, dir_fd=fd)
    else:
        handle = os.open(os.path.join(parent, sid+".jsonl"), flags)
    with os.fdopen(handle, "rb") as stream:
        yield stream


def complete_boundary(stream, end):
    """返回 end 之前最后一个完整行的结束位置，保留末尾未写完的记录。"""
    while end:
        start = max(0, end - 65536)
        stream.seek(start)
        newline = stream.read(end - start).rfind(b"\n")
        if newline >= 0:
            return start + newline + 1
        end = start
    return 0


def is_real_human_user_row(row, sid):
    if (not isinstance(row, dict) or row.get("type") != "user" or row.get("sessionId", sid) != sid
            or row.get("isSidechain") or row.get("isMeta") or row.get("isCompactSummary")
            or row.get("isVisibleInTranscriptOnly") or row.get("isSynthetic")
            or row.get("toolUseResult") or row.get("sourceToolAssistantUUID")
            or agent_notice(row)):
        return False
    msg = row.get("message")
    if not isinstance(msg, dict):
        return False
    content = msg.get("content")
    if isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
        return False
    text = prompt_text(content)
    if not text.strip():
        return False
    if text.lstrip().startswith(("<local-command-", "<command-name>", "<command-message>")):
        return False
    return human_prompt(row, text)


def recent_start(stream, end, sid, turn_limit, window_bytes=128 * 1024):
    """按真实用户输入划轮；工具密集的长轮另以字节数分页，整行只属于一页。"""
    floor = max(0, end - window_bytes)
    stream.seek(max(0, floor - 1))
    if floor and stream.read(1) != b"\n":
        stream.readline(end - floor)
    start = stream.tell()
    if end and start == end:
        return complete_boundary(stream, end - 1)
    lines = stream.read(end - start).split(b"\n")
    pos, turns = end, 0
    for line in reversed(lines[:-1]):
        pos -= len(line) + 1
        if b'"user"' not in line:
            continue
        try:
            row = json.loads(line)
            if is_real_human_user_row(row, sid):
                turns += 1
                if turns == turn_limit:
                    return pos
        except (KeyError, ValueError, TypeError, AttributeError):
            continue
    return start


def find_turn_start(stream, end, sid, turn_limit, max_scan_bytes, deadline):
    """从尾部小块开始，逐步扩大到 4MB 向前回溯，定位第 turn_limit 条真实人类提问的字节起点（跳过工具与大体积噪声行）。"""
    pos = end
    turns = 0
    last_turn_pos = None
    scanned = 0
    chunk_bytes = 256 * 1024
    while pos > 0 and scanned < max_scan_bytes and time.monotonic() < deadline:
        floor = max(0, pos - min(chunk_bytes, max_scan_bytes - scanned))
        chunk_bytes = min(chunk_bytes * 4, 4 * 1024 * 1024)
        stream.seek(max(0, floor - 1))
        if floor and stream.read(1) != b"\n":
            stream.readline(pos - floor)
        chunk_start = stream.tell()
        if chunk_start >= pos:
            chunk_start = complete_boundary(stream, pos - 1)
            if chunk_start >= pos:
                break
            # 与 read_slice 的单行上限一致。超大行留给它分块跳过并发出提示。
            if pos - chunk_start > 16 * 1024 * 1024:
                scanned += pos - chunk_start
                pos = chunk_start
                continue
            stream.seek(chunk_start)
        data = stream.read(pos - chunk_start)
        lines = data.split(b"\n")
        cur = pos
        for line in reversed(lines[:-1]):
            cur -= len(line) + 1
            if b'"user"' not in line:
                continue
            if b'"tool_result"' in line and b'"toolUseResult"' in line:
                continue
            try:
                row = json.loads(line)
                if is_real_human_user_row(row, sid):
                    turns += 1
                    last_turn_pos = cur
                    if turns >= turn_limit:
                        return cur, turns
            except (KeyError, ValueError, TypeError, AttributeError):
                continue
        scanned += pos - chunk_start
        pos = chunk_start
    if last_turn_pos is not None and pos > 0:
        return last_turn_pos, turns
    return pos, turns


def slim_history_events(evts):
    """历史前翻页瘦身：100% 保留用户提问、Claude 正式正文、轮次统计与子智能体状态，仅裁剪折叠明细中的超大文本。"""
    for e in evts:
        kind = e.get("kind")
        if kind == "thinking":
            t = e.get("text")
            if isinstance(t, str) and len(t) > 320:
                e["text"] = t[:320] + "…"
        elif kind == "result":
            limit = 800 if e.get("failed") else 400
            t = e.get("text")
            if isinstance(t, str) and len(t) > limit:
                e["text"] = t[:limit] + "…"
            p = e.get("patch")
            if isinstance(p, str) and len(p) > 1000:
                e["patch"] = p[:1000] + "\n…"
        elif kind == "start":
            t = e.get("text")
            if isinstance(t, str) and len(t) > 300:
                e["text"] = t[:300] + "…"
            for field in ("before", "after"):
                val = e.get(field)
                if isinstance(val, str) and len(val) > 400:
                    e[field] = val[:400] + "…"
    return evts


def page(req, watch=None, defer_sample=None):
    sid = req["sid"]
    if not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", sid):
        raise ValueError("无效会话 ID")
    projects = os.path.join(req["config"], "projects")
    absent = "absent:" + sid
    found = []
    try:
        entries = os.scandir(projects)
    except FileNotFoundError:
        # 只有配置目录本身可读且 projects 确实不存在，才可给出零基线。
        with os.scandir(req["config"]):
            if os.path.lexists(projects):
                raise
        entries = None
    if entries is not None:
        with entries:
            for project in entries:
                if not project.is_dir(follow_symlinks=False):
                    continue
                candidate = os.path.join(project.path, sid + ".jsonl")
                try:
                    info = os.stat(candidate, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("会话记录不可读")
                found.append(candidate)
    if len(found) > 1:
        raise ValueError("存在多个同名记录，无法确认来源")
    child = req.get("childId")
    if not found:
        if child is not None or req.get("before") is not None:
            raise ValueError("尚无会话记录")
        return dict(identity=absent, offset=0, before=0, more=False, complete=True, events=[],
                    reset=req.get("identity") != absent or req.get("offset", 0) != 0)
    if child is not None and (not identifier(child) or not identifier(req.get("tool"))):
        raise ValueError("无效子智能体记录")
    folder = os.path.dirname(found[0])
    with open_transcript(folder, sid, child) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("会话记录不可读")
        if watch is not None and not child and req.get("before") is None:
            watch(f)
            info = os.fstat(f.fileno())
        identity = "%d:%d" % (info.st_dev, info.st_ino)
        offset = req.get("offset", 0)
        created = child is None and req.get("before") is None and req.get("identity") == absent and offset == 0
        reset = not created and (identity != req.get("identity") or not 0 <= offset <= info.st_size)
        before = req.get("before")
        # 跨客户端长时间产生超大积压（>4MB）且显式允许快进时，直接切到最新尾窗避免十余轮慢速追尾；历史仍可上翻。
        if req.get("fastForward") and not reset and before is None and child is None and info.st_size - offset > 4 * 1024 * 1024:
            reset = True
        windowed = before is not None or (req.get("recent") and reset)
        end_offset = info.st_size
        if before is not None:
            if req.get("identity") != identity or type(before) is not int or not 0 <= before <= info.st_size:
                raise ValueError("历史游标已失效，请刷新当前会话")
            if before:
                f.seek(before - 1)
                if f.read(1) != b"\n":
                    raise ValueError("历史游标已失效，请刷新当前会话")
            end_offset = before
        elif windowed:
            end_offset = complete_boundary(f, end_offset)
        turn_limit = req.get("recentTurns", 6)
        if type(turn_limit) is not int or not 1 <= turn_limit <= 64:
            raise ValueError("无效的读取轮数")
        if before is not None:
            turn_limit = req.get("historyTurns", 24)
            if type(turn_limit) is not int or not 1 <= turn_limit <= 64:
                raise ValueError("无效的历史读取轮数")
        skip_snapshots = bool(req.get("skipSnapshots"))
        turn_boundary = bool(req.get("turnBoundary"))
        compact_history = bool(req.get("compactHistory", before is not None))
        window_bytes = 512 * 1024 if before is not None else 128 * 1024
        max_expand = 64 * 1024 * 1024 if before is not None else 16 * 1024 * 1024
        expand_deadline = time.monotonic() + (5.5 if before is not None else 2.5)
        fast_skip_tokens = (
            b'"type":"api-request', b'"type": "api-request',
            b'"type":"data-flow-', b'"type": "data-flow-',
            b'"type":"last-prompt"', b'"type": "last-prompt"',
            b'"type":"session-owner"', b'"type": "session-owner"',
            b'"type":"permission-mode"', b'"type": "permission-mode"',
            b'"type":"custom-title"', b'"type": "custom-title"',
            b'"type":"agent-name"', b'"type": "agent-name"',
            b'"type":"atis-latch"', b'"type": "atis-latch"',
        )

        def read_slice(slice_start, slice_end):
            f.seek(slice_start)
            slice_out, slice_chars = [], 0
            local_child_model = None
            local_blocked = False
            while f.tell() < slice_end and (windowed or (f.tell() - slice_start < batch * 1024 * 1024 and slice_chars < batch * 160000)):
                pos = f.tell()
                line = f.readline(16 * 1024 * 1024)
                if not line.endswith(b"\n"):
                    if len(line) == 16 * 1024 * 1024:
                        while line and not line.endswith(b"\n"):
                            line = f.readline(65536)
                        if line:
                            slice_out.append(dict(kind="notice", id=str(pos), cwd="", time="", text="一条超大会话事件已略过"))
                            continue
                    f.seek(pos)
                    local_blocked = True
                    break
                head = line[:96]
                if any(tok in head for tok in fast_skip_tokens):
                    continue
                if (b'"type":"attachment"' in head or b'"type": "attachment"' in head) and b"queued_command" not in line and b"<task-notification>" not in line:
                    continue
                try:
                    row = json.loads(line)
                    if child:
                        if not isinstance(row, dict) or row.get("sessionId") != sid or row.get("agentId") != child:
                            continue
                        if row.get("type") not in ("user", "assistant", "system"):
                            continue
                        if row.get("type") == "assistant" and not row.get("isMeta") and not row.get("isApiErrorMessage") and isinstance(row.get("message"), dict):
                            model = row["message"].get("model")
                            if isinstance(model, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,159}", model):
                                local_child_model = model
                        row["isSidechain"] = False
                    values = events(row, sid, pos, req["config"], cache, budget, deadline, root, skip_snapshots=skip_snapshots) if isinstance(row, dict) else []
                    if child:
                        values = [event for event in values if event["kind"] != "thinking"]
                except (ValueError, TypeError, AttributeError):
                    values = [dict(kind="notice", id=str(pos), cwd="", time="", text="一条会话事件无法解析")]
                slice_out.extend(values)
                if not windowed:
                    slice_chars += sum(len(json.dumps(v, ensure_ascii=False)) for v in values)
            return f.tell(), slice_out, local_child_model, local_blocked

        if windowed and child is None and turn_boundary:
            start, _ = find_turn_start(f, end_offset, sid, turn_limit, max_expand, expand_deadline)
            if start >= end_offset and end_offset > 0:
                start = recent_start(f, end_offset, sid, turn_limit, window_bytes)
        else:
            start = recent_start(f, end_offset, sid, turn_limit, window_bytes) if windowed else (0 if reset else offset)
        cache, budget, deadline = {}, [64 * 1024 * 1024], time.monotonic() + 2
        root = mapped(req.get("root") or "").rstrip("/")
        # 首屏和实时追尾保持小页。补读积压历史时增大页，减少逐页 SSH 往返。
        batch = 4 if not reset and info.st_size - start >= 1024 * 1024 else 1
        cursor, output, child_model, blocked_on_partial = read_slice(start, end_offset)
        # 历史翻页或首屏：若切片内只有工具过程/子任务/压缩元数据，向前回溯直到拿到真实人类提问轮次（或独立无工具回复）。
        if windowed and child is None and not turn_boundary and start > 0:
            def real_user_count(evts):
                return sum(1 for e in evts if e["kind"] == "user" and e.get("history") == "user_message")
            def has_standalone_assistant(evts):
                return any(e["kind"] == "assistant" and e.get("text", "").strip() for e in evts) and not any(e["kind"] in ("start", "result") for e in evts)
            found_users = real_user_count(output)
            if found_users == 0 and not has_standalone_assistant(output):
                target_start, _ = find_turn_start(f, start, sid, turn_limit, max_expand - (end_offset - start), expand_deadline)
                if target_start < start:
                    _, prev_out, _, _ = read_slice(target_start, start)
                    output = prev_out + output
                    start = target_start
        if compact_history and child is None and output:
            slim_history_events(output)
        if before is not None and cursor > end_offset:
            cursor = end_offset
            f.seek(end_offset)
        page_data = dict(identity=identity, offset=cursor,
                         more=not blocked_on_partial and cursor < end_offset,
                         complete=cursor >= (end_offset if before is not None else info.st_size),
                         reset=reset, events=output)
        if created:
            page_data["created"] = True
        if windowed:
            page_data["before"] = start
        if child:
            if child_model:
                page_data["model"] = child_model
            return page_data
        wanted = [e["agent"]["key"] for e in output if e.get("agent",{}).get("record") == "spawn"]
        pending_agents = req.get("pendingAgents") or []
        if isinstance(pending_agents, list):
            wanted.extend(pending_agents[:32])
        reconcile_pairs = []
        raw_reconcile = req.get("reconcileAgents")
        if before is None and not reset and start > 0 and isinstance(raw_reconcile, list):
            for item in raw_reconcile[:64]:
                if isinstance(item, str):
                    k, c = identifier(item), None
                elif isinstance(item, dict):
                    k, c = identifier(item.get("key")), identifier(item.get("childId"))
                else:
                    continue
                if k:
                    reconcile_pairs.append((k, c))
                    if not c:
                        wanted.append(k)
        linked_events = link_agents(folder, sid, wanted) if wanted else []
        if linked_events:
            output.extend(linked_events)
        seen_ids = None
        if before is not None and end_offset < info.st_size:
            unresolved_keys, unresolved_tasks, task_to_key = unresolved_agents_in(output)
            if unresolved_keys or unresolved_tasks:
                reconciled = reconcile_agent_notices(
                    f, end_offset, info.st_size, sid,
                    unresolved_keys, unresolved_tasks, task_to_key,
                    time.monotonic() + 2.0,
                )
                f.seek(cursor)
                if reconciled:
                    seen_ids = {e["id"] for e in output}
                    for ev in reconciled:
                        if ev["id"] not in seen_ids:
                            seen_ids.add(ev["id"])
                            output.append(ev)
        elif reconcile_pairs:
            linked_map = {e["agent"]["key"]: e["agent"]["childId"] for e in linked_events if e.get("agent", {}).get("childId")}
            req_keys, req_tasks = set(), set()
            child_to_keys = {}
            resolved_pairs = []
            for k, c in reconcile_pairs:
                c = c or linked_map.get(k)
                resolved_pairs.append((k, c))
                req_keys.add(k)
                if c:
                    req_tasks.add(c)
                    child_to_keys.setdefault(c, set()).add(k)
            done_keys, _ = terminal_resolved_in(output, req_keys, req_tasks)
            rem_keys, rem_tasks, rem_task_to_key = set(), set(), {}
            for k, c in resolved_pairs:
                # 同一个 childId 的新通知不能代替此前多次续跑的完成通知。
                if k in done_keys:
                    continue
                rem_keys.add(k)
                if c:
                    rem_tasks.add(c)
                    if len(child_to_keys.get(c, ())) == 1:
                        rem_task_to_key[c] = k
            if rem_keys or rem_tasks:
                reconciled = reconcile_agent_notices(
                    f, 0, start, sid,
                    rem_keys, rem_tasks, rem_task_to_key,
                    time.monotonic() + 2.5,
                )
                f.seek(cursor)
                if reconciled:
                    seen_ids = {e["id"] for e in output}
                    for ev in reconciled:
                        if ev["id"] not in seen_ids:
                            seen_ids.add(ev["id"])
                            output.append(ev)
        # 只在看到轮初输入、尚无工具，或看到有基线的结束事件时采样。旧日志不能重建现场。
        tail = [e for e in output if e["kind"] not in ("snapshot","agent","native-queue","thinking","monitor") and e.get("history") != "queued_command"]
        if before is not None or reset or not tail or f.tell() != info.st_size or root != os.path.normpath(root) or not root.startswith("/opt/claude-code/workspace/"):
            return page_data
        last = tail[-1]
        begin = last["kind"] == "user"
        end = last["kind"] == "end" and req.get("pending") and not reset and not any(e["kind"] == "user" for e in tail)
        cwd = mapped(last["cwd"] or req.get("pendingCwd") or "")
        if not (begin or end) or not (root == cwd or cwd.startswith(root + "/")) or ".." in cwd.split("/"):
            return page_data
        try:
            stamp = datetime.fromisoformat(last["time"].replace("Z", "+00:00"))
            if not stamp.tzinfo or not 0 <= time.time() - stamp.timestamp() < 30:
                return page_data
            row_id = last["id"].split(":")[0]
            event = next(e["id"] for e in tail if e["id"].split(":")[0] == row_id) if begin else last["id"]
            edge = "start" if begin else "end"
            path, boundary = found[0], int(stamp.timestamp() * 1_000_000_000)

            def collect():
                try:
                    sample = project_manifest(root, boundary)
                    if signature(info) == signature(os.stat(path, follow_symlinks=False)):
                        return dict(sample, edge=edge, root=root, event=event)
                except (OSError, ValueError, RecursionError):
                    pass
                return None

            if defer_sample is not None:
                defer_sample(collect)
                page_data["sampling"] = edge
            else:
                sample = collect()
                if sample:
                    page_data["sample"] = sample
        except (OSError, ValueError, RecursionError):
            pass
        return page_data


def watch_transcript(stream):
    """只监听已验证的主会话文件，无法使用 inotify 时仍按原方式读取。"""
    if not sys.platform.startswith("linux"):
        return None
    try:
        import ctypes
        libc = ctypes.CDLL(None)
        add = libc.inotify_add_watch
        fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        if fd >= 0:
            # IN_MODIFY | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF
            if add(fd, os.fsencode("/proc/self/fd/%d" % stream.fileno()), 0xC06) >= 0:
                return fd
            os.close(fd)
    except (ImportError, OSError, AttributeError):
        pass
    return None


def serve():
    """正文先返回。文件核对完成后唤醒同一游标，不能跨日志或项目复用。"""
    from concurrent.futures import ThreadPoolExecutor
    from threading import Lock
    executor = ThreadPoolExecutor(max_workers=1)
    output_lock = Lock()
    pending = None

    def emit(line):
        with output_lock:
            print(line, flush=True)

    def changed(_=None):
        emit('{"transcriptChanged":true}')

    for line in sys.stdin.buffer:
        fd = None

        def arm(stream):
            nonlocal fd
            fd = watch_transcript(stream)

        try:
            try:
                req = json.loads(line)
                jobs = []
                scope = (req["sid"], req["config"], req.get("root"))
                defer = jobs.append if req.get("asyncSamples") and req.get("watch") else None
                reply = page(req, arm if req.get("watch") else None, defer)
                if pending is not None:
                    owner, future = pending
                    if reply["reset"] or owner != (scope, reply["identity"], req.get("offset")):
                        future.cancel()
                        pending = None
                    elif future.done():
                        sample = future.result()
                        if sample:
                            reply["sample"] = sample
                        pending = None
                    elif reply["offset"] == req.get("offset") and not jobs:
                        reply["sampling"] = "waiting"
                    else:
                        future.cancel()
                        pending = None
                if jobs:
                    if pending is not None:
                        pending[1].cancel()
                    future = executor.submit(jobs[0])
                    pending = ((scope, reply["identity"], reply["offset"]), future)
                    future.add_done_callback(changed)
            except (OSError, ValueError) as exc:
                reply = {"error": str(exc)}
            emit(json.dumps(reply, ensure_ascii=False, separators=(",", ":")))
            if fd is not None and not reply.get("error") and not reply.get("more"):
                ready, _, _ = select.select([sys.stdin.buffer, fd], [], [])
                if fd in ready and sys.stdin.buffer not in ready:
                    changed()
        finally:
            if fd is not None:
                os.close(fd)
    executor.shutdown(wait=True)


if __name__ == "__main__":
    try:
        print(json.dumps(page(json.loads(base64.b64decode(sys.argv[1]))), ensure_ascii=False))
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
