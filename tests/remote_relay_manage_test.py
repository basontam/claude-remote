import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
MANAGER_PATH = REPO_ROOT / "resources" / "remote" / "relay-manage.py"
RELAY_PATH = REPO_ROOT / "resources" / "remote" / "ttmux-relay.py"


def load_manager():
    spec = importlib.util.spec_from_file_location("relay_manage", MANAGER_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class RelayManageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_manager()
        cls.relay_source = RELAY_PATH.read_text(encoding="utf-8").replace("\r\n", "\n")
        if not cls.relay_source.endswith("\n"):
            cls.relay_source += "\n"
        cls.relay_sha = hashlib.sha256(cls.relay_source.encode("utf-8")).hexdigest()

    def test_status_install_upgrade_and_uninstall_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            claude_dir = home / ".claude"
            claude_dir.mkdir(parents=True, exist_ok=True)
            prev_status = {"type": "command", "command": "echo custom"}
            (claude_dir / "settings.json").write_text(
                json.dumps({"statusLine": prev_status, "theme": "dark"}),
                encoding="utf-8",
            )

            # 1. Initially not installed
            st = self.mod.local_op({
                "op": "status",
                "home": str(home),
                "mode": "host",
                "relaySha256": self.relay_sha,
            })
            self.assertTrue(st["supported"])
            self.assertFalse(st["installed"])

            # 2. Install writes relay script + hooks + saves previous statusLine
            inst = self.mod.local_op({
                "op": "install",
                "home": str(home),
                "mode": "host",
                "relaySha256": self.relay_sha,
                "relaySource": self.relay_source,
            })
            self.assertTrue(inst["supported"])
            self.assertTrue(inst["installed"])
            self.assertFalse(inst["outdated"])

            settings = json.loads((claude_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(settings.get("_ttmux_previous_statusLine"), prev_status)
            self.assertEqual(settings.get("theme"), "dark")
            self.assertIn("Stop", settings.get("hooks", {}))

            # 3. Detects outdated when expected sha differs
            st_old = self.mod.local_op({
                "op": "status",
                "home": str(home),
                "mode": "host",
                "relaySha256": "0" * 64,
            })
            self.assertTrue(st_old["installed"])
            self.assertTrue(st_old["outdated"])

            # 4. Uninstall cleanly removes hooks and restores previous statusLine
            uninst = self.mod.local_op({
                "op": "uninstall",
                "home": str(home),
                "mode": "host",
                "relaySha256": self.relay_sha,
            })
            self.assertTrue(uninst["supported"])
            self.assertFalse(uninst["installed"])
            restored = json.loads((claude_dir / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(restored.get("statusLine"), prev_status)
            self.assertNotIn("_ttmux_previous_statusLine", restored)
            self.assertEqual(restored.get("theme"), "dark")

    def test_fallback_uninstall_when_script_deleted(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            self.mod.local_op({
                "op": "install",
                "home": str(home),
                "mode": "host",
                "relaySha256": self.relay_sha,
                "relaySource": self.relay_source,
            })
            (home / ".ttmux" / "ttmux-relay.py").unlink()
            uninst = self.mod.local_op({
                "op": "uninstall",
                "home": str(home),
                "mode": "host",
                "relaySha256": self.relay_sha,
            })
            self.assertTrue(uninst["supported"])
            self.assertFalse(uninst["installed"])
            settings = json.loads((home / ".claude" / "settings.json").read_text(encoding="utf-8"))
            self.assertNotIn("statusLine", settings)
            self.assertEqual(settings.get("hooks"), {})

    def test_readonly_mount_blocks_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            with self.assertRaises(self.mod.Unavailable):
                self.mod.local_op({
                    "op": "install",
                    "home": str(home),
                    "mode": "container",
                    "writable": False,
                    "relaySha256": self.relay_sha,
                    "relaySource": self.relay_source,
                })


if __name__ == "__main__":
    unittest.main()
