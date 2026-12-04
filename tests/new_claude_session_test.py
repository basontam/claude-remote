import json
import importlib.util
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'new_claude_session', Path(__file__).resolve().parents[1] / 'resources/remote/new-claude-session.py')
creator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(creator)
controls_spec = importlib.util.spec_from_file_location(
    'session_controls', Path(__file__).resolve().parents[1] / 'resources/remote/session-controls.py')
controls = importlib.util.module_from_spec(controls_spec)
controls_spec.loader.exec_module(controls)

SID = '01234567-89ab-4cde-8fab-0123456789ab'
NAME = 'ttmux-claude--' + SID


class NewClaudeSessionTest(unittest.TestCase):
    def test_container_entry_inherits_defaults_and_retry_keeps_existing_session(self):
        for wrapper in (creator.MANAGED_WRAPPER, creator.WRAPPER):
            with self.subTest(wrapper=wrapper):
                commands = []
                sessions = {'other-session'}

                def run(args, **_kwargs):
                    commands.append(args)
                    if args[:2] == ['tmux', 'list-panes']:
                        return subprocess.CompletedProcess(args, 0, ''.join(f'0 {name}\n' for name in sessions), '')
                    if args[:2] == ['tmux', 'display-message']:
                        self.assertIn(NAME, sessions)
                        self.assertIn('=' + NAME + ':', args)
                        return subprocess.CompletedProcess(args, 0, NAME + ':0:42:%1:2:3\n', '')
                    if args[:2] == ['tmux', 'set-option']:
                        self.assertEqual(args, ['tmux', 'set-option', '-t', '=' + NAME, 'status', 'off'])
                        return subprocess.CompletedProcess(args, 0, '', '')
                    self.assertEqual(args, ['tmux', 'new-session', '-d', '-s', NAME,
                                            wrapper, '--session-id', SID, '--name=中文 & 测试'])
                    self.assertNotIn(NAME, sessions)
                    sessions.add(NAME)
                    return subprocess.CompletedProcess(args, 0, '', '')

                with patch.object(creator.os, 'access', side_effect=lambda path, _mode: path == wrapper), \
                     patch.object(creator.subprocess, 'run', side_effect=run), patch.object(creator.time, 'sleep'), \
                     patch.object(creator, 'initial_controls', return_value={'initialControls': {'mode': 'plan'}}) as initial:
                    self.assertEqual(creator.create(SID, '中文 & 测试'), {'initialControls': {'mode': 'plan'}})
                    self.assertIsNone(creator.create(SID, '中文 & 测试'))
                    initial.assert_called_once_with(SID, '42', None, ('%1', 2, 3))
                self.assertEqual(sessions, {'other-session', NAME})
                launches = [args for args in commands if args[:2] == ['tmux', 'new-session']]
                self.assertEqual(len(launches), 1)
                self.assertIn(['tmux', 'set-option', '-t', '=' + NAME, 'status', 'off'], commands)
                # 按 受管主机 正式入口的 Docker 参数形态核对会话控制的严格识别与 effort 读取。
                args = ['docker', 'exec', '-it', '--user', '1000:1000', '--workdir', '/workspace',
                        '-e', 'TMUX=/tmp/fixture', '-e', 'TZ=UTC', '-e', 'HTTP_PROXY=',
                        '-e', 'HTTPS_PROXY=', '-e', 'ALL_PROXY=', '-e', 'TMPDIR=/tmp',
                        '-e', 'CLAUDE_CODE_TMPDIR=/tmp', '-e', 'SQLITE_TMPDIR=/tmp',
                        'fixture', 'claude', *launches[0][6:]]
                deployment = {'container_name': '/fixture', 'container_id': 'a' * 64}
                with TemporaryDirectory() as directory:
                    root = Path(directory).resolve()
                    mounts = {'/home/node': root / 'home', '/workspace': root / 'workspace'}
                    (mounts['/home/node'] / '.claude').mkdir(parents=True)
                    mounts['/workspace'].mkdir()
                    for effort_read in (False, True):
                        self.assertEqual(controls.launch_paths(args, deployment, SID, mounts, effort_read),
                                         (mounts['/home/node'], mounts['/home/node'] / '.claude', mounts['/workspace']))
                        with self.assertRaises(ValueError):
                            controls.launch_paths(args, deployment, 'wrong-session', mounts, effort_read)

    def test_configuration_precedence_and_whitelist(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config, project, managed = [root / name for name in ('config', 'project', 'managed')]
            for path in (config, project / '.claude', managed):
                path.mkdir(parents=True)
            user = config / 'settings.json'
            user.write_text('{"model":"haiku","effortLevel":"medium","permissions":{"defaultMode":"acceptEdits"}}')
            (project / '.claude/settings.json').write_text('{"model":"sonnet","effortLevel":"low"}')
            (project / '.claude/settings.local.json').write_text('{"model":"opus","permissions":{"defaultMode":"plan"}}')
            (managed / 'managed-settings.json').write_text(
                '{"model":"claude-sonnet-5","env":{"ANTHROPIC_API_KEY":"secret"},"availableModels":["opus"]}')
            def read(launch=None, env=None):
                return creator.configured_controls(config, project, managed, launch or {}, env or {},
                                                   controls.effort_settings, lambda path: root / path)
            self.assertEqual(read(), {'mode': 'plan', 'model': 'claude-sonnet-5', 'effort': 'low', 'modelOptions': ['opus']})
            self.assertEqual(read({'--model': 'sonnet', '--effort': 'medium',
                                   '--settings': '{"permissions":{"defaultMode":"manual"}}'},
                                  {'ANTHROPIC_MODEL': 'haiku', 'CLAUDE_CODE_EFFORT_LEVEL': 'max'}),
                             {'mode': 'manual', 'model': 'sonnet', 'effort': 'max', 'modelOptions': ['opus']})
            (config / 'remote-settings.json').write_text('{"permissions":{"defaultMode":"default"}}')
            self.assertEqual(read({'--setting-sources': '', '--settings': '{"model":"secret-value"}'}), {'mode': 'default', 'effortDefault': True})
            (config / 'remote-settings.json').unlink()
            (managed / 'managed-settings.json').unlink()
            self.assertEqual(read({'--setting-sources': ''}), {'modelDefault': True, 'effortDefault': True})

    def test_model_options_keep_empty_managed_list_and_filter_literals(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config, project = root / 'home', root / 'workspace'
            config.mkdir()
            (project / '.claude').mkdir(parents=True)
            policy = config / 'remote-settings.json'
            user = config / 'settings.json'
            user.write_text(json.dumps({'availableModels': ['haiku', 'sonnet', '', 'claude-*', 'opus\n', {},
                *[f'claude-opus-{i}' for i in range(1, 45)]]}))
            (project / '.claude/settings.local.json').write_text('{"availableModels":["sonnet","fable"]}')
            def read():
                return creator.configured_controls(config, project, None, {}, {}, creator.read_settings, None)

            policy.write_text('{"availableModels":[]}')
            self.assertEqual(read(), {'modelOptions': [], 'modelDefault': True, 'effortDefault': True})
            policy.write_text('{"availableModels":["opus","opus","claude-sonnet-4-6","haiku*","",null,"secret"]}')
            self.assertEqual(read()['modelOptions'], ['opus', 'claude-sonnet-4-6'])
            policy.unlink()
            self.assertEqual(read()['modelOptions'], ['sonnet', 'fable', 'haiku',
                *[f'claude-opus-{i}' for i in range(1, 30)]])
            user.write_text('{broken')
            with self.assertRaises(ValueError):
                read()

    def test_controls_read_the_matched_container_mounts(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            home, project = root / 'home', root / 'workspace'
            config = home / '.claude'
            config.mkdir(parents=True)
            project.mkdir()
            (config / 'settings.json').write_text('{"model":"sonnet","permissions":{"defaultMode":"plan"}}')
            args = ['docker', 'exec', '-it', '--user', '1000:1000', '--workdir', '/workspace',
                    '-e', 'CLAUDE_CODE_EFFORT_LEVEL=high', 'fixture', 'claude', '--session-id', SID]
            inspection = (f"{'a' * 64} /fixture true false false sha256:{'b' * 64} 2026-12-01T02:03:04Z\n"
                          f'"1000:1000"\n"/workspace"\n/home/node {json.dumps(str(home))}\n'
                          f"/workspace {json.dumps(str(project))}\n")
            runtime = vars(controls).copy()
            # 路径断言模拟正式部署，挂载路径和 JSON 设置仍由真实读取逻辑处理。
            launch = controls.container_launch
            def container_launch(req, pid, **options):
                req['config'] = str(config)
                return launch(req, pid, **options)
            runtime['container_launch'] = container_launch
            machine = root / 'machine-id'
            machine.write_text('c' * 32)
            auth = config / '.credentials.json'
            auth.write_text('不得读取的测试内容', encoding='utf-8')
            screen = '▐▛███▛█   Claude Code v2.1.332\n─────\n❯\n─────\nsonnet-4-6 · ctx 3%\n'
            runtime['tmux'] = lambda *args: screen
            proc = root / 'proc'
            process_args = {'42': ['/usr/local/bin/claude-managed', '--session-id', SID],
                            '43': ['sudo', *args], '44': ['sudo', *args], '45': args}
            for pid, children in [('42', '43'), ('43', '44'), ('44', '45'), ('45', '')]:
                task = proc / pid / 'task' / pid
                task.mkdir(parents=True)
                (task / 'children').write_text(children)
                (proc / pid / 'cmdline').write_bytes(('\0'.join(process_args[pid]) + '\0').encode())
            def arguments(pid):
                return (proc / pid / 'cmdline').read_bytes().rstrip(b'\0').decode().split('\0')
            runtime['arguments'] = arguments
            find = creator.docker_pane_process
            with patch.object(creator, 'docker_pane_process', side_effect=lambda p, s, r: find(p, s, r, proc)), \
                 patch.object(controls, 'arguments', side_effect=arguments), \
                 patch.object(controls, 'LIFECYCLE', root / 'missing-lifecycle'), \
                 patch.object(controls, 'MACHINE_ID', machine), \
                 patch.object(controls.os, 'getuid', return_value=1000, create=True), \
                 patch.object(controls.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, inspection)) as run:
                result = creator.initial_controls(SID, '42', runtime, ('%1', 2, 2))
                self.assertEqual(result['initialControls'], {'mode': 'plan', 'model': 'sonnet', 'effort': 'high'})
                self.assertEqual(result['catalogModel'], 'claude-sonnet-4-6')
                self.assertRegex(result['catalogScope'], '^[0-9a-f]{64}$')
                self.assertEqual(run.call_count, 1)
                self.assertEqual(run.call_args.args[0][:2], ['docker', 'inspect'])
                native_scope = controls.deployment_catalog({'sid': SID, 'config': str(config)}, '45', '2.1.332')[0]
                self.assertEqual(result['catalogScope'], native_scope)
                auth.unlink()
                result = creator.initial_controls(SID, '42', runtime, ('%1', 2, 2))
                self.assertEqual(result, {'initialControls': {'mode': 'plan', 'model': 'sonnet', 'effort': 'high'}})
                self.assertIsNone(creator.initial_controls('wrong-session', '42', runtime, ('%1', 2, 2)))
                self.assertEqual(find('42', SID, runtime, proc), '45')

    def test_immediate_exit_reports_failure_without_another_launch(self):
        with patch.object(creator, 'session_names', return_value=set()), \
             patch.object(creator.os, 'access', return_value=True), patch.object(creator.time, 'sleep'), \
             patch.object(creator.subprocess, 'run', side_effect=[
                 subprocess.CompletedProcess([], 0),
                 subprocess.CompletedProcess([], 1, ''),
             ]) as run:
            with self.assertRaisesRegex(RuntimeError, '容器入口已退出'):
                creator.create(SID, '测试')
            self.assertEqual([call.args[0][:2] for call in run.call_args_list],
                             [['tmux', 'new-session'], ['tmux', 'display-message']])

    def test_named_new_session_extracts_catalog_model_with_dim_suggestion(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            home, project = root / 'home', root / 'workspace'
            config = home / '.claude'
            config.mkdir(parents=True)
            project.mkdir()
            (config / 'settings.json').write_text('{"model":"fable","effortLevel":"xhigh","permissions":{"defaultMode":"bypassPermissions"}}')
            args = ['docker', 'exec', '-it', '--user', '1000:1000', '--workdir', '/workspace',
                    'fixture', 'claude', '--session-id', SID, '--name=test']
            inspection = (f"{'a' * 64} /fixture true false false sha256:{'b' * 64} 2026-12-01T02:03:04Z\n"
                          f'"1000:1000"\n"/workspace"\n/home/node {json.dumps(str(home))}\n'
                          f"/workspace {json.dumps(str(project))}\n")
            runtime = vars(controls).copy()
            launch = controls.container_launch
            def container_launch(req, pid, **options):
                req['config'] = str(config)
                return launch(req, pid, **options)
            runtime['container_launch'] = container_launch
            machine = root / 'machine-id'
            machine.write_text('c' * 32)
            (config / '.credentials.json').write_text('auth', encoding='utf-8')
            upper = '─' * 105 + ' test ─'
            lower = '─' * 112
            screen = '\n'.join([
                ' ▐▛███▛█   Claude Code v2.1.332',
                '▝▜██████▀  Fable 5.2 · Claude Max',
                upper,
                '\x1b[39m❯\xa0\x1b[2mTry "fix typecheck errors"',
                lower,
                '  fable-5-2 · $0.00 · 5h 5%',
                '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
            ])
            runtime['tmux'] = lambda *args: screen
            proc = root / 'proc'
            task = proc / '42' / 'task' / '42'
            task.mkdir(parents=True)
            (task / 'children').write_text('')
            (proc / '42' / 'cmdline').write_bytes(('\0'.join(args) + '\0').encode())
            def arguments(pid):
                return (proc / pid / 'cmdline').read_bytes().rstrip(b'\0').decode().split('\0')
            runtime['arguments'] = arguments
            find = creator.docker_pane_process
            with patch.object(creator, 'docker_pane_process', side_effect=lambda p, s, r: find(p, s, r, proc)), \
                 patch.object(controls, 'arguments', side_effect=arguments), \
                 patch.object(controls, 'LIFECYCLE', root / 'missing-lifecycle'), \
                 patch.object(controls, 'MACHINE_ID', machine), \
                 patch.object(controls.os, 'getuid', return_value=1000, create=True), \
                 patch.object(controls.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, inspection)):
                result = creator.initial_controls(SID, '42', runtime, ('%7', 2, 3))
                self.assertEqual(result['initialControls'], {'mode': 'bypassPermissions', 'model': 'fable', 'effort': 'xhigh'})
                self.assertEqual(result['catalogModel'], 'claude-fable-5-2')
                self.assertRegex(result['catalogScope'], '^[0-9a-f]{64}$')

    def test_missing_container_entry_fails_before_start(self):
        with patch.object(creator, 'session_names', return_value=set()), \
             patch.object(creator.os, 'access', return_value=False), patch.object(creator.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, '未找到远端 Claude 容器入口'):
                creator.create(SID, '测试')
            run.assert_not_called()

    def test_prefers_serversync_session_v1_when_installed_and_parses_named_docker_launch(self):
        commands = []

        def run(args, **_kwargs):
            commands.append(args)
            if args[:2] == ['tmux', 'list-panes']:
                return subprocess.CompletedProcess(args, 0, '', '')
            if args[0] == creator.SESSION_ENTRY:
                self.assertEqual(args, [creator.SESSION_ENTRY, 'new', 'managed', SID, creator.DEFAULT_MANAGED_ROOT, '--name=项目一'])
                return subprocess.CompletedProcess(args, 0, '{"state":"active","instances":[{"pid":10,"start":"1","target":{"pane":"%2"}}]}', '')
            if args[:2] == ['tmux', 'display-message']:
                return subprocess.CompletedProcess(args, 0, NAME + ':0:42:%2:1:2\n', '')
            raise AssertionError('unexpected command: ' + repr(args))

        with patch.object(creator.Path, 'is_file', return_value=True), \
             patch.object(creator.os, 'access', side_effect=lambda path, _mode: path == creator.SESSION_ENTRY), \
             patch.object(creator.subprocess, 'run', side_effect=run), \
             patch.object(creator, 'initial_controls', return_value={'initialControls': {'mode': 'default'}}) as initial:
            self.assertEqual(creator.create(SID, '项目一'), {'initialControls': {'mode': 'default'}})
            initial.assert_called_once_with(SID, '42', None, ('%2', 1, 2))
        self.assertTrue(any(args[0] == creator.SESSION_ENTRY for args in commands))
        self.assertFalse(any(args[:2] == ['tmux', 'new-session'] for args in commands))

        # 校验 session-controls.py 能严格识别 serversync-session new --name 和 claude-managed 自托管命令形态
        named_args = [
            'docker', 'exec', '-it', '--user', '1000:1000', '--workdir', '/workspace',
            '-e', 'TMUX=/tmp/tmux-1000/default,10001,5', '-e', 'TMUX_PANE=%5',
            'fixture', 'env', 'SERVERSYNC_TMUX=/tmp/tmux-1000/default,10001,5', 'SERVERSYNC_PANE=%5',
            'sh', '-c', 'cd -- "$1" && exec claude --session-id "$2" --name="$3"', 'session', '/workspace', SID, '项目一',
        ]
        cli_args = [
            'docker', 'exec', '-it', '--user', '1000:1000', '--workdir', '/workspace',
            'fixture', 'env', 'SERVERSYNC_TMUX=/tmp/tmux-1000/default,10001,5', 'SERVERSYNC_PANE=%5',
            'sh', '-c', 'cd -- "$1" && shift && exec claude "$@"', 'session', '/workspace', '--session-id', SID, '--name=项目一',
        ]
        deployment = {'container_name': '/fixture', 'container_id': 'a' * 64}
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            mounts = {'/home/node': root / 'home', '/workspace': root / 'workspace'}
            (mounts['/home/node'] / '.claude').mkdir(parents=True)
            mounts['/workspace'].mkdir()
            for candidate in (named_args, cli_args):
                for effort_read in (False, True):
                    self.assertEqual(
                        controls.launch_paths(candidate, deployment, SID, mounts, effort_read),
                        (mounts['/home/node'], mounts['/home/node'] / '.claude', mounts['/workspace']),
                    )

    def test_serversync_session_v1_real_error_stops_without_fallback(self):
        def run(args, **_kwargs):
            if args[:2] == ['tmux', 'list-panes']:
                return subprocess.CompletedProcess(args, 0, '', '')
            if args[0] == creator.SESSION_ENTRY:
                return subprocess.CompletedProcess(args, 1, '', 'ServerSync: Session conflict; PIDs [1, 2].')
            raise AssertionError('must not fallback on conflict: ' + repr(args))

        with patch.object(creator.Path, 'is_file', return_value=True), \
             patch.object(creator.os, 'access', return_value=True), \
             patch.object(creator.subprocess, 'run', side_effect=run):
            with self.assertRaisesRegex(RuntimeError, 'Session conflict'):
                creator.create(SID, '测试')

    def test_serversync_session_old_v1_invalid_command_falls_back_to_wrapper(self):
        commands = []

        def run(args, **_kwargs):
            commands.append(args)
            if args[:2] == ['tmux', 'list-panes']:
                return subprocess.CompletedProcess(args, 0, '', '')
            if args[0] == creator.SESSION_ENTRY:
                return subprocess.CompletedProcess(args, 1, '', 'ServerSync: Invalid session command.')
            if args[:2] == ['tmux', 'new-session']:
                return subprocess.CompletedProcess(args, 0, '', '')
            if args[:2] == ['tmux', 'display-message']:
                return subprocess.CompletedProcess(args, 0, NAME + ':0:42:%3:0:0\n', '')
            if args[:2] == ['tmux', 'set-option']:
                return subprocess.CompletedProcess(args, 0, '', '')
            raise AssertionError('unexpected command: ' + repr(args))

        with patch.object(creator.Path, 'is_file', return_value=True), \
             patch.object(creator.os, 'access', return_value=True), \
             patch.object(creator.subprocess, 'run', side_effect=run), \
             patch.object(creator.time, 'sleep'), \
             patch.object(creator, 'initial_controls', return_value=None):
            creator.create(SID, '兼容旧版')
        self.assertTrue(any(args[:2] == ['tmux', 'new-session'] for args in commands))


if __name__ == '__main__':
    unittest.main()
