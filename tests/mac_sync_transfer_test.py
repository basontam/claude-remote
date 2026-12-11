"""Opt-in integration test. Set MAC_SYNC_TEST_HOST to an SSH test host with rsync and GNU tar."""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform == "darwin" and os.getenv("MAC_SYNC_TEST_HOST"), "requires an explicit SSH test host")
class MacDirectorySyncTests(unittest.TestCase):
    def setUp(self):
        self.host = os.environ["MAC_SYNC_TEST_HOST"]
        self.assertRegex(self.host, r"^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$")
        self.engine = os.environ.get("MAC_SYNC_TEST_ENGINE", str(Path(__file__).resolve().parents[1] / "dist/engine/Workbench.Engine"))
        self.ssh = ["ssh", "-o", "BatchMode=yes", "--", self.host]
        self.remote = self.command("mktemp -d /tmp/mac-directory-sync-test.XXXXXXXX").strip()
        self.assertTrue(re.fullmatch(r"/tmp/mac-directory-sync-test\.[a-zA-Z0-9]{8}", self.remote))
        self.addCleanup(self.command, "rm -rf -- " + shlex.quote(self.remote))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.local = Path(temp.name).resolve() / "work"
        self.local.mkdir()
        self.database = str(self.local.parent / "state.db")

    def command(self, command):
        return subprocess.check_output(self.ssh + [command], text=True, timeout=90)

    def request(self, op, **options):
        body = dict(host=self.host, remote=self.remote, local=str(self.local), database=self.database, op=op, **options)
        result = subprocess.run([self.engine], input=json.dumps(body), capture_output=True, text=True, timeout=150)
        message = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(result.returncode, 0, message)
        return message["data"]

    def sync(self, direction):
        plan = self.request("preview", direction=direction)
        self.assertFalse(plan["blockedReason"])
        result = self.request("execute", direction=direction, token=plan["token"])
        self.assertEqual(result["differences"], 0)

    def test_native_manual_flow(self):
        def native(op, direction, **kwargs):
            return self.request(op, direction=direction, previewMode="native", **kwargs)

        name = "子目录 中文.txt"
        sample = self.local / name
        sample.write_text("local contents")
        (self.local / ".env").write_text("test fixture")
        self.command("printf old > " + shlex.quote(self.remote + "/old.txt"))
        plan = native("preview", "upload")
        self.assertTrue(plan["listing"])
        self.assertGreater(plan["deleted"], 0)
        self.assertTrue(any(name in line for line in plan["lines"]))
        self.assertEqual(plan["sensitive"], [".env"])
        self.assertFalse(Path(self.database).exists())
        native("execute", "upload")
        remote_file = shlex.quote(self.remote + "/" + name)
        self.assertEqual(self.command("cat -- " + remote_file), "local contents")
        self.command("test ! -e " + shlex.quote(self.remote + "/.env") +
                     " && test ! -e " + shlex.quote(self.remote + "/old.txt"))
        native("execute", "upload", approvedPaths=[".env"])
        self.assertEqual(self.command("cat -- " + shlex.quote(self.remote + "/.env")), "test fixture")
        sample.write_text("locally changed")
        self.command("printf 'choose remote' > " + remote_file)
        self.assertGreater(native("preview", "download")["updated"], 0)
        native("execute", "download")
        self.assertEqual(sample.read_text(), "choose remote")
        self.command("printf 'auto download' > " + remote_file)
        self.request("tick")
        self.assertEqual(sample.read_text(), "auto download")

    def test_empty_download_rechecks_source_and_destination_before_publish(self):
        source = shlex.quote(self.remote + "/source.txt")
        self.command("printf original > " + source)
        for side in ("source", "destination"):
            plan = self.request("preview", direction="download")
            if side == "source":
                self.command("printf modified > " + source)
            else:
                (self.local / "new.txt").write_text("preserve me")
            with self.assertRaises(AssertionError):
                self.request("execute", direction="download", token=plan["token"])
            self.assertFalse((self.local / "source.txt").exists())
            if side == "destination":
                self.assertEqual((self.local / "new.txt").read_text(), "preserve me")
                (self.local / "new.txt").unlink()
        self.sync("download")
        self.assertEqual((self.local / "source.txt").read_text(), "modified")

    def test_manual_and_background_transfers_preserve_conflicts(self):
        sub = self.local / "子目录 空格"
        sub.mkdir()
        name = "引用's.txt"
        source = sub / name
        target = shlex.quote(self.remote + "/" + sub.name + "/" + name)
        source.write_text("one")
        self.sync("upload")
        source.write_text("two")
        self.sync("upload")
        self.assertEqual(self.command("cat -- " + target), "two")
        self.command("printf three > " + target)
        self.sync("download")
        self.assertEqual(source.read_text(), "three")
        self.command("printf four > " + target)
        self.request("tick")
        self.assertEqual(source.read_text(), "four")
        self.request("set-mode", mode="realtime")
        source.write_text("local change")
        self.command("printf upstream > " + target)
        result = self.request("tick")
        self.assertIn(sub.name + "/" + name, result["conflictPaths"])
        self.assertEqual(source.read_text(), "local change")
        self.assertEqual(self.command("cat -- " + target), "upstream")
        self.assertFalse(list(self.local.glob(".serversync-tmp-*")))


if __name__ == "__main__":
    unittest.main()
