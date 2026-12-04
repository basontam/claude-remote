"""检查打开设置和过期的保存请求不会启动 Claude。"""
from contextlib import ExitStack
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("advisor", Path(__file__).resolve().parents[1] / "resources/remote/advisor.py")
advisor = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"fcntl": Mock()} if os.name == "nt" else {}):
    spec.loader.exec_module(advisor)


class AdvisorSnapshotTest(unittest.TestCase):
    def test_read_and_rejected_save_never_run_cli(self):
        with tempfile.TemporaryDirectory() as folder, ExitStack() as checks:
            # Windows 没有 Linux 打开标志，本例只读取自己创建的普通文件。
            for flag in ("O_NOFOLLOW", "O_NONBLOCK"):
                if not hasattr(os, flag):
                    checks.enter_context(patch.object(os, flag, 0, create=True))
            checks.enter_context(patch.object(advisor.subprocess, "run", side_effect=AssertionError("意外启动进程")))
            file = Path(folder, "settings.json")
            req = dict(config=str(file.parent.resolve()), scope=str(file), writable=True, op="read")
            self.assertIsNone(advisor.local(req)["model"])
            raw = '{"advisorModel":"sonnet","language":"Chinese"}'
            file.write_text(raw, encoding="utf8")
            first = advisor.local(req)
            self.assertEqual(first["model"], "sonnet")
            self.assertTrue(first["snapshot"])
            self.assertNotIn("native", first)
            self.assertEqual(first, advisor.local(req))
            denied = advisor.local(dict(req, op="save", model="opus", revision="obsolete"))
            self.assertIn("已改变", denied["reason"])
            readonly = advisor.local(dict(req, writable=False, op="options"))
            self.assertFalse(readonly["supported"])
            self.assertIn("只读", readonly["reason"])
            self.assertEqual(file.read_text(encoding="utf8"), raw)

