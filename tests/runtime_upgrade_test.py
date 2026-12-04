"""受管升级的故障回归，在 POSIX 临时目录中运行。"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch


def load(name):
    path = Path(__file__).resolve().parents[1] / "resources/remote" / name
    spec = importlib.util.spec_from_file_location("tested", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipUnless(os.name == "posix", "需要 POSIX 作业锁")
class UpgradeTests(unittest.TestCase):
    def test_rebuild_requires_supported_guard_contract(self):
        runtime = load("workbench-runtime.py")
        caps = ["interrupted-stop-rollback", "verified-tmp-bind"]
        reports = [
            ({}, False), ({"protocol":2}, False),
            ({"protocol":1,"capabilities":caps}, False), ({"protocol":3,"capabilities":caps}, False),
            ({"protocol":2.0,"capabilities":caps}, False),
            ({"protocol":2,"capabilities":caps[0]}, False),
            ({"protocol":2,"capabilities":caps[:1]}, False), ({"protocol":2,"capabilities":caps[1:]}, False),
            ({"protocol":2,"capabilities":caps+["another-capability"]}, True),
        ]
        for fields, allowed in reports:
            with self.subTest(fields=fields):
                release = dict(from_version="1.0.0",to_version="1.1.0",status="update_available")
                remote = dict(protected=True,busy=False,version="1.0.0",**fields)
                with patch("subprocess.run", side_effect=[
                        subprocess.CompletedProcess([],0,"CRW_RESULT="+json.dumps(release),""),
                        subprocess.CompletedProcess([],0,json.dumps(remote),"")]):
                    result = runtime.check()
                self.assertEqual(result["protected"], allowed)
                self.assertFalse(result["busy"])
                self.assertEqual(result["to_version"], "1.1.0")
                if not allowed:
                    self.assertIn("导出",result["guardMessage"])
                    self.assertIn("/usr/local/sbin/ttmux-guarded-upgrade",result["guardMessage"])

    def test_old_guard_allows_read_only_check_but_never_starts_cross_version_upgrade(self):
        runtime = load("workbench-runtime.py")
        for status, version, busy in [("current","1.0.0",True), ("update_available","1.1.0",False)]:
            release = dict(from_version="1.0.0",to_version=version,status=status)
            probe = dict(protected=True,busy=busy,version="1.0.0")
            with tempfile.TemporaryDirectory() as temp, patch.object(subprocess,"Popen") as spawn, patch.object(
                    subprocess,"run",side_effect=[subprocess.CompletedProcess([],0,"CRW_RESULT="+json.dumps(release),""),
                                                  subprocess.CompletedProcess([],0,json.dumps(probe),"")]):
                job = Path(temp)/"job.json"
                runtime.save(job,dict(id="job",status="running",started=1,events=[]))
                runtime.run_job(job,version,temp)
                result=json.loads(job.read_text())
                spawn.assert_not_called()
                if status=="current":
                    self.assertEqual(result["status"],"current")
                    self.assertTrue(result["result"]["busy"])
                    self.assertFalse(result["result"]["protected"])
                else:
                    self.assertEqual(result["status"],"failed")
                    self.assertIn("中断回滚",result["error"])

    def test_guard_requires_explicit_idle_for_checked_version(self):
        runtime = load("workbench-runtime.py")
        release = 'CRW_RESULT={"from_version":"1.0.0","to_version":"1.1.0","status":"update_available"}'
        for probe in ({"protected": True, "version": "1.0.0"},
                      {"protected": True, "busy": False, "version": "0.9.0"},
                      {"protected": True, "busy": "unknown", "version": "1.0.0"}):
            with patch("subprocess.run", side_effect=[
                    subprocess.CompletedProcess([], 0, release, ""),
                    subprocess.CompletedProcess([], 0, json.dumps(dict(probe,protocol=2,capabilities=[
                        "interrupted-stop-rollback","verified-tmp-bind"])), "")]):
                self.assertFalse(runtime.check()["protected"])

    def test_orphan_job_is_not_running_because_another_job_is_locked(self):
        import fcntl
        runtime = load("workbench-runtime.py")
        with tempfile.TemporaryDirectory() as temp:
            runtime.ROOT = Path(temp)
            key = str(uuid.uuid4())
            runtime.save(runtime.ROOT / (key + ".json"), dict(id=key,status="running"))
            (runtime.ROOT / (key + ".lock")).touch()
            with (runtime.ROOT / "lock").open("a") as other, patch.object(sys, "argv", ["runtime", "status", key]):
                fcntl.flock(other, fcntl.LOCK_EX)
                self.assertEqual(runtime.main()["status"], "failed")

    def test_unknown_tmp_mount_is_rejected(self):
        guard = load("workbench-guarded-upgrade.py")
        base = [dict(Type="bind", RW=True, Source=s, Destination=d)
                for s, d in [(guard.HOME,"/home/node"), (guard.WORK,"/workspace")]]
        for tmp in [dict(Type="bind", RW=False, Source=guard.TMP), dict(Type="volume", RW=True, Source="other")]:
            with patch.object(guard, "call", return_value=json.dumps([*base, dict(tmp, Destination="/tmp")])):
                with self.assertRaisesRegex(RuntimeError, "挂载"):
                    guard.mounts("隔离容器")


if __name__ == "__main__":
    unittest.main()
