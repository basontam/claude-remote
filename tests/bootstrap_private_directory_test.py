"""离线验证远端首包暂存权限及目录选择器。"""

import builtins
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import textwrap
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP = ROOT / "engine/ServerSync.Core/Bootstrap"
FOLDERS = ROOT / "resources/remote/workbench-folders.py"
IDENT = "a" * 32
STAGE = ".serversync-tmp-" + IDENT


def remote_script(source, name):
    code = (BOOTSTRAP / source).read_text(encoding="utf-8")
    return textwrap.dedent(code.split(f'const string {name} = """\n', 1)[1].split('"""', 1)[0])


ARCHIVE = remote_script("BootstrapRemotePackage.cs", "RemoteFirstPackage")
PUBLISH = remote_script("BootstrapService.cs", "RemoteStage")


class PrivateDirectoryPolicyTest(unittest.TestCase):
    def test_mode_and_owner_gate(self):
        for source, args in ((ARCHIVE, ["/sync", IDENT, "size", "/sync"]),
                             (PUBLISH, ["/sync", STAGE, "prepare", "", "[]"])):
            for mode, owner in ((0o700, 100), (0o2700, 100), (0o750, 100),
                                (0o2770, 100), (0o2700, 101)):
                with self.subTest(operation=args[2], mode=oct(mode), owner=owner):
                    info = SimpleNamespace(st_uid=owner, st_mode=stat.S_IFDIR | mode, st_dev=1, st_ino=2)
                    files = Mock(O_DIRECTORY=1, O_NOFOLLOW=2, O_RDONLY=0, O_NONBLOCK=4)
                    files.open.side_effect = [10, 11, 12, FileNotFoundError()] if source == ARCHIVE else [10, 11, 12]
                    files.listdir.return_value = []
                    files.fstat.return_value = info
                    files.geteuid.return_value = 100
                    locks = Mock(LOCK_EX=1, LOCK_NB=2)
                    modules = {"os": files, "fcntl": locks, "sys": SimpleNamespace(argv=["-c", *args], exit=sys.exit)}

                    def load(name, *params):
                        return modules[name] if name in modules else builtins.__import__(name, *params)

                    globals_ = {"__builtins__": dict(vars(builtins), __import__=load)}
                    with contextlib.redirect_stdout(io.StringIO()):
                        if owner == 100 and mode in (0o700, 0o2700):
                            try:
                                exec(source, globals_)
                            except SystemExit as exit_:
                                self.assertIsNone(exit_.code)
                            locks.flock.assert_any_call(12, 3)
                        else:
                            with self.assertRaisesRegex(ValueError, "私有目录"):
                                exec(source, globals_)
                            self.assertNotIn(((12, 3), {}), locks.flock.call_args_list)

    def test_folder_rejects_unsafe_inputs_before_opening(self):
        main = runpy.run_path(str(FOLDERS))["main"]
        for args in ([], ["/sync/.."], ["/sync", "../x"], ["/sync", "."],
                     ["/sync", "x", "unknown"], ["/sync", "x\n"]):
            with self.subTest(args=args), self.assertRaises(SystemExit):
                main(args)


@unittest.skipUnless(os.name == "posix", "实际目录描述符及 Linux 权限测试需要 POSIX 环境")
class PrivateDirectoryTest(unittest.TestCase):
    def test_archive_and_stage_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            folder = root / STAGE
            for mode in (0o700, 0o2700, 0o750, 0o2770):
                for script, operation in ((ARCHIVE, "size"), (PUBLISH, "clean")):
                    with self.subTest(mode=oct(mode), operation=operation):
                        folder.mkdir(exist_ok=True)
                        folder.chmod(mode)
                        args = ([str(root), IDENT, operation, str(root)] if operation == "size"
                                else [str(root), STAGE, operation, "", "[]"])
                        proc = subprocess.run([sys.executable, "-I", "-c", script, *args],
                                              capture_output=True, text=True)
                        if mode in (0o700, 0o2700):
                            self.assertEqual(proc.returncode, 0, proc.stderr)
                        else:
                            self.assertNotEqual(proc.returncode, 0)
                            self.assertIn("私有目录", proc.stderr)
                            self.assertTrue(folder.is_dir())

    @unittest.skipUnless(sys.platform == "linux" and all(shutil.which(tool) for tool in ("timeout", "tar", "gzip")),
                         "归档集成测试需要 Linux 的 timeout、tar 和 gzip")
    def test_shared_stage_and_archive_skip_sensitive_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            root.chmod(0o2770)
            (root / ".ENV").touch()
            (root / "readme").touch()
            (root / "Credentials-private").mkdir()
            (root / "Credentials-private" / "nested.txt").touch()
            rules = json.dumps([".env", "credentials*", ".serversync-tmp-*"])
            insensitive = json.dumps([".env", "credentials*"])
            subprocess.run([sys.executable, "-I", "-c", ARCHIVE, str(root), IDENT, "pack", str(root),
                            "30", rules, insensitive], capture_output=True, check=True)
            with tarfile.open(root / STAGE / "archive.tar.gz") as archive:
                self.assertEqual(archive.getnames(), ["./readme"])
            self.assertEqual(stat.S_IMODE((root / STAGE).stat().st_mode), 0o2700)

            stage = ".serversync-tmp-" + ("b" * 32)
            (root / "readme").unlink()
            args = [sys.executable, "-I", "-c", PUBLISH, str(root), stage]
            identity = subprocess.check_output([*args, "prepare", "", rules, insensitive], text=True).strip()
            self.assertEqual(stat.S_IMODE((root / stage).stat().st_mode), 0o2700)
            subprocess.run([*args, "clean", identity, rules, insensitive], check=True)

    def test_folder_selection_and_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "note.txt").touch()
            (root / "alias").symlink_to(root / "note.txt")
            cmd = [sys.executable, "-I", str(FOLDERS), str(root)]
            self.assertEqual(json.loads(subprocess.check_output([*cmd, "New"], text=True)), str(root / "New"))
            listing = json.loads(subprocess.check_output(cmd, text=True))
            self.assertEqual(listing["children"], ["New"])
            self.assertEqual(listing["files"], ["note.txt"])
            for target in ("alias", "New"):
                result = subprocess.run([*cmd, target, "delete-file"], capture_output=True)
                self.assertNotEqual(result.returncode, 0)
            self.assertTrue((root / "note.txt").exists())
            subprocess.run([*cmd, "note.txt", "delete-file"], check=True, capture_output=True)
            self.assertFalse((root / "note.txt").exists())


if __name__ == "__main__":
    unittest.main()
