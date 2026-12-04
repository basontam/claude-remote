import base64
from contextlib import closing
from datetime import date, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[1] / "resources/remote/token-activity.py"
spec = importlib.util.spec_from_file_location("token_activity", SOURCE)
activity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(activity)
DAY = date(2026, 11, 30)
SID = "6b933eb1-adcc-41af-88f5-a0bba768c3db"
SECRET = "夹具正文只留在源文件，禁止回传或落入缓存"


def event(mid="msg_1", rid="req_1", sid=SID, ts="2026-11-29T16:00:01Z", **usage):
    return {"type":"assistant","sessionId":sid,"timestamp":ts,"requestId":rid,
            "message":{"id":mid,"role":"assistant","content":[{"type":"text","text":SECRET}],"usage":usage}}


def line(row):
    return json.dumps(row,ensure_ascii=False).encode() + b"\n"


class RequestCounts(unittest.TestCase):
    def setUp(self):
        self.db=self.enterContext(closing(sqlite3.connect(":memory:")))
        self.db.executescript(activity.SCHEMA)

    def add(self, row, path="main", owner=""):
        return activity.record(self.db,path,owner,line(row))

    def totals(self):
        return activity.aggregate(self.db,SID,DAY,timezone.utc)

    def test_stream_updates_aliases_and_copies(self):
        self.add(event(mid=None,input_tokens=14,output_tokens=1))
        self.add(event(rid=None,input_tokens=14,output_tokens=2,cache_read_input_tokens=9))
        self.add(event(input_tokens=14,output_tokens=12,cache_creation_input_tokens=5))
        self.add(event(input_tokens=14,output_tokens=12),path="copy",owner="other")
        self.add(event(mid="msg_child",rid="req_child",sid="child",input_tokens=2,output_tokens=4,
                       cache_creation={"ephemeral_5m_input_tokens":5,"ephemeral_1h_input_tokens":6}),"child",SID)
        days,session,partial=self.totals()
        self.assertEqual(session,dict(input=16,output=16,cacheRead=9,cacheWrite=16,requests=2))
        self.assertEqual(days,{"2026-11-29":57})
        self.assertFalse(partial)

    def test_unknown_identifiers_missing_metrics_and_body(self):
        self.assertFalse(self.add(event(mid=None,rid=None,input_tokens=100)))
        self.add({"type":"user","message":{"content":[event(input_tokens=987654)]}})
        synthetic=event(mid="local-synthetic",rid=None,input_tokens=666,output_tokens=2)
        synthetic["message"]["model"]="<synthetic>"
        self.add(synthetic)
        self.add(event(output_tokens=3))
        self.add(event(mid="m2",rid="r2",input_tokens=0,output_tokens=0,
                       cache_creation_input_tokens=4,cache_creation={"ephemeral_5m_input_tokens":4}))
        self.add(event(mid="m3",rid=None,ts=None,input_tokens=5,output_tokens=7))
        days,session,partial=self.totals()
        self.assertEqual(days,{"2026-11-29":7})
        self.assertTrue(partial)
        self.assertEqual(session,dict(input=5,output=10,cacheRead=0,cacheWrite=4,requests=3))


@unittest.skipUnless(os.name=="posix", "在真实 Linux 端验证目录句柄及远端缓存")
class LinuxHistory(unittest.TestCase):
    def setUp(self):
        self.tmp=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config=self.tmp/"config"
        self.project=self.config/"projects/p"
        self.project.mkdir(parents=True)
        self.log=self.project/(SID+".jsonl")
        self.req={"config":str(self.config),"sid":SID,"date":DAY.isoformat(),"timezone":"Asia/Shanghai"}
        self.cache=self.tmp/"index.sqlite"
        self.enterContext(patch.object(activity,"index",lambda _:sqlite3.connect(self.cache)))

    def read(self,**kwargs):
        return activity.activity(self.req,**kwargs)

    def test_calendar_all_projects_and_full_parent_history(self):
        self.log.write_bytes(b"".join(map(line,[
            event("m0","r0",ts="2025-11-30T15:59:59Z",input_tokens=1,output_tokens=1),
            event("m1","r1",ts="2025-11-30T16:00:00Z",input_tokens=2,output_tokens=0),
            event("m2","r2",ts="2026-11-30T16:00:00Z",input_tokens=3,output_tokens=1),
        ])))
        child=self.project/SID/"subagents"/"nested"
        child.mkdir(parents=True)
        (child/"agent-a.jsonl").write_bytes(line(event("m3","r3",sid="child",input_tokens=4,output_tokens=5)))
        other=self.config/"projects/q"
        other.mkdir()
        (other/"other.jsonl").write_bytes(line(event("m4","r4",sid="other",input_tokens=2,output_tokens=4)))
        result=self.read()
        self.assertEqual(result["days"],{"2025-12-01":2,"2026-11-30":15})
        self.assertEqual(result["session"],dict(input=10,output=7,cacheRead=0,cacheWrite=0,requests=4))
        self.assertFalse(result["partial"])
        self.assertEqual(result["through"],DAY.isoformat())
        self.req.pop("sid")
        self.assertIsNone(self.read()["session"])
        self.req["sid"]="missing"
        self.assertTrue(self.read()["partial"])

    def test_resume_cache_append_replace_delete(self):
        self.log.write_bytes(b"".join(line(event("m"+str(i),"r"+str(i),input_tokens=i,output_tokens=1))
                                      for i in range(1,6)))
        first=self.read(byte_budget=1)
        self.assertTrue(first["partial"])
        self.assertEqual(first["session"]["requests"],1)
        whole=self.read()
        with patch.object(activity,"record",side_effect=AssertionError("缓存命中却重新扫描")):
            self.assertEqual(self.read(),whole)
        with self.log.open("ab") as f:f.write(line(event("m6","r6",input_tokens=3,output_tokens=3)))
        self.assertEqual(self.read()["session"]["requests"],6)
        replaced=self.project/"replacement"
        replaced.write_bytes(line(event("m7","r7",input_tokens=9,output_tokens=0)))
        os.replace(replaced,self.log)
        self.assertEqual(self.read()["days"],{"2026-11-30":9})
        self.log.unlink()
        self.assertEqual(self.read(),dict(days={},session=None,through=DAY.isoformat(),partial=True))

    def test_malformed_tail_and_external_files(self):
        extra=self.tmp/"outside.jsonl"
        extra.write_bytes(line(event("external","r",input_tokens=999,output_tokens=1)))
        (self.project/"link.jsonl").symlink_to(extra)
        os.mkfifo(self.project/"pipe.jsonl")
        good=line(event(input_tokens=3,output_tokens=1))
        self.log.write_bytes(good+b'{"type":')
        result=self.read()
        self.assertTrue(result["partial"])
        self.assertEqual(result["session"]["input"],3)
        self.assertNotIn(SECRET.encode(),self.cache.read_bytes())
        self.assertNotIn(SECRET,json.dumps(result,ensure_ascii=False))

    def test_corrupt_cache_and_non_usage_history(self):
        self.cache.write_bytes(b"damaged index")
        self.log.write_bytes(line({"type":"user","message":{"content":SECRET}}))
        self.req.pop("sid")
        self.assertEqual(self.read(),dict(days={},session=None,through=DAY.isoformat(),partial=True))
        self.log.write_bytes(line(event(input_tokens=1,output_tokens=2)))
        self.assertEqual(self.read(),dict(days={"2026-11-30":3},session=None,through=DAY.isoformat(),partial=False))

    def test_cli_stdin_and_readonly_files(self):
        self.log.write_bytes(line(event(input_tokens=5,output_tokens=7,cache_read_input_tokens=8)))
        original=self.log.stat()
        wire=base64.b64encode(json.dumps(self.req).encode()).decode()
        process=subprocess.run([sys.executable,"-I","-B","-",wire],input=SOURCE.read_bytes(),capture_output=True,check=True)
        self.assertEqual(process.stderr,b"")
        value=json.loads(process.stdout)
        self.assertEqual(value["days"],{"2026-11-30":20})
        self.assertFalse(value["partial"])
        self.assertEqual(set(value),{"through","days","session","partial"})
        self.assertEqual((original.st_size,original.st_mtime_ns),(self.log.stat().st_size,self.log.stat().st_mtime_ns))
        self.assertEqual([p.name for p in self.project.iterdir()],[self.log.name])
        self.assertNotIn(SECRET.encode(),process.stdout)
        # 仅清理本次随机配置对应的临时索引。
        cache=Path("/tmp")/("ttmux-token-activity-"+str(os.getuid()))/(hashlib.sha256(("v1\0"+str(self.config)).encode()).hexdigest()+".sqlite")
        self.assertNotIn(SECRET.encode(),cache.read_bytes())
        cache.unlink()


if __name__=="__main__":
    unittest.main()
