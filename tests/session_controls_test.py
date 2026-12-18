"""覆盖逐次确认、失配时零按键和缺少回执时的原生回退。"""
import importlib.util
import io
import json
import tempfile
import time
import unittest
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import Mock, call, patch

spec = importlib.util.spec_from_file_location("session_controls", Path(__file__).resolve().parents[1] /
                                              "resources/remote/session-controls.py")
controls = importlib.util.module_from_spec(spec)
spec.loader.exec_module(controls)


class ModeCycleTest(unittest.TestCase):
    def fixture(self, *, mode="manual", phase="idle", expected="manual", confirmed=True,
                clients=1, version="2.1.332", hook=None, after="acceptEdits"):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op": "cycle", "expectedMode": expected, "confirmed": confirmed}
        ctrl.clients = clients
        ctrl.keys = Mock()
        before = ([], {"phase": phase, "mode": mode})
        ctrl.screen = Mock(side_effect=[before, before] + [([], {"phase": "idle", "mode": after})] * 16)
        self.addCleanup(patch.stopall)
        patch.object(controls, "read_samples", return_value=({"version": version}, hook or {})).start()
        patch.object(controls.time, "sleep").start()
        return ctrl

    def test_one_key_and_actual_mode(self):
        ctrl = self.fixture()
        self.assertEqual(ctrl.run(), {"receipt": "acceptEdits", "mode": "acceptEdits"})
        ctrl.keys.assert_called_once_with("BTab")

    def test_unsafe_or_unconfirmed_does_not_send(self):
        for args in ({"confirmed": False}, {"expected": "plan"}, {"phase": "draft"}, {"phase": "menu"},
                     {"clients": 2}, {"version": "3.0.0"}, {"version": "2.1.274"}, {"hook": {"kind": "approval"}},
                     {"hook": {"kind": "prompt"}}, {"mode": None}):
            with self.subTest(args=args):
                ctrl = self.fixture(**args)
                with self.assertRaises(controls.NativeOnly):
                    ctrl.run()
                ctrl.keys.assert_not_called()


    def test_no_observed_change_does_not_repeat_key(self):
        ctrl = self.fixture(after="manual")
        with self.assertRaisesRegex(controls.NativeOnly, "尚未读到新模式"):
            ctrl.run()
        ctrl.keys.assert_called_once_with("BTab")

    def test_cycle_resolves_only_missing_version_from_verified_deployment(self):
        for sampled, resolved, allowed in ((None, "2.1.332", True), (None, "2.1.333", True), (None, None, False),
                                           ("3.0.0", "2.1.332", False), ("", "2.1.332", False)):
            with self.subTest(sampled=sampled, resolved=resolved):
                ctrl = self.fixture(version=sampled)
                ctrl.context = Mock(return_value=(resolved, {}, None))
                if allowed:
                    self.assertEqual(ctrl.run()["mode"], "acceptEdits")
                    ctrl.keys.assert_called_once_with("BTab")
                else:
                    with self.assertRaises(controls.NativeOnly):
                        ctrl.run()
                    ctrl.keys.assert_not_called()
                self.assertEqual(ctrl.context.call_count, int(sampled is None))

    def test_prompt_and_menu_scope(self):
        self.assertEqual(controls.analyze_screen(["──────", "❯ text", "──────", "? for shortcuts"], 6, 1)["phase"], "draft")
        self.assertEqual(controls.analyze_screen(["──────", "❯", "──────", "esc to interrupt"], 2, 1)["phase"], "busy")
        self.assertIsNone(controls.menu_data(["Select model", "❯ 1. Opus", "Enter to save"], "model"))

    def test_current_prompt_excludes_transcript_but_preserves_live_blockers(self):
        prompt = ["──────", "❯", "──────"]
        rows = ["do you want to proceed", "esc to interrupt"] + prompt
        self.assertEqual(controls.analyze_screen(rows, 2, 3)["phase"], "idle")
        self.assertEqual(controls.analyze_screen(rows + ["Esc to deny", "Esc to interrupt"], 2, 3)["phase"], "approval")
        self.assertEqual(controls.analyze_screen(rows + ["Enter to save · Esc to cancel"], 2, 3)["phase"], "menu")
        self.assertEqual(controls.analyze_screen(["──────", "❯ Try a command", "──────"], 2, 1)["phase"], "draft")
        self.assertEqual(controls.analyze_screen(prompt, 0, 1)["phase"], "draft")
        self.assertEqual(controls.analyze_screen(prompt, 2, 9)["phase"], "unknown")

    def test_placeholder_requires_dim_cells_and_cursor_at_start(self):
        for hint in ("abcdefghijklmnopqrstuvwx", "运行本项目的回归测试🙂"):
            with self.subTest(hint=hint):
                rows = ["──────", f"❯ {hint}", "──────", "? for shortcuts"]
                styled = ["──────", f"\x1b[39m❯ \x1b[2m{hint}\x1b[0m", *rows[2:]]
                self.assertEqual(controls.analyze_screen(rows, 2, 1, styled)["phase"], "idle")
                self.assertEqual(controls.analyze_screen(rows, 3, 1, styled)["phase"], "draft")
                self.assertEqual(controls.analyze_screen(rows, 2, 1, rows)["phase"], "draft")
                self.assertEqual(controls.analyze_screen(rows[:-1], 2, 1, styled[:-1])["phase"], "draft")
                for change in ("\x1b[22m", "\x1b[31m", "\x1b[0m"):
                    mixed = styled.copy()
                    mixed[1] = mixed[1].replace(hint, hint[:3] + change + hint[3:])
                    self.assertEqual(controls.analyze_screen(rows, 2, 1, mixed)["phase"], "draft")
                colored = ["──────", f"❯ \x1b[38;5;2m{hint}\x1b[0m", *rows[2:]]
                self.assertEqual(controls.analyze_screen(rows, 2, 1, colored)["phase"], "draft")
                self.assertEqual(controls.analyze_screen(rows + ["Esc to deny"], 2, 1, styled)["phase"], "approval")
        gray_rows = ["──────", "❯ 好的，  等校验完成后继续", "──────", "? for shortcuts"]
        for styled_line in (
            "\x1b[39m❯ \x1b[38;2;153;153;153m好的，  等校验完成后继续\x1b[0m",
            "\x1b[39m❯ \x1b[38;5;244m好的，\x1b[0m  \x1b[38;5;244m等校验完成后继续\x1b[0m",
            "\x1b[39m❯ \x1b[90m好的，  等校验完成后继续\x1b[0m",
            "\x1b[39m❯ \x1b[7m好\x1b[27m\x1b[38;2;153;153;153m的，  等校验完成后继续\x1b[0m",
        ):
            self.assertEqual(controls.analyze_screen(gray_rows, 2, 1, ["──────", styled_line, *gray_rows[2:]])["phase"], "idle")

    def test_read_checks_capture_identity_and_keeps_shared_client_count(self):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op": "read", "sid": "known", "identity": "2:$1:3"}
        ctrl.target, ctrl.pane, ctrl.instance = "=known:", "%1", None
        before = "2:$1:3|%1|9|0|0|1|1|2|1|/dev/pts/3"
        capture = "──────\n\x1b[39m❯ \x1b[2mabcdefghijklmnopqrstuvwx\x1b[0m\n──────\n? for shortcuts"
        stat = Mock()
        stat.read_text.return_value = "7 (fixture) S 0 7 7 34819 7 " + " ".join(["0"]*13 + ["123"])
        with patch.object(controls, "claude_process", return_value="7"), patch.object(controls, "Path", return_value=stat), \
                patch.object(controls.time, "clock_gettime", return_value=100, create=True), \
                patch.object(controls.time, "CLOCK_BOOTTIME", 7, create=True), \
                patch.object(controls.os, "sysconf", return_value=100, create=True):
            changed_tty = before.replace("/dev/pts/3", "/dev/pts/4")
            with patch.object(controls, "tmux", side_effect=[before, capture, before, changed_tty]) as tmux, \
                    patch.object(controls, "client_proof", return_value=("%1", 2)):
                self.assertEqual(ctrl.screen()[1]["phase"], "idle")
                self.assertEqual((ctrl.generation, ctrl.clients), ("7:123", 2))
                self.assertEqual(tmux.call_args_list[1], call("capture-pane", "-e", "-p", "-t", "%1"))
                self.assertEqual(ctrl.tty_proof[:2], ("/dev/pts/3", 34819))
                self.assertFalse(ctrl.tty_proof[2]())
            with patch.object(controls, "tmux", side_effect=[before, capture, before[:-1] + "2"]):
                with self.assertRaisesRegex(controls.NativeOnly, "读取期间"):
                    ctrl.screen()
            stat.read_text.return_value = stat.read_text.return_value.replace("S 0 7 7 34819 7", "S 0 7 7 34819 8")
            busy_capture = "──────\n❯\n──────\nesc to interrupt"
            with patch.object(controls, "tmux", side_effect=[before, busy_capture, before]), \
                    patch.object(controls, "client_proof", return_value=("%1", 1)):
                self.assertEqual(ctrl.screen()[1], {"phase":"busy"})

    def test_busy_input_requires_empty_prompt_and_live_interrupt_hint(self):
        prompt = ["──────", "❯", "──────"]
        for rows, cursor, expected in (
            (prompt + ["esc to interrupt"], 2, "busy"),
            (prompt + ["esc to interrupt"], 3, None),
            (prompt + ["esc to cancel a running task"], 2, None),
            (prompt + ["esc to interrupt", "esc to deny"], 2, None),
            (prompt + ["esc to interrupt", "Esc to cancel"], 2, None),
            (prompt + ["esc to interrupt", "-- NORMAL --"], 2, None),
            (["──────", "❯ 草稿", "──────", "esc to interrupt"], 2, None),
            (["esc to interrupt"] + prompt[1:], 2, None),
        ):
            with self.subTest(rows=rows, cursor=cursor):
                self.assertEqual(controls.analyze_screen(rows, cursor, 1).get("nativeInput"), expected)

    def test_existing_full_access_is_read_without_injecting_keys(self):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op": "read", "sid": "known"}
        ctrl.generation, ctrl.clients = "7:123", 1
        rows = ["──────", "❯", "──────", "⏵⏵ bypass permissions on (shift+tab to cycle)"]
        ctrl.screen = Mock(return_value=(rows, controls.analyze_screen(rows, 2, 1)))
        ctrl.context = Mock(return_value=(None, {}, None))
        ctrl.keys = Mock()
        with patch.object(controls, "read_samples", return_value=({}, {})):
            self.assertEqual(ctrl.run()["view"]["mode"], "bypassPermissions")
        ctrl.screen.assert_called_once_with()
        ctrl.keys.assert_not_called()

    def test_read_reconciles_stale_busy_hook_with_native_idle_controls(self):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op": "read", "sid": "known"}
        ctrl.generation, ctrl.clients, ctrl.started, ctrl.instance = "7:123", 2, 10, "7"
        ctrl.tty_proof = ("/dev/pts/3", 34819, lambda: True)
        ctrl.foreground_input = True
        ctrl.context = Mock(return_value=(None, {}, None))
        ctrl.keys = Mock()
        prompt = ["──────", "❯", "──────"]
        for footer, kind, ts, phase, remaining in (
            (["? for shortcuts"], "post_tool", 90, "idle", None),
            (["? for shortcuts"], "post_tool", 99, "idle", "post_tool"),
            (["? for shortcuts"], "approval", 90, "approval", "approval"),
            (["? for shortcuts", "Esc to interrupt"], "post_tool", 90, "busy", "post_tool"),
            ([], "post_tool", 90, "idle", "post_tool"),
            ([], "stop", 90, "idle", "stop"),
        ):
            with self.subTest(footer=footer, kind=kind, ts=ts):
                rows = prompt + footer
                ctrl.screen = Mock(return_value=(rows, controls.analyze_screen(rows, 2, 1)))
                hook = {"kind":kind, "ts":ts, "mode":"manual"}
                with patch.object(controls, "read_samples", return_value=({}, hook)), patch.object(controls.time, "time", return_value=100):
                    reply = ctrl.run()
                self.assertEqual(reply["view"]["phase"], phase)
                self.assertEqual(reply["hook"].get("kind"), remaining)
                self.assertEqual(reply["hook"]["mode"], "manual")
                self.assertFalse(reply["exclusive"])
        ctrl.keys.assert_not_called()

    def test_send_now_requires_current_version_default_binding_and_raw_tty(self):
        req = {"sid":"known", "config":"/fixture/.claude"}
        tty = SimpleNamespace(IXON=1, ICANON=2, error=OSError, tcgetattr=Mock(return_value=[0, 0, 0, 0]))
        verified = ("/dev/pts/3", 34819, Mock(return_value=True))
        device = SimpleNamespace(st_mode=controls.stat.S_IFCHR, st_rdev=34819)
        with tempfile.TemporaryDirectory() as temp:
            config = Path(temp)
            with patch.object(controls, "deployment_status", return_value={"state":"ready","claude_version":"2.1.275"}), \
                    patch.object(controls, "launch_paths", return_value=(Path("/fixture"), config, config)), \
                    patch.object(controls, "arguments"), patch.dict("sys.modules", {"termios":tty}), \
                    patch.object(controls.os, "O_NOCTTY", 0, create=True), \
                    patch.object(controls.os, "O_NONBLOCK", 0, create=True), \
                    patch.object(controls.os, "O_NOFOLLOW", 0x20000, create=True), \
                    patch.object(controls.os, "open", return_value=10) as open_tty, \
                    patch.object(controls.os, "fstat", return_value=device), patch.object(controls.os, "close") as close_tty:
                self.assertTrue(controls.default_send_now(req, "7", "2.1.275", *verified))
                open_tty.assert_called_once_with("/dev/pts/3", controls.os.O_RDONLY | controls.os.O_NOCTTY
                                                 | controls.os.O_NONBLOCK | controls.os.O_NOFOLLOW)
                close_tty.assert_called_once_with(10)
                for version in ("2.1.274", None, "2.1.276"):
                    self.assertFalse(controls.default_send_now(req, "7", version, *verified))
                for path in ("/dev/pts/ptmx", "/dev/pts/3/../4", "/proc/7/fd/0"):
                    self.assertFalse(controls.default_send_now(req, "7", "2.1.275", path, *verified[1:]))
                open_tty.assert_called_once()

                verified[2].return_value = False
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                verified[2].return_value = True
                device.st_mode = controls.stat.S_IFREG
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                device.st_mode = controls.stat.S_IFCHR
                device.st_rdev = 34820
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                device.st_rdev = 34819
                open_tty.side_effect = PermissionError()
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                open_tty.side_effect = None
                tty.tcgetattr.return_value = [1, 0, 0, 0]
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                tty.tcgetattr.return_value = [0, 0, 0, 2]
                self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))
                tty.tcgetattr.return_value = [0, 0, 0, 0]
                for bindings in (
                    '{"bindings":[{"context":"Chat","bindings":{"ctrl+e":"chat:sendNow"}}]}',
                    '{"bindings":[{"context":"Global","bindings":{"ctrl+x ctrl+s":null}}]}',
                ):
                    (config/"keybindings.json").write_text(bindings)
                    self.assertFalse(controls.default_send_now(req, "7", "2.1.275", *verified))

    def test_only_actual_offerings_have_indices(self):
        rows = ["──────", "  Select model", "  ❯ 1. Tenant Model ✔  Custom deployment",
                "    2. Long context      1M window", "  " + controls.MENU_END]
        menu = controls.menu_data(rows, "model")
        self.assertEqual(menu["choices"], ["Tenant Model", "Long context"])
        self.assertEqual(menu["checked"], 0)
        self.assertIsNone(controls.menu_data(["  Effort", "  This model does not support effort", "  Esc to cancel"], "effort"))

    def test_changed_or_invalid_choice_never_commits(self):
        ctrl = object.__new__(controls.Control)
        ctrl.clients = 1
        ctrl.screen = Mock(return_value=([], {"phase": "menu"}))
        ctrl.keys = Mock()
        ctrl.read_menu = Mock(return_value={"choices": ["Tenant Model"], "revision": "current", "selected": 0})
        with patch.object(controls, "read_samples", return_value=({}, {})):
            for revision, index in [("old", 0), ("current", 1), ("current", -1)]:
                ctrl.req = {"op": "apply", "field": "model", "revision": revision, "index": index}
                with self.assertRaises(controls.NativeOnly):
                    ctrl.run()
                ctrl.keys.assert_not_called()


class SendNowTest(unittest.TestCase):
    sid = "01234567-89ab-4cde-8fab-0123456789ab"
    upper = ["普通历史", "", "✻ 正在处理…", "──────"]
    footer = ["──────", "Esc to interrupt"]

    def test_sudo_monitor_must_connect_the_pane_to_the_foreground_docker_pty(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def proc(pid, name, parent, group, session, tty, foreground):
                directory = root / pid
                directory.mkdir(exist_ok=True)
                fields = ["S", parent, group, session, tty, foreground] + ["0"] * 13 + ["123"]
                (directory / "stat").write_text(f"{pid} ({name}) " + " ".join(map(str, fields)))
                (directory / "status").write_text("Uid:\t1000\t0\t0\t0\n")
            proc("10", "sudo", 1, 10, 10, 34818, 10)
            proc("11", "sudo", 10, 11, 11, 34820, 12)
            proc("12", "docker", 11, 12, 11, 34820, 12)
            device = SimpleNamespace(st_mode=controls.stat.S_IFCHR, st_rdev=34820)
            with patch.object(controls, "Path", side_effect=lambda _, *parts: root.joinpath(*parts)), \
                    patch.object(controls.os, "minor", return_value=4, create=True), \
                    patch.object(controls.os, "lstat", return_value=device) as lstat, \
                    patch.object(controls.subprocess, "check_output", return_value="-ixon -icanon;") as stty:
                def allowed():
                    return controls.nested_sudo_tty_raw("12", "10", 34818, 34820)
                self.assertTrue(allowed())
                lstat.assert_called_with("/dev/pts/4")
                self.assertEqual(stty.call_args.args[0], ["sudo", "-n", "--", "/usr/bin/stty", "-F", "/dev/pts/4", "-a"])
                stty.return_value = "ixon -icanon;"
                self.assertFalse(allowed())
                stty.reset_mock()
                proc("11", "sudo", 99, 11, 11, 34820, 12)
                self.assertFalse(allowed())
                proc("11", "sudo", 10, 11, 11, 34820, 13)
                self.assertFalse(allowed())
                stty.assert_not_called()

    def fixture(self, text, echo, *, changed=None, approval=False):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op":"send-now", "sid":self.sid, "text":text, "generation":"7:123"}
        ctrl.pane, ctrl.generation = "%1", "7:123"
        ctrl.paste_flag = "1"
        before = self.upper + ["❯"] + self.footer
        after = self.upper + echo + self.footer
        last = echo[-1]
        width = sum(2 if controls.unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in last)
        snapshots = iter([(before, {"nativeInput":"busy"}, (2,len(self.upper))),
                          (before, {"nativeInput":"busy"}, (2,len(self.upper))),
                          (after, {"phase":changed or "busy"}, (width,len(self.upper)+len(echo)-1))])

        def screen(writing):
            self.assertTrue(writing)
            rows, phase, ctrl.cursor = next(snapshots)
            return rows, phase

        ctrl.screen = Mock(side_effect=screen)
        ctrl.send_now_allowed = Mock(return_value=True)
        ctrl.guarded_command = Mock()
        ctrl.keys = Mock()
        controls_clock = patch.object(controls.time, "sleep")
        patches = [
            controls_clock, patch.object(controls, "tmux"),
            patch.object(controls, "read_samples", side_effect=[
                ({"version":"2.1.400"}, {}), ({}, {}), ({}, {"kind":"approval"} if approval else {})]),
            patch.object(controls.subprocess, "run"),
            patch.object(controls.subprocess, "check_output", return_value=text.encode("utf-8")),
        ]
        for mock in patches:
            mock.start()
            self.addCleanup(mock.stop)
        return ctrl

    def test_busy_success_writes_one_named_buffer_then_one_chord(self):
        for text, echo in (
            ("补充正文", ["❯ 补充正文"]),
            ("跨行中文and English\n\n尾行", ["❯ 跨行中文", "  and English", "", "  尾行"]),
            ("首行\n末尾", ["❯ [Pasted text #7 +1 line]"]),
            ("多行\n正文\n末尾", ["❯ [Pasted text #7 +2 lines]"]),
            ("超长正文"*5000, ["❯ [Pasted text #8]"]),
        ):
            with self.subTest(text=text):
                ctrl = self.fixture(text, echo)
                self.assertEqual(ctrl.run(), {"submission":"written"})
                self.assertEqual(controls.subprocess.run.call_args.kwargs["input"], text.encode("utf-8"))
                ctrl.guarded_command.assert_called_once()
                self.assertIn("paste-buffer -p -d -b ttmux-send-now-", ctrl.guarded_command.call_args.args[0])
                ctrl.keys.assert_called_once_with("C-x", "C-s")
                ctrl.send_now_allowed.assert_called_with("2.1.400")

    def test_tmux_missing_paste_flag_matches_empty_guard_and_frames_once(self):
        text = "插话 test\n第二行"
        ctrl = self.fixture(text, ["❯ 插话 test", "  第二行"])
        ctrl.paste_flag = ""
        ctrl.screen_binding = ("2:$1:3", "9", "/dev/pts/3")
        del ctrl.guarded_command, ctrl.keys
        payload = b"\x1b[200~" + text.replace("\n", "\r").encode() + b"\x1b[201~"
        controls.subprocess.check_output.return_value = payload
        controls.tmux.return_value = ""
        self.assertEqual(ctrl.run(), {"submission":"written"})
        self.assertEqual(controls.subprocess.run.call_args.kwargs["input"], payload)
        paste, keys = [c.args for c in controls.tmux.call_args_list if c.args[0] == "if-shell"]
        self.assertIn(",1:0:0:0:0:0:2:4::2:$1:3:9:/dev/pts/3}", paste[4])
        self.assertIn("paste-buffer -r -d -b ttmux-send-now-", paste[5])
        self.assertIn("::2:$1:3:9:/dev/pts/3}", keys[4])
        self.assertEqual(keys[5], "send-keys -t %1 C-x C-s")

    def test_explicitly_disabled_paste_is_not_an_unknown_flag(self):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op":"send-now", "identity":"2:$1:3", "text":"补充"}
        ctrl.target, ctrl.pane = "=known:", "%1"
        with patch.object(controls, "tmux", return_value="2:$1:3|%1|9|0|0|1|1|2|1|/dev/pts/3|0") as tmux:
            with self.assertRaisesRegex(controls.NativeOnly, "括号粘贴"):
                ctrl.send_now()
            self.assertIn("|#{bracket_paste_flag}", tmux.call_args.args[-1])
            tmux.assert_called_once()

    def test_guard_failure_before_and_after_paste_never_retries(self):
        for results in (["changed", ""], ["", "changed", ""]):
            with self.subTest(results=results):
                ctrl = self.fixture("补充", ["❯ 补充"])
                ctrl.screen_binding = ("2:$1:3", "9", "/dev/pts/3")
                del ctrl.guarded_command, ctrl.keys
                controls.tmux.side_effect = results
                if results[0] == "changed":
                    with self.assertRaises(controls.Unsent):
                        ctrl.run()
                else:
                    self.assertEqual(ctrl.run(), {"submission":"uncertain", "stage":"submit"})
                self.assertEqual(controls.tmux.call_count, len(results))
                self.assertIn(":1:2:$1:3:9:/dev/pts/3}", controls.tmux.call_args_list[0].args[4])

    def test_queued_messages_and_notifications_do_not_block_native_steer(self):
        for hint in ("Queued · ctrl+x ctrl+s to send now", "Press up to edit", "2 background agents"):
            with self.subTest(hint=hint):
                self.upper = [hint, "──────"]
                self.footer = ["──────", "Esc to interrupt", hint]
                ctrl = self.fixture("补充", ["❯ 补充"])
                ctrl.run()
                ctrl.guarded_command.assert_called_once()
                ctrl.keys.assert_called_once_with("C-x", "C-s")

    def test_cli_steer_hint_without_spinner_or_interrupt_still_allows_input(self):
        rows = ["──────", "❯", "──────", "Queued · ctrl+x ctrl+s to send now"]
        view = controls.analyze_screen(rows, 2, 1)
        self.assertEqual(view.get("nativeInput"), "busy")
        self.assertTrue(view.get("queuedOnScreen"))
        self.assertNotIn("nativeInput", controls.analyze_screen(rows + ["Esc to deny"], 2, 1))
        self.assertNotIn("nativeInput", controls.analyze_screen(rows + ["Esc to close"], 2, 1))

    def test_busy_footer_disappears_when_own_paste_becomes_a_draft(self):
        for hint, queue, keys in (
                ("Esc to interrupt", False, ("C-x", "C-s")),
                ("ctrl+enter to send now", False, ("C-Enter",)),
                ("Esc to interrupt", True, ("C-x", "Enter"))):
            with self.subTest(hint=hint, queue=queue):
                text = "请用新的方式重新计算这组数据好吗"
                ctrl = self.fixture(text, ["❯\xa0" + text])
                ctrl.req["queueOnly"] = queue
                border = "─" * 142
                footer = [border, "  opus-5-5 · ctx 65% · 5h 9%", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"]
                before = [border, "❯", *footer, hint]
                after = [border, "❯\xa0" + text, *footer]
                self.assertEqual(controls.analyze_screen(after, 34, 1)["phase"], "draft")
                # 带输入的底栏必须仍然禁止新粘贴，只有原来的发送操作可以完成。
                self.assertNotIn("nativeInput", controls.analyze_screen(after, 34, 1))

                def screen(writing):
                    pasted = ctrl.guarded_command.called
                    rows = after if pasted else before
                    ctrl.cursor = (34 if pasted else 2, 1)
                    return rows, controls.analyze_screen(rows, *ctrl.cursor)

                ctrl.screen.side_effect = screen
                self.assertEqual(ctrl.run(), {"submission":"written"})
                ctrl.guarded_command.assert_called_once()
                ctrl.keys.assert_called_once_with(*keys)

    def test_wrapped_steer_while_waiting_for_background_agents(self):
        self.upper = ["✻ Waiting for 2 background agents to finish", "", "─" * 24]
        self.footer = ["─" * 24, "⏵⏵ bypass permissions on"]
        echo = ["❯ 请把前10项的统计口径", "  改为按月"]
        text = "".join(row[2:] for row in echo)
        ctrl = self.fixture(text, echo)
        snapshot = ctrl.screen.side_effect

        def screen(writing):
            rows, _ = snapshot(writing)
            if rows[len(self.upper)] == "❯":
                rows = [*rows, "Esc to interrupt"]
            return rows, controls.analyze_screen(rows, *ctrl.cursor)

        ctrl.screen.side_effect = screen
        self.assertEqual(ctrl.run(), {"submission":"written"})
        ctrl.guarded_command.assert_called_once()
        ctrl.keys.assert_called_once_with("C-x", "C-s")
        rows = self.upper + echo + self.footer
        view = controls.analyze_screen(rows, *ctrl.cursor)
        self.assertEqual(view["backgroundTasks"], "2 个后台子 Agent 运行中")
        self.assertNotIn("nativeInput", view)
        self.assertEqual(controls.analyze_screen(rows + ["Esc to deny"], *ctrl.cursor)["phase"], "approval")
        self.assertEqual(controls.analyze_screen(rows + ["Esc to close"], *ctrl.cursor)["phase"], "menu")
        self.assertEqual(controls.analyze_screen(["● Waiting for 2 background agents to finish"] + rows[1:], *ctrl.cursor)["phase"], "draft")

    def test_redraw_after_paste_only_resamples_never_repastes(self):
        ctrl = self.fixture("补充", ["❯ 补充"])
        snapshot = ctrl.screen.side_effect

        def screen(writing):
            if ctrl.screen.call_count == 3:
                raise controls.ScreenChanged("重绘")
            return snapshot(writing)

        ctrl.screen.side_effect = screen
        self.assertEqual(ctrl.run(), {"submission":"written"})
        ctrl.guarded_command.assert_called_once()
        ctrl.keys.assert_called_once_with("C-x", "C-s")

    def test_wrapped_attachment_steer(self):
        body = "示例2024年信息披露报告"
        attachment = '"/workspace/claude/example_pdf_analysis/.tmp/示例在线财产保险股份有限公司2024年年度信息披露报告.pdf"'
        text = body + " " + attachment
        self.upper = ["─" * 110]
        self.footer = ["─" * 110, "Esc to interrupt"]
        self.assertGreater(controls.display_width(text), 110)
        self.assertLess(controls.display_width(attachment), 108)
        for first, second in [(body, attachment), (body+" ", attachment),
                              (text[:-10], text[-10:])]:
            with self.subTest(first=first):
                ctrl = self.fixture(text, ["❯ "+first, "  "+second])
                self.assertEqual(ctrl.run(), {"submission":"written"})
                ctrl.guarded_command.assert_called_once()
                ctrl.keys.assert_called_once_with("C-x", "C-s")
        for other in (attachment[:-1], attachment.replace("2024","2025"), attachment + "x"):
            rows = self.upper + ["❯ "+body, "  "+other] + self.footer
            self.assertFalse(controls.native_draft_matches(rows, (2+controls.display_width(other), 2), text))
        rows = self.upper + ["❯ "+body, "  "+attachment] + self.footer
        self.assertFalse(controls.native_draft_matches(rows, (2, 2), text))

    def test_wrapped_steer_does_not_submit_edited_or_incomplete_echo(self):
        for echo in (["❯ 测试", "  已编辑"], ["❯ 测试"], ["❯ 测试", "  续行"]):
            with self.subTest(echo=echo):
                ctrl = self.fixture("测试续行", echo)
                snapshot = ctrl.screen.side_effect

                def screen(writing):
                    if ctrl.screen.call_count < 3:
                        return snapshot(writing)
                    rows = self.upper + echo + self.footer
                    ctrl.cursor = (2, len(self.upper) + len(echo) - 1)
                    return rows, controls.analyze_screen(rows, *ctrl.cursor)

                ctrl.screen.side_effect = screen
                self.assertEqual(ctrl.run(), {"submission":"uncertain", "stage":"echo"})
                ctrl.guarded_command.assert_called_once()
                ctrl.keys.assert_not_called()

    def test_queue_submit_before_the_last_draft(self):
        ctrl = self.fixture("第一条", ["❯ 第一条"])
        ctrl.req["queueOnly"] = True
        self.assertEqual(ctrl.run(), {"submission":"written"})
        ctrl.keys.assert_called_once_with("C-x", "Enter")

    def test_approval_before_paste_does_not_touch_input(self):
        ctrl = self.fixture("补充", ["❯ 补充"])
        controls.read_samples.side_effect = [({"version":"2.1.400"}, {"kind":"approval"})]
        with self.assertRaises(controls.NativeOnly):
            ctrl.run()
        ctrl.guarded_command.assert_not_called()
        ctrl.keys.assert_not_called()

    def test_approval_and_menu_never_send_chord(self):
        for opts in ({"changed":"approval"}, {"changed":"menu"}, {"approval":True}):
            with self.subTest(opts=opts):
                ctrl = self.fixture("原文", ["❯ 原文"], **opts)
                self.assertEqual(ctrl.run(), {"submission":"uncertain", "stage":"recheck" if opts.get("approval") else "interaction"})
                ctrl.guarded_command.assert_called_once()
                ctrl.keys.assert_not_called()

    def test_disconnect_or_second_client_after_paste_is_uncertain(self):
        for error in (OSError("断线"), controls.NativeOnly("第二个客户端已接入")):
            with self.subTest(error=error):
                ctrl = self.fixture("原文", ["❯ 原文"])
                original = ctrl.screen.side_effect
                ctrl.screen.side_effect = lambda writing: original(writing) if ctrl.screen.call_count < 3 else Mock(side_effect=error)()
                self.assertEqual(ctrl.run(), {"submission":"uncertain", "stage":"screen"})
                ctrl.keys.assert_not_called()

    def test_echo_rejects_mismatch_and_handles_trimmed_empty_rows(self):
        def verify(text, echo):
            return controls.native_draft_matches(self.upper + echo + self.footer, (len(echo[-1]), 3+len(echo)), text)
        self.assertTrue(verify("first  \n\nlast", ["❯ first", "", "  last"]))
        self.assertFalse(verify("first\nlast", ["❯ first", "", "  last"]))
        self.assertFalse(verify("first\nlast", ["❯ [Pasted text #7 +2 lines]"]))
        self.assertFalse(verify("first\nlast", ["❯ [Pasted text #7 +1 lines] more"]))

    def test_send_now_rejects_command_and_native_marker_before_reading_screen(self):
        for text in ("", "/effort", "!echo test", "[Pasted text #1]", "正文\x13"):
            with self.subTest(text=text), self.assertRaises(controls.NativeOnly):
                controls.send_now_text(text)

    def test_busy_input_accepts_dim_prompt_suggestion(self):
        plain = ["──────", "❯\xa01）按ULAE1占比", "──────", "esc to interrupt"]
        styled_dim = ["──────", "\x1b[39m❯\xa0\x1b[2m1）按ULAE1占比\x1b[0m", "──────", "esc to interrupt"]
        styled_real = ["──────", "\x1b[39m❯\xa01）按ULAE1占比\x1b[0m", "──────", "esc to interrupt"]
        self.assertEqual(controls.analyze_screen(plain, 2, 1, styled_dim).get("nativeInput"), "busy")
        self.assertIsNone(controls.analyze_screen(plain, 2, 1, styled_real).get("nativeInput"))
        self.assertIsNone(controls.analyze_screen(plain, 2, 1).get("nativeInput"))

    def test_send_now_allowed_falls_back_to_ready_deployment_version_when_banner_scrolled_off(self):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"sid": self.sid, "config": "/fixture/.claude"}
        ctrl.clients, ctrl.foreground_input, ctrl.instance = 1, True, "7"
        ctrl.tty_proof = ("/dev/pts/3", 34819, lambda: True)
        with patch.object(controls, "deployment_status", return_value={"state": "ready", "claude_version": "2.1.332"}), \
                patch.object(controls, "default_send_now", side_effect=lambda req, pid, ver, *_: ver == "2.1.332") as check:
            self.assertTrue(ctrl.send_now_allowed(None))
            self.assertEqual(check.call_args.args[2], "2.1.332")
            # 版本冲突（""）必须保持拒绝，不得回落到部署清单版本。
            self.assertFalse(ctrl.send_now_allowed(""))
            self.assertEqual(check.call_args.args[2], "")
            self.assertFalse(ctrl.send_now_allowed("2.1.300"))
            self.assertEqual(check.call_args.args[2], "2.1.300")

    def test_detect_send_now_keys_adapts_to_live_footer_hint_with_fallback(self):
        base = self.upper + ["❯ 补充", "──────"]
        for footer_line, expected in (
            ("Esc to interrupt", ("C-x", "C-s")),
            ("Esc to interrupt · ctrl+x ctrl+s to send now", ("C-x", "C-s")),
            ("Esc to interrupt · ctrl+enter to send now", ("C-Enter",)),
            ("Esc to interrupt · ctrl+⏎ to steer", ("C-Enter",)),
            ("Esc to interrupt · alt+enter to steer", ("M-Enter",)),
            ("Esc to interrupt · meta+enter to send now", ("M-Enter",)),
            ("Esc to interrupt · ctrl+s to send now", ("C-s",)),
        ):
            with self.subTest(footer_line=footer_line):
                rows = base + [footer_line]
                self.assertEqual(controls.detect_send_now_keys(rows, len(base) - 1), expected)

    def test_send_now_uses_detected_footer_chord_when_draft_hint_appears(self):
        ctrl = self.fixture("补充正文", ["❯ 补充正文"])
        before = self.upper + ["❯"] + self.footer
        after_hint = self.upper + ["❯ 补充正文", "──────", "Esc to interrupt · ctrl+enter to send now"]
        snapshots = iter([
            (before, {"nativeInput": "busy"}, (2, 4)),
            (before, {"nativeInput": "busy"}, (2, 4)),
            (after_hint, {"phase": "busy"}, (10, 4)),
        ])
        ctrl.screen = Mock(side_effect=lambda writing: (lambda r, p, c: (setattr(ctrl, "cursor", c) or (r, p)))(*next(snapshots)))
        self.assertEqual(ctrl.run(), {"submission": "written"})
        ctrl.keys.assert_called_once_with("C-Enter")
        # 原生队列提示不影响核对当前草稿
        queued_after = self.upper + ["❯ 补充正文", "──────", "Queued · ctrl+enter to send now"]
        self.assertTrue(controls.native_draft_matches(queued_after, (10, 4), "补充正文"))

    def test_ensure_extended_keys_is_idempotent_and_cached_on_worker(self):
        calls = []

        def fake_tmux(*args):
            calls.append(args)
            if args == ("show-option", "-sv", "terminal-features"):
                return "xterm*:RGB"
            if args == ("show-option", "-sv", "extended-keys"):
                return "on"
            return ""

        with patch.object(controls, "tmux", side_effect=fake_tmux):
            self.assertTrue(controls.ensure_extended_keys())
        self.assertIn(("set-option", "-s", "extended-keys", "on"), calls)
        self.assertIn(("set-option", "-as", "terminal-features", "xterm*:extkeys"), calls)

        # 若已存在 xterm*:extkeys，不得重复追加
        calls.clear()
        with patch.object(controls, "tmux", side_effect=lambda *a: (calls.append(a), "xterm*:extkeys" if a[-1] == "terminal-features" else "on")[1]):
            self.assertTrue(controls.ensure_extended_keys())
        self.assertNotIn(("set-option", "-as", "terminal-features", "xterm*:extkeys"), calls)

    def test_v1_serversync_session_docker_launch_and_client_proof(self):
        v1_args = [
            "docker", "exec", "-it", "--user", "1000:1000", "--workdir", "/workspace",
            "abcdef123456",
            "env", "SERVERSYNC_TMUX=/tmp/tmux-1000/default,10001,3", "SERVERSYNC_PANE=%3",
            "sh", "-c", 'cd -- "$1" && exec claude --resume "$2"',
            "session", "/workspace/claude/project_alpha&notes", self.sid,
        ]
        ref, options, project, cli = controls.docker_launch(v1_args)
        self.assertEqual(ref, "abcdef123456")
        self.assertEqual(project, "/workspace/claude/project_alpha&notes")
        self.assertEqual(cli, ["--resume", self.sid])

        token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        req = {"identity": "10001:$3:1796118957", "session": "ttmux-claude--" + self.sid, "sid": self.sid, "token": token}
        status_text = "Name:\ttmux\nPPid:\t4242\n"
        parent_argv = ["python3", "/usr/local/bin/serversync-session", "attach", "managed", self.sid, token]
        with patch.object(controls, "tmux", return_value="10001:$3:1796118957|ttmux-claude--" + self.sid + "|5001|%3"), \
                patch.object(controls.Path, "read_text", return_value=status_text), \
                patch.object(controls, "arguments", return_value=parent_argv):
            self.assertEqual(controls.client_proof(req, "=ttmux-claude--" + self.sid + ":"), ("%3", 1))


class CatalogIdentityTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.home, self.workspace = root / "home", root / "workspace"
        self.config = self.home / ".claude"
        self.config.mkdir(parents=True)
        (self.workspace / "one two").mkdir(parents=True)
        self.auth = self.config / ".credentials.json"
        self.auth.write_text("fixture")
        machine = root / "machine-id"
        machine.write_text("a" * 32)
        self.deployment = dict(schema_version=1, state="ready", auth_ready=True, claude_version="2.1.332",
                               container_id="f"*64, container_name="product", binding_sha256="a"*64,
                               active_image_id="sha256:"+"b"*64)
        self.req = dict(sid="first-session", config=str(self.config))
        self.base = ["docker","exec","-it","--user","1000:1000","--workdir","/workspace",
                     "--env","TZ=UTC","--env","TMPDIR=/workspace/claude/.tmp"]
        self.args = self.base + ["product","claude","--resume",self.req["sid"]]
        self.addCleanup(patch.stopall)
        patch.object(controls,"MOUNTS",{"/home/node":self.home,"/workspace":self.workspace}).start()
        patch.object(controls,"MACHINE_ID",machine).start()
        patch.object(controls.os,"getuid",return_value=1000,create=True).start()
        patch.object(controls,"deployment_status",return_value=self.deployment).start()
        patch.object(controls,"arguments",side_effect=lambda _:self.args).start()

    def scope(self, version="2.1.332", pid="10"):
        result = controls.deployment_catalog(self.req,pid,version)
        return result and result[0]

    def test_product_shell_and_default_project(self):
        self.assertRegex(self.scope(), "^[a-f0-9]{64}$")
        default = self.scope()
        for ref in ("product","f"*12,"f"*64):
            for flag in ("--resume","--session-id"):
                self.args = self.base + [ref,"bash","-lc",f"cd '/workspace/one two' && exec claude {flag} first-session"]
                self.assertEqual(controls.claude_process("22","first-session"),"22")
                self.assertNotEqual(self.scope(),default)
                self.assertRegex(self.scope(), "^[a-f0-9]{64}$")
            self.args = self.base + [ref,"bash","-lc","exec claude --resume first-session"]
            self.assertEqual(self.scope(),default)
        self.args = ["docker","exec","product","claude","--session-id","first-session","--name=example"]
        self.assertEqual(self.scope(),default)

    def test_session_pid_and_routine_config_do_not_partition_catalog(self):
        first = self.scope()
        self.req["sid"] = self.args[-1] = "other-session"
        for path in (self.home/".claude.json", self.config/".claude.json"):
            path.write_text('{"numStartups": 8}')
        self.assertEqual(self.scope(pid="87"),first)
        self.assertEqual(self.scope(None),first)

    def test_identity_policy_and_cli_changes_invalidate(self):
        first = self.scope()
        self.auth.write_text("replacement material")
        second = self.scope()
        self.assertNotEqual(second,first)
        folder = self.workspace / ".claude"
        folder.mkdir()
        (folder/"settings.local.json").write_text('{"permissions":{}}')
        third = self.scope()
        self.assertNotEqual(third,second)
        self.deployment["claude_version"] = "2.1.333"
        self.assertIsNone(self.scope())
        self.assertNotEqual(self.scope("2.1.333"),third)
        self.auth.unlink()
        self.assertIsNone(self.scope(None))

    def test_cannot_scope_ambiguous_launch_or_policy(self):
        for args in (["other","claude","--resume","first-session"], ["f"*8,"claude","--resume","first-session"],
                     ["product","bash","-lc","exec claude --resume first-session; sleep 5"],
                     ["product","bash","-lc","cd /tmp && exec claude --resume first-session"],
                     ["product","claude","--resume","first-session","--settings","/tmp/override"],
                     ["-e","ANTHROPIC_MODEL=other","product","claude","--resume","first-session"]):
            with self.subTest(args=args):
                self.args = self.base + args
                self.assertIsNone(self.scope())
        self.deployment["state"] = "changing"
        self.assertIsNone(self.scope())

    def test_ordinary_deployment_binds_versionless_catalog_to_runtime(self):
        self.args += ["--name", "project title", "--permission-mode=plan", "--effort", "high"]
        first_line = self.deployment["container_id"] + " /product true false false "
        image = self.deployment["active_image_id"]
        started = "2026-12-01T00:00:00Z"
        mounts = '\n/home/node '+json.dumps(str(self.home))+'\n/workspace '+json.dumps(str(self.workspace))
        with patch.object(controls,"deployment_status",side_effect=FileNotFoundError), \
             patch.object(controls.subprocess,"run",return_value=Mock(returncode=0)) as inspect:
            result = inspect.return_value
            result.stdout = first_line + image + " " + started + '\n"1000:1000"\n"/workspace"' + mounts
            initial = self.scope(None)
            self.assertRegex(initial, "^[a-f0-9]{64}$")
            inspected = controls.container_launch(self.req,"10",catalog=True)
            inspections = inspect.call_count
            reused = controls.deployment_catalog(self.req,"10",None,launch_info=inspected)
            self.assertEqual(reused[0], initial)
            self.assertEqual(inspect.call_count, inspections)
            _, _, launch_info = controls.deployment_catalog(self.req,"10",None)
            inspections = inspect.call_count
            self.assertEqual(controls.configured_effort(self.req,"10","claude-opus-4-6",launch_info)["level"], "high")
            self.assertEqual(inspect.call_count, inspections)
            self.assertNotEqual(self.scope("2.1.332"), initial)
            pos = self.args.index("--workdir")
            workdir = self.args[pos:pos+2]
            del self.args[pos:pos+2]
            self.assertEqual(self.scope(None), initial)
            (self.workspace/"other").mkdir()
            result.stdout = result.stdout.replace('"/workspace"', '"/workspace/other"')
            self.assertNotEqual(self.scope(None), initial)
            self.args[pos:pos] = workdir
            self.assertEqual(self.scope(None), initial)
            self.assertIsNone(self.scope(""))
            self.args[self.args.index("project title")] = "another title"
            self.assertEqual(self.scope(None), initial)
            self.args[-1] = "low"
            self.assertNotEqual(self.scope(None), initial)
            self.args[-1] = "high"
            result.stdout = result.stdout.replace(started,"2026-12-01T00:01:00Z")
            self.assertNotEqual(self.scope(None), initial)
            result.stdout = result.stdout.replace("/product ","/other ")
            self.assertIsNone(self.scope(None))

    def test_docker_sessions_accept_equals_form_without_matching_partial_id(self):
        self.args[-2:] = ["--session-id=first-session","--name","title"]
        self.assertEqual(controls.claude_process("22","first-session"),"22")
        self.assertRegex(self.scope(), "^[a-f0-9]{64}$")
        with self.assertRaises(controls.NativeOnly):
            controls.claude_process("22","first")

    def test_foreign_login_cannot_borrow_default_user_attestation(self):
        foreign = self.workspace / "other"
        (foreign/".claude").mkdir(parents=True)
        (foreign/".claude"/".credentials.json").write_text("different fixture")
        self.req["config"] = str(foreign/".claude")
        self.args = self.base + ["-e","HOME=/workspace/other","product","claude","--resume","first-session"]
        self.assertIsNone(self.scope())
        self.assertIsNone(controls.deployment_catalog(self.req,"10",None,True))
        (foreign/".claude"/".credentials.json").unlink()
        self.assertIsNone(self.scope())
        self.assertRegex(controls.deployment_catalog(self.req,"10",None,True)[0], "^[a-f0-9]{64}$")

    def test_effort_configuration_from_verified_container_and_current_model(self):
        model = "claude-opus-4-6"
        effort = lambda:controls.configured_effort(self.req, "42", model)
        folder = self.workspace / ".claude"
        folder.mkdir()
        user = self.config / "settings.json"
        project = folder / "settings.json"
        local = folder / "settings.local.json"
        info = (self.deployment["container_id"]+" /product true false false\n"
                +'/home/node '+json.dumps(str(self.home))+'\n/workspace '+json.dumps(str(self.workspace)))
        with patch.object(controls.subprocess,"run",return_value=Mock(returncode=0,stdout=info)):
            self.assertEqual(effort(), {"level":"auto","source":"default","model":model})
            user.write_text(json.dumps({"effortLevel":"xhigh"}))
            self.assertEqual(effort(), {"level":"xhigh","source":"user","model":model})
            project.write_text(json.dumps({"effortLevel":"high","modelSettings":{model:{"effortLevel":"low"}}}))
            self.assertEqual(effort()["level"], "low")
            local.write_text(json.dumps({"effortLevel":"medium","modelSettings":{"claude-sonnet-4-6":{"effortLevel":"max"}}}))
            self.assertEqual(effort()["level"], "medium")
            self.args += ['--settings={"effortLevel":"high"}']
            self.assertEqual(effort()["source"], "settings")
            managed = self.config / "remote-settings.json"
            managed.write_text(json.dumps({"effortLevel":"low"}))
            self.assertEqual((effort()["source"], effort()["level"]), ("managed","low"))
            self.args += ["--effort", "max"]
            self.assertEqual(effort()["level"], "max")
            self.assertEqual(effort()["source"], "argument")
            self.args[3:3] = ["-e", "CLAUDE_CODE_EFFORT_LEVEL=low"]
            self.assertEqual(effort()["level"], "low")
            self.assertEqual(effort()["source"], "environment")
            self.args[self.args.index(self.req["sid"])] = "other"
            self.assertIsNone(effort())

    def test_btw_verifies_the_actual_exec_container_and_home_binding(self):
        info = (self.deployment["container_id"]+" /product true false false\n"
                +'/home/node '+json.dumps(str(self.home))+'\n/workspace '+json.dumps(str(self.workspace)))
        with patch.object(controls.subprocess,"run") as inspect:
            inspect.return_value=Mock(returncode=0,stdout=info)
            controls.btw_container(self.req,"42")
            self.assertNotIn("Config.Env",str(inspect.call_args))
            self.assertEqual(inspect.call_args.args[0][-1],"product")
            for invalid in (info.replace("true false false","true true false"),info.replace("/product ","/other "),
                            info.replace("/home/node ","/unknown ")):
                inspect.return_value.stdout=invalid
                with self.assertRaises(ValueError):
                    controls.btw_container(self.req,"42")


class SelectTest(unittest.TestCase):
    scope = "a"*64

    def test_numbered_prompt_border_for_read_and_menu_preflight(self):
        # 受管主机 的 134 列窗格，空输入光标位于第 30 行、第 2 列。
        upper = "─" * 125 + " 会话 3 ─"
        lower = "─" * 134
        rows = [""] * 29 + [upper, "❯\xa0", lower, "  fable-5-2 · $0.00 · 5h 1%",
                            "  ⏵⏵ bypass permissions on (shift+tab to cycle)"]
        cursor = (2, 30)
        ctrl = self.fixture(op="read")
        self.samples.return_value[0]["model"] = "claude-fable-5-2"
        ctrl.cursor = cursor
        ctrl.screen.side_effect = lambda *args: (rows, controls.analyze_screen(rows, *cursor))
        view = ctrl.run()["view"]
        self.assertEqual((view["phase"], view.get("mode"), view["canCycle"]), ("idle", "bypassPermissions", True))
        ctrl.keys.assert_not_called()

        ctrl.read_menu = Mock(return_value=self.menu())
        ctrl.req.update(op="open", field="model")
        self.assertIn("menu", ctrl.run())
        ctrl.keys.assert_called_once_with("M-p")

        ctrl.keys.reset_mock()
        ctrl.req["field"] = "effort"
        draft = rows[:30] + ["❯\xa0/effort", lower, "  ❯ /effort  Set the model's effort level"]
        ctrl.screen.side_effect = [(rows, controls.analyze_screen(rows, *cursor))] * 2 + [
            (draft, controls.analyze_screen(draft, 9, 30))]
        self.assertIn("menu", ctrl.run())
        self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/effort"), call("Enter")])

        for changed, expected in (
            ([upper.replace("会话 3", "随意文本"), "❯", lower], "unknown"),
            ([upper, "❯", upper], "unknown"),
            ([upper, "❯ 草稿", lower], "draft"),
            ([upper, "❯", lower, "Esc to deny"], "approval"),
            ([upper, "❯", lower, "Esc to interrupt"], "busy"),
        ):
            with self.subTest(expected=expected):
                self.assertEqual(controls.analyze_screen(changed, 2, 1)["phase"], expected)
        self.assertNotIn("nativeInput", controls.analyze_screen(
            [upper, "❯", lower, "Esc to interrupt"], 2, 1))

    def test_custom_named_session_border_and_dim_suggestion_across_read_and_write_ops(self):
        # 复现界面弹窗「新建会话」(--name=test) 在 112 列窗格带淡色占位建议的完整读写链路。
        upper = "─" * 105 + " test ─"
        lower = "─" * 112
        plain = [
            " ▐▛███▛█   Claude Code v2.1.332",
            "▝▜██████▀  Fable 5.2 · Claude Max",
            upper,
            '❯\xa0Try "fix typecheck errors"',
            lower,
            "  fable-5-2 · $0.00 · 5h 5%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]
        styled = [
            *plain[:3],
            '\x1b[39m❯\xa0\x1b[2mTry "fix typecheck errors"',
            *plain[4:],
        ]
        styled_light = [
            *plain[:3],
            '\x1b[39m❯\xa0\x1b[2m\x1b[30mTry "fix typecheck errors"\x1b[0m',
            *plain[4:],
        ]
        for s in (styled, styled_light):
            view = controls.analyze_screen(plain, 2, 3, s, expected_title="test")
            self.assertEqual(view["phase"], "idle")
            self.assertEqual(view["mode"], "bypassPermissions")
            self.assertEqual(view["footerModel"], "claude-fable-5-2")
            self.assertEqual(view["model"], "Fable 5.2")
            # 即使没有 footerModel / sample，欢迎屏型号也不能被当前行淡色建议误拦截。
            no_footer = dict(view)
            no_footer.pop("footerModel", None)
            self.assertEqual(controls.current_model(plain, no_footer, {}, "sid-1", prompt_y=3), "Fable 5.2")

        # 标题超长按省略号截断、或会话内 /rename 配合真实底栏时均支持；无底栏且标题不匹配时继续拒认。
        self.assertEqual(
            controls.analyze_screen(["─" * 102 + " 超长名… ─", "❯", lower], 2, 1, expected_title="超长名称项目")["phase"],
            "idle",
        )
        self.assertEqual(
            controls.analyze_screen(["─" * 105 + " fake ─", "❯", lower], 2, 1, expected_title="test")["phase"],
            "unknown",
        )
        self.assertEqual(
            controls.analyze_screen(["─" * 104 + " test ─", "❯", lower, "? for shortcuts"], 2, 1, expected_title="test")["phase"],
            "unknown",
        )
        # /rename 后无 expected_title，但同宽 + 原生底栏证据存在时可识别。
        renamed = ["─" * 101 + " 财务分析 ─", "❯", lower, "  ⏸ plan mode on (shift+tab to cycle)"]
        self.assertEqual(controls.analyze_screen(renamed, 2, 1)["phase"], "idle")

        # 验证 Control.screen(writing=True) 对 open / set-mode 同样走 capture-pane -e -p 并识别 --name=test。
        capture_text = "\n".join(styled)
        docker_args = [
            "docker", "exec", "-it", "--user", "1000:1000", "--workdir", "/workspace",
            "container123", "claude", "--session-id", "sid-1", "--name=test",
        ]
        stat_text = "7 (docker) S 1 7 7 34819 7 " + " ".join(["0"] * 13 + ["123"])
        proc_path = Mock()
        proc_path.read_text.return_value = stat_text
        for op in ("open", "set-mode", "select", "cycle"):
            with self.subTest(op=op):
                ctrl = object.__new__(controls.Control)
                ctrl.req = {"op": op, "sid": "sid-1", "identity": "2:$1:3", "field": "model"}
                ctrl.target, ctrl.pane, ctrl.instance = "=sid-1:", "%7", None
                snap = "2:$1:3|%7|9|0|0|1|1|2|3"
                with patch.object(controls, "claude_process", return_value="7"), \
                     patch.object(controls, "arguments", return_value=docker_args), \
                     patch.object(controls, "Path", return_value=proc_path), \
                     patch.object(controls, "client_proof", return_value=("%7", 1)), \
                     patch.object(controls, "tmux", side_effect=[snap, "0:0:0", capture_text]) as tmux_mock, \
                     patch.object(controls.time, "clock_gettime", return_value=100, create=True), \
                     patch.object(controls.time, "CLOCK_BOOTTIME", 7, create=True), \
                     patch.object(controls.os, "sysconf", return_value=100, create=True):
                    _, view = ctrl.screen(writing=True)
                    self.assertEqual(ctrl.session_name, "test")
                    self.assertEqual(view["phase"], "idle")
                    self.assertEqual(view["mode"], "bypassPermissions")
                    self.assertEqual(tmux_mock.call_args_list[2], call("capture-pane", "-e", "-p", "-t", "%7"))

        # 端到端验证：具名新会话 + 淡色建议状态下，open(model/effort) 与 set-mode 都能成功发送原生键并确认回执。
        ctrl = self.fixture(op="open", field="model")
        ctrl.cursor = (2, 3)
        ctrl.screen.side_effect = lambda *args: (plain, controls.analyze_screen(plain, 2, 3, styled, expected_title="test"))
        ctrl.read_menu = Mock(return_value=self.menu(("Default (recommended)", "Opus 5.5", "Fable 5.2")))
        self.assertEqual(ctrl.run()["menu"]["choices"], ["Default (recommended)", "Opus 5.5", "Fable 5.2"])
        ctrl.keys.assert_called_once_with("M-p")

        ctrl2 = self.fixture(op="set-mode")
        ctrl2.req.update(targetMode="plan", expectedMode="bypassPermissions")
        ctrl2.cursor = (2, 3)
        after_plain = [*plain[:6], "  ⏸ plan mode on (shift+tab to cycle)"]
        after_styled = [*styled[:6], "  ⏸ plan mode on (shift+tab to cycle)"]
        before_pair = (plain, controls.analyze_screen(plain, 2, 3, styled, expected_title="test"))
        after_pair = (after_plain, controls.analyze_screen(after_plain, 2, 3, after_styled, expected_title="test"))
        ctrl2.screen.side_effect = [before_pair, before_pair, after_pair]
        self.assertEqual(ctrl2.run()["mode"], "plan")
        ctrl2.keys.assert_called_once_with("BTab")

    def fixture(self, *, field="model", op="select", version="2.1.332", phase="idle", hook=None):
        ctrl = object.__new__(controls.Control)
        ctrl.req = dict(sid="test", op=op, field=field, scope=self.scope, choices=["One","Two"], label="Two")
        ctrl.clients,ctrl.instance,ctrl.pane,ctrl.cursor = 1,"7","%1",(2,1)
        ctrl.generation = "7:123"
        ctrl.screen = Mock(return_value=([],{"phase":phase}))
        ctrl.keys = Mock()
        self.addCleanup(patch.stopall)
        self.scoped = patch.object(controls,"deployment_catalog",return_value=(self.scope,version,None)).start()
        self.samples = patch.object(controls,"read_samples",return_value=(
            dict(sid="test",version=version,model="verified",sample_ts=controls.time.time()),hook or {})).start()
        patch.object(controls.time,"sleep").start()
        return ctrl

    def menu(self, choices=("One","Two"), selected=0):
        return dict(choices=list(choices),selected=selected,checked=0,revision=str(selected))

    def test_passive_read_keeps_status_effort_without_opening_native_menu(self):
        ctrl = self.fixture(op="read")
        at = controls.time.time()
        ctrl.started = at - 60
        self.samples.return_value = (dict(sid="test", model="verified", effort="xhigh", sample_ts=at), {})
        result = ctrl.run()
        self.assertEqual(result["view"]["generation"], "7:123")
        self.assertEqual(result["view"]["model"], "verified")
        self.assertEqual(result["sample"]["effort"], "xhigh")
        self.assertNotIn("effort", result["view"])

        self.samples.return_value = (dict(sid="test", model="verified", sample_ts=at), {})
        config = dict(level="xhigh",source="user",model="verified")
        with patch.object(controls,"configured_effort",return_value=config) as fallback:
            self.assertEqual(ctrl.run()["view"]["effortConfig"], config)
            fallback.assert_called_once_with(ctrl.req, ctrl.instance, "verified", None)

        ctrl.screen.return_value = ([], {"phase":"idle", "effort":"low"})
        view = ctrl.run()["view"]
        self.assertEqual(view["effort"], "low")
        self.assertGreaterEqual(view["effortSampledAt"], at * 1000)
        ctrl.keys.assert_not_called()

    def test_read_signs_cycle_only_with_verified_version_and_native_mode(self):
        ctrl = self.fixture(op="read", version=None)
        ctrl.screen.return_value = ([], {"phase":"idle", "mode":"bypassPermissions"})
        self.scoped.return_value = (self.scope, "2.1.332", None)
        self.assertTrue(ctrl.run()["view"]["canCycle"])
        self.scoped.return_value = None
        self.assertFalse(ctrl.run()["view"]["canCycle"])
        ctrl.keys.assert_not_called()

    def test_read_open_and_uncertain_scope(self):
        ctrl = self.fixture(op="read")
        self.assertEqual(ctrl.run()["view"]["catalogScope"],self.scope)
        ctrl.req["op"] = "open"
        ctrl.read_menu = Mock(return_value=self.menu())
        result = ctrl.run()
        self.assertEqual((result["scope"],result["model"]),(self.scope,"verified"))
        self.scoped.return_value = None
        self.assertNotIn("scope",ctrl.run())
        ctrl.req["op"] = "read"
        self.assertNotIn("catalogScope",ctrl.run()["view"])

    def test_versionless_unscoped_open_can_apply_real_default(self):
        ctrl = self.fixture(op="open",version=None)
        self.scoped.return_value = None
        idle = ([],{"phase":"idle"})
        draft = (["─────","❯ /model","─────","❯ /model  Switch model (currently Sonnet)"],{"phase":"draft"})
        menu = dict(choices=["Default","Sonnet"],modelTypes=["Opus 5.5","Sonnet 5.5"],
                    selected=1,checked=1,revision="current")
        ctrl.read_menu = Mock(return_value=menu)
        ctrl.screen.side_effect = [idle,idle,draft]
        self.assertEqual(ctrl.run(), {"menu":menu,"model":"verified"})
        self.assertEqual(ctrl.keys.call_args_list,[call("-l","/model"),call("Enter")])

        ctrl.req.update(op="apply",index=0,revision="current")
        selected = {**menu,"selected":0,"revision":"moved"}
        ctrl.read_menu.side_effect = [menu,menu,selected,selected]
        confirmation = (["─────","❯","─────","Model set to Default (Opus 5.5) for this session only"],{"phase":"idle"})
        ctrl.screen.side_effect = [([],{"phase":"menu"}),confirmation]
        result = ctrl.run()
        self.assertEqual(result["model"], "Opus 5.5")
        self.assertEqual(ctrl.keys.call_args_list[-2:],[call("Up"),call("s")])

    def test_reorder_and_removal_close_owned_menu_without_selecting(self):
        for choices in [("Two","One"),("One",)]:
            ctrl = self.fixture()
            ctrl.read_menu = Mock(return_value=self.menu(choices))
            result = ctrl.run()
            self.assertEqual(result,dict(choices=list(choices),reason="远端选项已更新，请重新选择",
                                         scope=self.scope,model="verified"))
            self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Escape")])

    def test_cached_default_requires_the_same_real_native_model(self):
        for observed in ("Opus 5.5", "Fable 5.2"):
            with self.subTest(observed=observed):
                ctrl = self.fixture()
                ctrl.req.update(label="Default",choices=["Default","Sonnet"],modelTypes=["Opus 5.5","Sonnet 5.5"])
                menu = {**self.menu(("Default","Sonnet"),selected=1), "modelTypes":[observed,"Sonnet 5.5"]}
                selected = {**menu,"selected":0,"revision":"moved"}
                idle = ([],{"phase":"idle"})
                notice = (["─────","❯","─────","Model set to Default (Opus 5.5) for this session only"],{"phase":"idle"})
                ctrl.screen.side_effect = [idle,idle,notice if observed == "Opus 5.5" else idle]
                ctrl.read_menu = Mock(side_effect=[menu,menu,selected,selected])
                result = ctrl.run()
                if observed == "Opus 5.5":
                    self.assertEqual(result["model"], observed)
                    self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Up"),call("s")])
                else:
                    self.assertEqual(result["modelTypes"], [observed,"Sonnet 5.5"])
                    self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Escape")])

    def test_exact_label_and_new_receipt(self):
        ctrl = self.fixture()
        ctrl.req["index"] = 0
        ctrl.read_menu = Mock(side_effect=[self.menu(),self.menu(),self.menu(selected=1),self.menu(selected=1)])
        idle = ([],{"phase":"idle"})
        ctrl.screen.side_effect = [idle,idle,(["──────","❯","──────","Model set to Two for this session only"],{"phase":"idle"})]
        result = ctrl.run()
        self.assertEqual(result.pop("confirmation"),dict(generation="7:123",model="Two",at=unittest.mock.ANY))
        self.assertEqual(result,dict(receipt="Two",scope=self.scope,model="Two"))
        self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Down"),call("s")])
        ctrl = self.fixture()
        ctrl.req["label"] = "two"
        with self.assertRaises(controls.NativeOnly):
            ctrl.run()
        ctrl.keys.assert_not_called()

    def test_scope_model_busy_approval_and_draft_refuse(self):
        for args in ({"phase":"draft"},{"phase":"approval"},{"phase":"busy"},{"phase":"menu"},
                     {"hook":{"kind":"approval"}},{"hook":{"kind":"pre_tool"}},{"field":"effort"},{}):
            with self.subTest(args=args):
                ctrl = self.fixture(**args)
                if not args:
                    ctrl.req["scope"] = "0"*64
                ctrl.req["model"] = "old"
                with self.assertRaises(controls.NativeOnly):
                    ctrl.run()
                ctrl.keys.assert_not_called()

    def test_loss_or_refusal_does_not_report_receipt(self):
        ctrl = self.fixture()
        ctrl.read_menu = Mock(side_effect=[self.menu(),controls.NativeOnly("会话已更换")])
        with self.assertRaisesRegex(controls.NativeOnly,"会话已更换"):
            ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("M-p")])
        for rows in (["Selection denied"],["Model set to Two for this session only"]):
            ctrl = self.fixture()
            ctrl.req["label"] = "One"
            ctrl.read_menu = Mock(return_value=self.menu())
            ctrl.screen.return_value = rows,{"phase":"idle"}
            with self.assertRaisesRegex(controls.NativeOnly,"未收到"):
                ctrl.run()

    def test_changed_policy_after_open(self):
        ctrl = self.fixture()
        self.scoped.side_effect = [(self.scope,"2.1.332",None),("b"*64,"2.1.332",None)]
        ctrl.read_menu = Mock(return_value=self.menu())
        with self.assertRaisesRegex(controls.NativeOnly,"刷新"):
            ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Escape")])

    def test_patch_requires_native_command_and_menu_contract(self):
        for field,desc in [("model","Switch model (currently Opus)"),("effort","Set the model's effort level")]:
            ctrl = self.fixture(op="open",field=field,version="2.1.333")
            ctrl.read_menu = Mock(return_value=self.menu())
            idle = ([],{"phase":"idle"})
            draft = (["─────",f"❯\xa0/{field}","─────",f"❯ /{field}  {desc}"],{"phase":"draft"})
            ctrl.screen.side_effect = [idle,idle,draft]
            self.assertIn("menu",ctrl.run())
            self.assertEqual(ctrl.keys.call_args_list,[call("-l","/"+field),call("Enter")])
        for version, desc, expected in [("3.0.0","Switch model",[]),
                ("2.1.339","Other action",[call("-l","/model")]),
                ("2.1.339","Switch model and save globally",[call("-l","/model")]),
                ("2.1.339","Switch model",[call("-l","/model"),call("Enter")])]:
            ctrl = self.fixture(op="open",version=version)
            ctrl.read_menu = Mock(return_value=None)
            ctrl.screen.side_effect = [idle,idle,(["─────","❯ /model","─────","❯ /model  "+desc],{"phase":"draft"})]
            with self.assertRaises(controls.NativeOnly):
                ctrl.run()
            self.assertEqual(ctrl.keys.call_args_list,expected)

    def test_effort_numbered_pane_completion_above_and_native_overline(self):
        hint = "  ❯ /effort                                       Set the model's effort level"
        rule = "─" * 125 + " 会话 3 ─"
        draft = [hint, "  /other", rule, "❯\xa0/effort", "─" * 134]
        menu_rows = ["▔" * 134, "  Effort", "", " " * 36 + "──────────▲───────────────────────────────      Ultracode  off",
                     " " * 36 + "low     medium     high     xhigh      max      Tab to toggle", "",
                     "  ←/→ to adjust · " + controls.MENU_END]
        menu = controls.menu_data(menu_rows, "effort")
        self.assertEqual(menu["choices"][menu["checked"]], "medium")
        for baseline in ([], [hint]):
            with self.subTest(stale=bool(baseline)):
                ctrl = self.fixture(op="open", field="effort")
                ctrl.cursor = (9, 3)
                idle = (baseline, {"phase":"idle"})
                ctrl.screen.side_effect = [idle, idle] + [(draft, controls.analyze_screen(draft, 9, 3))] * 24
                ctrl.read_menu = Mock(return_value=menu)
                if baseline:
                    with self.assertRaisesRegex(controls.NativeOnly, "未读到原生命令提示"):
                        ctrl.run()
                    ctrl.keys.assert_called_once_with("-l", "/effort")
                else:
                    self.assertEqual(ctrl.run()["menu"], menu)
                    self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/effort"), call("Enter")])

    def test_effort_contract_rejects_unknown_options_or_ambiguous_pointer(self):
        rows = ["─────","Effort","         ▲","    low  high      Tab to toggle",controls.MENU_END]
        self.assertEqual(controls.menu_data(rows,"effort")["selected"],1)
        for pointer,options in [("    ▲  ▲","    low  high"),("    ▲","    low  adaptive  high")]:
            self.assertIsNone(controls.menu_data(rows[:2]+[pointer,options,rows[-1]],"effort"))

    def test_patch_reads_actual_rows_and_rejects_changed_footer(self):
        for footer in (controls.MENU_END, "Enter to save globally · Esc to cancel"):
            ctrl = self.fixture(op="open",version="2.1.333")
            idle = ([],{"phase":"idle"})
            draft = (["─────","❯ /model","─────","❯ /model  Switch model (currently One)"],{"phase":"draft"})
            live = (["─────","Select model","❯ 1. One ✔","  2. Two",footer],{"phase":"menu"})
            ctrl.screen.side_effect = [idle,idle,draft] + [live]*18
            if footer == controls.MENU_END:
                self.assertEqual(ctrl.run()["menu"]["choices"],["One","Two"])
            else:
                with self.assertRaises(controls.NativeOnly):
                    ctrl.run()
            self.assertEqual(ctrl.keys.call_args_list,[call("-l","/model"),call("Enter")])

    def test_late_effort_menu_rechecks_without_sending_again(self):
        idle = ([], {"phase":"idle"})
        draft = (["─────", "❯ /effort", "─────", "❯ /effort  Set the model's effort level"], {"phase":"draft"})
        effort = (["▔▔▔▔▔", "Effort", "         ▲", "    low  high      Tab to toggle", controls.MENU_END],
                  {"phase":"menu"})
        partial = (effort[0][:-1], {"phase":"unknown"})
        other = (["▔▔▔▔▔", "Select model", "❯ 1. Opus ✔", controls.MENU_END], {"phase":"menu"})
        changed = (["─────", "❯ /effort x", "─────"], {"phase":"draft"})
        for frames, reason in (
            ([draft, idle] + [partial] * 6 + [effort], None),
            ([partial] * 18, "请在终端模式中查看可用选项"),
            ([other], "已进入其他原生菜单"),
            ([changed], "原生输入或状态已变化"),
            ([([], {"phase":"approval"})], "原生输入或状态已变化"),
            ([controls.NativeOnly("原终端连接已更换")], "原终端连接已更换"),
        ):
            with self.subTest(reason=reason):
                ctrl = self.fixture(op="open", field="effort")
                ctrl.cursor = (9, 1)
                ctrl.screen.side_effect = [idle, idle, draft, *frames]
                if reason:
                    with self.assertRaisesRegex(controls.NativeOnly, reason):
                        ctrl.run()
                else:
                    self.assertEqual(ctrl.run()["menu"]["choices"], ["low", "high"])
                self.assertEqual(ctrl.screen.call_args_list[3:], [call(True)] * len(frames))
                self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/effort"), call("Enter")])

    def test_approval_or_permission_change_mid_menu(self):
        for later in ({"mode":"plan"},{"kind":"approval"}):
            ctrl = self.fixture()
            sample = self.samples.return_value[0]
            self.samples.side_effect = [(sample,{"mode":"manual"}),(sample,{"mode":"manual"}),(sample,later)]
            ctrl.read_menu = Mock(return_value=self.menu())
            with self.assertRaises(controls.NativeOnly):
                ctrl.run()
            self.assertEqual(ctrl.keys.call_args_list,[call("M-p")])

    def test_change_after_navigation_and_loss_before_commit(self):
        for lost in (False,True):
            ctrl = self.fixture()
            reordered = self.menu(("Two","One"))
            ctrl.read_menu = Mock(side_effect=[self.menu(),self.menu(),
                controls.NativeOnly("会话丢失") if lost else reordered, reordered])
            if lost:
                with self.assertRaisesRegex(controls.NativeOnly,"会话丢失"):
                    ctrl.run()
                self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Down")])
            else:
                self.assertEqual(ctrl.run()["choices"],["Two","One"])
                self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Down"),call("Escape")])

    def test_current_model_requires_same_incarnation_or_visible_welcome(self):
        now = controls.time.time()
        sample = dict(sid="example",model="One",sample_ts=now-5)
        self.assertIsNone(controls.current_model([],{"phase":"idle"},sample,"different",0))
        self.assertIsNone(controls.current_model([],{"phase":"idle"},sample,"example",now-1))
        self.assertEqual(controls.current_model([],{"phase":"idle"},sample,"example",now-10),"One")

    def test_resumed_footer_and_old_status_are_independent_of_usage_freshness(self):
        now = controls.time.time()
        rows = ["此前的对话", "──────", "❯", "──────", "  sonnet-5-5 · ctx 57% · $13.00 · 5h 0%"]
        view = controls.analyze_screen(rows, 2, 2)
        self.assertEqual(controls.current_model(rows, view, {}, "test", now-200), "claude-sonnet-5-5")
        sample = dict(sid="test", model="claude-opus-4-6", sample_ts=now-120)
        self.assertEqual(controls.current_model([], {}, sample, "test", now-200), sample["model"])
        self.assertIsNone(controls.current_model([], {}, sample, "test", now-100))
        for fake in ([rows[-1], *rows[1:4]], [*rows[:4], "说明 sonnet-5-5 · ctx 57%"]):
            self.assertIsNone(controls.current_model(fake, controls.analyze_screen(fake, 2, 2), {}, "test"))

    def test_unverified_banner_cannot_leak_through_read_view(self):
        ctrl = self.fixture(op="read")
        self.samples.return_value = ({}, {})
        ctrl.screen.return_value = (["❯ 以前的命令"], {"phase":"idle", "model":"旧欢迎屏"})
        self.assertNotIn("model", ctrl.run()["view"])

    def test_current_context_only_in_unique_status_row_below_fenced_cursor(self):
        full = "  sonnet-5-5 · ctx 100% · $13.00 · 5h 0%"
        zero = full.replace("ctx 100%", "ctx 0%")
        prompt = [full, "──────", "❯", "──────"]
        for value in (0, 37, 100):
            view = controls.analyze_screen(prompt + [zero.replace("ctx 0%", f"ctx {value}%")], 2, 2)
            self.assertEqual(view["screenContext"]["percent"], value)
        for tail in ([], [full, zero], ["示例 " + zero], [zero + " 其他文字"],
                     [zero.replace("0%", "101%")], [zero.replace("ctx 0%", "ctx 99% · ctx 0%")]):
            self.assertNotIn("screenContext", controls.analyze_screen(prompt + tail, 2, 2))
        self.assertNotIn("screenContext", controls.analyze_screen(["❯", zero], 2, 0))
        login = zero + "          Not logged in · run /login"
        self.assertEqual(controls.analyze_screen(prompt + [login], 2, 2)["screenContext"]["percent"], 0)

    def test_status_only_compact_and_missing_percentage_publish_their_own_time(self):
        now = controls.time.time()
        sample = dict(sid="s",sample_ts=now-1000,ctx_ts=now-2,ctx={"used_pct":0})
        expected = {"source":"status","percent":0,"sampledAt":(now-2)*1000}
        self.assertEqual(controls.native_context(None,sample,"s",now-10), expected)
        self.assertEqual(controls.native_context(None,dict(sample,ctx={}),"s",now-10), dict(expected,percent=None))
        self.assertIsNone(controls.native_context(None,sample,"another",now-10))
        self.assertIsNone(controls.native_context(None,sample,"s",now-1))

    def test_different_model_receipt_is_rejected_on_both_paths(self):
        for op in ("apply", "select"):
            ctrl = self.fixture(op=op)
            ctrl.req.update(revision="0", index=1)
            ctrl.read_menu = Mock(side_effect=[self.menu(), self.menu(), self.menu(selected=1), self.menu(selected=1)])
            idle = ([], {"phase":"idle"})
            ctrl.screen.side_effect = [idle]*(2 if op=="select" else 1) + [
                (["──────","❯","──────","Model set to One for this session only"],{"phase":"idle"})]*16
            with self.assertRaisesRegex(controls.NativeOnly, "回执"):
                ctrl.run()

    def test_legacy_file_time_only_attests_model_for_this_session_and_process(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root).resolve() / ".claude"
            usage = config.parent / ".ttmux" / "usage"
            usage.mkdir(parents=True)
            file = usage / "first.json"
            file.write_text(json.dumps({"model":"claude-sonnet-5-5","ctx":{}}))
            def read(sid):
                return controls.read_samples({"sid":sid,"config":str(config)})[0]
            sample = read("first")
            at = file.stat().st_mtime
            self.assertNotIn("sample_ts", sample)
            self.assertEqual(controls.current_model([],{},sample,"first",at-1), "claude-sonnet-5-5")
            self.assertIsNone(controls.current_model([],{},sample,"first",at+1))
            self.assertFalse(read("second"))
            file.write_text(json.dumps(dict(sid="second",model="other",ctx={},sample_ts=at)))
            self.assertFalse(read("first"))

    def test_confirmed_switch_supersedes_old_sample_only_in_same_process(self):
        ctrl = self.fixture(op="read")
        now = controls.time.time()
        ctrl.req["confirmation"] = dict(model="New",generation=ctrl.generation,at=now-2)
        sample = dict(model="Old",sid="test",sample_ts=now-3)
        self.assertEqual(ctrl.model([],{},sample), "New")
        self.assertEqual(ctrl.model([],{},dict(sample,sample_ts=now-1)), "Old")
        ctrl.generation = "7:456"
        self.assertEqual(ctrl.model([],{},sample), "Old")

    def test_receipt_must_agree_with_native_row(self):
        self.assertEqual(controls.receipt_model("Sonnet (claude-sonnet-5-5)", "Sonnet", "Sonnet 5.5"), "claude-sonnet-5-5")
        self.assertEqual(controls.receipt_model("Tenant (gateway/r7)", "Tenant", None), "gateway/r7")
        self.assertIsNone(controls.receipt_model("Sonnet (claude-opus-5-5)", "Sonnet", "Sonnet 5.5"))
        notice = "Model set to Sonnet for this session only"
        self.assertIsNone(controls.model_notice([notice,"──────","❯","──────"], 2))
        ctrl = self.fixture(op="apply")
        ctrl.req.update(priorReceipt="One",revision="0",index=0)
        ctrl.read_menu = Mock(return_value=self.menu())
        ctrl.screen.side_effect = [([],{"phase":"menu"})] + [
            (["──────","❯","──────","Model set to One for this session only"],{"phase":"idle"})]*16
        with self.assertRaisesRegex(controls.NativeOnly,"回执"):
            ctrl.run()

    def test_hidden_notice_needs_a_post_switch_sample_for_a_distinct_native_model(self):
        for same,age,success in [(False,0,True),(False,5,False),(True,0,False)]:
            ctrl = self.fixture(op="apply")
            ctrl.req.update(revision="0",index=1)
            types=["Sonnet 5.5" if same else "Opus 5.5","Sonnet 5.5"]
            menu=dict(self.menu(),modelTypes=types)
            moved=dict(menu,selected=1)
            ctrl.read_menu=Mock(side_effect=[menu,menu,moved,moved])
            self.samples.side_effect=lambda req:(dict(sid="test",model="claude-sonnet-5-5",sample_ts=controls.time.time()-age),{})
            if success:
                self.assertEqual(ctrl.run()["model"],"claude-sonnet-5-5")
            else:
                with self.assertRaisesRegex(controls.NativeOnly,"回执"):
                    ctrl.run()

    def test_paginated_apply_with_hidden_notice_requires_checked_model_and_fresh_sample(self):
        for checked, age, success in [(None, 0, False), ("Opus 5.5", 0, True),
                                      ("Opus 5.5", 30, False), ("Sonnet 5.5", 0, False)]:
            with self.subTest(checked=checked, age=age):
                ctrl = self.fixture(op="apply")
                ctrl.req.update(revision="0", index=1, targetNav=1, totalNav=3,
                                expectedLabel="Sonnet 5.5", expectedModelType="Sonnet 5.5")
                if checked:
                    ctrl.req["checkedModelType"] = checked
                types = ["Opus 5.5", "Sonnet 5.5"]
                menu = dict(self.menu(types), modelTypes=types, moreBelow=1, totalCount=3)
                moved = dict(menu, selected=1)
                ctrl.read_menu = Mock(side_effect=[menu, menu, moved, moved])
                self.samples.side_effect = lambda req: (
                    dict(sid="test", model="claude-sonnet-5-5", sample_ts=controls.time.time()-age), {})
                if success:
                    self.assertEqual(ctrl.run()["model"], "claude-sonnet-5-5")
                else:
                    with self.assertRaisesRegex(controls.NativeOnly, "回执"):
                        ctrl.run()
                self.assertEqual(ctrl.keys.call_args_list.count(call("s")), 1)

    def test_model_alias_ids_and_prose_do_not_mix(self):
        rows = ["─────","Select model","❯ 1. Default ✔  Use the default model (currently Opus 5.5) · $4 per Mtok",
                "  2. Opus    Opus 5.5 · Best for everyday work", "  3. My deployment    ID: gateway/model-r7",
                "  4. claude-sonnet-4-6    Lower latency","  5. Tenant    Faster than Sonnet 4.6 · $2",
                "  6. Haiku    1M context · $5",controls.MENU_END]
        menu = controls.menu_data(rows,"model")
        self.assertEqual(menu["choices"],["Default","Opus","My deployment","claude-sonnet-4-6","Tenant","Haiku"])
        self.assertEqual(menu["modelTypes"],["Opus 5.5","Opus 5.5","gateway/model-r7","claude-sonnet-4-6",None,None])
        self.assertEqual(menu["checked"],0)

    def test_same_alias_new_model_requires_reselection(self):
        ctrl = self.fixture()
        ctrl.req["modelTypes"] = ["One 2.0",None]
        now = dict(self.menu(),modelTypes=["One 2.1",None])
        ctrl.read_menu = Mock(return_value=now)
        result = ctrl.run()
        self.assertEqual(result["modelTypes"],["One 2.1",None])
        self.assertNotIn("receipt",result)
        self.assertEqual(ctrl.keys.call_args_list,[call("M-p"),call("Escape")])


class BtwTest(unittest.TestCase):
    # 受管主机 的 2.1.332 终端在光标 (6, 10) 下方实际捕获的选中行。
    hint = "  ❯ /btw                        Ask a side question without interrupting Claude"

    def test_overlay_requires_entire_question_in_native_panel(self):
        expected="/btw red blue"
        self.assertTrue(controls.btw_overlay(["  /btw red ","  blue","c to copy · Esc to close"],expected))
        self.assertFalse(controls.btw_overlay(["  /btw red","Esc to close"],expected))
        self.assertFalse(controls.btw_overlay(["❯ /btw red blue","Esc to close"],expected))

    def test_stdin_byte_limit_control_characters_and_old_argument(self):
        def read(query):
            return controls.read_request(["-"], io.BytesIO(json.dumps({"op":"btw","query":query}).encode()))
        limit = "中"*5461 + "!"
        self.assertEqual(len(read(limit)["query"].encode()),16384)
        for q in (limit+"!",None,7,"   ","\x00","a\n","\t","\r","\x1b","\x7f","\x85","\u2028","\u202e","\ud800"):
            with self.assertRaises(controls.NativeOnly):
                read(q)
        with self.assertRaises(controls.NativeOnly):
            controls.read_request(["-"],io.BytesIO(b" "*(controls.REQUEST_BYTES+1)))
        with self.assertRaises(controls.NativeOnly):
            controls.read_request([json.dumps({"op":"btw","query":"private"})],io.BytesIO())
        self.assertEqual(controls.read_request(['{"op":"read"}'],io.BytesIO()),{"op":"read"})

    def fixture(self, *screens, hook=None):
        ctrl = object.__new__(controls.Control)
        ctrl.req = dict(op="btw",sid="fixture",config="/home/qa/.claude",query="中文 ; '$HOME' #{pane_id}")
        ctrl.instance,ctrl.clients,ctrl.pane = "42",1,"%2"
        def screen(writing):
            self.assertTrue(writing)
            text,footer,phase,x = next(states)
            ctrl.cursor = x,1
            return ["─────",text,"─────",*footer],{"phase":phase}
        states=iter(screens)
        ctrl.screen=Mock(side_effect=screen)
        ctrl.keys,ctrl.guarded_command=Mock(),Mock()
        self.addCleanup(patch.stopall)
        self.hooks=patch.object(controls,"read_samples",return_value=({},hook or {})).start()
        self.registry=patch.object(controls,"btw_container").start()
        self.process=patch.object(controls.subprocess,"run").start()
        self.elapsed = 0.0
        def advance(seconds):
            self.elapsed += seconds
        patch.object(controls.time, "sleep", side_effect=advance).start()
        patch.object(controls.time, "monotonic", side_effect=lambda: self.elapsed).start()
        return ctrl

    def stages(self,busy=False):
        footer=["Esc to interrupt"] if busy else []
        empty=("❯",footer,"busy" if busy else "idle",2)
        prefix=("❯\xa0/btw",[self.hint],"draft",6)
        staged=("❯\xa0/btw 中文 ; '$HOME' #{pane_id}",footer,"draft",32)
        overlay=("",["  /btw 中文 ; '$HOME' #{pane_id}","Esc to close"],"menu",0)
        return empty,empty,prefix,prefix,staged,overlay

    def test_native_completion_replay(self):
        # 仅选中行和光标坐标取自真实终端。边框、历史文本及重绘时刻由回放控制。
        empty, _, _, _, staged, overlay = self.stages()
        for appear_at in (0.0, 2.6, None):
            with self.subTest(appear_at=appear_at):
                ctrl = self.fixture(empty, empty, staged, overlay)
                original = ctrl.screen.side_effect
                def screen(writing):
                    if not ctrl.keys.called or ctrl.guarded_command.called:
                        return original(writing)
                    self.assertTrue(writing)
                    ctrl.cursor = (6, 10)
                    rows = [self.hint] + [""] * 8 + ["─" * 80, "❯ /btw", "─" * 80]
                    if appear_at is not None and self.elapsed >= appear_at:
                        rows.append(self.hint)
                    return rows, controls.analyze_screen(rows, *ctrl.cursor)
                ctrl.screen.side_effect = screen
                if appear_at is None:
                    with self.assertRaisesRegex(controls.NativeOnly, "补全"):
                        ctrl.run()
                    self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/btw")])
                    self.process.assert_not_called()
                    ctrl.guarded_command.assert_not_called()
                else:
                    self.assertEqual(ctrl.run(), {"receipt": "btw"})
                    self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/btw"), call("Enter")])
                    ctrl.guarded_command.assert_called_once()

    def test_completion_must_remain_selected_until_paste(self):
        empty, _, prefix, _, _, _ = self.stages()
        for footer in ([], [self.hint.replace("❯", " ")], [self.hint[:-7]], [self.hint, self.hint]):
            with self.subTest(footer=footer):
                ctrl = self.fixture(empty, empty, prefix, ("❯ /btw", footer, "draft", 6))
                with self.assertRaisesRegex(controls.NativeOnly, "补全"):
                    ctrl.run()
                self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/btw")])
                ctrl.guarded_command.assert_not_called()
                self.assertIn("delete-buffer", self.process.call_args.args[0])

    def test_completion_above_prompt_must_be_fresh_adjacent_and_unique(self):
        for previous, above, below, ready in (
            ([], [self.hint], [], True),
            ([self.hint], [self.hint], [], False),
            ([self.hint, ""], [self.hint], [], False),
            ([], [self.hint, ""], [], False),
            ([], [self.hint], [self.hint], False),
            ([], [self.hint.replace("❯", " ")], [], False),
            ([], [self.hint + " custom"], [], False),
        ):
            with self.subTest(previous=previous, above=above, below=below):
                ctrl = self.fixture()
                def frame(history, text, footer):
                    rows = [""] * (37-len(history)) + history + ["─"*80, "❯\xa0"+text, "─"*80, *footer]
                    ctrl.cursor = (2+len(text), 38)
                    return rows, controls.analyze_screen(rows, *ctrl.cursor)
                ctrl.screen.side_effect = lambda writing: frame(previous, "", [])
                self.assertEqual(ctrl.btw_input(before_prefix=True)[0], "")
                ctrl.screen.side_effect = lambda writing: frame(above, "/btw", below)
                self.assertEqual(ctrl.btw_ready(), ready)

    def test_literal_payload_only_on_stdin_and_one_submit(self):
        for busy in (False,True):
            ctrl=self.fixture(*self.stages(busy),hook={"kind":"prompt"} if busy else {})
            self.assertEqual(ctrl.run(),{"receipt":"btw"})
            self.assertEqual(ctrl.keys.call_args_list,[call("-l","/btw"),call("Enter")])
            commands=self.process.call_args_list
            self.assertEqual(commands[0].kwargs["input"],(" "+ctrl.req["query"]).encode())
            self.assertNotIn(ctrl.req["query"],str(commands[0].args))
            self.assertNotIn(ctrl.req["query"],str(ctrl.guarded_command.call_args))
            self.assertIn("delete-buffer",commands[-1].args[0])

    def test_no_write_on_existing_draft_approval_unknown_busy_or_other_client(self):
        empty=self.stages()[0]
        for state,hook,clients in [(("❯ draft",[],"draft",7),{},1),(empty,{"kind":"approval"},1),
                (empty,{"kind":"pre_tool"},1),(empty,{},2),(("❯",["Esc to deny"],"busy",2),{},1),
                (("❯",[],"busy",3),{},1)]:
            ctrl=self.fixture(state,hook=hook)
            ctrl.clients=clients
            with self.assertRaises(controls.NativeOnly):
                ctrl.run()
            ctrl.keys.assert_not_called()
            ctrl.guarded_command.assert_not_called()

    def test_unknown_command_drift_and_unconfirmed_delivery_never_resend(self):
        a,b,p,_,staged,_=self.stages()
        wrong=("❯ /btw",["  ❯ /btw    Other command"],"draft",6)
        ctrl=self.fixture(a,b,*[wrong]*24)
        with self.assertRaises(controls.NativeOnly): ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("-l","/btw")])
        self.process.assert_not_called()
        ctrl=self.fixture(a,b,p,("❯ /btw user",[],"draft",11))
        with self.assertRaises(controls.NativeOnly): ctrl.run()
        ctrl.guarded_command.assert_not_called()
        self.assertIn("delete-buffer",self.process.call_args.args[0])
        ctrl=self.fixture(a,b,p,p,staged,*[a]*20)
        with self.assertRaisesRegex(controls.NativeOnly,"已发送一次"): ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("-l","/btw"),call("Enter")])

    def test_replaced_container_or_session_never_submits(self):
        ctrl=self.fixture(self.stages()[0])
        self.registry.side_effect=ValueError()
        with self.assertRaises(controls.NativeOnly): ctrl.run()
        ctrl.keys.assert_not_called()

    def test_approval_after_paste_and_disconnect_after_enter(self):
        ctrl=self.fixture(*self.stages())
        self.hooks.side_effect=[({}, {})]*4+[({},{"kind":"approval"})]
        with self.assertRaises(controls.NativeOnly): ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("-l","/btw")])
        ctrl=self.fixture(*self.stages())
        original=ctrl.screen.side_effect
        def screen(writing):
            if call("Enter") in ctrl.keys.call_args_list:
                raise controls.NativeOnly("原终端连接已更换")
            return original(writing)
        ctrl.screen.side_effect=screen
        with self.assertRaisesRegex(controls.NativeOnly,"请勿重发"): ctrl.run()
        self.assertEqual(ctrl.keys.call_args_list,[call("-l","/btw"),call("Enter")])
        ctrl=self.fixture(*self.stages())
        ctrl.screen.side_effect=controls.NativeOnly("原连接已更换")
        with self.assertRaises(controls.NativeOnly): ctrl.run()
        ctrl.keys.assert_not_called()

    def test_stdin_to_receipt_with_simulated_tmux(self):
        # 通过正式 stdin 入口，仅替代外部终端、容器和进程；不启动任何 CLI。
        for busy in (False, True):
            q = """a ; '$HOME' "#{pane_id}" `id`"""
            req = dict(op="btw",query=q,sid="example",token="test",session="qa",identity="test",config="/home/qa/.claude")
            state = {"draft":"","buffer":b"","entered":0,"overlay":False}
            def screen(ctrl, writing):
                self.assertTrue(writing)
                ctrl.instance="42"
                current = state["draft"]
                ctrl.cursor=(2+len(current),1)
                if state["overlay"]:
                    return ["  /btw "+q,"c to copy · Esc to close"],{"phase":"menu"}
                footer = [self.hint] if current=="/btw" else ["Esc to interrupt"] if busy else []
                return ["─────","❯ "+current,"─────",*footer],{"phase":"draft" if current else "busy" if busy else "idle"}
            def process(args, **kwargs):
                self.assertNotIn(q,str(args))
                if args[1]=="load-buffer":
                    state["buffer"]=kwargs["input"]
                elif args[1]=="delete-buffer":
                    state["buffer"]=b""
                else:
                    self.fail("模拟器遇到未知子进程")
            def tmux(*args):
                self.assertNotIn(q,str(args))
                self.assertEqual(args[0],"if-shell")
                command=args[-2]
                if command=="send-keys -t %3 -l /btw":
                    state["draft"]="/btw"
                elif command.startswith("paste-buffer -p -d -b ttmux-btw-"):
                    state["draft"]+=state["buffer"].decode()
                elif command=="send-keys -t %3 Enter":
                    self.assertEqual(state["draft"],"/btw "+q)
                    state["entered"]+=1
                    state["overlay"]=True
                else:
                    self.fail("模拟器遇到未知 tmux 命令")
                return ""
            with patch.object(controls,"client_proof",return_value=("%3",1)),patch.object(controls.Control,"screen",screen), \
                 patch.object(controls,"btw_container"),patch.object(controls,"tmux",tmux), \
                 patch.object(controls,"read_samples",return_value=({},{"kind":"prompt"} if busy else {})), \
                 patch.object(controls.subprocess,"run",process),patch.object(controls.time,"sleep"):
                reply=controls.main(["-"],io.BytesIO(json.dumps(req).encode()))
            self.assertEqual(reply,{"receipt":"btw"})
            self.assertEqual(state["entered"],1)
            self.assertEqual(state["buffer"],b"")


class Phase2ControlUpgradesTest(unittest.TestCase):
    def test_version_capability_range_for_mode_cycle(self):
        for version in ("2.1.275", "2.1.332", "2.1.333", "2.2.0", "2.99.9"):
            self.assertTrue(controls.supports_mode_cycle(version), version)
        for version in (None, "", "1.9.9", "2.0.99", "2.1.274", "3.0.0", "2.1.332-beta"):
            self.assertFalse(controls.supports_mode_cycle(version), repr(version))

    def _mode_ctrl(self, target_mode, screen_modes, *, expected=None, confirmed_high_risk=False,
                   version="2.1.333", include_snapshot=False):
        ctrl = object.__new__(controls.Control)
        ctrl.req = {
            "op": "set-mode",
            "sid": "01234567-89ab-4cde-8fab-0123456789ab",
            "targetMode": target_mode,
            "confirmedHighRisk": confirmed_high_risk,
            **({"expectedMode": expected} if expected else {}),
            **({"includeSnapshot": True} if include_snapshot else {}),
        }
        ctrl.clients = 1
        ctrl.instance = "42"
        ctrl.generation = "42:100"
        ctrl.started = 100
        ctrl.keys = Mock()
        ctrl.context = Mock(return_value=(version, {"scope": "a" * 64, "model": "claude-opus-4-6"}, None))
        ctrl.screen = Mock(side_effect=[([], {"phase": "idle", "mode": m}) for m in screen_modes])
        self.addCleanup(patch.stopall)
        patch.object(controls, "read_samples", return_value=({"version": version}, {})).start()
        patch.object(controls.time, "sleep").start()
        return ctrl

    def test_set_mode_zero_keys_when_already_on_equivalent_mode(self):
        ctrl = self._mode_ctrl("manual", ["default", "default"], expected="manual")
        reply = ctrl.run()
        self.assertEqual(reply, {"receipt": "default", "mode": "default"})
        ctrl.keys.assert_not_called()

    def test_set_mode_multi_step_reaches_target_and_attaches_snapshot(self):
        # 初始 screen + re-verify before + 第 1 步变为 acceptEdits + 第 2 步变为 plan
        ctrl = self._mode_ctrl(
            "plan",
            ["manual", "manual", "acceptEdits", "plan"],
            expected="manual",
            include_snapshot=True,
        )
        reply = ctrl.run()
        self.assertEqual(reply["receipt"], "plan")
        self.assertEqual(reply["mode"], "plan")
        self.assertEqual(reply["availableModes"], ["manual", "acceptEdits", "plan"])
        self.assertEqual(ctrl.keys.call_args_list, [call("BTab"), call("BTab")])
        self.assertEqual(reply["snapshot"]["view"]["mode"], "plan")
        self.assertEqual(reply["snapshot"]["view"]["catalogScope"], "a" * 64)

    def test_set_mode_requires_high_risk_confirmation_for_bypass(self):
        ctrl = self._mode_ctrl("bypassPermissions", ["manual", "manual"], confirmed_high_risk=False)
        with self.assertRaisesRegex(controls.NativeOnly, "高风险"):
            ctrl.run()
        ctrl.keys.assert_not_called()

        ok_ctrl = self._mode_ctrl("bypassPermissions", ["manual", "manual", "bypassPermissions"], confirmed_high_risk=True)
        reply = ok_ctrl.run()
        self.assertEqual(reply["mode"], "bypassPermissions")
        ok_ctrl.keys.assert_called_once_with("BTab")

    def test_set_mode_detects_full_cycle_when_target_unavailable(self):
        ctrl = self._mode_ctrl("auto", ["manual", "manual", "acceptEdits", "plan", "manual"])
        reply = ctrl.run()
        self.assertIn("未启用", reply["reason"])
        self.assertEqual(reply["mode"], "manual")
        self.assertEqual(reply["availableModes"], ["manual", "acceptEdits", "plan"])
        self.assertNotIn("landedOnHighRisk", reply)

    def test_set_mode_flags_accidental_escalation_if_stuck_on_bypass(self):
        # 从 manual 出发找 plan，第 1 步进入 bypassPermissions，第 2 步 16 次轮询都未离开
        ctrl = self._mode_ctrl("plan", ["manual", "manual", "bypassPermissions"] + ["bypassPermissions"] * 16)
        reply = ctrl.run()
        self.assertTrue(reply.get("landedOnHighRisk"))
        self.assertEqual(reply["mode"], "bypassPermissions")
        self.assertIn("完全访问", reply["reason"])

    def test_worker_cache_reuses_container_launch_and_invalidates_on_args_change(self):
        cache = controls.WorkerCache()
        req = {"sid": "01234567-89ab-4cde-8fab-0123456789ab", "config": "/opt/claude-code/home/.claude"}
        args = ["docker", "exec", "claude-box", "claude", "--session-id", req["sid"]]
        cached_val = (args, ("/home", "/cfg", "/proj"), {"/home/node": "/home"})
        key = ("55", "55:999", False, False, req["sid"], req["config"])
        cache.put_container(key, cached_val)

        with patch.object(controls, "arguments", return_value=args), \
             patch.object(controls.subprocess, "run") as run_mock:
            hit = controls.container_launch(req, "55", cache=cache, generation="55:999")
            self.assertEqual(hit, cached_val)
            run_mock.assert_not_called()

        # 若进程参数变化，则缓存不命中（安全回退至重新核验）
        self.assertIsNone(cache.get_container(key, ["docker", "exec", "other-box"]))

    def test_serve_loop_handles_multiple_ndjson_requests_with_id_correlation(self):
        req1 = {"id": 10, "req": {"op": "read", "session": "s1"}}
        req2 = {"id": 11, "req": {"op": "set-mode", "session": "s1", "targetMode": "bypassPermissions"}}
        stream = io.BytesIO((json.dumps(req1) + "\n" + json.dumps(req2) + "\n").encode("utf-8"))
        out = io.StringIO()

        def fake_init(self, req, cache=None):
            self.req = req
            self.cache = cache

        def fake_run(self):
            if self.req["op"] == "read":
                return {"view": {"phase": "idle"}, "cached": self.cache is not None}
            raise controls.NativeOnly("切换至完全访问模式需要先确认高风险提示")

        with patch.object(controls.Control, "__init__", fake_init), \
             patch.object(controls.Control, "run", fake_run):
            controls.serve(stream, out)

        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], {"id": 10, "ok": True, "data": {"view": {"phase": "idle"}, "cached": True}})
        self.assertEqual(lines[1]["id"], 11)
        self.assertFalse(lines[1]["ok"])
        self.assertIn("高风险", lines[1]["data"]["reason"])


class Batch2And3RemoteTest(unittest.TestCase):
    def test_interrupt_only_sends_escape_when_busy_and_exclusive(self):
        def make(phase="busy", clients=1, hook=None):
            ctrl = object.__new__(controls.Control)
            ctrl.req = {"op": "interrupt", "sid": "01234567-89ab-4cde-8fab-0123456789ab"}
            ctrl.clients = clients
            ctrl.keys = Mock()
            ctrl.screen = Mock(return_value=([], {"phase": phase}))
            self.addCleanup(patch.stopall)
            patch.object(controls, "read_samples", return_value=({}, hook or {})).start()
            return ctrl

        ok_ctrl = make(phase="busy", clients=1)
        self.assertEqual(ok_ctrl.run(), {"receipt": "interrupted"})
        ok_ctrl.keys.assert_called_once_with("Escape")

        for bad in ({"phase": "idle"}, {"phase": "menu"}, {"phase": "approval"}, {"clients": 2},
                    {"phase": "busy", "hook": {"kind": "approval"}}):
            with self.subTest(bad=bad):
                c = make(**bad)
                with self.assertRaises(controls.NativeOnly):
                    c.run()
                c.keys.assert_not_called()

    def test_approval_read_and_respond_enforce_session_and_exclusivity(self):
        sid = "01234567-89ab-4cde-8fab-0123456789ab"
        other_sid = "99999999-89ab-4cde-8fab-0123456789ab"
        req_id = "a" * 32
        other_id = "b" * 32
        with tempfile.TemporaryDirectory() as home:
            cfg = Path(home) / ".claude"
            cfg.mkdir()
            approvals = Path(home) / ".ttmux" / "approvals"
            approvals.mkdir(parents=True)
            now = time.time()
            (approvals / f"{req_id}.req.json").write_text(json.dumps({
                "v": 1, "id": req_id, "sid": sid, "ts": now,
                "tool": "Bash", "tool_input": {"command": "npm test"},
                "permission_suggestions": [{"type": "addRules"}], "cwd": "/workspace/demo",
            }), encoding="utf-8")
            (approvals / f"{other_id}.req.json").write_text(json.dumps({
                "v": 1, "id": other_id, "sid": other_sid, "ts": now,
                "tool": "Bash", "tool_input": {"command": "rm -rf /"},
            }), encoding="utf-8")

            # 读取仅返回本会话的待审批项
            items = controls.read_pending_approvals({"sid": sid, "config": str(cfg)}, now=now + 1)
            self.assertEqual(len(items), 1)
            self.assertEqual(items[0]["id"], req_id)
            self.assertEqual(items[0]["tool"], "Bash")
            self.assertEqual(items[0]["toolInput"], {"command": "npm test"})
            self.assertEqual(items[0]["permissionSuggestions"], [{"type": "addRules"}])

            # 跨会话写入被拒绝
            with self.assertRaisesRegex(controls.NativeOnly, "不匹配"):
                controls.write_approval_response({
                    "sid": sid, "config": str(cfg), "requestId": other_id, "action": "allow",
                })

            # 合法回执原子写入 .res.json，随后不再出现在 pending 列表
            receipt = controls.write_approval_response({
                "sid": sid, "config": str(cfg), "requestId": req_id, "action": "deny", "reason": "先跑单测",
            })
            self.assertEqual(receipt, {"receipt": "deny", "id": req_id})
            saved = json.loads((approvals / f"{req_id}.res.json").read_text(encoding="utf-8"))
            self.assertEqual((saved["id"], saved["sid"], saved["action"], saved["reason"]),
                             (req_id, sid, "deny", "先跑单测"))
            self.assertEqual(controls.read_pending_approvals({"sid": sid, "config": str(cfg)}, now=now + 2), [])

            # P1-10: 重复提交审批响应被 write-once 原子锁拒绝
            with self.assertRaisesRegex(controls.NativeOnly, "已被处理"):
                controls.write_approval_response({
                    "sid": sid, "config": str(cfg), "requestId": req_id, "action": "allow",
                })

            # P1-10: 超过 315 秒的过期请求拒绝写入响应
            stale_id = "c" * 32
            (approvals / f"{stale_id}.req.json").write_text(json.dumps({
                "v": 1, "id": stale_id, "sid": sid, "ts": now - 400,
                "tool": "Bash", "tool_input": {"command": "echo old"},
            }), encoding="utf-8")
            with self.assertRaisesRegex(controls.NativeOnly, "已过期"):
                controls.write_approval_response({
                    "sid": sid, "config": str(cfg), "requestId": stale_id, "action": "allow",
                })

            # 非独占会话拒绝响应
            shared = object.__new__(controls.Control)
            shared.req = {"op": "approval-respond", "sid": sid, "config": str(cfg), "requestId": req_id, "action": "allow"}
            shared.clients = 2
            shared.screen = Mock(return_value=([], {"phase": "approval"}))
            with patch.object(controls, "read_samples", return_value=({}, {})):
                with self.assertRaisesRegex(controls.NativeOnly, "其他客户端"):
                    shared.run()

    def test_conversation_parser_extracts_thinking_and_todowrite(self):
        conv_spec = importlib.util.spec_from_file_location(
            "conversation_mod", Path(__file__).resolve().parents[1] / "resources/remote/conversation.py"
        )
        conv = importlib.util.module_from_spec(conv_spec)
        conv_spec.loader.exec_module(conv)
        sid = "01234567-89ab-4cde-8fab-0123456789ab"
        row = {
            "sessionId": sid,
            "type": "assistant",
            "uuid": "msg-1",
            "timestamp": "2026-12-01T00:00:00Z",
            "cwd": "/workspace/demo",
            "message": {
                "content": [
                    {"type": "thinking", "thinking": "先分析架构边界"},
                    {"type": "redacted_thinking"},
                    {"type": "tool_use", "id": "tu_1", "name": "TodoWrite", "input": {
                        "todos": [{"content": "写单测", "status": "in_progress"}, {"content": "跑构建", "status": "pending"}]
                    }},
                    {"type": "text", "text": "已完成分析。"},
                ]
            },
        }
        parsed = conv.events(row, sid, 0)
        self.assertEqual([e["kind"] for e in parsed], ["thinking", "thinking", "start", "assistant"])
        self.assertEqual(parsed[0]["text"], "先分析架构边界")
        self.assertTrue(parsed[1]["redacted"])
        self.assertEqual(parsed[2]["todos"], [
            {"content": "写单测", "status": "in_progress"},
            {"content": "跑构建", "status": "pending"},
        ])

    def test_set_mode_reports_landed_on_high_risk_on_mid_cycle_error_or_draft_screen(self):
        # P0-1a: 步进踏上 bypassPermissions 后下一步抛错，仍必须返回 landedOnHighRisk=True
        ctrl = object.__new__(controls.Control)
        ctrl.req = {"op": "set-mode", "targetMode": "plan", "expectedMode": "manual"}
        ctrl.clients = 1
        ctrl.keys = Mock(side_effect=[None, controls.Unsent("按键中断")])
        before = ([], {"phase": "idle", "mode": "manual"})
        landed = ([], {"phase": "idle", "mode": "bypassPermissions"})
        ctrl.screen = Mock(side_effect=[before, before, landed])
        with patch.object(controls, "read_samples", return_value=({"version": "2.1.332"}, {})), \
                patch.object(controls.time, "sleep"):
            reply = ctrl.run()
        self.assertTrue(reply.get("landedOnHighRisk"))
        self.assertEqual(reply.get("mode"), "bypassPermissions")

        # P0-1b: 无样式捕获使 phase 显示为 draft 但 mode 已到 bypassPermissions 时同样必须报警
        ctrl2 = object.__new__(controls.Control)
        ctrl2.req = {"op": "set-mode", "targetMode": "plan", "expectedMode": "manual"}
        ctrl2.clients = 1
        ctrl2.keys = Mock()
        draft_high = ([], {"phase": "draft", "mode": "bypassPermissions"})
        ctrl2.screen = Mock(side_effect=[before, before] + [draft_high] * 16)
        with patch.object(controls, "read_samples", return_value=({"version": "2.1.332"}, {})), \
                patch.object(controls.time, "sleep"):
            reply2 = ctrl2.run()
        self.assertTrue(reply2.get("landedOnHighRisk"))
        self.assertEqual(reply2.get("mode"), "bypassPermissions")

    def test_workspace_search_paths_matches_substrings_and_skips_vendor_dirs(self):
        ws_spec = importlib.util.spec_from_file_location(
            "workspace_read_mod", Path(__file__).resolve().parents[1] / "resources/remote/workspace-read.py"
        )
        ws = importlib.util.module_from_spec(ws_spec)
        ws_spec.loader.exec_module(ws)
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "src").mkdir()
            (Path(root) / "src" / "ConversationPane.tsx").write_text("", encoding="utf-8")
            (Path(root) / "src" / "App.tsx").write_text("", encoding="utf-8")
            (Path(root) / "node_modules").mkdir()
            (Path(root) / "node_modules" / "ConversationFake.tsx").write_text("", encoding="utf-8")
            if hasattr(ws.os, "O_DIRECTORY"):
                fd = ws.os.open(root, ws.os.O_DIRECTORY | ws.os.O_RDONLY)
                try:
                    res = ws.search_paths(fd, "conv", ws.os.O_DIRECTORY | ws.os.O_RDONLY)
                    self.assertEqual(res["matches"], ["src/ConversationPane.tsx"])
                    res2 = ws.search_paths(fd, "src/app", ws.os.O_DIRECTORY | ws.os.O_RDONLY)
                    self.assertEqual(res2["matches"], ["src/App.tsx"])
                finally:
                    ws.os.close(fd)


class PaginatedModelAndEffortAdoptionTest(unittest.TestCase):
    def test_lowercase_native_menu_key_hints(self):
        footer = "s to use this session only · enter to save · esc to cancel"
        model = ["─────", "Select model", "",
                 "❯ 1.  Default (recommended) ✔  Opus 5.5 · For complex work and everyday tasks",
                 "  2.  Opus 5.5                 For complex work and everyday tasks",
                 "  3.  Fable 5.2                For your toughest challenges",
                 "  4.  Sonnet 5.5               Most efficient for simpler tasks",
                 "  5.  Haiku 5.5                Fastest for quick answers",
                 "  ▸   More models", "● High effort ←/→ to adjust",
                 "↑/↓ to navigate · " + footer]
        self.assertEqual(controls.analyze_screen(model, 0, 0)["phase"], "menu")
        window = controls.menu_window(model, "model")
        self.assertIsNotNone(window)
        self.assertEqual(window["commitKey"], "s")
        self.assertEqual(window["checked"], 0)
        self.assertEqual(controls.menu_data(model, "model")["focusedEffort"], "high")
        self.assertNotIn("focusedEffort", controls.menu_data(model[:-2] + [model[-1]], "model"))
        self.assertNotIn("focusedEffort", controls.menu_data(model[:-1] + ["◈ Max effort ←/→ to adjust", model[-1]], "model"))
        self.assertEqual(window["collapsedMoreNav"], 5)
        ctrl = self._make_ctrl(op="read")
        ctrl.screen = Mock(return_value=(model, controls.analyze_screen(model, 0, 0)))
        self.assertEqual(ctrl.run()["view"]["openMenuField"], "model")
        expanded = [*model[:3], model[3].replace("❯", " "), *model[4:8], "❯ ▸ More models", "enter to expand · esc to cancel"]
        self.assertEqual(controls.menu_window(expanded, "model")["footerKind"], "expand")
        self.assertIsNone(controls.menu_window(model[:-1] + [expanded[-1]], "model"))
        self.assertIsNone(controls.menu_window(model[:-1] + ["enter to save · esc to cancel"], "model"))
        effort = ["─────", "Effort", "         ▲", "    low  high      tab to toggle"]
        for lines, key in [([footer], "s"), (["←/→ to adjust · s to use this session only · enter to save · esc", "to cancel"], "s"),
                           (["enter to use this session only · esc to cancel"], "Enter")]:
            menu = controls.menu_window(effort + lines, "effort")
            self.assertIsNotNone(menu)
            self.assertEqual(menu["commitKey"], key)
            self.assertEqual(menu["checked"], 1)
        self.assertIsNone(controls.menu_window(effort + [footer.replace("s to", "S to")], "effort"))

    scope = "b" * 64

    def setUp(self):
        self.addCleanup(patch.stopall)
        self.sleep = patch.object(controls.time, "sleep").start()
        self.samples = patch.object(controls, "read_samples", return_value=({"version": "2.1.332"}, {})).start()
        self.catalog = patch.object(controls, "deployment_catalog", return_value=(self.scope, "2.1.332", None)).start()

    def _model_items(self):
        return [
            ("Default (recommended)", "Use the default model (currently Opus 5.5) · $4 per Mtok", "Opus 5.5"),
            ("Opus 5.5", "Opus 5.5 · Most capable", "Opus 5.5"),
            ("Fable 5.2", "Fable 5.2 · Reasoning specialist", "Fable 5.2"),
            ("Sonnet 5.5", "Sonnet 5.5 · Balanced daily driver", "Sonnet 5.5"),
            ("Haiku 5.5", "Haiku 5.5 · Fast and lightweight", "Haiku 5.5"),
        ]

    def _render_paged_model(self, cursor, win_start, *, checked=1, style="count"):
        items = self._model_items()
        visible = 3
        win_end = win_start + visible
        more_above = win_start
        more_below = len(items) - win_end
        rows = ["▔" * 112, "  Select model", ""]
        if style == "count" and more_above > 0:
            rows.append(f"  ↑ {more_above} more above")
        for idx in range(win_start, win_end):
            label, desc, _ = items[idx]
            mark = " ✔" if idx == checked else ""
            if idx == cursor:
                gutter = "❯"
            elif style == "glyph" and idx == win_start and more_above > 0:
                gutter = "↑"
            elif style == "glyph" and idx == win_end - 1 and more_below > 0:
                gutter = "↓"
            else:
                gutter = " "
            rows.append(f"  {gutter} {idx + 1}. {label}{mark}  {desc}")
        if style == "count" and more_below > 0:
            rows.append(f"  ↓ {more_below} more below")
        elif style == "ellipsis" and more_below > 0:
            rows.append(f"   … +{more_below} models")
        rows.append("● High effort ←/→ to adjust" if cursor == 3 else "○ Low effort ←/→ to adjust")
        rows.append("  Enter to confirm · " + controls.MENU_END)
        return rows

    def _make_ctrl(self, **req_fields):
        ctrl = object.__new__(controls.Control)
        ctrl.req = dict(sid="test", **req_fields)
        ctrl.clients, ctrl.instance, ctrl.pane, ctrl.cursor = 1, "7", "%8", (2, 3)
        ctrl.generation = "7:123"
        ctrl.started = 1
        ctrl.session_name = "test"
        return ctrl

    def test_mobile_inline_effort_survives_empty_reads_but_not_model_or_process_changes(self):
        adapter = Path(__file__).resolve().parents[1] / "harmonyos/tools/remote/mobile_prompt.py"
        namespace = vars(controls).copy()
        exec(compile(adapter.read_text(), str(adapter), "exec"), namespace)
        mobile = namespace["MobileControl"]
        ctrl = self._make_ctrl(op="select", field="model", includeSnapshot=True)
        ctrl.__class__ = mobile
        ctrl.req["confirmation"] = {"model": "Sonnet 5.5", "at": 20, "generation": ctrl.generation}
        ctrl.context = Mock(return_value=("2.1.332", {"model": "claude-sonnet-5-5"}, None))
        result = ctrl.attach_snapshot({"receipt": "Sonnet 5.5"}, [], {"phase": "idle"}, "high")
        self.assertEqual(result["snapshot"]["view"]["effort"], "high")
        proof = result["snapshot"]["confirmation"]
        ctrl.req = dict(op="read", sid="test", confirmation=proof)

        def read(**sample):
            return ctrl.build_read_payload([], {"phase":"idle"}, sample, {}, 30)

        self.assertEqual(read()["view"]["effort"], "high")
        for sid, model, ts in [("other", "Sonnet 5.5", 25), ("test", "Opus", 25),
                               ("test", "Sonnet 5.5", 19), ("test", "Sonnet 5.5", 31)]:
            self.assertEqual(read(sid=sid, model=model, sample_ts=ts, effort="low")["view"]["effort"], "high")
        newer = read(sid="test", model="Sonnet 5.5", sample_ts=25, effort="low")
        self.assertEqual(newer["view"]["effort"], "low")
        ctrl.req["confirmation"] = newer["confirmation"]
        self.assertEqual(read()["view"]["effort"], "low")
        ctrl.req.update(op="apply", field="effort", includeSnapshot=True)
        explicit = ctrl.attach_snapshot({"receipt":"max"}, [], {"phase":"idle"})
        self.assertEqual(explicit["snapshot"]["view"]["effort"], "max")
        ctrl.req = dict(op="read", sid="test", confirmation=proof)
        ctrl.generation = "7:456"
        self.assertNotIn("effort", read()["view"])
        ctrl.generation = proof["generation"]
        ctrl.context.return_value = ("2.1.332", {"model": "Opus"}, None)
        self.assertNotIn("effort", read()["view"])

    def test_paginated_model_open_apply_and_select_across_all_overflow_styles(self):
        all_labels = [item[0] for item in self._model_items()]
        all_types = [item[2] for item in self._model_items()]
        idle_rows = [
            " ▐▛███▛█   Claude Code v2.1.332",
            "▝▜██████▀  Opus 5.5 with high effort · Claude Max",
            "─" * 105 + " test ─",
            "❯",
            "─" * 112,
            "  opus-5-5 · $0.00 · 5h 0%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]

        for style in ("count", "ellipsis", "glyph"):
            with self.subTest(style=style):
                state = {"mode": "idle", "cursor": 0, "win_start": 0, "notice": ""}

                def adjust_window():
                    if state["cursor"] < state["win_start"]:
                        state["win_start"] = state["cursor"]
                    elif state["cursor"] >= state["win_start"] + 3:
                        state["win_start"] = state["cursor"] - 2

                def send_keys(*keys):
                    if keys == ("M-p",):
                        state["mode"] = "menu"
                        state["cursor"] = 0
                        state["win_start"] = 0
                    elif keys == ("Down",):
                        if state["cursor"] < len(all_labels) - 1:
                            state["cursor"] += 1
                            adjust_window()
                    elif keys == ("Up",):
                        if state["cursor"] > 0:
                            state["cursor"] -= 1
                            adjust_window()
                    elif keys == ("s",):
                        chosen = all_labels[state["cursor"]]
                        state["mode"] = "idle"
                        state["notice"] = f"  Model set to {chosen} for this session only"

                def read_screen(writing=False):
                    if state["mode"] == "idle":
                        rows = list(idle_rows)
                        if state["notice"]:
                            rows.append(state["notice"])
                        return rows, controls.analyze_screen(rows, 2, 3, expected_title="test")
                    rows = self._render_paged_model(state["cursor"], state["win_start"], checked=1, style=style)
                    return rows, controls.analyze_screen(rows, 111, 2)

                # 1. open: 自动滚动收集全部 5 个模型，并还原光标至 checked=1 (Opus 5.5)。
                ctrl_open = self._make_ctrl(op="open", field="model")
                ctrl_open.keys = Mock(side_effect=send_keys)
                ctrl_open.screen = Mock(side_effect=read_screen)
                opened = ctrl_open.run()
                self.assertEqual(opened["menu"]["choices"], all_labels)
                self.assertEqual(opened["menu"]["modelTypes"], all_types)
                self.assertEqual(opened["menu"]["checked"], 1)
                self.assertEqual(opened["menu"]["selected"], 1)
                self.assertEqual(state["cursor"], 1)

                # 2. apply: 选择越出首屏的第 5 项 (Haiku 5.5, index=4)，跨页导航并核验回执。
                ctrl_apply = self._make_ctrl(
                    op="apply", field="model", index=4, revision=opened["menu"]["revision"],
                    totalChoices=5, expectedLabel="Haiku 5.5", expectedModelType="Haiku 5.5",
                    checkedModelType="Opus 5.5",
                )
                ctrl_apply.keys = Mock(side_effect=send_keys)
                ctrl_apply.screen = Mock(side_effect=read_screen)
                applied = ctrl_apply.run()
                self.assertEqual(applied["model"], "Haiku 5.5")
                self.assertIn("Haiku 5.5", applied["receipt"])

                # 3. select: 使用完整缓存直选第 4 项 (Sonnet 5.5)。
                state["notice"] = ""
                ctrl_sel = self._make_ctrl(
                    op="select", field="model", scope=self.scope,
                    choices=all_labels, modelTypes=all_types, label="Sonnet 5.5", includeSnapshot=True,
                )
                ctrl_sel.keys = Mock(side_effect=send_keys)
                ctrl_sel.screen = Mock(side_effect=read_screen)
                selected = ctrl_sel.run()
                self.assertEqual(selected["model"], "Sonnet 5.5")
                self.assertIn("Sonnet 5.5", selected["receipt"])
                snap = selected["snapshot"]["view"]
                self.assertEqual(snap["effort"], "high")
                self.assertGreaterEqual(snap["effortSampledAt"], snap["modelSince"])

    def test_effort_opening_tolerates_post_enter_redraw_and_dim_suggestion_receipt(self):
        upper = "─" * 105 + " test ─"
        lower = "─" * 112
        idle_plain = [
            " ▐▛███▛█   Claude Code v2.1.332",
            "▝▜██████▀  Opus 5.5 with high effort · Claude Max",
            upper,
            '❯\xa0Try "fix typecheck errors"',
            lower,
            "  opus-5-5 · $0.00 · 5h 0%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]
        idle_styled = [*idle_plain[:3], '\x1b[39m❯\xa0\x1b[2mTry "fix typecheck errors"', *idle_plain[4:]]
        idle = (idle_plain, controls.analyze_screen(idle_plain, 2, 3, idle_styled, expected_title="test"))
        partial_echo = ([upper, "❯ /eff", lower], {"phase": "draft"})
        full_echo = (
            [upper, "❯\xa0/effort", lower, "  ❯ /effort  Set the model's effort level"],
            {"phase": "draft"},
        )
        # Enter 之后模拟真实 Ink 瞬态重绘：光标离列 + 输入行清空 + 短暂 busy，随后绘制 Effort 面板。
        cleared_cursor_off = ([upper, "❯", lower], {"phase": "draft"})
        redraw_cursor_zero = ([upper, "❯ /effort", lower], {"phase": "draft"})
        transient_busy = ([upper, "❯", lower, "Esc to interrupt"], {"phase": "busy"})
        effort_rows = [
            "▔" * 112,
            "  Effort",
            "",
            " " * 25 + "Faster                             Smarter",
            " " * 25 + "────────────────────▲─────────────────────      Ultracode  off",
            " " * 25 + "low     medium     high     xhigh      max      Tab to toggle",
            "",
            " " * 32 + "~1.5x the estimated cost of medium (the default)",
            "",
            "  ←/→ to adjust · " + controls.MENU_END,
        ]
        effort_screen = (effort_rows, controls.analyze_screen(effort_rows, 111, 4))

        ctrl = self._make_ctrl(op="open", field="effort")
        ctrl.keys = Mock()
        # screen 顺序: run初读(idle) + open再读(idle) + partial_echo + full_echo + 3瞬态帧 + effort_screen
        seq = [
            (idle, (2, 3)),
            (idle, (2, 3)),
            (partial_echo, (6, 1)),
            (full_echo, (9, 1)),
            (redraw_cursor_zero, (0, 1)),
            (cleared_cursor_off, (0, 1)),
            (transient_busy, (2, 1)),
            (effort_screen, (111, 4)),
        ]
        pos = {"i": 0}

        def next_screen(writing=False):
            frame, cur = seq[min(pos["i"], len(seq) - 1)]
            pos["i"] += 1
            ctrl.cursor = cur
            return frame

        ctrl.screen = Mock(side_effect=next_screen)
        opened = ctrl.run()
        self.assertEqual(opened["menu"]["choices"], ["low", "medium", "high", "xhigh", "max"])
        self.assertEqual(opened["menu"]["selected"], 2)
        self.assertEqual(ctrl.keys.call_args_list, [call("-l", "/effort"), call("Enter")])

        # 验证 /effort 切换后回到带淡色建议的新会话 idle 时，能跳过 prompt_y 准确命中 /effort 回执。
        medium_rows = list(effort_rows)
        medium_rows[4] = " " * 25 + "──────────▲───────────────────────────────      Ultracode  off"
        after_plain = [
            "❯ /effort",
            "  ⎿ \xa0Set effort level to medium (this session only)",
            upper,
            '❯\xa0Try "fix typecheck errors"',
            lower,
            "  opus-5-5 · $0.00 · 5h 0%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]
        after_styled = [*after_plain[:3], '\x1b[39m❯\xa0\x1b[2mTry "fix typecheck errors"', *after_plain[4:]]
        after_idle = (after_plain, controls.analyze_screen(after_plain, 2, 3, after_styled, expected_title="test"))

        ctrl_apply = self._make_ctrl(op="apply", field="effort", index=1, revision=opened["menu"]["revision"])
        ctrl_apply.keys = Mock()
        apply_seq = [
            (effort_screen, (111, 4)),
            (effort_screen, (111, 4)),
            (effort_screen, (111, 4)),
            ((medium_rows, controls.analyze_screen(medium_rows, 111, 4)), (111, 4)),
            ((medium_rows, controls.analyze_screen(medium_rows, 111, 4)), (111, 4)),
            (after_idle, (2, 3)),
        ]
        pos2 = {"i": 0}

        def next_apply_screen(writing=False):
            frame, cur = apply_seq[min(pos2["i"], len(apply_seq) - 1)]
            pos2["i"] += 1
            ctrl_apply.cursor = cur
            return frame

        ctrl_apply.screen = Mock(side_effect=next_apply_screen)
        applied = ctrl_apply.run()
        self.assertEqual(applied["receipt"], "medium")
        self.assertEqual(ctrl_apply.keys.call_args_list, [call("Left"), call("s")])

    def test_read_reports_open_menu_field_and_open_adopts_already_open_effort_menu(self):
        effort_rows = [
            "▔" * 112,
            "  Effort",
            "",
            " " * 25 + "────────────────────▲─────────────────────      Ultracode  off",
            " " * 25 + "low     medium     high     xhigh      max      Tab to toggle",
            "",
            "  ←/→ to adjust · " + controls.MENU_END,
        ]
        effort_view = controls.analyze_screen(effort_rows, 111, 3)

        # 1. op=read 应识别已打开的 Effort 菜单并上报 openMenuField='effort'。
        ctrl_read = self._make_ctrl(op="read")
        ctrl_read.screen = Mock(return_value=(effort_rows, effort_view))
        read_res = ctrl_read.run()
        self.assertEqual(read_res["view"]["phase"], "menu")
        self.assertEqual(read_res["view"]["openMenuField"], "effort")

        # 2. op=open(field='effort') 在终端已处于 Effort 菜单时直接接管，不重复发送 /effort。
        ctrl_adopt = self._make_ctrl(op="open", field="effort")
        ctrl_adopt.keys = Mock()
        ctrl_adopt.screen = Mock(return_value=(effort_rows, effort_view))
        adopted = ctrl_adopt.run()
        self.assertEqual(adopted["menu"]["choices"], ["low", "medium", "high", "xhigh", "max"])
        self.assertEqual(adopted["menu"]["selected"], 2)
        ctrl_adopt.keys.assert_not_called()

        # 3. op=open(field='model') 在终端处于 Effort 菜单时不得错误接管。
        ctrl_wrong = self._make_ctrl(op="open", field="model")
        ctrl_wrong.keys = Mock()
        ctrl_wrong.screen = Mock(return_value=(effort_rows, effort_view))
        with self.assertRaisesRegex(controls.NativeOnly, "空闲输入状态"):
            ctrl_wrong.run()
        ctrl_wrong.keys.assert_not_called()

        # 4. session-only 页脚 (Enter to use this session only · Esc to cancel) 识别为 commitKey='Enter'。
        session_only_rows = [*effort_rows[:-1], "  ←/→ to adjust · " + controls.MENU_END_SESSION_ONLY]
        parsed = controls.menu_data(session_only_rows, "effort")
        self.assertEqual(parsed["choices"], ["low", "medium", "high", "xhigh", "max"])
        self.assertEqual(parsed["commitKey"], "Enter")

    def test_more_models_collapsible_expansion_on_tall_and_short_terminals(self):
        # 复现 Claude Code v2.1.332 新会话默认将 Sonnet/Haiku 折叠在 "▸ More models" 后的完整交互链路：
        # 覆盖高屏（无 ↓ N more，直接可见 ▸ More models）与 112x26 短屏（▸ More models 藏在 ↓ 1 more 之后），
        # 以及展开后编号续编（5./6.）与跳过折叠行编号（4./5.）两种格式。
        primary = self._model_items()[:3]   # Default, Opus 5.5, Fable 5.2
        overflow = self._model_items()[3:]  # Sonnet 5.5, Haiku 5.5
        all_labels = [item[0] for item in self._model_items()]
        all_types = [item[2] for item in self._model_items()]
        idle_rows = [
            " ▐▛███▛█   Claude Code v2.1.332",
            "▝▜██████▀  Opus 5.5 with high effort · Claude Max",
            "─" * 105 + " test ─",
            "❯",
            "─" * 112,
            "  opus-5-5 · $0.00 · 5h 0%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]

        for visible_rows, count_toggle_in_num in ((10, True), (3, True), (3, False)):
            with self.subTest(visible_rows=visible_rows, count_toggle_in_num=count_toggle_in_num):
                state = {"mode": "idle", "expanded": False, "cursor": 1, "win_start": 0, "notice": ""}

                def current_options():
                    opts = [("model", item) for item in primary]
                    opts.append(("more_expanded" if state["expanded"] else "more_collapsed", None))
                    if state["expanded"]:
                        opts.extend(("model", item) for item in overflow)
                    return opts

                def clamp_window():
                    opts = current_options()
                    vis = min(visible_rows, len(opts))
                    if state["cursor"] < state["win_start"]:
                        state["win_start"] = state["cursor"]
                    elif state["cursor"] >= state["win_start"] + vis:
                        state["win_start"] = state["cursor"] - vis + 1
                    state["win_start"] = max(0, min(state["win_start"], max(0, len(opts) - vis)))

                def render_menu():
                    opts = current_options()
                    vis = min(visible_rows, len(opts))
                    ws = state["win_start"]
                    we = ws + vis
                    rows = ["▔" * 112, "  Select model", ""]
                    if ws > 0:
                        rows.append(f"  ↑ {ws} more above")
                    for nav in range(ws, we):
                        kind, payload = opts[nav]
                        gutter = "❯" if nav == state["cursor"] else " "
                        if kind == "model":
                            label, desc, _ = payload
                            mark = " ✔" if nav == 1 else ""
                            display_num = nav + 1 if (count_toggle_in_num or nav < 3) else nav
                            rows.append(f"  {gutter} {display_num}. {label}{mark}  {desc}")
                        elif kind == "more_collapsed":
                            rows.append(f"  {gutter} ▸ More models")
                        else:
                            rows.append(f"  {gutter} ▾ More models")
                    if we < len(opts):
                        rows.append(f"  ↓ {len(opts) - we} more below")
                    focused_kind = opts[state["cursor"]][0]
                    if focused_kind == "more_collapsed":
                        rows.append("  " + controls.MENU_END_EXPAND)
                    elif focused_kind == "more_expanded":
                        rows.append("  " + controls.MENU_END_COLLAPSE)
                    else:
                        rows.append("  " + controls.MENU_END)
                    return rows

                def send_keys(*keys):
                    opts = current_options()
                    if keys == ("M-p",):
                        state.update(mode="menu", expanded=False, cursor=1, win_start=0)
                    elif keys == ("Down",):
                        if state["cursor"] < len(opts) - 1:
                            state["cursor"] += 1
                            clamp_window()
                    elif keys == ("Up",):
                        if state["cursor"] > 0:
                            state["cursor"] -= 1
                            clamp_window()
                    elif keys == ("Enter",):
                        # 仅允许在聚焦于 ▸ More models 时收到 Enter！若对普通模型发送 Enter 立即失败。
                        self.assertEqual(opts[state["cursor"]][0], "more_collapsed")
                        state["expanded"] = True
                        # 模拟 scrollFocusToMiddleOnOptionsChange 居中折叠行
                        state["win_start"] = max(0, state["cursor"] - (visible_rows // 2))
                        clamp_window()
                    elif keys == ("s",):
                        kind, payload = opts[state["cursor"]]
                        self.assertEqual(kind, "model")
                        state["mode"] = "idle"
                        state["notice"] = f"  Model set to {payload[0]} for this session only"

                def read_screen(writing=False):
                    if state["mode"] == "idle":
                        rows = list(idle_rows)
                        if state["notice"]:
                            rows.append(state["notice"])
                        return rows, controls.analyze_screen(rows, 2, 3, expected_title="test")
                    rows = render_menu()
                    return rows, controls.analyze_screen(rows, 111, 2)

                # 1. open: 自动展开 ▸ More models 并返回完整 5 个模型（不含 "More models"），返回 navIndices=[0,1,2,4,5]。
                ctrl_open = self._make_ctrl(op="open", field="model")
                ctrl_open.keys = Mock(side_effect=send_keys)
                ctrl_open.screen = Mock(side_effect=read_screen)
                opened = ctrl_open.run()
                self.assertEqual(opened["menu"]["choices"], all_labels)
                self.assertEqual(opened["menu"]["modelTypes"], all_types)
                self.assertEqual(opened["menu"]["checked"], 1)
                self.assertEqual(opened["menu"]["selected"], 1)
                self.assertEqual(opened["navIndices"], [0, 1, 2, 4, 5])
                self.assertEqual(opened["totalNav"], 6)
                self.assertEqual(state["cursor"], 1)
                self.assertTrue(state["expanded"])

                # 2. apply: 跨过 ▾ More models (nav=3) 切换至 Sonnet 5.5 (choice=3 -> targetNav=4)。
                ctrl_apply = self._make_ctrl(
                    op="apply", field="model", index=3, targetNav=4, totalNav=6,
                    revision=opened["menu"]["revision"], expectedLabel="Sonnet 5.5",
                    expectedModelType="Sonnet 5.5", checkedModelType="Opus 5.5",
                )
                ctrl_apply.keys = Mock(side_effect=send_keys)
                ctrl_apply.screen = Mock(side_effect=read_screen)
                applied = ctrl_apply.run()
                self.assertEqual(applied["model"], "Sonnet 5.5")
                self.assertIn("Sonnet 5.5", applied["receipt"])

                # 3. select: 从已缓存完整 5 项目录直选 Haiku 5.5（重新打开折叠菜单 -> 自动展开 -> 定位 nav=5 -> s）。
                state["notice"] = ""
                ctrl_sel = self._make_ctrl(
                    op="select", field="model", scope=self.scope,
                    choices=all_labels, modelTypes=all_types, label="Haiku 5.5",
                )
                ctrl_sel.keys = Mock(side_effect=send_keys)
                ctrl_sel.screen = Mock(side_effect=read_screen)
                selected = ctrl_sel.run()
                self.assertEqual(selected["model"], "Haiku 5.5")
                self.assertIn("Haiku 5.5", selected["receipt"])

        # 安全校验：页脚为 Enter to expand 但焦点不在 ▸ More models 时必须拒绝。
        bad_expand = ["▔" * 80, "  Select model", "  ❯ 1. Opus 5.5", "  ▸ More models", "  " + controls.MENU_END_EXPAND]
        self.assertIsNone(controls.menu_data(bad_expand, "model"))

    def test_effort_hint_bearing_overline_narrow_wrapped_footer_and_above_fence_badge(self):
        # 1. 顶部横线内嵌提示文本（ctrl+y to paste deleted text）且 68 列窄屏折行页脚时仍能准确解析 Effort 菜单。
        narrow_rows = [
            "▔" * 35 + " ctrl+y to paste deleted text ▔▔▔",
            "  Effort",
            "",
            "    Faster                             Smarter",
            "    ──────────────────────────────▲───────────      Ultracode  off",
            "    low     medium     high     xhigh      max      Tab to toggle",
            "",
            "  ←/→ to adjust · s to use this session only · Enter to save · Esc",
            "  to cancel",
        ]
        parsed = controls.menu_data(narrow_rows, "effort")
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["choices"], ["low", "medium", "high", "xhigh", "max"])
        self.assertEqual(parsed["selected"], 3)
        self.assertEqual(parsed.get("commitKey", "s"), "s")
        # 2. analyze_screen 应将两行折行页脚判定为 phase='menu'，避免漏判。
        narrow_view = controls.analyze_screen(narrow_rows, 67, 4)
        self.assertEqual(narrow_view["phase"], "menu")
        # 3. 含 ▲ 指针的滑块线绝不能被误判为顶部分割线。
        slider_only = [
            "    ────────────────────▲─────────────────────      Ultracode  off",
            "    low     medium     high     xhigh      max      Tab to toggle",
            "  ←/→ to adjust · " + controls.MENU_END,
        ]
        self.assertIsNone(controls.menu_data(slider_only, "effort"))
        # 4. v2.1.332 位于上边框之上的强度徽章（带 Auto-update failed 尾注）应被 analyze_screen 读取。
        idle_with_badge = [
            "  ◈ max · /effort · ✘ Auto-update failed · Try claude doctor",
            "─" * 105 + " test ─",
            "❯",
            "─" * 112,
            "  opus-5-5 · $0.00 · 5h 0%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
        ]
        badge_view = controls.analyze_screen(idle_with_badge, 2, 2, expected_title="test")
        self.assertEqual(badge_view["phase"], "idle")
        self.assertEqual(badge_view["effort"], "max")

    def test_effort_above_prompt_hint_wider_scan_and_select_adopts_open_menu(self):
        # 1. 上方补全列表中 /code-review 折行把 ❯ /effort 顶到 y-4 时，open_menu 仍能识别提示并提交 Enter。
        upper = "─" * 89 + " test ─"
        lower = "─" * 96
        draft_rows = [
            "  ❯ /effort                      Set the model's effort level",
            "    /code-review                 Code review a pull request (may wrap",
            "                                 across two lines on 96-col pane)",
            upper,
            "❯\xa0/effort",
            lower,
            "  opus-5-5 · $0.00 · 5h 0%",
        ]
        effort_rows = [
            "▔" * 96,
            "  Effort",
            "",
            " " * 15 + "────────────────────▲─────────────────────      Ultracode  off",
            " " * 15 + "low     medium     high     xhigh      max      Tab to toggle",
            "",
            "  ←/→ to adjust · " + controls.MENU_END,
        ]
        idle_rows = [upper, "❯", lower, "  opus-5-5 · $0.00 · 5h 0%"]
        ctrl_open = self._make_ctrl(op="open", field="effort")
        ctrl_open.keys = Mock()
        ctrl_open.cursor = (9, 4)
        idle_frame = (idle_rows, controls.analyze_screen(idle_rows, 2, 1, expected_title="test"))
        draft_frame = (draft_rows, controls.analyze_screen(draft_rows, 9, 4, expected_title="test"))
        menu_frame = (effort_rows, controls.analyze_screen(effort_rows, 95, 3))
        ctrl_open.screen = Mock(side_effect=[idle_frame, idle_frame, draft_frame, menu_frame])
        opened = ctrl_open.run()
        self.assertEqual(opened["menu"]["choices"], ["low", "medium", "high", "xhigh", "max"])
        self.assertEqual(ctrl_open.keys.call_args_list, [call("-l", "/effort"), call("Enter")])

        # 2. op=select 遇到终端已打开的 Effort 菜单时直接接管并应用目标强度，不重复发 /effort；
        #    且即使完整回滚区里早已存在同名旧回执，新回执（即使把旧回执顶出满缓冲）也能通过校验。
        xhigh_rows = list(effort_rows)
        xhigh_rows[3] = " " * 15 + "──────────────────────────────▲───────────      Ultracode  off"
        max_rows = list(effort_rows)
        max_rows[3] = " " * 15 + "────────────────────────────────────────▲─      Ultracode  off"
        after_rows = [
            "❯ /effort",
            "  ⎿ \xa0Set effort level to max (this session only)",
            "  ◈ max · /effort",
            upper,
            "❯",
            lower,
            "  opus-5-5 · $0.00 · 5h 0%",
        ]
        ctrl_sel = self._make_ctrl(
            op="select",
            field="effort",
            scope=self.scope,
            choices=["low", "medium", "high", "xhigh", "max"],
            label="max",
        )
        ctrl_sel.keys = Mock()
        ctrl_sel.cursor = (95, 3)
        after_frame = (after_rows, controls.analyze_screen(after_rows, 2, 4, expected_title="test"))
        xhigh_frame = (xhigh_rows, controls.analyze_screen(xhigh_rows, 95, 3))
        max_frame = (max_rows, controls.analyze_screen(max_rows, 95, 3))
        ctrl_sel.screen = Mock(side_effect=[menu_frame, menu_frame, menu_frame, menu_frame, xhigh_frame, max_frame, max_frame, after_frame])
        # 模拟满 scrollback 中旧回执数量在提交前后保持不变（旧的刚好滚出顶部），但尾部新增了本次回执。
        old_scroll = ["❯ /effort", "  ⎿  Set effort level to max (this session only)", *effort_rows]
        new_scroll = ["other line", *after_rows]
        ctrl_sel.full_screen = Mock(side_effect=[old_scroll, new_scroll])
        selected = ctrl_sel.run()
        self.assertEqual(selected["receipt"], "max")
        self.assertEqual(ctrl_sel.keys.call_args_list, [call("Right"), call("Right"), call("s")])

    def test_shared_quiet_peer_allows_effort_blocks_high_risk_and_supports_detach_peers(self):
        token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        sid = "01234567-89ab-4cde-8fab-0123456789ab"
        session = "ttmux-claude--" + sid
        ident = "10001:$3:1796118957"
        req = {"identity": ident, "session": session, "sid": sid, "token": token}

        def fake_read_text(path_obj):
            p = str(path_obj)
            if "5001" in p:
                return "Name:\ttmux\nPPid:\t4201\n"
            return "Name:\ttmux\nPPid:\t4202\n"

        def fake_args(pid):
            if pid == "4201":
                return ["python3", "/usr/local/bin/serversync-session", "launch", "managed", sid, token, "/opt/claude-code/workspace"]
            return ["python3", "/usr/local/bin/serversync-session", "attach", "managed", sid, "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"]

        # 1. 对端已静默 120s -> peers_quiet=True, peer_idle_sec=120
        rows_quiet = "\n".join([
            f"{ident}|{session}|5001|%3|/dev/pts/18|1000",
            f"{ident}|{session}|5002|%3|/dev/pts/19|880",
        ])
        with patch.object(controls, "tmux", return_value=rows_quiet), \
             patch.object(controls.Path, "read_text", fake_read_text), \
             patch.object(controls, "arguments", side_effect=fake_args), \
             patch.object(controls.time, "time", return_value=1000):
            pane, total, info = controls._client_proof_detail(req, "=" + session + ":")
        self.assertEqual((pane, total), ("%3", 2))
        self.assertTrue(info["peers_quiet"])
        self.assertEqual(info["peer_idle_sec"], 120)
        self.assertEqual(info["self_tty"], "/dev/pts/18")
        self.assertEqual(info["peers"], [{"pid": "5002", "tty": "/dev/pts/19", "activity": 880}])

        # 2. 对端 1s 前刚有按键活动 -> peers_quiet=False
        rows_active = "\n".join([
            f"{ident}|{session}|5001|%3|/dev/pts/18|1000",
            f"{ident}|{session}|5002|%3|/dev/pts/19|999",
        ])
        with patch.object(controls, "tmux", return_value=rows_active), \
             patch.object(controls.Path, "read_text", fake_read_text), \
             patch.object(controls, "arguments", side_effect=fake_args), \
             patch.object(controls.time, "time", return_value=1000):
            _, _, active_info = controls._client_proof_detail(req, "=" + session + ":")
        self.assertFalse(active_info["peers_quiet"])
        self.assertEqual(active_info["peer_idle_sec"], 1)

        # 3. 共享静默时 op=open(effort) 放行，高危 set-mode(bypassPermissions) 仍硬拦截；对端活跃时拒绝 open
        effort_rows = [
            "▔" * 96, "  Effort", "",
            " " * 15 + "────────────────────▲─────────────────────      Ultracode  off",
            " " * 15 + "low     medium     high     xhigh      max      Tab to toggle",
            "", "  ←/→ to adjust · " + controls.MENU_END,
        ]
        effort_frame = (effort_rows, controls.analyze_screen(effort_rows, 95, 3))
        ctrl_shared_open = self._make_ctrl(op="open", field="effort")
        ctrl_shared_open.clients = 2
        ctrl_shared_open.peers_quiet = True
        ctrl_shared_open.peers = [{"pid": "5002", "tty": "/dev/pts/19", "activity": 880}]
        ctrl_shared_open.screen = Mock(return_value=effort_frame)
        opened = ctrl_shared_open.run()
        self.assertEqual(opened["menu"]["choices"], ["low", "medium", "high", "xhigh", "max"])

        ctrl_active_open = self._make_ctrl(op="open", field="effort")
        ctrl_active_open.clients = 2
        ctrl_active_open.peers_quiet = False
        ctrl_active_open.peers = [{"pid": "5002", "tty": "/dev/pts/19", "activity": 999}]
        ctrl_active_open.screen = Mock(return_value=effort_frame)
        with self.assertRaisesRegex(controls.NativeOnly, "活跃输入"):
            ctrl_active_open.run()

        ctrl_high_risk = self._make_ctrl(op="set-mode", targetMode="bypassPermissions", confirmedHighRisk=True)
        ctrl_high_risk.clients = 2
        ctrl_high_risk.peers_quiet = True
        ctrl_high_risk.peers = [{"pid": "5002", "tty": "/dev/pts/19", "activity": 880}]
        ctrl_high_risk.screen = Mock(return_value=(["──────", "❯", "──────", "⏸ plan mode on"], {"phase": "idle", "mode": "plan"}))
        with self.assertRaisesRegex(controls.NativeOnly, "多端共享时禁止直接切换完全访问"):
            ctrl_high_risk.run()

        # 4. op=detach-peers 仅断开静默对端 TTY，绝不断开本端 self_tty
        ctrl_detach = self._make_ctrl(op="detach-peers")
        ctrl_detach.clients = 2
        ctrl_detach.peers_quiet = True
        ctrl_detach.self_tty = "/dev/pts/18"
        ctrl_detach.peers = [{"pid": "5002", "tty": "/dev/pts/19", "activity": 880}]
        idle_frame = (["──────", "❯", "──────", "⏸ plan mode on"], {"phase": "idle", "mode": "plan"})
        ctrl_detach.screen = Mock(return_value=idle_frame)
        detached_calls = []
        with patch.object(controls, "tmux", side_effect=lambda *a: (detached_calls.append(a), "")[1]), \
             patch.object(ctrl_detach, "_probe_clients", return_value=("%3", 1)):
            res = ctrl_detach.run()
        self.assertEqual(res["detached"], 1)
        self.assertEqual(detached_calls, [("detach-client", "-t", "/dev/pts/19")])

    def test_discover_commands_priority_and_plugins(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            home = root / "home"
            config = home / ".claude"
            workspace = root / "workspace"
            proj = workspace / "demo"

            # 1. 项目级技能（应覆盖同名用户技能）与项目命令
            proj_skill = proj / ".claude" / "skills" / "ppt-master"
            proj_skill.mkdir(parents=True)
            (proj_skill / "SKILL.md").write_text(
                "---\nname: ppt-master\ndescription: >\n  Project override\n  slide generator\n---\nBody\n",
                encoding="utf-8",
            )
            proj_cmd = proj / ".claude" / "commands" / "deploy"
            proj_cmd.mkdir(parents=True)
            (proj_cmd / "staging.md").write_text(
                "---\ndescription: Deploy staging\n---\nRun deploy\n",
                encoding="utf-8",
            )

            # 2. 用户级直接技能、synced 技能与 ~/.agents/skills
            user_dup = config / "skills" / "ppt-master"
            user_dup.mkdir(parents=True)
            (user_dup / "SKILL.md").write_text("---\nname: ppt-master\ndescription: User version\n---\n", encoding="utf-8")

            user_anim = config / "skills" / "music-animation"
            user_anim.mkdir(parents=True)
            (user_anim / "SKILL.md").write_text("---\nname: music-animation\ndescription: \"Make animations\"\n---\n", encoding="utf-8")

            synced_pdf = config / "skills" / "synced" / "group1" / "pdf"
            synced_pdf.mkdir(parents=True)
            (synced_pdf / "SKILL.md").write_text("---\nname: pdf\ndescription: Handle PDF files\n---\n", encoding="utf-8")

            agent_skill = home / ".agents" / "skills" / "open-kimi-ppt"
            agent_skill.mkdir(parents=True)
            (agent_skill / "SKILL.md").write_text("---\nname: open-kimi-ppt\ndescription: Kimi PPT helper\n---\n", encoding="utf-8")

            # 3. 插件技能：仅扫描 enabledPlugins=true，跳过已禁用插件
            enabled_dir = config / "plugins" / "cache" / "mp" / "superpowers" / "1.0.0"
            (enabled_dir / ".claude-plugin").mkdir(parents=True)
            (enabled_dir / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": "superpowers"}), encoding="utf-8")
            (enabled_dir / "skills" / "brainstorming").mkdir(parents=True)
            (enabled_dir / "skills" / "brainstorming" / "SKILL.md").write_text(
                "---\nname: brainstorming\ndescription: Ideate before coding\n---\n",
                encoding="utf-8",
            )
            disabled_dir = config / "plugins" / "cache" / "mp" / "hidden" / "1.0.0"
            (disabled_dir / "skills" / "secret").mkdir(parents=True)
            (disabled_dir / "skills" / "secret" / "SKILL.md").write_text(
                "---\nname: secret\ndescription: Should not appear\n---\n",
                encoding="utf-8",
            )
            (config / "settings.json").write_text(
                json.dumps({"enabledPlugins": {"superpowers@mp": True, "hidden@mp": False}}),
                encoding="utf-8",
            )
            (config / "plugins" / "installed_plugins.json").write_text(
                json.dumps({
                    "plugins": {
                        "superpowers@mp": [{"installPath": "/home/node/.claude/plugins/cache/mp/superpowers/1.0.0"}],
                        "hidden@mp": [{"installPath": "/home/node/.claude/plugins/cache/mp/hidden/1.0.0"}],
                    }
                }),
                encoding="utf-8",
            )

            with patch.dict(controls.MOUNTS, {"/workspace": workspace}):
                result = controls.host_probe({
                    "op": "list-commands",
                    "config": str(config),
                    "project": "/workspace/demo",
                })

            by_name = {item["name"]: item for item in result["skills"]}
            self.assertEqual(by_name["ppt-master"]["source"], "project")
            self.assertEqual(by_name["ppt-master"]["description"], "Project override slide generator")
            self.assertEqual(by_name["music-animation"]["source"], "user")
            self.assertEqual(by_name["open-kimi-ppt"]["source"], "user")
            self.assertEqual(by_name["pdf"]["source"], "synced")
            self.assertEqual(by_name["superpowers:brainstorming"]["source"], "plugin")
            self.assertEqual(by_name["superpowers:brainstorming"]["plugin"], "superpowers")
            self.assertNotIn("hidden:secret", by_name)

            cmds = {item["name"]: item for item in result["commands"]}
            self.assertEqual(cmds["deploy:staging"]["source"], "project")
            self.assertEqual(cmds["deploy:staging"]["description"], "Deploy staging")

    def test_named_session_busy_input_and_background_agent_footer_detection(self):
        title = "示例解析会话"
        top = "─" * 20 + " " + title + " ─"
        bottom = "─" * controls.display_width(top)
        busy_named = [top, "❯", bottom, "esc to interrupt · 2 background agents"]
        view = controls.analyze_screen(busy_named, 2, 1, expected_title=title)
        self.assertEqual(view["phase"], "busy")
        self.assertEqual(view.get("nativeInput"), "busy")
        self.assertEqual(view.get("backgroundTasks"), "2 个后台子 Agent 运行中")

        stop_hint = [
            " Do you want to proceed?",
            " ❯ 1. Yes",
            "   2. No",
            " ↑ 61 more lines",
            " Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents",
        ]
        view2 = controls.analyze_screen(stop_hint, 2, 1)
        self.assertEqual(view2["phase"], "approval")
        self.assertEqual(view2.get("backgroundTasks"), "后台子 Agent 运行中")

    def test_client_proof_detaches_stale_self_prior_tokens(self):
        cur_tok = "11111111-1111-4111-8111-111111111111"
        old_tok = "22222222-2222-4222-8222-222222222222"
        sid = "33333333-3333-4333-8333-333333333333"
        now = int(controls.time.time())
        rows = "\n".join([
            f"1:$1:10|ttmux-claude--{sid}|100|%1|/dev/pts/4|{now}",
            f"1:$1:10|ttmux-claude--{sid}|101|%1|/dev/pts/3|{now - 2}",
        ])
        detached = []

        def fake_tmux(*args):
            if args[0] == "list-clients":
                return rows
            if args[0] == "detach-client":
                detached.append(args[2])
                return ""
            return ""

        def fake_read_text(self_path, *args, **kwargs):
            s = str(self_path)
            if s.endswith("/100/status"):
                return "Name:\ttmux\nPPid:\t200\n"
            if s.endswith("/101/status"):
                return "Name:\ttmux\nPPid:\t201\n"
            raise OSError("missing")

        def fake_arguments(pid):
            if pid == "200":
                return ["python3", "/usr/local/bin/serversync-session", "attach", "managed", sid, cur_tok]
            if pid == "201":
                return ["python3", "/usr/local/bin/serversync-session", "attach", "managed", sid, old_tok]
            return []

        req = {
            "sid": sid,
            "identity": "1:$1:10",
            "session": f"ttmux-claude--{sid}",
            "token": cur_tok,
            "priorTokens": [old_tok],
        }
        with patch.object(controls, "tmux", side_effect=fake_tmux), \
             patch.object(controls.Path, "read_text", fake_read_text), \
             patch.object(controls, "arguments", side_effect=fake_arguments):
            pane, total, info = controls._client_proof_detail(req, "=sess:")
        self.assertEqual(pane, "%1")
        self.assertEqual(total, 1)
        self.assertTrue(info["peers_quiet"])
        self.assertEqual(info["peers"], [])
        self.assertEqual(detached, ["/dev/pts/3"])

    def test_detach_peers_force_bypasses_quiet_wait(self):
        ctrl = self._make_ctrl(op="detach-peers", force=True)
        ctrl.clients = 2
        ctrl.peers_quiet = False
        ctrl.self_tty = "/dev/pts/18"
        ctrl.peers = [{"pid": "5002", "tty": "/dev/pts/19", "activity": 999}]
        ctrl.screen = Mock(side_effect=AssertionError("force detach without snapshot should not require screen"))
        detached_calls = []
        with patch.object(controls, "tmux", side_effect=lambda *a: (detached_calls.append(a), "")[1]), \
             patch.object(ctrl, "_probe_clients", return_value=("%3", 1)):
            res = ctrl.run()
        self.assertEqual(res["detached"], 1)
        self.assertEqual(res["receipt"], "detached:1")
        self.assertEqual(detached_calls, [("detach-client", "-t", "/dev/pts/19")])

    def test_host_confirm_requires_complete_handoff_evidence(self):
        sid = "44444444-4444-4444-8444-444444444444"
        token = "55555555-5555-4555-8555-555555555555"
        session = f"ttmux-claude--{sid}"
        req = {"op": "host-confirm", "runtime": "managed", "sid": sid, "token": token, "detachPeers": True}
        me = f"100\t1:$1:10\t{session}\t/dev/pts/10"
        peer = f"101\t1:$1:10\t{session}\t/dev/pts/11"
        second = f"103\t1:$1:10\t{session}\t/dev/pts/13"
        other = "102\t1:$2:20\tother\t/dev/pts/12"
        matched = ["python3", controls.SESSION_ENTRY_BIN, "attach", "managed", sid, token]
        missing = {"confirmed": True, "detachedPeers": 0, "peersDetachComplete": False}
        for label, rows, after, own_pids, outcomes, complete, metadata in [
            ("alone", [me, other], None, [100], [], True, True),
            ("handoff", [me, peer, other], [me, other], [100], [0], True, True),
            ("list failed", 1, None, [100], [], False, False),
            ("list timed out", controls.subprocess.TimeoutExpired("tmux", 4), None, [100], [], False, False),
            ("no self", [me, peer], None, [], [], False, False),
            ("ambiguous token", [me, peer], None, [100, 101], [], False, False),
            ("incomplete row", [me, "101\tunknown"], None, [100], [], False, False),
            ("missing self tty", [me.rsplit("\t", 1)[0] + "\t", peer], None, [100], [], False, True),
            ("missing peer tty", [me, peer.rsplit("\t", 1)[0] + "\t"], None, [100], [], False, True),
            ("partial detach", [me, peer, second], None, [100], [0, 1], False, True),
            ("no detach receipt", [me, peer], None, [100], [OSError("lost")], False, True),
            ("peer joined", [me, peer], [me, second], [100], [0], False, True),
            ("recheck failed", [me, peer], 1, [100], [0], False, True),
        ]:
            with self.subTest(label=label):
                listings = iter([rows] if after is None else [rows, after])
                attempts = []
                replies = iter(outcomes)

                def fake_run(cmd, **kwargs):
                    if cmd == [controls.SESSION_ENTRY_BIN, "confirmed", "managed", sid, token]:
                        return SimpleNamespace(returncode=0)
                    if cmd[:4] == ["tmux", "-L", "default", "list-clients"]:
                        listed = next(listings)
                        if isinstance(listed, BaseException):
                            raise listed
                        if isinstance(listed, int):
                            return SimpleNamespace(returncode=listed, stdout="")
                        return SimpleNamespace(returncode=0, stdout="\n".join(listed))
                    self.assertEqual(cmd[:5], ["tmux", "-L", "default", "detach-client", "-t"])
                    attempts.append(cmd[5])
                    outcome = next(replies)
                    if isinstance(outcome, BaseException):
                        raise outcome
                    return SimpleNamespace(returncode=outcome)

                def stat(path):
                    pid = int(path.parent.name)
                    return f"{pid} (tmux) S {pid+100}"

                with patch.object(controls.subprocess, "run", side_effect=fake_run), \
                     patch.object(controls.Path, "read_text", stat), \
                     patch.object(controls, "arguments", side_effect=lambda p: matched if int(p)-100 in own_pids else ["tmux"]):
                    res = controls.host_probe(req)
                expected = dict(missing, detachedPeers=outcomes.count(0), peersDetachComplete=complete)
                if metadata:
                    expected.update(identity="1:$1:10", session=session)
                self.assertEqual(res, expected)
                self.assertEqual(attempts, ["/dev/pts/11", "/dev/pts/13"][:len(outcomes)])
        with patch.object(controls.subprocess, "run", return_value=SimpleNamespace(returncode=1)) as run:
            self.assertEqual(controls.host_probe(req), {"confirmed": False})
            run.assert_called_once()

    def test_host_probe_list_sessions_incremental_and_ensure_validation(self):
        import tempfile
        sid = "11111111-2222-4333-8444-555555555555"
        cache = controls.WorkerCache()
        with tempfile.TemporaryDirectory() as td:
            proj = Path(td) / "projects" / "demo"
            proj.mkdir(parents=True)
            jsonl = proj / f"{sid}.jsonl"
            jsonl.write_text(
                json.dumps({"type": "custom-title", "sessionId": sid, "customTitle": "加速测试会话"}) + "\n" +
                json.dumps({"type": "user", "sessionId": sid, "cwd": "/workspace/demo", "message": {"content": "请检查构建速度"}}) + "\n",
                encoding="utf-8",
            )
            first = controls.host_probe({"op": "list-sessions", "config": td}, cache=cache)
            self.assertEqual(len(first["sessions"]), 1)
            row = first["sessions"][0]
            self.assertEqual(row["id"], sid)
            self.assertEqual(row["summary"], "加速测试会话")
            self.assertEqual(row["cwd"], "/workspace/demo")
            self.assertTrue(row["hasConversation"])
            rev = row["rev"]

            second = controls.host_probe({"op": "list-sessions", "config": td, "known": {sid: rev}}, cache=cache)
            self.assertEqual(second["sessions"], [{"id": sid, "rev": rev, "u": 1}])

        with self.assertRaises(controls.NativeOnly):
            controls.host_probe({"op": "host-ensure", "runtime": "managed", "sid": sid, "directory": "/workspace/../etc"})

    def test_analyze_screen_busy_parked_cursor_wrapped_interrupt_bg_shells_and_overlay(self):
        # 1. Parked cursor on footer during busy streaming still locates framed empty prompt & nativeInput='busy'.
        parked_rows = [
            "✻ Schlepping… (23s · ↓ 948 tokens)",
            "────────────────────────────────────────",
            "❯",
            "────────────────────────────────────────",
            "  opus-5-5 · ctx 51% · $146.93 · 5h 4%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
        ]
        parked_view = controls.analyze_screen(parked_rows, 0, 5)
        self.assertEqual(parked_view["phase"], "busy")
        self.assertEqual(parked_view.get("nativeInput"), "busy")

        # 2. Wrapped 'esc to interrupt' across 2 footer lines + sendNowHint & queuedOnScreen detection.
        wrapped_rows = [
            "Queued: earlier msg",
            "────────────────────────────────────────",
            "❯",
            "────────────────────────────────────────",
            "  ⏵⏵ bypass permissions on · /tasks to see subagents · esc",
            "  to interrupt · ctrl+enter to steer",
        ]
        wrapped_view = controls.analyze_screen(wrapped_rows, 2, 2)
        self.assertEqual(wrapped_view["phase"], "busy")
        self.assertEqual(wrapped_view.get("nativeInput"), "busy")
        self.assertEqual(wrapped_view.get("sendNowHint"), "ctrl+enter")
        self.assertTrue(wrapped_view.get("queuedOnScreen"))

        # 3. Renamed (/rename) session with strong status/mode footer allows nativeInput='busy' without CLI --name.
        top_named = "─" * 24 + " 演示任务 ─"
        bot_named = "─" * controls.display_width(top_named)
        renamed_busy = [
            top_named,
            "❯",
            bot_named,
            "  opus-5-5 · ctx 50% · $12.34 · 5h 3%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
        ]
        renamed_view = controls.analyze_screen(renamed_busy, 2, 1)
        self.assertEqual(renamed_view["phase"], "busy")
        self.assertEqual(renamed_view.get("nativeInput"), "busy")

        # 4. '1 shell still running' above '1% until auto-compact' + '· 1 shell · ↓ to manage' footer.
        shell_above = [
            "✻ Sautéed for 2m 34s · done 3:01 PM · 1 shell still running",
            "  1% until auto-compact",
            "────────────────────────────────────────",
            "❯",
            "────────────────────────────────────────",
            "  opus-5-5 · ctx 94% · $90.29 · 5h 18%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
            "[ttmux-cla0:sudo* \"* demo\"]",
        ]
        shell_view = controls.analyze_screen(shell_above, 2, 3)
        self.assertEqual(shell_view.get("backgroundTasks"), "1 个后台命令运行中")
        self.assertEqual(shell_view.get("backgroundShellCount"), 1)

        footer_shell = [
            "────────────────────────────────────────",
            "❯",
            "────────────────────────────────────────",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · 2 shells · ↓ to manage",
        ]
        footer_shell_view = controls.analyze_screen(footer_shell, 2, 1)
        self.assertEqual(footer_shell_view.get("backgroundTasks"), "2 个后台命令运行中")
        self.assertEqual(footer_shell_view.get("backgroundShellCount"), 2)

        # 5. Background shell detail overlay must NOT be misclassified as AskUserQuestion menu.
        overlay_rows = [
            "Run full regression suite",
            "shell",
            "Status: running",
            "Runtime: 3m 12s",
            "Command: ./run-tests.sh",
            "← to go back · x to stop · Esc to close",
        ]
        overlay_view = controls.analyze_screen(overlay_rows, 0, 5)
        self.assertEqual(overlay_view["phase"], "busy")
        self.assertEqual(overlay_view.get("backgroundTasks"), "1 个后台命令运行中")
        self.assertEqual(overlay_view.get("backgroundShellCount"), 1)

        # 6. native_draft_matches accepts named top border with native footer evidence.
        draft_named = [
            "历史记录",
            "",
            "✻ 正在处理…",
            top_named,
            "❯ 补充说明",
            bot_named,
            "  opus-5-5 · ctx 50% · $12.34 · 5h 3%",
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
        ]
        self.assertTrue(controls.native_draft_matches(draft_named, (10, 4), "补充说明"))
