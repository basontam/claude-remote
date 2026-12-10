#!/usr/bin/env python3
"""SSH registration and Claude Stop hook for locally created iOS Live Activities."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

ENVIRONMENTS = {"development": "api.sandbox.push.apple.com", "production": "api.push.apple.com"}


def database(root):
    # Tokens authorize pushes to an individual live activity. Keep DB and journals private.
    os.umask(0o077)
    db = sqlite3.connect(root / ".apple-liveview.sqlite3", timeout=2)
    db.execute("""CREATE TABLE IF NOT EXISTS activity(
        id TEXT PRIMARY KEY, sid TEXT NOT NULL, token TEXT, env TEXT NOT NULL, expires INTEGER NOT NULL)""")
    db.execute("CREATE TABLE IF NOT EXISTS provider(k TEXT PRIMARY KEY, issued INTEGER, bearer TEXT)")
    db.execute("DELETE FROM activity WHERE expires <= ?", (int(time.time()),))
    db.commit()
    return db


def binding(db, data, enabled, retire=False):
    sid = str(uuid.UUID(data["sid"]))
    activity = data["activity"]
    env = data["environment"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", activity) or env not in ENVIRONMENTS or env not in enabled:
        return False
    token = None if retire else data["token"]
    if not retire and not re.fullmatch(r"(?:[0-9a-f]{2}){16,256}", token):
        return False
    # A retired row blocks a late token update for the same activity.
    with db:
        result = db.execute("""INSERT INTO activity VALUES(?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET token=excluded.token, expires=excluded.expires
            WHERE activity.sid=excluded.sid AND activity.env=excluded.env AND activity.token IS NOT NULL""",
                            (activity, sid, token, env, int(time.time()) + 8 * 3600))
    return result.rowcount > 0


def bearer(db, cfg):
    import jwt
    now = int(time.time())
    cache_key = cfg["teamId"] + ":" + cfg["keyId"]
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT issued,bearer FROM provider WHERE k=?", (cache_key,)).fetchone()
        if row and 0 <= now - row[0] < 3000:
            return row[1]
        key = Path(cfg["keyPath"]).read_bytes()
        signed = jwt.encode({"iss": cfg["teamId"], "iat": now}, key, algorithm="ES256", headers={"kid": cfg["keyId"]})
        db.execute("INSERT OR REPLACE INTO provider VALUES(?,?,?)", (cache_key, now, signed))
        return signed


def end_body(now):
    return {"aps": {"timestamp": now, "event": "end", "dismissal-date": now - 1,
                    "content-state": {"phase": "finished", "stride": 0}}}


def finish(db, cfg, event, pending, send):
    if event.get("agent_id") or event.get("stop_hook_active") or not event.get("session_id"):
        return
    sid = str(uuid.UUID(event["session_id"]))
    rows = list(db.execute("SELECT id,token,env FROM activity WHERE sid=? AND token IS NOT NULL", (sid,)))
    if not rows or pending(event.get("transcript_path") or ""):
        return
    for identity, token, env in rows:
        if env not in cfg["environments"]:
            continue
        try:
            status = send(db, cfg, env, token, end_body(int(time.time())))
        except Exception as err:
            # A network or provider failure on one registration must not skip other activities.
            print("apple-liveview: " + type(err).__name__, file=sys.stderr)
            continue
        if status in (200, 410):
            with db:
                db.execute("UPDATE activity SET token=NULL WHERE id=? AND token=?", (identity, token))
        print(f"apple-liveview sid={sid[:8]} status={status}", file=sys.stderr)


def post(db, cfg, env, token, payload):
    import httpx
    headers = {"authorization": "bearer " + bearer(db, cfg),
               "apns-topic": cfg["bundleId"] + ".push-type.liveactivity",
               "apns-push-type": "liveactivity", "apns-priority": "10",
               "apns-expiration": str(int(time.time()) + 60)}
    with httpx.Client(http2=True, timeout=4, trust_env=False) as client:
        return client.post("https://" + ENVIRONMENTS[env] + "/3/device/" + token,
                           headers=headers, json=payload).status_code


def main():
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--bind", action="store_true")
    group.add_argument("--unbind", action="store_true")
    group.add_argument("--hook", choices=["Stop"])
    args = parser.parse_args()
    root = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    file = root / "apple-liveview.json"
    if not file.is_file():
        return
    cfg = json.loads(file.read_text())
    data = json.load(sys.stdin)
    db = database(root)
    try:
        if args.hook:
            # Use the same completion policy as the Harmony client, including live background jobs.
            from runpy import run_path
            pending = run_path(str(Path(__file__).with_name("huawei-push-notify.py")))["find_pending_background_tasks"]
            finish(db, cfg, data, pending, post)
        elif binding(db, data, cfg["environments"], args.unbind):
            print("retired" if args.unbind else "registered")
    finally:
        db.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        # HTTP errors can contain device tokens in the URL. Keep hook output free of tokens.
        print("apple-liveview: " + type(err).__name__, file=sys.stderr)
        sys.exit(1)
