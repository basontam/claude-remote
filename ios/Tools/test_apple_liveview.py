import io
import runpy
import tempfile
import unittest
import uuid
from contextlib import redirect_stderr
from pathlib import Path

api = runpy.run_path(str(Path(__file__).with_name("apple-liveview.py")))


class LiveActivityHookTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = api["database"](Path(tmp.name))
        self.addCleanup(self.db.close)
        self.cfg = {"environments": ["development"]}
        self.req = dict(sid=str(uuid.uuid4()), activity="activity-1", token="aa" * 32, environment="development")
        self.event = {"session_id": self.req["sid"], "transcript_path": "fixture"}

    def bind(self, data, retire=False):
        return api["binding"](self.db, data, self.cfg["environments"], retire)

    def finish(self, event, pending=False, status=200):
        calls = []
        def fake_send(db, cfg, env, token, body):
            calls.append((env, token, body))
            return status
        with redirect_stderr(io.StringIO()):
            api["finish"](self.db, self.cfg, event, lambda path: pending, fake_send)
        return calls

    def test_end_only_after_background_work_finishes_and_only_once(self):
        self.assertTrue(self.bind(self.req))
        self.assertEqual(self.finish(dict(self.event, agent_id="subagent")), [])
        self.assertEqual(self.finish(dict(self.event, session_id=str(uuid.uuid4()))), [])
        self.assertEqual(self.finish(self.event, pending=True), [])
        env, token, body = self.finish(self.event)[0]
        self.assertEqual((env, token), ("development", self.req["token"]))
        self.assertEqual(body["aps"]["event"], "end")
        self.assertLess(body["aps"]["dismissal-date"], body["aps"]["timestamp"])
        self.assertEqual(self.finish(self.event), [])

    def test_rotation_expiration_and_local_retirement(self):
        self.assertFalse(self.bind(dict(self.req, environment="production")))
        self.assertTrue(self.bind(self.req))
        new = dict(self.req, token="bb" * 32)
        self.assertTrue(self.bind(new))
        self.assertEqual(self.finish(self.event, status=503)[0][1], new["token"])
        self.assertTrue(self.bind(new, retire=True))
        self.assertFalse(self.bind(self.req))
        self.assertEqual(self.finish(self.event), [])
        self.assertTrue(self.bind(dict(new, activity="next")))
        self.assertEqual(len(self.finish(self.event, status=410)), 1)
        self.assertEqual(self.finish(self.event), [])


if __name__ == "__main__":
    unittest.main()
