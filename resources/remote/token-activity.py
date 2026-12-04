"""在远端按实际请求统计 Claude usage。标准输出只有汇总，不返回会话内容。"""
import base64
from contextlib import contextmanager, closing
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


BYTE_BUDGET = 96 * 1024 ** 2
TIME_BUDGET = 5
LINE_LIMIT = 4 * 1024 ** 2
ID = re.compile(r"[\w.:-]{1,256}", re.ASCII)
FIELDS = ("input", "output", "cacheRead", "cacheWrite")
DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
SCHEMA = """
CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, signature TEXT, pos INTEGER, bad INTEGER, skipping INTEGER);
CREATE TABLE IF NOT EXISTS events(path TEXT, owner TEXT, mid TEXT, rid TEXT, stamp INTEGER,
    i INTEGER, o INTEGER, r INTEGER, w INTEGER, PRIMARY KEY(path,owner,mid,rid)) WITHOUT ROWID;
"""
UPSERT = """
INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?)
ON CONFLICT(path,owner,mid,rid) DO UPDATE SET
    stamp=min(stamp,excluded.stamp), i=max(i,excluded.i), o=max(o,excluded.o),
    r=max(r,excluded.r), w=max(w,excluded.w)
"""
NO_TIME = 2**63-1
# JSONL 必须在远端扫描。SQLite 只投影这些元数据字段，正文、工具入参与结果不会解码到 Python 对象或写入索引。
META = ["type", "sessionId", "message.id", "requestId", "timestamp", "message.model"]
COUNTERS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
            "cache_creation.ephemeral_5m_input_tokens", "cache_creation.ephemeral_1h_input_tokens"]
def scalar(path, kind):
    key = "'$." + path + "'"
    return f"CASE WHEN json_type(doc,{key})='{kind}' THEN json_extract(doc,{key}) END"


PROJECTION = ("WITH row(doc) AS (SELECT CAST(? AS TEXT)) SELECT " +
              ",".join([scalar(k, "text") for k in META] +
                       [scalar("message.usage."+k, "integer") for k in COUNTERS]) + " FROM row")


@contextmanager
def directory(parent, parts):
    fd = os.dup(parent)
    try:
        for part in parts:
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def signature(s):
    return ":".join(map(str, (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)))


def discover(root):
    found = {}
    errors = []
    for folder, dirs, names, fd in os.fwalk("projects", dir_fd=root, onerror=lambda _:errors.append(True)):
        parts = folder.split("/")
        # 只进入项目的主记录层和按所属会话组织的子智能体目录，跳过记忆、工具输出等旁支。
        if len(parts) == 2:
            dirs[:] = [n for n in dirs if ID.fullmatch(n)]
        elif len(parts) == 3:
            dirs[:] = [n for n in dirs if n == "subagents"]
        if len(parts) != 2 and not (len(parts) >= 4 and parts[3] == "subagents"):
            continue
        for name in names:
            if not name.endswith(".jsonl"):
                continue
            try:
                s = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except OSError:
                errors.append(True)
                continue
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
                errors.append(True)
                continue
            found[folder+"/"+name] = (s, parts[2] if len(parts) >= 4 else "")
    return found, bool(errors)


def index(config):
    # 缓存仅位于远端临时目录，按用户和配置隔离。不能安全使用时退回内存。
    folder = "/tmp/ttmux-token-activity-" + str(os.getuid())
    path = folder + "/" + hashlib.sha256(("v1\0"+config).encode()).hexdigest() + ".sqlite"
    try:
        try:
            os.mkdir(folder, 0o700)
        except FileExistsError:
            pass
        s = os.lstat(folder)
        if s.st_uid != os.getuid() or s.st_mode != (stat.S_IFDIR | 0o700):
            raise OSError()
        fd = os.open(path, os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_NONBLOCK, 0o600)
        try:
            s = os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid():
                raise OSError()
        finally:
            os.close(fd)
        return sqlite3.connect(path, timeout=2)
    except (OSError, sqlite3.Error):
        return sqlite3.connect(":memory:")


def record(db, path, parent_sid, line):
    role, sid, mid, rid, stamp, model, *values = db.execute(PROJECTION,(line,)).fetchone()
    if role != "assistant" or model == "<synthetic>":
        return True
    mid = mid if isinstance(mid,str) and ID.fullmatch(mid) else ""
    rid = rid if isinstance(rid,str) and ID.fullmatch(rid) else ""
    if not mid and not rid:
        return False
    owner = parent_sid or (sid if isinstance(sid,str) and ID.fullmatch(sid) else os.path.basename(path)[:-6])
    stamp_ms = NO_TIME
    try:
        t = datetime.fromisoformat(stamp.replace("Z","+00:00"))
        if t.tzinfo:
            stamp_ms = int(t.timestamp()*1000)
    except (AttributeError, ValueError, OverflowError, OSError):
        pass
    nums = [n if type(n) is int and n >= 0 else -1 for n in values]
    i,o,r,w,short,long = nums
    if w < 0 and max(short,long) >= 0:
        w = max(0,short) + max(0,long)
    db.execute(UPSERT,(path,owner,mid,rid,stamp_ms,i,o,r,w))
    return all(v is None or type(v) is int and v >= 0 for v in values)


def scan(db, root, found, sid, budget, deadline):
    cached = {row[0]:row[1:] for row in db.execute("SELECT * FROM files")}
    for path, old in list(cached.items()):
        if path not in found or old[0] != signature(found[path][0]):
            db.execute("DELETE FROM events WHERE path=?", (path,))
            db.execute("DELETE FROM files WHERE path=?", (path,))
            del cached[path]
    partial = False
    def priority(path):
        s,owner = found[path]
        return (not (sid and (sid==owner or os.path.basename(path)==sid+".jsonl")), -s.st_mtime_ns, path)
    for path in sorted(found,key=priority):
        s,owner = found[path]
        sig,pos,bad,skipping = cached.get(path,(signature(s),0,0,0))
        partial |= bool(bad)
        if pos == s.st_size:
            continue
        if budget <= 0 or time.monotonic() >= deadline:
            partial = True
            continue
        parts = path.split("/")
        try:
            with directory(root,parts[:-1]) as parent, os.fdopen(os.open(parts[-1],
                    os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent),"rb") as f:
                if signature(os.fstat(f.fileno())) != sig:
                    partial = True
                    continue
                f.seek(pos)
                while pos<s.st_size and budget>0 and time.monotonic()<deadline:
                    line = f.readline(min(LINE_LIMIT,s.st_size-pos))
                    if not line:
                        break
                    budget -= len(line)
                    pos += len(line)
                    if skipping or len(line)==LINE_LIMIT and not line.endswith(b"\n"):
                        bad,skipping = 1,not line.endswith(b"\n")
                        continue
                    try:
                        if not line.isspace() and not record(db,path,owner,line):
                            bad=1
                    except (sqlite3.OperationalError, UnicodeError, OverflowError):
                        bad=1
                if signature(os.fstat(f.fileno())) != sig:
                    db.execute("DELETE FROM events WHERE path=?", (path,))
                    pos,bad,skipping=0,0,0
                    partial=True
        except OSError:
            partial=True
        db.execute("INSERT OR REPLACE INTO files VALUES (?,?,?,?,?)",(path,sig,pos,bad,skipping))
        partial |= bool(bad or pos<s.st_size)
    return partial


def aggregate(db, sid, end, zone):
    # 一个请求可先只有 message.id，随后同时带 requestId；主记录、子记录与复制的记录共用这套标识。
    aliases = {}
    def canonical(key):
        while key in aliases:
            target=aliases[key]
            if target in aliases:
                aliases[key]=aliases[target]
            key=target
        return key
    for mid,rid in db.execute("SELECT DISTINCT mid,rid FROM events WHERE mid!='' AND rid!=''"):
        left,right = canonical("m:"+mid),canonical("r:"+rid)
        if left != right:
            aliases[left]=right
    requests={}
    for owner,mid,rid,stamp,i,o,r,w in db.execute("SELECT owner,mid,rid,stamp,i,o,r,w FROM events"):
        key=canonical("r:"+rid if rid else "m:"+mid)
        old=requests.get(key)
        selected=bool(sid and owner==sid)
        requests[key]=(min(stamp,old[0]),max(i,old[1]),max(o,old[2]),max(r,old[3]),max(w,old[4]),
                       selected or old[5]) if old else (stamp,i,o,r,w,selected)
    start=end-timedelta(days=364)
    days={}
    session=dict.fromkeys((*FIELDS,"requests"),0)
    partial=not requests
    for stamp,i,o,r,w,selected in requests.values():
        if i<0 or o<0 or stamp==NO_TIME:
            partial=True
        if max(i,o,r,w)<0:
            continue
        values=[max(0,n) for n in (i,o,r,w)]
        if selected:
            for field,n in zip(FIELDS,values):
                session[field]+=n
            session["requests"]+=1
        if stamp!=NO_TIME:
            day=datetime.fromtimestamp(stamp/1000,timezone.utc).astimezone(zone).date()
            if start<=day<=end:
                key=day.isoformat()
                days[key]=days.get(key,0)+sum(values)
    return dict(sorted(days.items())),session if session["requests"] else None,partial


def query(db,root,sid,end,zone,byte_budget,time_budget):
    db.execute("PRAGMA temp_store=MEMORY")
    db.executescript(SCHEMA)
    with db:
        db.execute("BEGIN IMMEDIATE")
        found,partial=discover(root)
        partial |= scan(db,root,found,sid,byte_budget,time.monotonic()+time_budget)
        days,session,incomplete=aggregate(db,sid,end,zone)
        partial |= incomplete or not found or (sid is not None and session is None)
    return dict(days=days,session=session,partial=partial,through=end.isoformat())


def activity(req, *, byte_budget=BYTE_BUDGET, time_budget=TIME_BUDGET):
    end=date.fromisoformat(req["date"])
    zone=ZoneInfo(req["timezone"])
    config=req["config"]
    if not os.path.isabs(config) or ".." in config.split("/") or config=="/":
        raise ValueError("配置目录无效")
    sid=req.get("sid")
    if sid is not None and (not isinstance(sid,str) or not ID.fullmatch(sid)):
        raise ValueError("会话标识无效")
    config=os.path.normpath(config)
    top=os.open("/",DIR_FLAGS)
    try:
        with directory(top,config.strip("/").split("/")) as root:
            try:
                with closing(index(config)) as db:
                    return query(db,root,sid,end,zone,byte_budget,time_budget)
            except sqlite3.DatabaseError:
                # 缓存损坏或被其他进程占用时仍可按同一预算只读统计。
                with closing(sqlite3.connect(":memory:")) as db:
                    return query(db,root,sid,end,zone,byte_budget,time_budget)
    finally:
        os.close(top)


if __name__=="__main__":
    result=dict(days={},session=None,partial=True,through="")
    try:
        req=json.loads(base64.b64decode(sys.argv[1],validate=True))
        result["through"]=date.fromisoformat(req["date"]).isoformat()
        result=activity(req)
    except (OSError, ValueError, TypeError, IndexError, KeyError, sqlite3.Error, ZoneInfoNotFoundError):
        pass
    print(json.dumps(result,separators=(",",":")))
