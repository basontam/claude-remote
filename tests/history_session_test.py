"""验证历史会话的名称匹配与新建入口共用同一规则。"""
import hashlib
import runpy
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

REMOTE = runpy.run_path(str(Path(__file__).resolve().parents[1] / "resources/remote/new-claude-session.py"))
SID = "01234567-89ab-4cde-8fab-0123456789ab"
TARGET = "ttmux-claude--" + SID


class HistorySessions(unittest.TestCase):
    def test_旧别名只匹配当前完整标识(self):
        suffix = hashlib.sha256(("office\n" + SID).encode()).hexdigest()[:12]
        name = "serversync-office-claude-" + suffix
        listing = f"0 {name}\n0 标题--{SID.upper()}\n0 标题--{SID}-old\n"
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, listing, "")):
            self.assertEqual(REMOTE["session_names"](SID), {name, "标题--" + SID.upper()})

    def test_同名冲突停止新建(self):
        listing = f"0 {TARGET}\n0 标题--{SID}\n"
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, listing, "")) as run:
            with self.assertRaisesRegex(RuntimeError, "多个"):
                REMOTE["create"](SID, "隔离测试")
            self.assertEqual(run.call_count, 1)

    def test_无权访问套接字时停止(self):
        result = subprocess.CompletedProcess([], 1, "", "error connecting to /tmp/x (Permission denied)")
        with patch("subprocess.run", return_value=result):
            with self.assertRaisesRegex(RuntimeError, "Permission denied"):
                REMOTE["session_names"](SID)
