"""在本地文件树回归远端查询，不连接 SSH。"""
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "workspace_read", Path(__file__).resolve().parents[1] / "resources/remote/workspace-read.py"
)
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


class WorkspaceReferenceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.project = self.base / "claude/Yunan_Trip_Plan"
        (self.project / "handoff/shots").mkdir(parents=True)
        (self.project / "handoff/shots/report.json").write_text("{}")
        (self.project / "Yunan Trip v3.html").write_text("<p>fixture</p>")
        (self.base / "report.json").touch()

    def find(self, name):
        if os.name != "nt":
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            fd = os.open(self.project, flags)
            try:
                return reader.find_paths(fd, name, flags)
            finally:
                os.close(fd)
        # Windows 没有 dir_fd，测试改用路径传递目录句柄，遍历的仍是真实临时目录。
        scan = os.scandir
        with patch.object(reader.os, "scandir", side_effect=scan), \
             patch.object(reader.os, "open", side_effect=lambda item, flags, dir_fd: dir_fd / item), \
             patch.object(reader.os, "close"):
            return reader.find_paths(self.project, name, 0)

    def test_project_mount(self):
        root = "/opt/claude-code/workspace/claude/Yunan_Trip_Plan"
        self.assertEqual(reader.known_project("/workspace/claude/Yunan_Trip_Plan/handoff"), root)
        self.assertEqual(reader.known_project(root + "/handoff"), root)
        self.assertIsNone(reader.known_project("/workspace/claude"))
        self.assertIsNone(reader.known_project(root + "/../Other"))

    def test_discovery_prefers_session_project_over_legacy_sync_binding(self):
        synced = self.project.parent / "Other"
        synced.mkdir()
        output = io.StringIO()
        realpath = os.path.realpath
        with patch.object(reader, "HOST_WORKSPACE", self.base.as_posix()), \
             patch.object(reader.os.path, "realpath", side_effect=lambda path: Path(realpath(path)).as_posix()), \
             redirect_stdout(output):
            reader.perform({"op": "directory", "root": synced.as_posix(), "projectRoot": synced.as_posix(),
                            "hint": "/workspace/claude/Yunan_Trip_Plan/handoff"})
        self.assertEqual(json.loads(output.getvalue()), {"root": self.project.as_posix(),
                                                         "cwd": (self.project / "handoff").as_posix(),
                                                         "loginFallback": False})

    def test_unique_nested_report_and_root_html(self):
        self.assertEqual(self.find("report.json"), {"complete": True, "matches": ["handoff/shots/report.json"]})
        self.assertEqual(self.find("Yunan Trip v3.html"), {"complete": True, "matches": ["Yunan Trip v3.html"]})
        self.assertEqual(self.find("absent.json"), {"complete": True, "matches": []})

    def test_duplicate_and_query_bound(self):
        for index in range(2):
            folder = self.project / str(index)
            folder.mkdir()
            (folder / "report.json").touch()
        self.assertEqual(self.find("report.json")["matches"], ["0/report.json", "1/report.json", "handoff/shots/report.json"])
        with patch.object(reader.time, "monotonic", side_effect=[0, 4]):
            self.assertEqual(self.find("report.json"), {"complete": False, "matches": []})

    def test_bfs_finds_shallow_file_and_skips_heavy_dirs(self):
        heavy = self.project / "node_modules/pkg"
        heavy.mkdir(parents=True)
        for i in range(120):
            (heavy / f"f{i}.js").touch()
        deep_dir = self.project / "a/b/c/d/e/f/g/h/i/j/k/l/m/n"
        deep_dir.mkdir(parents=True)
        (deep_dir / "deep.txt").touch()
        res = self.find("Yunan Trip v3.html")
        self.assertEqual(res["matches"], ["Yunan Trip v3.html"])
        # Even when one branch exceeds depth limit, shallow sibling files are still found cleanly
        self.assertFalse(res["complete"])
        # node_modules is skipped so clean directory scan completes
        import shutil
        shutil.rmtree(self.project / "a")
        res2 = self.find("Yunan Trip v3.html")
        self.assertEqual(res2, {"complete": True, "matches": ["Yunan Trip v3.html"]})
        self.assertEqual(self.find("not_generated_yet.html"), {"complete": True, "matches": []})

    @unittest.skipIf(os.name == "nt", "测试需要 POSIX 目录描述符")
    def test_exists_batch_checks_direct_and_bfs_without_following_symlinks(self):
        (self.project / "link.html").symlink_to(self.project / "Yunan Trip v3.html")
        reply = reader.handle({
            "op": "exists-batch",
            "root": self.project.as_posix(),
            "path": "",
            "items": [
                {"key": "direct", "paths": ["Yunan Trip v3.html"], "name": "Yunan Trip v3.html"},
                {"key": "bfs", "paths": ["wrong/report.json"], "name": "report.json"},
                {"key": "missing", "paths": ["future_v2.html"], "name": "future_v2.html"},
                {"key": "symlink", "paths": ["link.html"], "name": "link.html"},
            ],
        })
        self.assertEqual(reply, {
            "exists": {
                "direct": True,
                "bfs": True,
                "missing": False,
                "symlink": False,
            }
        })

    @unittest.skipIf(os.name == "nt", "测试需要 POSIX 目录描述符")
    def test_broad_root_requires_exact_project_scope_and_returns_grant_relative_paths(self):
        for root, scope in [(self.base, "claude/Yunan_Trip_Plan"), (self.base / "claude", "Yunan_Trip_Plan")]:
            output = io.StringIO()
            with patch.object(reader, "HOST_WORKSPACE", self.base.as_posix()), redirect_stdout(output):
                request = {"op": "find", "root": root.as_posix(), "path": "report.json"}
                with self.assertRaisesRegex(ValueError, "尚未定位到具体项目"):
                    reader.perform(request)
                with self.assertRaisesRegex(ValueError, "查询范围超出当前项目"):
                    reader.perform({**request, "path": scope + "/handoff/report.json"})
                reader.perform({**request, "path": scope + "/report.json"})
                self.assertEqual(json.loads(output.getvalue()), {
                    "complete": True, "matches": [scope + "/handoff/shots/report.json"],
                })

    @unittest.skipIf(os.name == "nt", "测试需要 POSIX 符号链接")
    def test_does_not_follow_symlink(self):
        (self.project / "outside").symlink_to(self.base, target_is_directory=True)
        self.assertEqual(self.find("report.json")["matches"], ["handoff/shots/report.json"])

    def test_serve_loop_handles_open_preview_cache_hit_errors_and_rejects_read(self):
        # 在任意平台验证 serve() 协议循环：错误不中断长连接、拒绝流式 read
        requests = [
            {"id": 1, "req": {"op": "read", "root": "/tmp", "path": "a.txt"}},
            {"id": 2, "req": {"op": "directory", "root": "/nonexistent-ttmux-path-xyz"}},
        ]
        stdin_buf = io.StringIO("".join(json.dumps(r) + "\n" for r in requests))
        stdout_buf = io.StringIO()
        with patch.object(reader.sys, "stdin", stdin_buf), patch.object(reader.sys, "stdout", stdout_buf):
            reader.serve()
        replies = [json.loads(line) for line in stdout_buf.getvalue().splitlines()]
        self.assertEqual(len(replies), 2)
        self.assertEqual((replies[0]["id"], replies[0]["ok"]), (1, False))
        self.assertIn("不支持的操作", replies[0]["error"])
        self.assertEqual((replies[1]["id"], replies[1]["ok"]), (2, False))

    @unittest.skipIf(os.name == "nt", "测试需要 POSIX 目录描述符")
    def test_open_preview_inlines_small_file_and_honors_cached_version(self):
        res = reader.handle({
            "op": "open-preview",
            "root": self.project.as_posix(),
            "path": "Yunan Trip v3.html",
            "inlineLimit": 1024 * 1024,
        })
        self.assertEqual(res["kind"], "file")
        self.assertEqual(res["encoding"], "zlib+b64")
        raw = reader.zlib.decompress(reader.base64.b64decode(res["data"]))
        self.assertEqual(raw, b"<p>fixture</p>")
        # 携带匹配 cachedVersion 时零正文返回
        cached = reader.handle({
            "op": "open-preview",
            "root": self.project.as_posix(),
            "path": "Yunan Trip v3.html",
            "inlineLimit": 1024 * 1024,
            "cachedVersion": res["version"],
        })
        self.assertEqual(cached, {"kind": "file", "size": res["size"], "version": res["version"], "unchanged": True})


if __name__ == "__main__":
    unittest.main()
