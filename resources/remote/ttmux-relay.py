#!/usr/bin/env python3
"""ttmux usage relay (transport v2: hook terminalSequence).

Claude Code starts statusline and hook commands detached from the terminal (no controlling
TTY), so a script can never write escape sequences to /dev/tty itself, and statusline text
is sanitised down to colours and OSC 8 links. The one sanctioned channel is the hook output
field `terminalSequence`: Claude Code emits it through its own terminal writer (allow-listed
to OSC 0/1/2/9/99/777 and BEL; works inside tmux/screen). Therefore:

  * Status (statusline): cache the compact usage payload under ~/.ttmux/usage/<session_id>.json
    and print a plain one-line status text. Nothing else.
  * Hooks (UserPromptSubmit / PreToolUse / PostToolUse / Stop / PermissionRequest / PostCompact): build the event payload, merge
    the cached usage for the same session, refresh the context numbers from the transcript
    tail, and print exactly one JSON line: {"terminalSequence": "ESC ] 777 ; ttmux ; usage ; <b64> BEL"}.

Only interactive sessions render terminalSequence (not `claude -p`).

Install:      python3 ttmux-relay.py --install
Remove:       python3 ttmux-relay.py --uninstall
Troubleshoot: TTMUX_RELAY_DEBUG=/tmp/ttmux-relay.log  (appends one line per invocation)
"""
import atexit
import base64
import json
import os
import re
import secrets
import shlex
import signal
import socket
import stat
import sys
import time
from contextlib import contextmanager
from datetime import datetime

PROTO_VERSION = 1
MAX_B64 = 3500
TAIL_BYTES = 256 * 1024
APPROVAL_DEFAULT_TIMEOUT = 300.0
APPROVAL_MAX_BYTES = 32 * 1024

EVENT_KIND = {
    'Status': 'status',
    'UserPromptSubmit': 'prompt',
    'PreToolUse': 'pre_tool',
    'PostToolUse': 'post_tool',
    'Stop': 'stop',
    'PermissionRequest': 'approval',
    'PostCompact': 'status',
}
HOOK_EVENTS = tuple(event for event in EVENT_KIND if event != 'Status')
PREVIOUS_KEY = '_ttmux_previous_statusLine'


def home():
    return os.environ.get('HOME') or os.path.expanduser('~')


def relay_dir():
    return os.path.join(home(), '.ttmux')


def relay_path():
    return os.path.join(relay_dir(), 'ttmux-relay.py')


def usage_dir():
    return os.path.join(relay_dir(), 'usage')


def approvals_dir():
    return os.path.join(relay_dir(), 'approvals')


def approval_flag_path():
    return os.path.join(relay_dir(), 'approval-bridge.enabled')


def approval_bridge_enabled():
    env = (os.environ.get('TTMUX_APPROVAL_BRIDGE') or '').strip().lower()
    if env in ('1', 'true', 'yes', 'on'):
        return True
    if env in ('0', 'false', 'no', 'off'):
        return False
    return os.path.isfile(approval_flag_path())


def approval_timeout():
    raw = os.environ.get('TTMUX_APPROVAL_TIMEOUT')
    if raw:
        try:
            val = float(raw)
            if 0.1 <= val <= 300.0:
                return val
        except ValueError:
            pass
    return APPROVAL_DEFAULT_TIMEOUT


def settings_path():
    return os.path.join(home(), '.claude', 'settings.json')


def debug(msg):
    path = os.environ.get('TTMUX_RELAY_DEBUG')
    if not path:
        return
    try:
        with open(path, 'a', encoding='utf-8') as f:
            f.write('%s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg))
    except OSError:
        pass


def _s(v, n):
    return str(v)[:n] if v is not None else ''


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _sid_file(sid):
    safe = re.sub(r'[^A-Za-z0-9_-]', '_', sid)[:64] or 'unknown'
    return os.path.join(usage_dir(), safe + '.json')


def usage_from_status(raw, started):
    model = raw.get('model') or {}
    cw = raw.get('context_window') or {}
    cu = cw.get('current_usage') or {}
    usage = {
        'sid': _s(raw.get('session_id'), 64),
        'sample_ts': started,
        'version': _s(raw.get('version'), 32),
        'effort': _s((raw.get('effort') or {}).get('level'), 16),
        'model': _s(model.get('id'), 64),
        'ctx': {
            'used_pct': _num(cw.get('used_percentage')),
            'size': _num(cw.get('context_window_size')),
            'input': _num(cu.get('input_tokens')),
            'cache_create': _num(cu.get('cache_creation_input_tokens')),
            'cache_read': _num(cu.get('cache_read_input_tokens')),
            'out_total': _num(cw.get('total_output_tokens')),
        },
        'cost': _num((raw.get('cost') or {}).get('total_cost_usd')),
    }
    limits = {}
    for key in ('five_hour', 'seven_day'):
        v = (raw.get('rate_limits') or {}).get(key)
        if isinstance(v, dict):
            limits[key] = {'used_pct': _num(v.get('used_percentage')), 'resets_at': _num(v.get('resets_at'))}
    if limits:
        usage['limits'] = limits
    return usage


def write_json_atomic(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp.%d' % os.getpid()
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write('\n')
    os.replace(tmp, path)


def read_json(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else None
    except (OSError, ValueError):
        return None


def read_cache(sid):
    obj = read_json(_sid_file(sid))
    return obj if obj and obj.get('sid', sid) == sid else None


@contextmanager
def session_lock(sid):
    # 两个进程可能同时完成采样。锁住读、比较和替换，旧进程晚退出也不会覆盖新缓存。
    os.makedirs(usage_dir(), 0o700, exist_ok=True)
    with open(_sid_file(sid) + '.lock', 'a+b') as lock:
        if os.name == 'nt':
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def record_time(obj):
    stamp = obj.get('timestamp')
    if isinstance(stamp, str):
        try:
            return datetime.fromisoformat(stamp.replace('Z', '+00:00')).timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return None


def transcript_usage(path, find_boundary=False):
    """Last main-thread assistant usage from the transcript tail, or None."""
    if not path:
        return None
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as f:
            f.seek(max(0, size - TAIL_BYTES))
            chunk = f.read(TAIL_BYTES)
    except OSError:
        return None
    latest = None
    for line in reversed(chunk.split(b'\n')):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get('isSidechain'):
            continue
        if obj.get('subtype') == 'compact_boundary' or obj.get('isCompactSummary'):
            boundary = record_time(obj)
            if latest:
                return (*latest, boundary)
            return boundary, dict(input=0, cache_create=0, cache_read=0, used_pct=0), boundary
        if latest or obj.get('type') != 'assistant':
            continue
        usage = (obj.get('message') or {}).get('usage')
        if not isinstance(usage, dict):
            continue
        latest = record_time(obj), {
            'input': _num(usage.get('input_tokens')),
            'cache_create': _num(usage.get('cache_creation_input_tokens')),
            'cache_read': _num(usage.get('cache_read_input_tokens')),
        }
        if not find_boundary and all(v is not None for v in latest[1].values()):
            return (*latest, None)
    return (*latest, None if size > TAIL_BYTES else 0) if latest else None


def base_payload(kind, raw, started):
    return {
        'v': PROTO_VERSION,
        'kind': kind,
        'sid': _s(raw.get('session_id'), 64),
        'host': _s(socket.gethostname(), 64),
        'cwd': _s(raw.get('cwd'), 256),
        'ts': started,
    }


def event_payload(kind, raw, started, cached):
    p = base_payload(kind, raw, started)
    if kind in ('pre_tool', 'post_tool'):
        p['tool'] = _s(raw.get('tool_name'), 64)
        if kind == 'pre_tool' and p['tool'] == 'TodoWrite':
            todos = (raw.get('tool_input') or {}).get('todos') or []
            p['todos'] = [
                {'content': _s(t.get('content'), 80), 'status': _s(t.get('status') or 'pending', 16)}
                for t in todos[:20] if isinstance(t, dict)
            ]
    for key in ('model', 'ctx', 'cost', 'limits', 'sample_ts', 'ctx_ts', 'effort', 'version'):
        if key in cached:
            p[key] = cached[key]
    if raw.get('permission_mode'):
        p['mode'] = _s(raw['permission_mode'], 32)
    fresh = None if raw.get('agent_id') or raw.get('hook_event_name') == 'PostCompact' else transcript_usage(raw.get('transcript_path'))
    if fresh:
        at, parts, boundary = fresh
        old = p.get('ctx')
        sampled = p.get('ctx_ts') or p.get('sample_ts')
        if not old:
            p['ctx'] = dict(dict(size=None, used_pct=None, out_total=None), **parts)
            if at:
                p['ctx_ts'] = at
        elif at and sampled and sampled < at <= started:
            # 仅消息时间能证明助手用量更新。复制或追加 transcript 会改变文件时间。
            ctx = dict(old)
            complete = all(v is not None for v in parts.values())
            same_window = boundary is not None and boundary <= sampled
            if complete or same_window:
                ctx.update({k:v for k,v in parts.items() if v is not None})
                counts = [ctx.get(k) for k in ('input','cache_create','cache_read')]
                ctx['used_pct'] = (round(100 * sum(counts) / ctx['size'], 1)
                                   if ctx.get('size') and None not in counts else parts.get('used_pct'))
                p['status_ctx'] = old
                p['ctx'] = ctx
                # 旧客户端继续读增量 ctx。只有完整的新样本可以替代状态行读数。
                if complete:
                    p['ctx_ts'] = at
                elif 'ctx_ts' in p:
                    p['ctx'] = old
            elif boundary is None or boundary > sampled:
                # 跨压缩边界或截断的尾部无法证明缺项属于同一窗口。
                p['ctx'] = dict(parts, used_pct=None, size=old.get('size'), out_total=old.get('out_total'))
                p['ctx_ts'] = at
    return p


def _encode(payload):
    return base64.b64encode(json.dumps(payload, separators=(',', ':')).encode('utf-8')).decode('ascii')


def frame(payload):
    b64 = _encode(payload)
    if len(b64) > MAX_B64 and 'todos' in payload:
        payload = dict(payload)
        payload.pop('todos', None)
        b64 = _encode(payload)
    if len(b64) > MAX_B64:
        payload = dict(payload, cwd='')
        b64 = _encode(payload)
    if len(b64) > MAX_B64:
        b64 = _encode({k: payload[k] for k in ('v', 'sid', 'kind', 'ts')})
    return '\x1b]777;ttmux;usage;' + b64 + '\x07'


def status_text(usage):
    parts = []
    model = (usage.get('model') or '').replace('claude-', '')
    if model:
        parts.append(model)
    ctx = usage.get('ctx') or {}
    if ctx.get('used_pct') is not None:
        parts.append('ctx %d%%' % round(ctx['used_pct']))
    if usage.get('cost') is not None:
        parts.append('$%.2f' % usage['cost'])
    fh = (usage.get('limits') or {}).get('five_hour') or {}
    if fh.get('used_pct') is not None:
        parts.append('5h %d%%' % round(fh['used_pct']))
    return ' · '.join(parts)


def load_settings():
    path = settings_path()
    if not os.path.exists(path):
        return {}
    with open(path, 'r', encoding='utf-8') as f:
        obj = json.load(f)
    if not isinstance(obj, dict):
        raise ValueError('top-level value is not an object')
    return obj


def our_command():
    return 'python3 ' + shlex.quote(relay_path())


def approval_wait_command():
    return our_command() + ' --approval-wait'


def _hook_is_ours(entry, command):
    wait_cmd = command + ' --approval-wait'
    return isinstance(entry, dict) and any(
        isinstance(h, dict) and h.get('command') in (command, wait_cmd)
        for h in entry.get('hooks', [])
    )


def install():
    return _install(enable_approval=False)


def _install(enable_approval=False):
    os.makedirs(relay_dir(), exist_ok=True)
    me = os.path.abspath(__file__)
    if os.path.abspath(relay_path()) != me:
        with open(me, 'rb') as src, open(relay_path(), 'wb') as dst:
            dst.write(src.read())
    try:
        settings = load_settings()
    except ValueError as e:
        print('error: cannot parse %s (%s); not modified' % (settings_path(), e))
        return 1
    command = our_command()
    wait_cmd = approval_wait_command()
    existing = settings.get('statusLine')
    if isinstance(existing, dict) and existing.get('command') != command:
        settings[PREVIOUS_KEY] = existing
        print('warning: replaced existing statusLine (saved as %s, restored by --uninstall): %s'
              % (PREVIOUS_KEY, json.dumps(existing, ensure_ascii=False)))
    settings['statusLine'] = {'type': 'command', 'command': command}
    hooks = settings.setdefault('hooks', {})
    for event in HOOK_EVENTS:
        entries = hooks.setdefault(event, [])
        if event == 'PermissionRequest' and enable_approval:
            entries[:] = [e for e in entries if not _hook_is_ours(e, command)]
            entries.append({'hooks': [
                {'type': 'command', 'command': command},
                {'type': 'command', 'command': wait_cmd, 'timeout': 310},
            ]})
        elif not any(_hook_is_ours(e, command) for e in entries):
            entries.append({'hooks': [{'type': 'command', 'command': command}]})
    if enable_approval:
        os.makedirs(approvals_dir(), 0o700, exist_ok=True)
        with open(approval_flag_path(), 'w', encoding='utf-8') as f:
            f.write('1\n')
    write_json_atomic(settings_path(), settings)
    print('ttmux relay installed: ' + relay_path())
    print('settings updated:      ' + settings_path())
    if enable_approval:
        print('approval bridge:       enabled (300s timeout, outbound-only inbox)')
    return 0


def uninstall():
    try:
        settings = load_settings()
    except ValueError as e:
        print('error: cannot parse %s (%s); not modified' % (settings_path(), e))
        return 1
    command = our_command()
    hooks = settings.get('hooks')
    if isinstance(hooks, dict):
        for event in HOOK_EVENTS:
            entries = hooks.get(event)
            if not isinstance(entries, list):
                continue
            kept = [e for e in entries if not _hook_is_ours(e, command)]
            if kept:
                hooks[event] = kept
            else:
                hooks.pop(event, None)
    current = settings.get('statusLine')
    if isinstance(current, dict) and current.get('command') == command:
        previous = settings.pop(PREVIOUS_KEY, None)
        if previous:
            settings['statusLine'] = previous
        else:
            settings.pop('statusLine', None)
    try:
        os.unlink(approval_flag_path())
    except OSError:
        pass
    write_json_atomic(settings_path(), settings)
    print('ttmux relay removed from ' + settings_path())
    return 0


def _bounded_tool_input(tool_input):
    if not isinstance(tool_input, dict):
        return {}
    trimmed = {}
    for k, v in list(tool_input.items())[:24]:
        key = _s(k, 64)
        if isinstance(v, str):
            trimmed[key] = v[:8000]
        elif isinstance(v, (int, float, bool)) or v is None:
            trimmed[key] = v
        else:
            try:
                raw = json.dumps(v, ensure_ascii=False)
                trimmed[key] = v if len(raw) <= 4096 else raw[:4096]
            except (TypeError, ValueError):
                trimmed[key] = _s(v, 512)
    encoded = json.dumps(trimmed, ensure_ascii=False).encode('utf-8')
    if len(encoded) > APPROVAL_MAX_BYTES:
        return {'summary': encoded[:4096].decode('utf-8', errors='ignore')}
    return trimmed


SAFE_SUGGESTION_TYPES = ('addRules', 'replaceRules', 'removeRules', 'addDirectories', 'removeDirectories')


def _sanitize_permission_suggestions(raw_suggestions):
    """仅保留会话级规则类建议：拒绝 setMode（防止绕过高危门禁）并将 destination 严格限定为 session。"""
    if not isinstance(raw_suggestions, list):
        return None
    cleaned = []
    for entry in raw_suggestions:
        if not isinstance(entry, dict):
            continue
        entry_type = entry.get('type')
        if entry_type not in SAFE_SUGGESTION_TYPES:
            continue
        if entry.get('mode') == 'bypassPermissions':
            continue
        item = dict(entry)
        item['destination'] = 'session'
        cleaned.append(item)
    if not cleaned:
        return None
    try:
        if len(json.dumps(cleaned, ensure_ascii=False).encode('utf-8')) > 16384:
            return None
    except (TypeError, ValueError):
        return None
    return cleaned


def _read_regular_json(path, max_bytes=APPROVAL_MAX_BYTES, raise_permission=False):
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(path, flags), 'rb') as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > max_bytes:
                return None
            raw = f.read(max_bytes + 1)
            if len(raw) > max_bytes:
                return None
            obj = json.loads(raw.decode('utf-8'))
            return obj if isinstance(obj, dict) else None
    except PermissionError:
        if raise_permission:
            raise
        return None
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _ensure_private_approvals_dir():
    base = relay_dir()
    folder = approvals_dir()
    if os.path.islink(base) or os.path.islink(folder):
        raise OSError('approval directory must not be a symlink')
    os.makedirs(folder, 0o700, exist_ok=True)
    if os.path.islink(folder) or not os.path.isdir(folder):
        raise OSError('invalid approval directory')
    try:
        os.chmod(folder, 0o700)
    except OSError:
        pass
    return folder


def _write_private_json_atomic(path, obj):
    folder = _ensure_private_approvals_dir()
    tmp = os.path.join(folder, '.req-%d-%s.tmp' % (os.getpid(), secrets.token_hex(6)))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    try:
        with os.fdopen(os.open(tmp, flags, 0o600), 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False)
            f.write('\n')
            f.flush()
            try:
                os.fchmod(f.fileno(), 0o600)
            except (AttributeError, OSError):
                pass
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def run_approval_wait(raw, started):
    """官方 PermissionRequest 阻塞审批中继（零网络、零反连，超时或异常空输出回退原生终端）。"""
    sid = _s(raw.get('session_id'), 64)
    if not sid or raw.get('agent_id') or not approval_bridge_enabled():
        return 0
    tool_name = _s(raw.get('tool_name'), 128) or 'Unknown'
    # AskUserQuestion 属于交互式多选问卷，直接空输出交还原生终端，避免阻塞 300s。
    if tool_name == 'AskUserQuestion':
        return 0
    suggestions = _sanitize_permission_suggestions(raw.get('permission_suggestions'))
    req_id = secrets.token_hex(16)
    try:
        folder = _ensure_private_approvals_dir()
    except OSError as e:
        debug('approval dir invalid: %s' % e)
        return 0
    resolved_folder = os.path.realpath(folder)
    req_path = os.path.join(folder, req_id + '.req.json')
    res_path = os.path.join(folder, req_id + '.res.json')
    expected_res = os.path.join(resolved_folder, req_id + '.res.json')

    def cleanup(*_args):
        for p in (req_path, res_path):
            try:
                os.unlink(p)
            except OSError:
                pass

    atexit.register(cleanup)
    for sig_name in ('SIGTERM', 'SIGINT', 'SIGHUP'):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, lambda *_a: (cleanup(), sys.exit(0)))
            except (OSError, ValueError):
                pass

    request_doc = {
        'v': PROTO_VERSION,
        'id': req_id,
        'sid': sid,
        'pid': os.getpid(),
        'ppid': os.getppid(),
        'ts': started,
        'tool': tool_name,
        'tool_input': _bounded_tool_input(raw.get('tool_input')),
        'cwd': _s(raw.get('cwd'), 512),
    }
    if suggestions:
        request_doc['permission_suggestions'] = suggestions

    try:
        _write_private_json_atomic(req_path, request_doc)
    except OSError as e:
        debug('approval write failed: %s' % e)
        return 0

    deadline = time.monotonic() + approval_timeout()
    decision = None
    try:
        while time.monotonic() < deadline:
            if os.path.exists(res_path):
                if os.path.islink(res_path) or os.path.realpath(res_path) != expected_res:
                    debug('approval response path rejected')
                    break
                try:
                    resp = _read_regular_json(res_path, raise_permission=True)
                except PermissionError as e:
                    debug('approval response unreadable (fallback to terminal): %s' % e)
                    break
                if resp and resp.get('v') == PROTO_VERSION and resp.get('id') == req_id and resp.get('sid') == sid:
                    action = resp.get('action')
                    reason = _s(resp.get('reason'), 500)
                    if action == 'allow':
                        decision = {'behavior': 'allow'}
                    elif action == 'always_allow':
                        decision = {'behavior': 'allow'}
                        if suggestions:
                            decision['updatedPermissions'] = suggestions
                    elif action == 'deny':
                        decision = {
                            'behavior': 'deny',
                            'message': reason or '用户在 Claude Remote 中拒绝了此操作',
                        }
                    # fallback 或未知动作：不输出 decision，由原生终端接管审批框
                    break
            time.sleep(0.08)
    finally:
        cleanup()

    if decision is not None:
        output = {
            'hookSpecificOutput': {
                'hookEventName': 'PermissionRequest',
                'decision': decision,
            }
        }
        sys.stdout.write(json.dumps(output, ensure_ascii=False) + '\n')
        sys.stdout.flush()
    return 0


def main(argv):
    started = time.time()
    if '--install' in argv:
        return _install(enable_approval=True) if '--enable-approval' in argv else install()
    if '--uninstall' in argv:
        return uninstall()
    try:
        raw = json.load(sys.stdin)
    except Exception:
        return 0
    if not isinstance(raw, dict):
        return 0
    if '--approval-wait' in argv:
        return run_approval_wait(raw, started)
    event = raw.get('hook_event_name') or ('Status' if 'context_window' in raw else '')
    kind = EVENT_KIND.get(event)
    if not kind:
        debug('ignored event %r' % event)
        return 0
    sid = _s(raw.get('session_id'), 64)
    if event == 'Status':
        usage = usage_from_status(raw, started)
        try:
            with session_lock(sid):
                cached = read_cache(sid) or {}
                if started >= (cached.get('ctx_ts') or cached.get('sample_ts') or 0):
                    # 仅跳过含采样时间在内完全相同的快照。
                    if usage != cached:
                        write_json_atomic(_sid_file(sid), usage)
                else:
                    usage = cached
        except OSError as e:
            debug('cache write failed: %s' % e)
        sys.stdout.write(status_text(usage) + '\n')
        return 0
    cached = read_cache(sid) or {}
    if event == 'PostCompact':
        if raw.get('agent_id') or not sid:
            return 0
        # 压缩完成后、下一次模型响应前窗口为空。额度继续沿用自己的采样时间。
        tail = transcript_usage(raw.get('transcript_path'), find_boundary=True)
        boundary_at = min(started, tail[2]) if tail and tail[2] else started
        try:
            with session_lock(sid):
                cached = read_cache(sid) or {}
                if boundary_at > (cached.get('ctx_ts') or cached.get('sample_ts') or 0):
                    ctx = dict(cached.get('ctx') or {}, used_pct=0, input=0, cache_create=0, cache_read=0)
                    cached = dict(cached, sid=sid, ctx=ctx, ctx_ts=boundary_at)
                    write_json_atomic(_sid_file(sid), cached)
        except OSError as e:
            debug('compact cache write failed: %s' % e)
    payload = event_payload(kind, raw, started, cached)
    if event != 'PostCompact' and not raw.get('agent_id') and sid:
        try:
            marker = {k: payload[k] for k in ('sid', 'kind', 'mode') if k in payload}
            marker['ts'] = started
            path = _sid_file(sid)[:-5] + '.hook.json'
            with session_lock(sid):
                if started > (read_json(path) or {}).get('ts', 0):
                    write_json_atomic(path, marker)
        except OSError as e:
            debug('hook cache write failed: %s' % e)
    seq = frame(payload)
    debug('%s %s' % (kind, seq))
    sys.stdout.write(json.dumps({'terminalSequence': seq}) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
