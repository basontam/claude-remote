"""Exercise the embedded SSH helpers with plain and inherited directory modes."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest


BOOTSTRAP = Path(__file__).resolve().parents[1] / "engine/ServerSync.Core/Bootstrap"


def remote_script(source, name):
    code = (BOOTSTRAP / source).read_text(encoding="utf-8")
    return textwrap.dedent(code.split(f'const string {name} = """\n', 1)[1].split('"""', 1)[0])


@unittest.skipUnless(os.name == "posix", "remote scripts use POSIX directory descriptors")
class PrivateDirectoryTest(unittest.TestCase):
    def test_archive_and_stage_permissions(self):
        archive = remote_script("BootstrapRemotePackage.cs", "RemoteFirstPackage")
        stage = remote_script("BootstrapService.cs", "RemoteStage")
        ident = "a" * 32
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            folder = root / (".serversync-tmp-" + ident)
            for mode in (0o700, 0o2700, 0o750, 0o2770):
                for script, operation in ((archive, "size"), (stage, "clean")):
                    with self.subTest(mode=oct(mode), operation=operation):
                        folder.mkdir(exist_ok=True)
                        folder.chmod(mode)
                        args = ([str(root), ident, operation, str(root)] if operation == "size"
                                else [str(root), folder.name, operation, "", "[]"])
                        proc = subprocess.run([sys.executable, "-I", "-c", script, *args],
                                              capture_output=True, text=True)
                        if mode in (0o700, 0o2700):
                            self.assertEqual(proc.returncode, 0, proc.stderr)
                        else:
                            self.assertNotEqual(proc.returncode, 0)
                            self.assertIn("私有目录", proc.stderr)
                            self.assertTrue(folder.is_dir())


if __name__ == "__main__":
    unittest.main()
