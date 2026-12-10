#!/usr/bin/env python3
"""Huawei Push Kit V3 notifier for Claude Remote (HarmonyOS NEXT).

Designed to run on the remote Claude Code host (stdlib + openssl CLI, or
optional `cryptography` package) with zero mandatory pip dependencies.

Usage:
  # As Claude Code Stop / Notification / PermissionRequest hook (stdin JSON):
  python3 huawei-push-notify.py --hook Stop
  python3 huawei-push-notify.py --hook PermissionRequest

  # Send a direct test push to registered devices (or an explicit --token):
  python3 huawei-push-notify.py --test --title "测试通知" --body "点击返回会话" --sid "<sid>"

  # Verify service-account PS256 JWT generation & Push V3 gateway auth:
  python3 huawei-push-notify.py --check-auth

  # Merge Stop + PermissionRequest hooks into $CLAUDE_CONFIG_DIR/settings.json:
  python3 huawei-push-notify.py --install-hooks
"""

from __future__ import annotations

from datetime import datetime, timezone
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

DEFAULT_PUSH_ENDPOINT_TEMPLATE = "https://push-api.cloud.huawei.com/v3/{project_id}/messages:send"
DEFAULT_TOKEN_URI = "https://oauth-login.cloud.huawei.com/oauth2/v3/token"
DEFAULT_TIMEOUT_SEC = 5.0
DEDUPE_WINDOW_SEC = 15


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def hash_notification_id(seed: str) -> int:
    """Matches HarmonyOS Notifier.ets FNV-1a notification ID derivation."""
    h = 2166136261
    for ch in seed or "default":
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    if h >= 0x80000000:
        h -= 0x100000000
    return 10000 + (abs(h) % 800000)


def strip_markdown_preview(raw: str, max_len: int = 90) -> str:
    text = raw or ""
    text = re.sub(r"```[\s\S]*?```", " [代码] ", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"\1", text)
    text = re.sub(r"__([^_]+)__", r"\1", text)
    text = re.sub(r"^[#>*\-\s]+", "", text, flags=re.MULTILINE)
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return "任务已完成，点击查看完整结果"
    return (text[:max_len] + "…") if len(text) > max_len else text


def resolve_config_dir() -> pathlib.Path:
    env_dir = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    if env_dir:
        p = pathlib.Path(env_dir)
        if p.is_dir():
            return p
    managed = pathlib.Path("/opt/claude-code/home/.claude")
    if managed.is_dir():
        return managed
    return pathlib.Path.home() / ".claude"


def load_json_file(path: pathlib.Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def load_push_config(explicit_config: str = "", explicit_sa: str = "") -> dict:
    """Load Huawei Push config and service-account JSON."""
    cfg_dir = resolve_config_dir()
    candidates = []
    if explicit_config:
        candidates.append(pathlib.Path(explicit_config))
    env_cfg = (os.environ.get("HUAWEI_PUSH_CONFIG") or "").strip()
    if env_cfg:
        candidates.append(pathlib.Path(env_cfg))
    candidates.extend([
        cfg_dir / "huawei-push-config.json",
        pathlib.Path.home() / ".ttmux" / "huawei-push-config.json",
        pathlib.Path.home() / ".config" / "claude-remote-push" / "local-push.json",
    ])
    cfg = {}
    for c in candidates:
        if c.is_file():
            cfg = load_json_file(c)
            cfg["_config_path"] = str(c)
            break

    sa_path_str = (
        explicit_sa
        or (os.environ.get("HUAWEI_PUSH_SERVICE_ACCOUNT") or "").strip()
        or str(cfg.get("serviceAccountPath") or cfg.get("service_account_path") or "").strip()
    )
    if not sa_path_str:
        for fallback in (
            cfg_dir / "huawei-service-account.json",
            pathlib.Path.home() / ".ttmux" / "huawei-service-account.json",
            pathlib.Path.home() / ".config" / "claude-remote-push" / "service-account.json",
        ):
            if fallback.is_file():
                sa_path_str = str(fallback)
                break

    sa = load_json_file(pathlib.Path(sa_path_str)) if sa_path_str else {}
    project_id = str(cfg.get("projectId") or cfg.get("project_id") or sa.get("project_id") or "").strip()
    return {
        "project_id": project_id,
        "key_id": str(sa.get("key_id") or "").strip(),
        "sub_account": str(sa.get("sub_account") or "").strip(),
        "private_key": str(sa.get("private_key") or ""),
        "token_uri": str(sa.get("token_uri") or DEFAULT_TOKEN_URI).strip(),
        "test_message": bool(cfg.get("testMessage", True)),
        "category": str(cfg.get("category") or "IM").strip(),
        "ttl": int(cfg.get("ttl") or 86400),
        "devices_file": str(cfg.get("devicesFile") or (cfg_dir / "remote-push-devices.json")),
        "log_file": str(cfg.get("logFile") or (cfg_dir / "huawei-push.log")),
        "push_permission_request": bool(cfg.get("pushPermissionRequest", False)),
        "push_notification": bool(cfg.get("pushNotification", False)),
    }


def sign_ps256(signing_input: bytes, private_key_pem: str) -> bytes:
    """Sign bytes using RSASSA-PSS with SHA-256 and salt length 32 (PS256)."""
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding

        key = serialization.load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
        return key.sign(
            signing_input,
            padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32),
            hashes.SHA256(),
        )
    except ImportError:
        pass

    fd, tmp_key = tempfile.mkstemp(prefix="hw-push-key-", suffix=".pem")
    try:
        os.chmod(tmp_key, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(private_key_pem)
        proc = subprocess.run(
            [
                "openssl",
                "dgst",
                "-sha256",
                "-sigopt",
                "rsa_padding_mode:pss",
                "-sigopt",
                "rsa_pss_saltlen:32",
                "-sigopt",
                "rsa_mgf1_md:sha256",
                "-sign",
                tmp_key,
            ],
            input=signing_input,
            capture_output=True,
            check=True,
            timeout=5,
        )
        return proc.stdout
    finally:
        try:
            os.unlink(tmp_key)
        except OSError:
            pass


def build_push_jwt(cfg: dict, now: int | None = None) -> str:
    key_id = cfg.get("key_id") or ""
    sub_account = cfg.get("sub_account") or ""
    private_key = cfg.get("private_key") or ""
    token_uri = cfg.get("token_uri") or DEFAULT_TOKEN_URI
    if not (key_id and sub_account and private_key):
        raise ValueError("Missing service account key_id, sub_account, or private_key")

    ts = int(time.time()) if now is None else int(now)
    header = {"kid": key_id, "typ": "JWT", "alg": "PS256"}
    payload = {"iss": sub_account, "aud": token_uri, "iat": ts, "exp": ts + 3600}
    head_b64 = b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    pay_b64 = b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{head_b64}.{pay_b64}".encode("ascii")
    sig_b64 = b64url(sign_ps256(signing_input, private_key))
    return f"{head_b64}.{pay_b64}.{sig_b64}"


def build_push_v3_body(
    tokens: list[str],
    title: str,
    body: str,
    sid: str = "",
    add_num: int = 1,
    test_message: bool = True,
    category: str = "IM",
    ttl: int = 86400,
    validate_only: bool = False,
) -> dict:
    clean_tokens = [t.strip() for t in tokens if isinstance(t, str) and t.strip()]
    notification: dict = {
        "category": category or "IM",
        "title": (title or "Claude Remote · 任务已完成")[:80],
        "body": strip_markdown_preview(body, 96),
        "clickAction": {
            "actionType": 0,
            "data": {"openSid": sid} if sid else {},
        },
        "notifyId": hash_notification_id(sid or "default"),
    }
    if add_num > 0:
        notification["badge"] = {"addNum": min(99, int(add_num))}
    push_options: dict = {
        "testMessage": bool(test_message),
        "ttl": max(60, int(ttl)),
    }
    if validate_only:
        push_options["validateOnly"] = True
    return {
        "payload": {"notification": notification},
        "target": {"token": clean_tokens},
        "pushOptions": push_options,
    }


def send_push_v3(cfg: dict, req_body: dict, timeout: float = DEFAULT_TIMEOUT_SEC, push_type: str = "0") -> tuple[int, dict]:
    project_id = cfg.get("project_id") or ""
    if not project_id:
        raise ValueError("Missing project_id")
    jwt_token = build_push_jwt(cfg)
    url = DEFAULT_PUSH_ENDPOINT_TEMPLATE.format(project_id=project_id)
    data = json.dumps(req_body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=UTF-8",
            "Authorization": f"Bearer {jwt_token}",
            "push-type": push_type,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {"raw": raw}
            return resp.status, parsed
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace") if e.fp else str(e)
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        return e.code, parsed


def load_registered_tokens(devices_file: str) -> list[str]:
    data = load_json_file(pathlib.Path(devices_file))
    devs = data.get("devices") if isinstance(data.get("devices"), list) else []
    tokens: list[str] = []
    seen = set()
    for d in devs:
        if not isinstance(d, dict):
            continue
        tok = str(d.get("token") or "").strip()
        if tok and tok not in seen:
            seen.add(tok)
            tokens.append(tok)
    return tokens


TERMINAL_TASK_STATUSES = {
    "completed",
    "failed",
    "stopped",
    "killed",
    "cancelled",
    "canceled",
    "error",
}


MAX_PENDING_TASK_AGE_SEC = 6 * 3600
MAX_ENQUEUED_NOTICE_AGE_SEC = 120
TRANSCRIPT_SCAN_TAIL_BYTES = 64 * 1024 * 1024


def _parse_iso_ts(raw: object) -> float | None:
    if not isinstance(raw, str) or not raw:
        return None
    try:
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def _extract_task_notification_fields(body: object) -> tuple[str, str, str] | None:
    if isinstance(body, list):
        body = next(
            (b.get("text") for b in body if isinstance(b, dict) and b.get("type") == "text"),
            "",
        )
    if not isinstance(body, str) or "<task-notification>" not in body:
        return None
    snippet = body[:160000]
    tid_m = re.search(r"<task-id>([\s\S]*?)</task-id>", snippet)
    tuid_m = re.search(r"<tool-use-id>([\s\S]*?)</tool-use-id>", snippet)
    st_m = re.search(r"<status>([\s\S]*?)</status>", snippet)
    tid = tid_m.group(1).strip() if tid_m else ""
    tuid = tuid_m.group(1).strip() if tuid_m else ""
    status = st_m.group(1).strip().lower() if st_m else ""
    if not (tid or tuid):
        return None
    return tuid, tid, status


def find_pending_background_tasks(transcript_path: str, now: float | None = None) -> list[dict]:
    """Scan session JSONL transcript and return still-running/unconsumed background tasks.

    Tracks:
      1. Background Bash shells (`toolUseResult.backgroundTaskId`).
      2. Async subagents (`toolUseResult.isAsync == True` with `agentId`).
      3. Resumed/revived subagents (`toolUseResult.resumedAgentId` / `revivedAgentId`).
      4. Recently enqueued `<task-notification>` records not yet dequeued/consumed.

    Note: `queue-operation` with `operation == "enqueue"` intentionally does NOT mark a task
    as resolved — until Claude actually consumes the `<task-notification>` (via a `user`
    record, `attachment` `queued_command`, or `queue-operation` `remove`), Claude is about
    to resume immediately after `Stop`.
    """
    if not transcript_path:
        return []
    p = pathlib.Path(transcript_path)
    if not p.is_file():
        return []

    ref_now = time.time() if now is None else float(now)
    pending: dict[str, dict] = {}
    task_to_keys: dict[str, set[str]] = {}
    enqueued_notices: dict[str, dict] = {}

    def _clear_task(tuid: str, tid: str) -> None:
        if tuid:
            pending.pop(tuid, None)
            enqueued_notices.pop(tuid, None)
        if tid:
            enqueued_notices.pop(tid, None)
            for k in list(task_to_keys.get(tid, ())):
                if not tuid or k == tuid:
                    pending.pop(k, None)
            if not tuid:
                task_to_keys.pop(tid, None)

    try:
        size = p.stat().st_size
        with p.open("rb") as fh:
            if size > TRANSCRIPT_SCAN_TAIL_BYTES:
                fh.seek(size - TRANSCRIPT_SCAN_TAIL_BYTES)
                fh.readline()
            for raw_line in fh:
                if (
                    b"backgroundTaskId" not in raw_line
                    and b"isAsync" not in raw_line
                    and b"resumedAgentId" not in raw_line
                    and b"revivedAgentId" not in raw_line
                    and b"task-notification" not in raw_line
                    and b"task_type" not in raw_line
                    and b"dequeue" not in raw_line
                ):
                    continue
                try:
                    obj = json.loads(raw_line.decode("utf-8", "ignore"))
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                role = obj.get("type")
                ts = _parse_iso_ts(obj.get("timestamp"))
                if role == "queue-operation":
                    op = obj.get("operation")
                    if op == "dequeue":
                        # FIFO dequeue consumes the oldest unconsumed queued notice if any
                        if enqueued_notices:
                            oldest_key = next(iter(enqueued_notices))
                            enqueued_notices.pop(oldest_key, None)
                        continue
                    parsed = _extract_task_notification_fields(obj.get("content"))
                    if parsed:
                        tuid, tid, status = parsed
                        notice_key = tuid or tid
                        if op == "enqueue":
                            if notice_key and notice_key not in pending:
                                enqueued_notices[notice_key] = {
                                    "kind": "queued_notice",
                                    "task_id": tid or tuid,
                                    "ts": ts,
                                }
                        elif op == "remove":
                            if status in TERMINAL_TASK_STATUSES or not status:
                                _clear_task(tuid, tid)
                    continue
                if role == "attachment":
                    att = obj.get("attachment")
                    if isinstance(att, dict) and att.get("type") == "queued_command":
                        parsed = _extract_task_notification_fields(att.get("prompt"))
                        if parsed:
                            tuid, tid, status = parsed
                            if status in TERMINAL_TASK_STATUSES or not status:
                                _clear_task(tuid, tid)
                    continue
                if role != "user":
                    continue
                msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
                content = msg.get("content")
                tr = obj.get("toolUseResult")
                if isinstance(tr, dict):
                    tuid = ""
                    is_err = False
                    if isinstance(content, list):
                        for b in content:
                            if isinstance(b, dict) and b.get("type") == "tool_result":
                                tuid = str(b.get("tool_use_id") or "").strip()
                                is_err = bool(b.get("is_error"))
                                break
                    bg_id = str(tr.get("backgroundTaskId") or "").strip()
                    agent_id = str(tr.get("agentId") or "").strip()
                    resumed_id = str(tr.get("resumedAgentId") or tr.get("revivedAgentId") or "").strip()
                    stopped_id = str(tr.get("task_id") or "").strip()
                    task_type = str(tr.get("task_type") or "").strip()
                    if bg_id and not is_err:
                        key = tuid or bg_id
                        pending[key] = {"kind": "shell", "task_id": bg_id, "ts": ts}
                        task_to_keys.setdefault(bg_id, set()).add(key)
                    elif tr.get("isAsync") is True and agent_id and not is_err:
                        key = tuid or agent_id
                        pending[key] = {"kind": "agent", "task_id": agent_id, "ts": ts}
                        task_to_keys.setdefault(agent_id, set()).add(key)
                    elif resumed_id and tr.get("success") is not False and not is_err:
                        key = tuid or resumed_id
                        pending[key] = {"kind": "agent", "task_id": resumed_id, "ts": ts}
                        task_to_keys.setdefault(resumed_id, set()).add(key)
                    elif stopped_id and task_type and not is_err:
                        _clear_task("", stopped_id)
                parsed = _extract_task_notification_fields(content)
                if parsed:
                    tuid, tid, status = parsed
                    if status in TERMINAL_TASK_STATUSES or not status:
                        _clear_task(tuid, tid)
    except OSError:
        return []

    active: list[dict] = []
    for item in pending.values():
        ts = item.get("ts")
        if ts is not None and (ref_now - ts) > MAX_PENDING_TASK_AGE_SEC:
            continue
        active.append({"kind": item["kind"], "task_id": item["task_id"]})
    for item in enqueued_notices.values():
        ts = item.get("ts")
        if ts is not None and (ref_now - ts) > MAX_ENQUEUED_NOTICE_AGE_SEC:
            continue
        active.append({"kind": item["kind"], "task_id": item["task_id"]})
    return active


def extract_latest_assistant_preview(transcript_path: str) -> str:
    if not transcript_path:
        return ""
    p = pathlib.Path(transcript_path)
    if not p.is_file():
        return ""
    try:
        size = p.stat().st_size
        with p.open("rb") as fh:
            if size > 131072:
                fh.seek(size - 131072)
                fh.readline()
            tail = fh.read().decode("utf-8", "ignore")
    except OSError:
        return ""
    latest = ""
    for line in tail.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") != "assistant":
            continue
        msg = obj.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        if isinstance(content, str) and content.strip():
            latest = content.strip()
        elif isinstance(content, list):
            parts = [
                str(b.get("text") or "").strip()
                for b in content
                if isinstance(b, dict) and b.get("type") == "text" and str(b.get("text") or "").strip()
            ]
            if parts:
                latest = "\n".join(parts)
    return latest


def should_skip_dedupe(dedupe_path: pathlib.Path, key: str, now: float | None = None) -> bool:
    ts = time.time() if now is None else now
    state = load_json_file(dedupe_path)
    last = state.get(key)
    if isinstance(last, (int, float)) and (ts - float(last)) < DEDUPE_WINDOW_SEC:
        return True
    pruned = {
        k: v for k, v in state.items()
        if isinstance(v, (int, float)) and (ts - float(v)) < 600
    }
    pruned[key] = ts
    try:
        tmp = dedupe_path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(pruned), encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, dedupe_path)
    except OSError:
        pass
    return False


def append_log(log_file: str, message: str) -> None:
    if not log_file:
        return
    try:
        p = pathlib.Path(log_file)
        p.parent.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with p.open("a", encoding="utf-8") as fh:
            fh.write(f"{stamp} {message}\n")
    except OSError:
        pass


def install_claude_hooks(script_path: pathlib.Path, include_permission: bool = False) -> pathlib.Path:
    cfg_dir = resolve_config_dir()
    cfg_dir.mkdir(parents=True, exist_ok=True)
    settings_path = cfg_dir / "settings.json"
    settings = load_json_file(settings_path)
    hooks = settings.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        hooks = {}
        settings["hooks"] = hooks
    desired_events = ("Stop", "PermissionRequest") if include_permission else ("Stop",)
    # Clean up legacy Notification / opt-out PermissionRequest entries belonging to this script
    for event in ("Notification", "PermissionRequest"):
        if event in desired_events:
            continue
        entries = hooks.get(event)
        if not isinstance(entries, list):
            continue
        cleaned = []
        for entry in entries:
            if not isinstance(entry, dict):
                cleaned.append(entry)
                continue
            subhooks = [
                h for h in (entry.get("hooks") or [])
                if not (isinstance(h, dict) and "huawei-push-notify.py" in str(h.get("command") or ""))
            ]
            if subhooks:
                cleaned.append({**entry, "hooks": subhooks})
        if cleaned:
            hooks[event] = cleaned
        else:
            hooks.pop(event, None)
    for event in desired_events:
        cmd = f"python3 {script_path} --hook {event}"
        entries = hooks.get(event)
        if not isinstance(entries, list):
            entries = []
        already = any(
            isinstance(e, dict)
            and any(isinstance(h, dict) and str(h.get("command") or "").strip() == cmd for h in (e.get("hooks") or []))
            for e in entries
        )
        if not already:
            entries.append({"hooks": [{"type": "command", "command": cmd, "timeout": 8}]})
        hooks[event] = entries
    tmp = settings_path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, settings_path)
    return settings_path


def live_binding(root: pathlib.Path, sid: str, change: dict | None = None) -> dict:
    """One opted-in phone, one locally created activity. Clear only the matching instance."""
    allowed = load_json_file(root / "huawei-liveview-device.json").get("deviceId")
    if not allowed or not re.fullmatch(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", sid):
        return {}
    if change is not None and (
        change.get("deviceId") != allowed or type(change.get("active")) is not bool
        or type(change.get("activityId")) is not int or not 0 < change["activityId"] <= 2147483647
    ):
        return {}
    import fcntl
    state = root / ".huawei-liveview-active.json"
    # Lock the stable lockfile; replace the state file atomically across SSH and container processes.
    with (root / ".huawei-liveview.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = load_json_file(state)
        if change is None:
            if (current.get("deviceId") == allowed and current.get("sid") == sid
                    and current.get("expires", 0) > time.time()):
                return current
            return {}
        if not change["active"]:
            if current.get("sid") == sid and current.get("activityId") == change["activityId"]:
                state.unlink(missing_ok=True)
            return {}
        registered = device_token(root / "remote-push-devices.json", allowed)
        if not registered:
            raise ValueError("Device registration pending")
        marker = {"sid": sid, "deviceId": allowed, "activityId": change["activityId"],
                  "expires": int(time.time()) + 4 * 3600, "tokenHash": hashlib.sha256(registered.encode()).hexdigest()}
        with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as tmp:
            json.dump(marker, tmp)
        os.replace(tmp.name, state)
        return marker


def device_token(devices_file: pathlib.Path, device_id: str) -> str:
    for device in load_json_file(devices_file).get("devices", []):
        if isinstance(device, dict) and device.get("deviceId") == device_id and device.get("platform") == "harmonyos":
            return str(device.get("token") or "")
    return ""


def finish_live_view(cfg: dict, marker: dict) -> None:
    devices_file = pathlib.Path(cfg["devices_file"])
    sid = marker["sid"]
    try:
        if live_binding(devices_file.parent, sid) != marker:
            return
        token = device_token(devices_file, marker["deviceId"])
        if not token or hashlib.sha256(token.encode()).hexdigest() != marker["tokenHash"]:
            return
        body = {"payload": {"activityId": marker["activityId"], "operation": 2, "event": "PROGRESS",
                            "version": 2147483647, "activityData": {"notificationData": {
                                "type": -1, "contentTitle": "任务已完成", "keepTime": 0, "clickAction": {"actionType": 0}}}},
                "pushOptions": {"ttl": 60, "testMessage": cfg["test_message"]}, "target": {"token": [token]}}
        status, response = send_push_v3(cfg, body, push_type="7")
        append_log(cfg["log_file"], f"liveEnd sid={sid[:8]} id={marker['activityId']} status={status} code={response.get('code')} requestId={response.get('requestId')}")
        if status == 200 and str(response.get("code")) == "80000000":
            live_binding(devices_file.parent, sid, dict(marker, active=False))
    except Exception as err:
        append_log(cfg["log_file"], f"liveEnd sid={sid[:8]} error={type(err).__name__}")


def run_hook(event: str, cfg: dict) -> int:
    raw_stdin = sys.stdin.read() if not sys.stdin.isatty() else ""
    hook_data = {}
    if raw_stdin.strip():
        try:
            parsed = json.loads(raw_stdin)
            if isinstance(parsed, dict):
                hook_data = parsed
        except Exception:
            pass

    if hook_data.get("agent_id") or hook_data.get("stop_hook_active"):
        return 0

    sid = str(hook_data.get("session_id") or "").strip()
    cwd = str(hook_data.get("cwd") or "").strip()
    transcript = str(hook_data.get("transcript_path") or "").strip()
    base_name = pathlib.Path(cwd).name if cwd else "Claude Remote"

    # By design, only genuine task completion triggers mobile push notifications.
    # Notification (idle_prompt / permission_prompt) and PermissionRequest are skipped unless explicitly enabled.
    if event == "Notification":
        notif_type = str(hook_data.get("notification_type") or "").strip().lower()
        if not cfg.get("push_notification") or notif_type in ("idle_prompt", "permission_prompt"):
            append_log(cfg["log_file"], f"hook={event} sid={sid[:8]} skip=policy type={notif_type or 'unknown'}")
            return 0
    if event == "PermissionRequest" and not cfg.get("push_permission_request"):
        append_log(cfg["log_file"], f"hook={event} sid={sid[:8]} skip=policy")
        return 0

    if event == "Stop":
        pending_bg = find_pending_background_tasks(transcript)
        if pending_bg:
            kinds = ",".join(sorted({str(t.get("kind") or "bg") for t in pending_bg}))
            append_log(
                cfg["log_file"],
                f"hook=Stop sid={sid[:8]} skip=pending_background count={len(pending_bg)} kinds={kinds}",
            )
            return 0

    tokens = load_registered_tokens(cfg["devices_file"])
    if not tokens or not cfg.get("project_id") or not cfg.get("private_key"):
        return 0

    t_size = 0
    if transcript:
        try:
            t_size = pathlib.Path(transcript).stat().st_size
        except OSError:
            t_size = 0
    dedupe_key = f"{sid}:{event}:{t_size}"
    dedupe_path = pathlib.Path(cfg["devices_file"]).parent / ".huawei-push-dedupe.json"
    if should_skip_dedupe(dedupe_path, dedupe_key):
        return 0

    if event == "PermissionRequest":
        tool = str(hook_data.get("tool_name") or "工具").strip()
        title = f"{base_name} · 等待授权"
        body = f"Claude 请求使用 {tool}，点击查看并确认"
    elif event == "Notification":
        title = f"{base_name} · 需要关注"
        body = str(hook_data.get("message") or hook_data.get("title") or "Claude 正在等待你的输入")
    else:
        title = f"{base_name} · 任务已完成"
        body = extract_latest_assistant_preview(transcript) or "任务已完成，点击查看完整结果"

    req_body = build_push_v3_body(
        tokens=tokens,
        title=title,
        body=body,
        sid=sid,
        add_num=1,
        test_message=cfg["test_message"],
        category=cfg["category"],
        ttl=cfg["ttl"],
    )
    worker = None
    if event == "Stop":
        try:
            marker = live_binding(pathlib.Path(cfg["devices_file"]).parent, sid)
            if marker:
                worker = ThreadPoolExecutor(max_workers=1)
                worker.submit(finish_live_view, cfg, marker)
        except Exception as err:
            append_log(cfg["log_file"], f"liveEnd sid={sid[:8]} lookupError={type(err).__name__}")
    try:
        status, resp = send_push_v3(cfg, req_body)
        append_log(
            cfg["log_file"],
            f"hook={event} sid={sid[:8]} status={status} code={resp.get('code')} requestId={resp.get('requestId')}",
        )
    except Exception as e:
        append_log(cfg["log_file"], f"hook={event} sid={sid[:8]} error={e}")
    finally:
        if worker:
            worker.shutdown()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Huawei Push Kit V3 notifier for Claude Remote")
    parser.add_argument("--config", default="", help="Path to huawei-push-config.json")
    parser.add_argument("--service-account", default="", help="Path to AGC service account JSON")
    parser.add_argument("--hook", default="", help="Claude Code hook event name (Stop/PermissionRequest/Notification)")
    parser.add_argument("--test", action="store_true", help="Send a test notification")
    parser.add_argument("--check-auth", action="store_true", help="Validate PS256 JWT against Huawei Push V3")
    parser.add_argument("--validate-only", action="store_true", help="Send with pushOptions.validateOnly=true")
    parser.add_argument("--token", default="", help="Override target push token")
    parser.add_argument("--sid", default="", help="Session ID to open when tapping notification")
    parser.add_argument("--title", default="Claude Remote · 推送测试", help="Notification title")
    parser.add_argument("--body", default="任务已完成，点击返回对应会话", help="Notification body")
    parser.add_argument("--add-num", type=int, default=1, help="Badge increment (default 1)")
    parser.add_argument("--install-hooks", action="store_true", help="Register hooks into settings.json")
    parser.add_argument("--live-binding", action="store_true", help="Register or retire a locally created phone activity via stdin")
    args = parser.parse_args(argv)
    if args.live_binding:
        data = json.load(sys.stdin)
        live_binding(resolve_config_dir(), str(data.get("sid") or ""), data)
        return 0

    if args.install_hooks:
        target = install_claude_hooks(pathlib.Path(__file__).resolve())
        print(f"Installed hooks into {target}")
        return 0

    cfg = load_push_config(args.config, args.service_account)

    if args.hook:
        return run_hook(args.hook, cfg)

    if args.check_auth:
        req_body = build_push_v3_body(
            tokens=[args.token or "DUMMY_VALIDATE_TOKEN_ONLY"],
            title=args.title,
            body=args.body,
            sid=args.sid,
            add_num=1,
            test_message=cfg["test_message"],
            category=cfg["category"],
            ttl=cfg["ttl"],
            validate_only=True,
        )
        status, resp = send_push_v3(cfg, req_body)
        print(json.dumps({"httpStatus": status, "response": resp}, ensure_ascii=False, indent=2))
        return 0 if status == 200 else 1

    if args.test:
        tokens = [args.token.strip()] if args.token.strip() else load_registered_tokens(cfg["devices_file"])
        if not tokens:
            print("No target Push Token found. Pass --token <token> or connect HarmonyOS app first.", file=sys.stderr)
            return 2
        req_body = build_push_v3_body(
            tokens=tokens,
            title=args.title,
            body=args.body,
            sid=args.sid,
            add_num=args.add_num,
            test_message=cfg["test_message"],
            category=cfg["category"],
            ttl=cfg["ttl"],
            validate_only=args.validate_only,
        )
        status, resp = send_push_v3(cfg, req_body)
        print(json.dumps({"httpStatus": status, "tokenCount": len(tokens), "response": resp}, ensure_ascii=False, indent=2))
        return 0 if status == 200 and str(resp.get("code")) == "80000000" else 1

    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
