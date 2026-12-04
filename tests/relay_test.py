import base64
import json
import os
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
RELAY = os.path.join(HERE, '..', 'resources', 'remote', 'ttmux-relay.py')

STATUS_INPUT = {
    "hook_event_name": "Status",
    "session_id": "sess-123",
    "cwd": "/home/u/proj",
    "model": {"id": "claude-opus-5", "display_name": "Opus"},
    "context_window": {
        "total_input_tokens": 39399, "total_output_tokens": 4521,
        "context_window_size": 1000000, "used_percentage": 42.5,
        "current_usage": {"input_tokens": 2, "cache_creation_input_tokens": 13046, "cache_read_input_tokens": 26351},
    },
    "cost": {"total_cost_usd": 0.1234},
    "rate_limits": {
        "five_hour": {"used_percentage": 12, "resets_at": 1725360000},
        "seven_day": {"used_percentage": 34, "resets_at": 1725900000},
    },
}

PRE_TOOL_INPUT = {
    "hook_event_name": "PreToolUse", "session_id": "sess-123", "cwd": "/home/u/proj",
    "tool_name": "Bash", "tool_input": {"command": "ls -la"},
}

FRAME_PREFIX = '\x1b]777;ttmux;usage;'


def run_relay(payload, home, env_extra=None, args=(), started=None):
    env = dict(os.environ)
    env.pop('TMUX', None)
    env.pop('TTMUX_RELAY_DEBUG', None)
    env['HOME'] = home
    env['PYTHONIOENCODING'] = 'utf-8'
    if env_extra:
        env.update(env_extra)
    data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    command = [sys.executable, RELAY, *args]
    if started is not None:
        # 用独立进程执行真实入口，只固定本次事件的起始时间。
        command = [sys.executable, '-c',
                   'import runpy, sys, time; started=float(sys.argv.pop(2)); '
                   'time.time=lambda: started; runpy.run_path(sys.argv[1], run_name="__main__")',
                   RELAY, str(started), *args]
    return subprocess.run(
        command, input=data,
        capture_output=True, env=env, timeout=10,
    )


def decode_stdout_frame(stdout):
    lines = stdout.decode().splitlines()
    assert len(lines) == 1, lines
    obj = json.loads(lines[0])
    assert list(obj.keys()) == ['terminalSequence'], obj
    seq = obj['terminalSequence']
    assert seq.startswith(FRAME_PREFIX), seq[:30]
    assert seq.endswith('\x07')
    b64 = seq[len(FRAME_PREFIX):-1]
    return json.loads(base64.b64decode(b64)), b64


def cache_file(home, sid):
    return os.path.join(home, '.ttmux', 'usage', sid + '.json')


def write_transcript(home, lines):
    path = os.path.join(home, 'transcript.jsonl')
    with open(path, 'w', encoding='utf-8') as f:
        for obj in lines:
            f.write(json.dumps(obj) + '\n')
    return path


class RelayStatusTest(unittest.TestCase):
    def test_control_sample_replaced_and_hook_is_session_scoped(self):
        with tempfile.TemporaryDirectory() as home:
            sample = dict(STATUS_INPUT, version='2.1.332', effort={'level': 'high'})
            run_relay(sample, home)
            raw = dict(PRE_TOOL_INPUT, hook_event_name='PermissionRequest', permission_mode='dontAsk')
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertEqual((p['kind'], p['effort'], p['mode']), ('approval', 'high', 'dontAsk'))
            self.assertGreater(p['sample_ts'], 0)
            hook_path = cache_file(home, raw['session_id']).replace('.json', '.hook.json')
            with open(hook_path, encoding='utf-8') as f:
                self.assertEqual(json.load(f)['sid'], raw['session_id'])
            run_relay(dict(sample, effort={}), home)
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertFalse(p['effort'])
            other, _ = decode_stdout_frame(run_relay(dict(raw, session_id='other'), home).stdout)
            self.assertNotIn('sample_ts', other)

    def test_frame_limit_with_multibyte_fields(self):
        with tempfile.TemporaryDirectory() as home:
            raw = dict(PRE_TOOL_INPUT, cwd='𠀀'*256, tool_name='𠀀'*64)
            seq = json.loads(run_relay(raw, home).stdout)['terminalSequence']
            self.assertLessEqual(len(seq.encode()), 4096)

    def test_status_writes_cache_and_prints_plain_status_line(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(STATUS_INPUT, home)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            line = proc.stdout.decode().strip()
            self.assertIn('opus-5', line)
            self.assertIn('42%', line)
            self.assertIn('5h 12%', line)
            self.assertNotIn('\x1b', line)
            with open(cache_file(home, 'sess-123')) as f:
                cached = json.load(f)
            self.assertEqual(cached['model'], 'claude-opus-5')
            self.assertEqual(cached['ctx']['used_pct'], 42.5)
            self.assertEqual(cached['ctx']['size'], 1000000)
            self.assertEqual(cached['ctx']['cache_create'], 13046)
            self.assertEqual(cached['cost'], 0.1234)
            self.assertEqual(cached['limits']['seven_day']['resets_at'], 1725900000)

    def test_status_without_hook_event_name_is_still_status(self):
        with tempfile.TemporaryDirectory() as home:
            raw = dict(STATUS_INPUT)
            raw.pop('hook_event_name')
            run_relay(raw, home)
            self.assertTrue(os.path.exists(cache_file(home, 'sess-123')))

    def test_duplicate_status_skips_replace_but_keeps_new_samples(self):
        with tempfile.TemporaryDirectory() as home:
            at = 1740000000
            first = run_relay(STATUS_INPUT, home, started=at)
            self.assertEqual(first.returncode, 0, first.stderr)
            path = cache_file(home, 'sess-123')
            os.utime(path, (at-3600, at-3600))
            original_mtime = os.stat(path).st_mtime_ns
            duplicate = run_relay(STATUS_INPUT, home, started=at)
            self.assertEqual(duplicate.returncode, 0, duplicate.stderr)
            self.assertEqual(duplicate.stdout, first.stdout)
            self.assertEqual(os.stat(path).st_mtime_ns, original_mtime)
            run_relay(STATUS_INPUT, home, started=at+1)
            self.assertNotEqual(os.stat(path).st_mtime_ns, original_mtime)
            hook, _ = decode_stdout_frame(run_relay(PRE_TOOL_INPUT, home, started=at+2).stdout)
            self.assertEqual(hook['sample_ts'], at+1)
            changed = dict(STATUS_INPUT, rate_limits={
                **STATUS_INPUT['rate_limits'],
                'five_hour': {'used_percentage': 13, 'resets_at': 1725360000},
            })
            run_relay(changed, home, started=at+1)
            hook, _ = decode_stdout_frame(run_relay(PRE_TOOL_INPUT, home, started=at+3).stdout)
            self.assertEqual(hook['sample_ts'], at+1)
            self.assertEqual(hook['limits']['five_hour']['used_pct'], 13)

    def test_earlier_status_finishing_after_reset_cannot_replace_cache(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT,home)
            path = cache_file(home,'sess-123')
            with open(path,encoding='utf-8') as f:
                cache = json.load(f)
            cache.update(ctx_ts=cache['sample_ts']+60,ctx={'used_pct':0})
            with open(path,'w',encoding='utf-8') as f:
                json.dump(cache,f)
            self.assertIn(b'ctx 0%',run_relay(STATUS_INPUT,home).stdout)
            with open(path,encoding='utf-8') as f:
                self.assertEqual(json.load(f),cache)

    @unittest.skipIf(os.name == 'nt', 'POSIX permissions')
    def test_usage_dir_is_owner_only(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT, home)
            mode = os.stat(os.path.join(home, '.ttmux', 'usage')).st_mode & 0o777
            self.assertEqual(mode, 0o700)


class RelayHookTest(unittest.TestCase):
    def test_same_kind_hook_keeps_latest_marker_timestamp(self):
        with tempfile.TemporaryDirectory() as home:
            at = 1740000000
            for started in (at, at+2):
                packet, _ = decode_stdout_frame(run_relay(PRE_TOOL_INPUT, home, started=started).stdout)
                self.assertEqual(packet['ts'], started)
            stop = dict(PRE_TOOL_INPUT, hook_event_name='Stop')
            run_relay(stop, home, started=at+1)
            marker = cache_file(home, 'sess-123').replace('.json', '.hook.json')
            with open(marker, encoding='utf-8') as f:
                self.assertEqual(json.load(f), {'sid':'sess-123', 'kind':'pre_tool', 'ts':at+2})

    def test_replayed_compact_boundary_keeps_zero_and_rejects_older_status(self):
        with tempfile.TemporaryDirectory() as home:
            at = 1740000000
            run_relay(STATUS_INPUT, home, started=at)
            stamp = datetime.fromtimestamp(at+2, timezone.utc).isoformat()
            transcript = write_transcript(home, [{'type':'system', 'subtype':'compact_boundary', 'timestamp':stamp}])
            compact = dict(PRE_TOOL_INPUT, hook_event_name='PostCompact', transcript_path=transcript)
            first, _ = decode_stdout_frame(run_relay(compact, home, started=at+3).stdout)
            self.assertEqual((first['ctx']['used_pct'], first['ctx_ts'], first['sample_ts']), (0, at+2, at))
            path = cache_file(home, 'sess-123')
            os.utime(path, (at-3600, at-3600))
            original_mtime = os.stat(path).st_mtime_ns
            replay, _ = decode_stdout_frame(run_relay(compact, home, started=at+4).stdout)
            self.assertEqual((replay['ctx']['used_pct'], replay['ctx_ts'], replay['sample_ts']), (0, at+2, at))
            older = run_relay(STATUS_INPUT, home, started=at+1)
            self.assertIn(b'ctx 0%', older.stdout)
            self.assertEqual(os.stat(path).st_mtime_ns, original_mtime)
            fresh = run_relay(STATUS_INPUT, home, started=at+5)
            self.assertIn(b'ctx 42%', fresh.stdout)
            with open(path, encoding='utf-8') as f:
                self.assertEqual(json.load(f)['sample_ts'], at+5)

    def test_hook_prints_only_terminal_sequence_json(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(PRE_TOOL_INPUT, home)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            p, _ = decode_stdout_frame(proc.stdout)
            self.assertEqual(p['v'], 1)
            self.assertEqual(p['kind'], 'pre_tool')
            self.assertEqual(p['sid'], 'sess-123')
            self.assertEqual(p['tool'], 'Bash')
            self.assertTrue(p['host'])
            self.assertNotIn('todos', p)
            self.assertNotIn('ctx', p)

    def test_hook_merges_cached_usage(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT, home)
            raw = dict(PRE_TOOL_INPUT)
            raw['hook_event_name'] = 'Stop'
            proc = run_relay(raw, home)
            p, _ = decode_stdout_frame(proc.stdout)
            self.assertEqual(p['kind'], 'stop')
            self.assertEqual(p['model'], 'claude-opus-5')
            self.assertEqual(p['ctx']['used_pct'], 42.5)
            self.assertEqual(p['cost'], 0.1234)
            self.assertEqual(p['limits']['five_hour']['used_pct'], 12)

    def test_hook_refreshes_context_from_transcript_tail(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT, home)
            transcript = write_transcript(home, [
                {"type": "user", "message": {"role": "user", "content": "hi"}},
                {"type": "assistant", "isSidechain": False, "timestamp": datetime.now(timezone.utc).isoformat(),
                 "message": {"role": "assistant", "usage": {"input_tokens": 5, "cache_creation_input_tokens": 100000, "cache_read_input_tokens": 300000, "output_tokens": 7}}},
                {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result"}]}},
            ])
            raw = dict(PRE_TOOL_INPUT)
            raw['hook_event_name'] = 'PostToolUse'
            raw['transcript_path'] = transcript
            proc = run_relay(raw, home)
            p, _ = decode_stdout_frame(proc.stdout)
            self.assertEqual(p['ctx']['input'], 5)
            self.assertEqual(p['ctx']['cache_create'], 100000)
            self.assertEqual(p['ctx']['cache_read'], 300000)
            self.assertEqual(p['ctx']['size'], 1000000)
            self.assertEqual(p['ctx']['used_pct'], 40.0)
            self.assertGreater(p['ctx_ts'], p['sample_ts'])
            self.assertEqual(p['status_ctx']['used_pct'], 42.5)

    def test_hook_ignores_sidechain_and_missing_transcript(self):
        with tempfile.TemporaryDirectory() as home:
            transcript = write_transcript(home, [
                {"type": "assistant", "isSidechain": False,
                 "message": {"usage": {"input_tokens": 1, "cache_creation_input_tokens": 2, "cache_read_input_tokens": 3}}},
                {"type": "assistant", "isSidechain": True,
                 "message": {"usage": {"input_tokens": 999, "cache_creation_input_tokens": 999, "cache_read_input_tokens": 999}}},
            ])
            raw = dict(PRE_TOOL_INPUT)
            raw['transcript_path'] = transcript
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertEqual(p['ctx']['input'], 1)
            self.assertIsNone(p['ctx']['size'])
            self.assertIsNone(p['ctx']['used_pct'])
            raw['transcript_path'] = os.path.join(home, 'missing.jsonl')
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertNotIn('ctx', p)

    def test_partial_transcript_usage_keeps_cached_numbers(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT, home)
            transcript = write_transcript(home, [
                {"type": "assistant", "isSidechain": False, "timestamp": datetime.now(timezone.utc).isoformat(),
                 "message": {"usage": {"input_tokens": 9, "cache_creation_input_tokens": 13046}}},
            ])
            raw = dict(PRE_TOOL_INPUT)
            raw['transcript_path'] = transcript
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertEqual(p['ctx']['input'], 9)
            self.assertEqual(p['ctx']['cache_read'], 26351)
            self.assertEqual(p['ctx']['used_pct'], 3.9)
            self.assertNotIn('ctx_ts', p)
            self.assertEqual(p['status_ctx']['used_pct'], 42.5)

    def test_compact_boundary_then_status_and_next_response(self):
        with tempfile.TemporaryDirectory() as home:
            old = {"type":"assistant", "timestamp":datetime.now(timezone.utc).isoformat(),
                   "message":{"usage":{"input_tokens":1000000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}
            run_relay(STATUS_INPUT, home)
            path = write_transcript(home, [old])
            hook = dict(PRE_TOOL_INPUT, transcript_path=path)
            reset, _ = decode_stdout_frame(run_relay(dict(hook, hook_event_name='PostCompact'), home).stdout)
            self.assertEqual(reset['ctx']['used_pct'], 0)
            self.assertGreater(reset['ctx_ts'], reset['sample_ts'])
            self.assertEqual(reset['limits']['five_hour']['used_pct'], 12)
            for stamp in [old['timestamp'], None]:
                write_transcript(home, [dict(old, timestamp=stamp)])
                replay, _ = decode_stdout_frame(run_relay(hook, home).stdout)
                self.assertEqual(replay['ctx']['used_pct'], 0)
            empty = dict(STATUS_INPUT, context_window={'used_percentage':0,'context_window_size':1000000})
            self.assertIn(b'ctx 0%', run_relay(empty, home).stdout)
            boundary = {"type":"system","subtype":"compact_boundary","timestamp":datetime.now(timezone.utc).isoformat()}
            write_transcript(home, [old,boundary])
            end, _ = decode_stdout_frame(run_relay(hook, home).stdout)
            self.assertEqual(end['ctx']['used_pct'], 0)
            missing = dict(empty, context_window={'context_window_size':1000000})
            self.assertNotIn(b'ctx ', run_relay(missing,home).stdout)
            self.assertIsNone(decode_stdout_frame(run_relay(hook,home).stdout)[0]['ctx']['used_pct'])
            after = dict(old, timestamp=datetime.now(timezone.utc).isoformat(),
                         message={'usage':{'input_tokens':180000,'cache_creation_input_tokens':0,'cache_read_input_tokens':0}})
            write_transcript(home, [old,boundary,after])
            next_frame, _ = decode_stdout_frame(run_relay(hook,home).stdout)
            self.assertEqual(next_frame['ctx']['used_pct'],18)
            self.assertGreater(next_frame['ctx_ts'],next_frame['sample_ts'])
            nonzero = dict(empty, context_window={'used_percentage':18,'context_window_size':1000000})
            run_relay(nonzero,home)
            replay, _ = decode_stdout_frame(run_relay(dict(hook,hook_event_name='PostCompact'),home).stdout)
            self.assertEqual(replay['ctx']['used_pct'],18)

    def test_partial_usage_after_boundary_never_borrows_precompact_tokens(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(STATUS_INPUT,home)
            stamp = datetime.now(timezone.utc).isoformat()
            path = write_transcript(home,[{'type':'system','subtype':'compact_boundary','timestamp':stamp},
                {'type':'assistant','timestamp':stamp,'message':{'usage':{'input_tokens':5}}}])
            p, _ = decode_stdout_frame(run_relay(dict(PRE_TOOL_INPUT,transcript_path=path),home).stdout)
            self.assertEqual(p['ctx']['input'],5)
            self.assertIsNone(p['ctx']['cache_read'])
            self.assertIsNone(p['ctx']['used_pct'])

    def test_todowrite_carries_trimmed_todos(self):
        with tempfile.TemporaryDirectory() as home:
            raw = dict(PRE_TOOL_INPUT)
            raw['tool_name'] = 'TodoWrite'
            raw['tool_input'] = {'todos': [{'content': 'x' * 200, 'status': 'in_progress'}] * 30}
            p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertEqual(len(p['todos']), 20)
            self.assertEqual(len(p['todos'][0]['content']), 80)
            self.assertEqual(p['todos'][0]['status'], 'in_progress')

    def test_all_hook_kinds(self):
        with tempfile.TemporaryDirectory() as home:
            for ev, kind in (('Stop', 'stop'), ('UserPromptSubmit', 'prompt'), ('PostToolUse', 'post_tool'), ('PreToolUse', 'pre_tool')):
                raw = dict(PRE_TOOL_INPUT)
                raw['hook_event_name'] = ev
                p, _ = decode_stdout_frame(run_relay(raw, home).stdout)
                self.assertEqual(p['kind'], kind)

    def test_unknown_event_prints_nothing(self):
        with tempfile.TemporaryDirectory() as home:
            raw = dict(PRE_TOOL_INPUT)
            raw['hook_event_name'] = 'Notification'
            proc = run_relay(raw, home)
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, b'')


class RelayFramingTest(unittest.TestCase):
    def test_no_tmux_wrapping(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(PRE_TOOL_INPUT, home, env_extra={'TMUX': '/tmp/tmux-1000/default,1,0'})
            _, _ = decode_stdout_frame(proc.stdout)

    def test_frame_drops_todos_when_oversize(self):
        with tempfile.TemporaryDirectory() as home:
            status = json.loads(json.dumps(STATUS_INPUT))
            status['session_id'] = 's' * 64
            status['model']['id'] = 'm' * 64
            run_relay(status, home)
            raw = dict(PRE_TOOL_INPUT)
            raw['session_id'] = 's' * 64
            raw['cwd'] = '/' + 'c' * 255
            raw['tool_name'] = 'TodoWrite'
            raw['tool_input'] = {'todos': [{'content': 'y' * 80, 'status': 'in_progress'}] * 20}
            p, b64 = decode_stdout_frame(run_relay(raw, home).stdout)
            self.assertNotIn('todos', p)
            self.assertLessEqual(len(b64), 3500)

    def test_bad_stdin_exits_zero_silently(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(b'not json', home)
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, b'')

    def test_debug_log_written(self):
        with tempfile.TemporaryDirectory() as home:
            log = os.path.join(home, 'relay.log')
            run_relay(PRE_TOOL_INPUT, home, env_extra={'TTMUX_RELAY_DEBUG': log})
            with open(log) as f:
                content = f.read()
            self.assertIn('pre_tool', content)
            self.assertIn(FRAME_PREFIX, content)


class RelayInstallTest(unittest.TestCase):
    def _settings(self, home):
        with open(os.path.join(home, '.claude', 'settings.json')) as f:
            return json.load(f)

    def _cmd(self, home):
        # 与脚本的 our_command() 一致：Windows 临时目录含反斜杠/冒号时会被 shlex.quote 加引号
        return 'python3 ' + shlex.quote(os.path.join(home, '.ttmux', 'ttmux-relay.py'))

    def test_install_writes_statusline_and_hooks(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(b'', home, args=('--install',))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            installed = os.path.join(home, '.ttmux', 'ttmux-relay.py')
            with open(installed, 'rb') as a, open(RELAY, 'rb') as b:
                self.assertEqual(a.read(), b.read())
            s = self._settings(home)
            self.assertEqual(s['statusLine'], {'type': 'command', 'command': self._cmd(home)})
            for ev in ('UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'PostCompact'):
                self.assertEqual(s['hooks'][ev], [{'hooks': [{'type': 'command', 'command': self._cmd(home)}]}])

    def test_install_is_idempotent_and_preserves_existing(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, '.claude'))
            existing = {'model': 'opus', 'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': 'echo done'}]}]}}
            with open(os.path.join(home, '.claude', 'settings.json'), 'w') as f:
                json.dump(existing, f)
            run_relay(b'', home, args=('--install',))
            run_relay(b'', home, args=('--install',))
            s = self._settings(home)
            self.assertEqual(s['model'], 'opus')
            self.assertEqual(len(s['hooks']['Stop']), 2)
            self.assertEqual(s['hooks']['Stop'][0]['hooks'][0]['command'], 'echo done')
            self.assertEqual(len(s['hooks']['PreToolUse']), 1)
            self.assertNotIn('_ttmux_previous_statusLine', s)

    def test_install_stashes_foreign_statusline_and_uninstall_restores(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, '.claude'))
            foreign = {'type': 'command', 'command': 'my-status.sh', 'padding': 0}
            with open(os.path.join(home, '.claude', 'settings.json'), 'w') as f:
                json.dump({'statusLine': foreign, 'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': 'echo done'}]}]}}, f)
            proc = run_relay(b'', home, args=('--install',))
            self.assertIn('warning', proc.stdout.decode().lower())
            s = self._settings(home)
            self.assertEqual(s['statusLine']['command'], self._cmd(home))
            self.assertEqual(s['_ttmux_previous_statusLine'], foreign)
            proc = run_relay(b'', home, args=('--uninstall',))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            s = self._settings(home)
            self.assertEqual(s['statusLine'], foreign)
            self.assertNotIn('_ttmux_previous_statusLine', s)
            self.assertEqual(s['hooks']['Stop'], [{'hooks': [{'type': 'command', 'command': 'echo done'}]}])
            self.assertNotIn('PreToolUse', s['hooks'])

    def test_uninstall_without_previous_removes_statusline(self):
        with tempfile.TemporaryDirectory() as home:
            run_relay(b'', home, args=('--install',))
            run_relay(b'', home, args=('--uninstall',))
            s = self._settings(home)
            self.assertNotIn('statusLine', s)
            self.assertEqual(s.get('hooks', {}), {})

    def test_install_malformed_settings_fails_cleanly(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, '.claude'))
            path = os.path.join(home, '.claude', 'settings.json')
            with open(path, 'w') as f:
                f.write('not json')
            proc = run_relay(b'', home, args=('--install',))
            self.assertEqual(proc.returncode, 1)
            self.assertIn('settings.json', (proc.stdout + proc.stderr).decode())
            with open(path) as f:
                self.assertEqual(f.read(), 'not json')


class ApprovalBridgeTest(unittest.TestCase):
    def _run_approval(self, home, payload, decision_doc=None, timeout='2.0'):
        env = dict(os.environ)
        env['HOME'] = home
        env['PYTHONIOENCODING'] = 'utf-8'
        env['TTMUX_APPROVAL_BRIDGE'] = '1'
        env['TTMUX_APPROVAL_TIMEOUT'] = timeout
        approvals = os.path.join(home, '.ttmux', 'approvals')

        def responder():
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                if os.path.isdir(approvals):
                    for name in os.listdir(approvals):
                        if name.endswith('.req.json'):
                            req_path = os.path.join(approvals, name)
                            with open(req_path, 'r', encoding='utf-8') as f:
                                req = json.load(f)
                            res = dict(decision_doc, v=1, id=req['id'], sid=req['sid'])
                            res_path = os.path.join(approvals, req['id'] + '.res.json')
                            with open(res_path, 'w', encoding='utf-8') as f:
                                json.dump(res, f)
                            return
                time.sleep(0.03)

        thread = None
        if decision_doc is not None:
            thread = threading.Thread(target=responder, daemon=True)
            thread.start()
        proc = subprocess.run(
            [sys.executable, RELAY, '--approval-wait'],
            input=json.dumps(payload).encode('utf-8'),
            capture_output=True, env=env, timeout=10,
        )
        if thread:
            thread.join(timeout=2)
        return proc

    def test_install_enable_approval_registers_dual_hooks_and_uninstall_cleans_flag(self):
        with tempfile.TemporaryDirectory() as home:
            proc = run_relay(b'', home, args=('--install', '--enable-approval'))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(os.path.isfile(os.path.join(home, '.ttmux', 'approval-bridge.enabled')))
            with open(os.path.join(home, '.claude', 'settings.json'), encoding='utf-8') as f:
                settings = json.load(f)
            perm = settings['hooks']['PermissionRequest']
            self.assertEqual(len(perm), 1)
            cmds = perm[0]['hooks']
            self.assertEqual(len(cmds), 2)
            self.assertTrue(cmds[1]['command'].endswith('--approval-wait'))
            self.assertEqual(cmds[1]['timeout'], 310)
            run_relay(b'', home, args=('--uninstall',))
            self.assertFalse(os.path.exists(os.path.join(home, '.ttmux', 'approval-bridge.enabled')))

    def test_approval_wait_returns_official_allow_always_deny_fallback_and_timeout(self):
        base = dict(PRE_TOOL_INPUT, hook_event_name='PermissionRequest',
                    permission_suggestions=[
                        {'type': 'addRules', 'rules': ['Bash(ls:*)'], 'destination': 'localSettings'},
                        {'type': 'setMode', 'mode': 'bypassPermissions', 'destination': 'session'},
                    ])
        with tempfile.TemporaryDirectory() as home:
            p_allow = self._run_approval(home, base, {'action': 'allow'})
            self.assertEqual(p_allow.returncode, 0)
            out = json.loads(p_allow.stdout.decode())
            self.assertEqual(out, {'hookSpecificOutput': {'hookEventName': 'PermissionRequest', 'decision': {'behavior': 'allow'}}})

            p_always = self._run_approval(home, base, {'action': 'always_allow'})
            out = json.loads(p_always.stdout.decode())
            self.assertEqual(out['hookSpecificOutput']['decision']['behavior'], 'allow')
            # P0-2: setMode 被剔除且 destination 严格钳制为 session
            self.assertEqual(
                out['hookSpecificOutput']['decision']['updatedPermissions'],
                [{'type': 'addRules', 'rules': ['Bash(ls:*)'], 'destination': 'session'}],
            )

            p_deny = self._run_approval(home, base, {'action': 'deny', 'reason': '禁止执行'})
            out = json.loads(p_deny.stdout.decode())
            self.assertEqual(out['hookSpecificOutput']['decision'], {'behavior': 'deny', 'message': '禁止执行'})

            p_fallback = self._run_approval(home, base, {'action': 'fallback'})
            self.assertEqual(p_fallback.returncode, 0)
            self.assertEqual(p_fallback.stdout.decode().strip(), '')

            # P1-2: AskUserQuestion 立即空输出放行给原生终端，不阻塞也不落盘 .req.json
            ask_payload = dict(PRE_TOOL_INPUT, hook_event_name='PermissionRequest', tool_name='AskUserQuestion')
            p_ask = self._run_approval(home, ask_payload, decision_doc=None, timeout='5')
            self.assertEqual(p_ask.returncode, 0)
            self.assertEqual(p_ask.stdout.decode().strip(), '')
            self.assertEqual(os.listdir(os.path.join(home, '.ttmux', 'approvals')), [])

            p_timeout = self._run_approval(home, base, decision_doc=None, timeout='0.2')
            self.assertEqual(p_timeout.returncode, 0)
            self.assertEqual(p_timeout.stdout.decode().strip(), '')
            self.assertEqual(os.listdir(os.path.join(home, '.ttmux', 'approvals')), [])


if __name__ == '__main__':
    unittest.main()
