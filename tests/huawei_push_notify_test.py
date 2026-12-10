import base64
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT_PATH = pathlib.Path(__file__).resolve().parents[1] / "resources" / "remote" / "huawei-push-notify.py"
SPEC = importlib.util.spec_from_file_location("huawei_push_notify", SCRIPT_PATH)
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MOD)


class HuaweiPushNotifyTests(unittest.TestCase):
    def test_live_end_is_limited_to_current_phone_session_and_activity(self):
        sid = "2eb994a0-1111-2222-3333-444455556666"
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            devices = root / "remote-push-devices.json"
            devices.write_text(json.dumps({"devices": [
                {"deviceId": "phone", "platform": "harmonyos", "token": "qa-token"},
                {"deviceId": "other", "platform": "harmonyos", "token": "other-token"}]}))
            req = {"deviceId": "phone", "activityId": 11, "active": True}
            self.assertFalse(MOD.live_binding(root, sid, req))
            (root / "huawei-liveview-device.json").write_text('{"deviceId":"phone"}')
            self.assertFalse(MOD.live_binding(root, sid, dict(req, deviceId="other")))
            first = MOD.live_binding(root, sid, req)
            current = MOD.live_binding(root, sid, dict(req, activityId=12))
            MOD.live_binding(root, sid, dict(req, active=False))
            self.assertEqual(MOD.live_binding(root, sid), current)
            self.assertFalse(MOD.live_binding(root, sid.replace("2222", "3333")))
            cfg = {"devices_file": str(devices), "test_message": True, "log_file": str(root / "test.log")}
            with patch.object(MOD, "send_push_v3", return_value=(200, {"code": "80000000"})) as send:
                MOD.finish_live_view(cfg, first)
                send.assert_not_called()
                with patch.object(MOD.time, "time", return_value=current["expires"] + 1):
                    MOD.finish_live_view(cfg, current)
                    send.assert_not_called()
                MOD.finish_live_view(cfg, current)
                send.assert_called_once()
                body = send.call_args.args[1]
                self.assertEqual(send.call_args.kwargs["push_type"], "7")
                self.assertEqual(body["payload"]["activityData"]["notificationData"]["clickAction"], {"actionType": 0})
                self.assertEqual(body["target"]["token"], ["qa-token"])
                self.assertEqual((body["payload"]["operation"], body["payload"]["activityId"]), (2, 12))
                self.assertFalse(MOD.live_binding(root, sid))

    def test_hash_notification_id_matches_harmonyos_fnv1a(self):
        # Deterministic positive range [10000, 809999]
        nid1 = MOD.hash_notification_id("2eb994a0-1111-2222-3333-444455556666")
        nid2 = MOD.hash_notification_id("2eb994a0-1111-2222-3333-444455556666")
        self.assertEqual(nid1, nid2)
        self.assertGreaterEqual(nid1, 10000)
        self.assertLess(nid1, 810000)

    def test_build_push_v3_body_structure(self):
        body = MOD.build_push_v3_body(
            tokens=["  tok-1  ", "", "tok-2"],
            title="Demo · 任务已完成",
            body="**结论**：已完成 `foo.ts` 修复，详见 [报告](a.md)",
            sid="sid-abc",
            add_num=1,
            test_message=True,
            category="IM",
            ttl=3600,
        )
        self.assertEqual(body["target"]["token"], ["tok-1", "tok-2"])
        self.assertTrue(body["pushOptions"]["testMessage"])
        self.assertEqual(body["pushOptions"]["ttl"], 3600)
        notif = body["payload"]["notification"]
        self.assertEqual(notif["category"], "IM")
        self.assertEqual(notif["badge"], {"addNum": 1})
        self.assertEqual(notif["clickAction"], {"actionType": 0, "data": {"openSid": "sid-abc"}})
        self.assertEqual(notif["notifyId"], MOD.hash_notification_id("sid-abc"))
        self.assertNotIn("**", notif["body"])
        self.assertIn("foo.ts", notif["body"])

    def test_build_push_jwt_ps256_roundtrip_with_ephemeral_rsa_key(self):
        with tempfile.TemporaryDirectory() as td:
            key_path = pathlib.Path(td) / "test.pem"
            pub_path = pathlib.Path(td) / "test.pub.pem"
            subprocess.run(["openssl", "genrsa", "-out", str(key_path), "2048"], check=True, capture_output=True)
            subprocess.run(["openssl", "rsa", "-in", str(key_path), "-pubout", "-out", str(pub_path)], check=True, capture_output=True)

            cfg = {
                "key_id": "kid-test-123",
                "sub_account": "999999",
                "private_key": key_path.read_text(encoding="utf-8"),
                "token_uri": "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
            }
            jwt_str = MOD.build_push_jwt(cfg, now=1700000000)
            parts = jwt_str.split(".")
            self.assertEqual(len(parts), 3)

            def decode_seg(seg: str) -> dict:
                pad = "=" * (-len(seg) % 4)
                return json.loads(base64.urlsafe_b64decode(seg + pad).decode("utf-8"))

            header = decode_seg(parts[0])
            payload = decode_seg(parts[1])
            self.assertEqual(header, {"kid": "kid-test-123", "typ": "JWT", "alg": "PS256"})
            self.assertEqual(payload["iss"], "999999")
            self.assertEqual(payload["aud"], "https://oauth-login.cloud.huawei.com/oauth2/v3/token")
            self.assertEqual(payload["iat"], 1700000000)
            self.assertEqual(payload["exp"], 1700003600)

            sig_pad = "=" * (-len(parts[2]) % 4)
            sig_bytes = base64.urlsafe_b64decode(parts[2] + sig_pad)
            sig_file = pathlib.Path(td) / "sig.bin"
            sig_file.write_bytes(sig_bytes)
            verify = subprocess.run(
                [
                    "openssl", "dgst", "-sha256",
                    "-sigopt", "rsa_padding_mode:pss",
                    "-sigopt", "rsa_pss_saltlen:32",
                    "-sigopt", "rsa_mgf1_md:sha256",
                    "-verify", str(pub_path),
                    "-signature", str(sig_file),
                ],
                input=f"{parts[0]}.{parts[1]}".encode("ascii"),
                capture_output=True,
            )
            self.assertEqual(verify.returncode, 0, verify.stderr.decode("utf-8", "replace"))

    def test_extract_latest_assistant_preview_and_dedupe(self):
        with tempfile.TemporaryDirectory() as td:
            tr = pathlib.Path(td) / "session.jsonl"
            tr.write_text(
                "\n".join([
                    json.dumps({"type": "user", "message": {"content": "hello"}}),
                    json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "第一步"}]}}),
                    json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "最终结论已完成"}]}}),
                ]) + "\n",
                encoding="utf-8",
            )
            self.assertEqual(MOD.extract_latest_assistant_preview(str(tr)), "最终结论已完成")

            dedupe = pathlib.Path(td) / ".dedupe.json"
            self.assertFalse(MOD.should_skip_dedupe(dedupe, "s1:Stop:100", now=1000.0))
            self.assertTrue(MOD.should_skip_dedupe(dedupe, "s1:Stop:100", now=1005.0))
            self.assertFalse(MOD.should_skip_dedupe(dedupe, "s1:Stop:100", now=1020.0))

    def test_find_pending_background_tasks_tracks_shells_agents_and_resumed_agents(self):
        now_ts = 1796738000.0
        with tempfile.TemporaryDirectory() as td:
            tr = pathlib.Path(td) / "session.jsonl"
            lines = [
                # Stale 25-day-old enqueued notice must be ignored
                json.dumps({
                    "type": "queue-operation",
                    "operation": "enqueue",
                    "timestamp": "2026-11-13T11:32:52.459Z",
                    "content": "<task-notification><task-id>old1</task-id><status>completed</status></task-notification>",
                }),
                # Background shell launched
                json.dumps({
                    "type": "user",
                    "timestamp": "2026-12-08T13:50:00.000Z",
                    "message": {"content": [{"type": "tool_result", "tool_use_id": "t_shell", "content": "started"}]},
                    "toolUseResult": {"backgroundTaskId": "bg_shell_1"},
                }),
                # Resumed subagent via SendMessage
                json.dumps({
                    "type": "user",
                    "timestamp": "2026-12-08T13:51:00.000Z",
                    "message": {"content": [{"type": "tool_result", "tool_use_id": "t_resume", "content": "resumed"}]},
                    "toolUseResult": {"success": True, "resumedAgentId": "agent_a1"},
                }),
            ]
            tr.write_text("\n".join(lines) + "\n", encoding="utf-8")
            pending = MOD.find_pending_background_tasks(str(tr), now=now_ts)
            self.assertEqual(len(pending), 2)
            self.assertEqual({p["kind"] for p in pending}, {"shell", "agent"})

            # Queue enqueue alone does NOT clear pending (Claude hasn't consumed it yet)
            lines.append(json.dumps({
                "type": "queue-operation",
                "operation": "enqueue",
                "timestamp": "2026-12-08T13:52:00.000Z",
                "content": "<task-notification><task-id>agent_a1</task-id><tool-use-id>t_resume</tool-use-id><status>completed</status></task-notification>",
            }))
            tr.write_text("\n".join(lines) + "\n", encoding="utf-8")
            self.assertEqual(len(MOD.find_pending_background_tasks(str(tr), now=now_ts)), 2)

            # Consumed user <task-notification> clears resumed agent; TaskStop clears shell
            lines.append(json.dumps({
                "type": "user",
                "timestamp": "2026-12-08T13:52:05.000Z",
                "message": {"content": "<task-notification><task-id>agent_a1</task-id><tool-use-id>t_resume</tool-use-id><status>completed</status></task-notification>"},
            }))
            lines.append(json.dumps({
                "type": "user",
                "timestamp": "2026-12-08T13:52:10.000Z",
                "message": {"content": [{"type": "tool_result", "tool_use_id": "t_stop", "content": "stopped"}]},
                "toolUseResult": {"task_id": "bg_shell_1", "task_type": "local_bash"},
            }))
            tr.write_text("\n".join(lines) + "\n", encoding="utf-8")
            self.assertEqual(MOD.find_pending_background_tasks(str(tr), now=now_ts), [])


if __name__ == "__main__":
    unittest.main()
