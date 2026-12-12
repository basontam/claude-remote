import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import types
import unittest
from unittest.mock import patch

if os.name == 'nt':
    fake_fcntl = types.ModuleType('fcntl')
    fake_fcntl.LOCK_EX = 2
    fake_fcntl.flock = lambda *_args, **_kwargs: None

SCRIPT = Path(__file__).resolve().parents[1] / 'resources/remote/host/serversync-session'
loader = importlib.machinery.SourceFileLoader('serversync_session', str(SCRIPT))
spec = importlib.util.spec_from_loader('serversync_session', loader)
mod = importlib.util.module_from_spec(spec)
# 仅对宿主脚本模拟文件锁，避免影响其他测试模块的导入。
with patch.dict(sys.modules, {'fcntl': fake_fcntl} if os.name == 'nt' else {}):
    loader.exec_module(mod)

SID = '5656ef47-9e6a-4781-beb8-ef6f468f6a93'


def make_proc_entry(root: Path, pid: int, ppid: int, argv: list[str]):
    p = root / str(pid)
    p.mkdir(parents=True, exist_ok=True)
    # Minimal /proc/<pid>/stat format: `<pid> (comm) S <ppid> ...`
    comm = Path(argv[0]).name if argv else 'proc'
    fields = ['S', str(ppid)] + ['0'] * 20
    (p / 'stat').write_text(f'{pid} ({comm}) ' + ' '.join(fields))
    (p / 'cmdline').write_bytes(('\0'.join(argv) + '\0').encode())


class ServerSyncSessionHostTest(unittest.TestCase):
    @unittest.skipUnless(os.name == 'posix', 'process inventory uses Linux UID semantics')
    def test_login_is_not_a_conversation_but_unidentified_interactive_cli_still_blocks(self):
        with TemporaryDirectory() as temp:
            proc = Path(temp) / 'proc'
            proc.mkdir()
            for pid, args in [(101, ['claude', 'auth', 'login', '--claudeai']),
                              (102, ['node', '/bin/claude', 'auth', 'login']),
                              (103, ['claude', '--resume']),
                              (104, ['claude', '-p', 'auth', 'login']),
                              (105, ['claude', '--resume', SID])]:
                make_proc_entry(proc, pid, 1, args)
                (proc / str(pid) / 'comm').write_text(args[0])
                (proc / str(pid) / 'environ').write_bytes(b'')
            script = mod.SCAN.replace("fs.readlinkSync('/proc/self/ns/pid')", "'test'")
            script = script.replace("'/proc'", json.dumps(str(proc))).replace("'/proc/'", json.dumps(str(proc) + '/'))
            env = {**os.environ, 'CLAUDE_CONFIG_DIR': str(Path(temp) / 'config')}
            result = json.loads(subprocess.check_output(['node', '-e', script, SID], env=env, text=True))
            self.assertEqual(sorted(result['unknown']), [103, 104])
            self.assertEqual([row['pid'] for row in result['live']], [105])

    def test_has_unmapped_host_docker_exec_distinguishes_tmux_vs_external_clients(self):
        with TemporaryDirectory() as tmp:
            proc = Path(tmp)
            # Live tmux pane root pid=200 -> sudo 201 -> docker exec -it 202
            make_proc_entry(proc, 100, 1, ['tmux', 'new-session'])
            make_proc_entry(proc, 200, 100, ['sudo', '/usr/local/bin/run-managed-claude', 'claude'])
            make_proc_entry(proc, 201, 200, ['sudo', '/usr/local/bin/run-managed-claude', 'claude'])
            make_proc_entry(proc, 202, 201, ['docker', 'exec', '-it', 'cid123', 'claude'])
            # Non-TTY probe outside tmux (like SCAN) must be ignored
            make_proc_entry(proc, 300, 1, ['docker', 'exec', 'cid123', 'node', '-e', 'console.log(1)'])

            items = [{'key': '/tmp/tmux-1000/default,100,0', 'pane': '%0', 'dead': '0', 'panePid': '200'}]
            self.assertTrue(mod.has_unmapped_host_docker_exec(items, SID, proc_root=proc))
            other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
            items[0]['name'] = 'ttmux-claude--' + other
            make_proc_entry(proc, 202, 201, ['docker', 'exec', '-it', 'cid123', 'sh', '-c',
                            'cd -- "$1" && exec claude --resume "$2"', 'session', '/workspace', other])
            self.assertFalse(mod.has_unmapped_host_docker_exec(items, SID, proc_root=proc))

            # Add an external live interactive docker exec (parent is sshd/bash pid=400, NOT any live tmux pane)
            make_proc_entry(proc, 400, 1, ['bash'])
            make_proc_entry(proc, 401, 400, ['docker', 'exec', '-it', 'cid123', 'claude'])
            self.assertTrue(mod.has_unmapped_host_docker_exec(items, SID, proc_root=proc))

    def test_ensure_auto_reclaims_physically_unreachable_idle_orphan_and_recreates(self):
        orphan_report = {
            'state': 'unmapped',
            'instances': [{'pid': 209104, 'start': '15998286', 'target': None, 'status': 'idle', 'orphan': True}],
            'unidentified': [],
        }
        absent_report = {'state': 'absent', 'instances': [], 'unidentified': []}
        active_report = {
            'state': 'active',
            'instances': [{'pid': 300001, 'start': '16000000', 'target': {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}}],
            'unidentified': [],
        }
        active_items = [{'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID, 'panePid': '500'}]
        snaps = iter([
            (orphan_report, []),
            (absent_report, []),
            (active_report, active_items),
        ])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'absent')) as term, \
                 patch.object(mod, 'create') as create, \
                 patch.object(mod.time, 'sleep'):
                result = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(result['state'], 'active')
                term.assert_called_once_with('managed', SID, 209104, '15998286', require_idle=True)
                create.assert_called_once_with('managed', SID, '/opt/claude-code/workspace', False, name_title=None)

    def test_ensure_refuses_auto_reclaim_when_external_client_exists_or_busy(self):
        cases = [
            # External docker exec still attached (orphan=False)
            {'state': 'unmapped', 'instances': [{'pid': 209104, 'start': '15998286', 'target': None, 'status': 'idle'}], 'unidentified': []},
            # Orphaned but still busy
            {'state': 'unmapped', 'instances': [{'pid': 209104, 'start': '15998286', 'target': None, 'status': 'busy', 'orphan': True}], 'unidentified': []},
            # Ambiguous multi-UUID process
            {'state': 'unmapped', 'instances': [{'pid': 209104, 'start': '15998286', 'target': None, 'status': 'idle', 'orphan': True, 'ambiguous': True}], 'unidentified': []},
        ]
        for report in cases:
            with self.subTest(report=report), TemporaryDirectory() as home:
                with patch.object(mod.Path, 'home', return_value=Path(home)), \
                     patch.object(mod, 'snapshot', return_value=(report, [])), \
                     patch.object(mod, 'terminate_verified_instance') as term, \
                     patch.object(mod, 'create') as create:
                    with self.assertRaisesRegex(ValueError, 'Session unmapped'):
                        mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                    term.assert_not_called()
                    create.assert_not_called()

    def test_reclaim_refuses_active_and_verifies_pid_start_on_unmapped(self):
        active_report = {
            'state': 'active',
            'instances': [{'pid': 10, 'start': '100', 'target': {'pane': '%1'}}],
            'unidentified': [],
        }
        unmapped_report = {
            'state': 'unmapped',
            'instances': [{'pid': 209104, 'start': '15998286', 'target': None, 'status': 'idle'}],
            'unidentified': [],
        }
        absent_report = {'state': 'absent', 'instances': [], 'unidentified': []}

        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)):
                with patch.object(mod, 'snapshot', return_value=(active_report, [])):
                    with self.assertRaisesRegex(ValueError, 'already active'):
                        mod.reclaim('managed', SID, '10', '100')

                with patch.object(mod, 'snapshot', return_value=(unmapped_report, [])):
                    with self.assertRaisesRegex(ValueError, 'not found'):
                        mod.reclaim('managed', SID, '209104', '99999999')

                for report in (dict(unmapped_report, state='conflict'), dict(unmapped_report, unidentified=[42]),
                               dict(unmapped_report, instances=[dict(unmapped_report['instances'][0], ambiguous=True)])):
                    with self.subTest(report=report), patch.object(mod, 'snapshot', return_value=(report, [])), \
                         patch.object(mod, 'terminate_verified_instance') as term:
                        with self.assertRaisesRegex(ValueError, 'refusing to reclaim'):
                            mod.reclaim('managed', SID, '209104', '15998286')
                        term.assert_not_called()

                snaps = iter([(unmapped_report, []), (absent_report, [])])
                with patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                     patch.object(mod, 'terminate_verified_instance', return_value=(True, 'absent')) as term:
                    after = mod.reclaim('managed', SID, '209104', '15998286')
                    self.assertEqual(after['state'], 'absent')
                    term.assert_called_once_with('managed', SID, 209104, '15998286', require_idle=False)

    def test_create_fresh_with_name_injects_serversync_tmux_and_pane(self):
        seen = []

        def fake_run(args):
            seen.append(args)
            return subprocess.CompletedProcess(args, 0, '', '')

        with TemporaryDirectory() as tmp:
            root = Path(tmp) / 'workspace'
            root.mkdir()
            with patch.object(mod, 'ROOT', root), \
                 patch.object(mod, 'RUNNER', ['sudo', '-n', '/usr/local/bin/run-managed-claude']), \
                 patch.object(mod, 'run', side_effect=fake_run):
                mod.create('managed', SID, str(root), fresh=True, name_title='新会话测试')
        self.assertEqual(seen[0][:4], ['tmux', '-L', 'default', 'new-session'])
        cmd = seen[0][-1]
        self.assertIn('"SERVERSYNC_TMUX=$TMUX"', cmd)
        self.assertIn('"SERVERSYNC_PANE=$TMUX_PANE"', cmd)
        self.assertIn('--session-id "$2" --name="$3"', cmd)
        self.assertIn('新会话测试', cmd)

    def test_launch_fast_path_and_verified_client_args(self):
        token = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        # confirmed / is_verified_client_args 应同时识别 attach 与 launch 两种合法参数
        script = '/usr/local/bin/serversync-session'
        self.assertTrue(mod.is_verified_client_args(['python3', script, 'attach', 'managed', SID, token], 'managed', SID, token, script))
        self.assertTrue(mod.is_verified_client_args(['python3', script, 'launch', 'managed', SID, token, '/opt/claude-code/workspace', '--name=新会话'], 'managed', SID, token, script))
        self.assertFalse(mod.is_verified_client_args(['python3', script, 'launch', 'managed', SID, 'wrong', '/opt/claude-code/workspace'], 'managed', SID, token, script))

        # launch 不触发慢速 snapshot()/probe() 容器扫描，直接 create + attach-session
        called = []
        with TemporaryDirectory() as tmp:
            home = Path(tmp) / 'home'
            root = Path(tmp) / 'workspace'
            home.mkdir()
            root.mkdir()
            with patch.object(Path, 'home', return_value=home), \
                 patch.object(mod, 'panes', return_value=[]), \
                 patch.object(mod, 'snapshot', side_effect=AssertionError('launch must not call snapshot')), \
                 patch.object(mod, 'create', side_effect=lambda *a, **kw: called.append(('create', a, kw))) as mock_create, \
                 patch.object(mod.subprocess, 'call', side_effect=lambda argv: (called.append(('attach', argv)), 0)[1]):
                rc = mod.launch('managed', SID, str(root), name_title='快速新会话')
        self.assertEqual(rc, 0)
        mock_create.assert_called_once()
        self.assertEqual(called[1][0], 'attach')
        self.assertEqual(called[1][1][-1], '=ttmux-claude--' + SID + ':')

    def test_ensure_auto_converges_canonical_primary_plus_detached_switched_idle_duplicate(self):
        canonical_target = {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}
        conflict_report = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'canonical': True, 'status': 'idle', 'updatedAt': 2000, 'attachedClients': 1, 'quietClients': True},
                {'pid': 2002, 'start': '200', 'target': None, 'switched': True, 'detachedTmux': True, 'status': 'idle', 'updatedAt': 1500, 'attachedClients': 0},
            ],
            'unidentified': [],
        }
        active_report = {
            'state': 'active',
            'instances': [conflict_report['instances'][0]],
            'unidentified': [],
        }
        snaps = iter([(conflict_report, []), (active_report, [])])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'active')) as term, \
                 patch.object(mod, 'create') as create:
                result = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(result['state'], 'active')
                term.assert_called_once_with('managed', SID, 2002, '200', require_idle=True)
                create.assert_not_called()

    def test_ensure_restarts_clean_canonical_when_switched_idle_is_newer_than_stale_canonical(self):
        canonical_target = {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}
        conflict_report = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'canonical': True, 'status': 'idle', 'updatedAt': 1000, 'attachedClients': 1, 'quietClients': True},
                {'pid': 2002, 'start': '200', 'target': None, 'switched': True, 'detachedTmux': True, 'status': 'idle', 'updatedAt': 5000, 'attachedClients': 0},
            ],
            'unidentified': [],
        }
        absent_report = {'state': 'absent', 'instances': [], 'unidentified': []}
        active_report = {
            'state': 'active',
            'instances': [{'pid': 3003, 'start': '300', 'target': canonical_target, 'canonical': True, 'status': 'idle', 'updatedAt': 5000}],
            'unidentified': [],
        }
        snaps = iter([(conflict_report, []), (absent_report, []), (active_report, [])])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'absent')) as term, \
                 patch.object(mod, 'create') as create, \
                 patch.object(mod.time, 'sleep'):
                result = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(result['state'], 'active')
                self.assertEqual(term.call_count, 2)
                term.assert_any_call('managed', SID, 1001, '100', require_idle=True)
                term.assert_any_call('managed', SID, 2002, '200', require_idle=True)
                create.assert_called_once_with('managed', SID, '/opt/claude-code/workspace', False, name_title=None)

    def test_ensure_preserves_sole_busy_instance_and_refuses_dual_busy_conflict(self):
        canonical_target = {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}
        one_busy = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'canonical': True, 'status': 'busy', 'updatedAt': 1000},
                {'pid': 2002, 'start': '200', 'target': None, 'switched': True, 'detachedTmux': True, 'status': 'idle', 'updatedAt': 2000},
            ],
            'unidentified': [],
        }
        after_one_busy = {'state': 'active', 'instances': [one_busy['instances'][0]], 'unidentified': []}
        snaps = iter([(one_busy, []), (after_one_busy, [])])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'active')) as term, \
                 patch.object(mod, 'create') as create:
                res = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(res['state'], 'active')
                term.assert_called_once_with('managed', SID, 2002, '200', require_idle=True)
                create.assert_not_called()

        dual_busy = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'status': 'busy'},
                {'pid': 2002, 'start': '200', 'target': None, 'status': 'busy'},
            ],
            'unidentified': [],
        }
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', return_value=(dual_busy, [])), \
                 patch.object(mod, 'terminate_verified_instance') as term:
                with self.assertRaisesRegex(ValueError, 'Session conflict'):
                    mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                term.assert_not_called()

    def test_ensure_auto_reclaims_single_detached_switched_idle_session(self):
        switched_report = {
            'state': 'unmapped',
            'instances': [{'pid': 4040, 'start': '999', 'target': None, 'switched': True, 'detachedTmux': True, 'status': 'idle'}],
            'unidentified': [],
        }
        absent_report = {'state': 'absent', 'instances': [], 'unidentified': []}
        active_report = {
            'state': 'active',
            'instances': [{'pid': 5050, 'start': '1000', 'target': {'key': 'k', 'sid': '$1', 'win': '@1', 'pane': '%1', 'dead': '0', 'name': 'ttmux-claude--' + SID}}],
            'unidentified': [],
        }
        snaps = iter([(switched_report, []), (absent_report, []), (active_report, [])])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'absent')) as term, \
                 patch.object(mod, 'create') as create, \
                 patch.object(mod.time, 'sleep'):
                res = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(res['state'], 'active')
                term.assert_called_once_with('managed', SID, 4040, '999', require_idle=True)
                create.assert_called_once()

    def test_resolve_subcommand_protects_keep_pid_and_verifies_targets(self):
        canonical_target = {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}
        conflict_report = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'status': 'idle'},
                {'pid': 2002, 'start': '200', 'target': None, 'status': 'idle'},
            ],
            'unidentified': [],
        }
        active_report = {'state': 'active', 'instances': [conflict_report['instances'][0]], 'unidentified': []}
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)):
                with self.assertRaisesRegex(ValueError, 'Invalid or duplicate target PID'):
                    mod.resolve('managed', SID, '1001', ['1001:100'])

                with patch.object(mod, 'snapshot', return_value=(conflict_report, [])):
                    with self.assertRaisesRegex(ValueError, 'changed or not found'):
                        mod.resolve('managed', SID, '1001', ['2002:999'])

                snaps = iter([(conflict_report, []), (active_report, [])])
                with patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                     patch.object(mod, 'terminate_verified_instance', return_value=(True, 'active')) as term:
                    after = mod.resolve('managed', SID, '1001', ['2002:200'])
                    self.assertEqual(after['state'], 'active')
                    term.assert_called_once_with('managed', SID, 2002, '200', require_idle=False)

    def test_attach_target_cleans_safe_idle_duplicates_without_spawning(self):
        canonical_target = {'key': 'k', 'sid': '$9', 'win': '@9', 'pane': '%9', 'dead': '0', 'name': 'ttmux-claude--' + SID}
        conflict_report = {
            'state': 'conflict',
            'instances': [
                {'pid': 1001, 'start': '100', 'target': canonical_target, 'status': 'idle', 'updatedAt': 3000},
                {'pid': 2002, 'start': '200', 'target': None, 'orphan': True, 'status': 'idle', 'updatedAt': 1000},
            ],
            'unidentified': [],
        }
        active_report = {'state': 'active', 'instances': [conflict_report['instances'][0]], 'unidentified': []}
        snaps = iter([(conflict_report, []), (conflict_report, []), (active_report, [])])
        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'terminate_verified_instance', return_value=(True, 'active')) as term, \
                 patch.object(mod, 'create') as create:
                target = mod.attach_target('managed', SID)
                self.assertEqual(target['pane'], '%9')
                term.assert_called_once_with('managed', SID, 2002, '200', require_idle=True)
                create.assert_not_called()

    def test_ensure_renames_switched_away_canonical_tmux_without_killing_other_session(self):
        other_sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        absent_report = {'state': 'absent', 'instances': [], 'unidentified': []}
        switched_pane = {'key': 'k', 'sid': '$28', 'win': '@28', 'pane': '%28', 'dead': '0', 'name': 'ttmux-claude--' + SID, 'panePid': '900'}
        active_report = {
            'state': 'active',
            'instances': [{'pid': 6001, 'start': '600', 'target': {'key': 'k', 'sid': '$29', 'win': '@29', 'pane': '%29', 'dead': '0', 'name': 'ttmux-claude--' + SID}}],
            'unidentified': [],
        }
        active_items = [
            {'key': 'k', 'sid': '$28', 'win': '@28', 'pane': '%28', 'dead': '0', 'name': 'ttmux-claude-switched-40123', 'panePid': '900'},
            {'key': 'k', 'sid': '$29', 'win': '@29', 'pane': '%29', 'dead': '0', 'name': 'ttmux-claude--' + SID, 'panePid': '901'},
        ]
        snaps = iter([(absent_report, [switched_pane]), (active_report, active_items)])
        inv = {'live': [{'pid': 40123, 'start': '317', 'ids': [other_sid], 'sid': 'k', 'pane': '%28'}], 'unknown': []}
        tmux_calls = []

        def fake_run(args):
            tmux_calls.append(args)
            return subprocess.CompletedProcess(args, 0, '', '')

        with TemporaryDirectory() as home:
            with patch.object(mod.Path, 'home', return_value=Path(home)), \
                 patch.object(mod, 'snapshot', side_effect=lambda *_a: next(snaps)), \
                 patch.object(mod, 'probe', return_value=inv), \
                 patch.object(mod, 'run', side_effect=fake_run), \
                 patch.object(mod, 'create') as create, \
                 patch.object(mod.time, 'sleep'):
                res = mod.ensure('managed', SID, '/opt/claude-code/workspace', fresh=False)
                self.assertEqual(res['state'], 'active')
                create.assert_called_once_with('managed', SID, '/opt/claude-code/workspace', False, name_title=None)
                self.assertTrue(any('rename-session' in c and 'ttmux-claude-switched-40123' in c for c in tmux_calls))


if __name__ == '__main__':
    unittest.main()
