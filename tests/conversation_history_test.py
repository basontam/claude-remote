import importlib.util
import io
import json
import os
import hashlib
import time
import tempfile
import unittest
from unittest.mock import patch
import uuid
from pathlib import Path

spec = importlib.util.spec_from_file_location("conversation", Path(__file__).resolve().parents[1] / "resources/remote/conversation.py")
history = importlib.util.module_from_spec(spec)
spec.loader.exec_module(history)


class TranscriptTests(unittest.TestCase):
    def setUp(self):
        for flag in ("O_NOFOLLOW","O_NONBLOCK"):
            self.enterContext(patch.object(history.os,flag,getattr(history.os,flag,0),create=True))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.sid = str(uuid.uuid4())
        self.log = self.root / "projects" / "project" / (self.sid + ".jsonl")
        self.log.parent.mkdir(parents=True)
        self.req = dict(config=str(self.root), sid=self.sid)

    def line(self, text, **extra):
        row = dict(sessionId=self.sid, type="assistant", uuid=str(uuid.uuid4()), timestamp="2026-01-01T00:00:00Z", cwd="/workspace/a",
                   message=dict(content=[dict(type="thinking", thinking="内部内容"), dict(type="text", text=text)]))
        row.update(extra)
        return json.dumps(row).encode() + b"\n"

    def test_long_user_line_crossing_first_scan_block_is_not_skipped(self):
        before = self.line("before")
        user = self.line("", type="user", message={"content": "x" * 300000})
        data = before + user + self.line("after")
        start, count = history.find_turn_start(io.BytesIO(data), len(data), self.sid, 1, len(data), time.monotonic() + 2)
        self.assertEqual((start, count), (len(before), 1))

    def test_slow_manifest_does_not_block_transcript_or_cross_file_changes(self):
        from datetime import datetime, timezone
        from threading import Event

        root = "/opt/claude-code/workspace/test"
        for changed in (False, True):
            release, notified = Event(), Event()
            self.log.write_bytes(self.line("before"))
            base = history.page(self.req)
            with self.log.open("ab") as f:
                f.write(self.line("", type="user", cwd=root, message={"content": "hello"},
                                  timestamp=datetime.now(timezone.utc).isoformat()))
            req = dict(self.req, root=root, identity=base["identity"], offset=base["offset"], watch=True, asyncSamples=True)

            class Output(io.StringIO):
                def flush(self):
                    if "transcriptChanged" in self.getvalue():
                        notified.set()

            out = Output()

            def manifest(*_):
                if not release.wait(3):
                    raise ValueError("blocked")
                return dict(directory="test", files={})

            def requests():
                yield json.dumps(req).encode()
                first = json.loads(out.getvalue().splitlines()[0])
                self.assertEqual(first["sampling"], "start")
                self.assertEqual(first["events"][-1]["text"], "hello")
                req["offset"] = first["offset"]
                yield json.dumps(req).encode()
                self.assertEqual(json.loads(out.getvalue().splitlines()[-1])["sampling"], "waiting")
                if changed:
                    with self.log.open("ab") as f:
                        f.write(self.line("later"))
                release.set()
                self.assertTrue(notified.wait(2))
                yield json.dumps(req).encode()

            with patch.object(history.sys, "stdin") as stdin, \
                    patch.object(history, "watch_transcript", return_value=None), \
                    patch.object(history, "project_manifest", side_effect=manifest), patch.object(history.sys, "stdout", out):
                stdin.buffer = requests()
                history.serve()
            last = json.loads(out.getvalue().splitlines()[-1])
            if changed:
                self.assertNotIn("sample", last)
            else:
                self.assertEqual(last["sample"]["edge"], "start")

    def test_bash_description_is_separate_from_command_and_background_flag(self):
        for background in (False, True):
            command = dict(command="printf 42", description="Decompose monthly unit totals")
            if background:
                command["run_in_background"] = True
            row = dict(type="assistant", message=dict(content=[
                dict(type="tool_use", id="toolu_01", name="Bash", input=command)]))
            start, = history.events(row, self.sid, 0)
            self.assertEqual(start["kind"], "start")
            self.assertEqual(start["text"], "printf 42")
            self.assertEqual(start.get("description"), command["description"])
            self.assertEqual(start.get("background", False), background)

    def test_paste_receipt_and_display_share_the_original_multiline_body(self):
        text = "主题：\n  数据 <b>保留</b>\n结论"
        wrapped = '\n\n<pasted_content id="81ce">\n' + text + '\n</pasted_content id="81ce">\n'
        for row in [
            dict(type="user", message=dict(content=wrapped)),
            dict(type="queue-operation", operation="enqueue", content=wrapped),
            dict(type="attachment", attachment=dict(type="queued_command", prompt=wrapped,
                 commandMode="prompt", humanTurn=True, source_uuid="cmd1")),
        ]:
            item, = history.events(row, self.sid, 45)
            self.assertEqual((item["text"], item["historyText"], item["logOffset"]), (text, text, 45))
        for raw in [wrapped.replace('/pasted_content id="81ce"', '/pasted_content id="1234"'),
                    "示例：" + wrapped, wrapped + "其他内容", wrapped.strip()]:
            item, = history.events(dict(type="user", message=dict(content=raw)), self.sid, 0)
            self.assertEqual(item["historyText"], raw)
        answer, = history.events(dict(type="assistant", message=dict(content=wrapped)), self.sid, 0)
        self.assertEqual(answer["text"], wrapped)
        long = "一" * 64001
        item, = history.events(dict(type="user", message=dict(content=wrapped.replace(text, long))), self.sid, 0)
        self.assertEqual(item["historyDigest"], hashlib.sha256(long.encode()).hexdigest())

    def test_agent_dispatch_is_distinct_from_completion(self):
        start = dict(type="assistant", message=dict(content=[dict(type="tool_use", id="toolu_01", name="Agent",
                     input=dict(description="复核报表",prompt="检查工作簿",run_in_background=True))]))
        launch = dict(type="user", message=dict(content=[dict(type="tool_result",tool_use_id="toolu_01",content="已启动")]),
                      toolUseResult=dict(isAsync=True,status="async_launched",agentId="a1234"))
        body = "<task-notification><task-id>a1234</task-id><tool-use-id>toolu_01</tool-use-id><status>completed</status><summary>复核完毕</summary><result>已通过</result></task-notification>"
        notice = dict(type="queue-operation",operation="enqueue",content=body)
        fake = dict(type="user",message=dict(content=body))
        agent = lambda row: history.events(row,self.sid,0)[0]
        self.assertEqual(agent(start)["agent"]["task"],"检查工作簿")
        self.assertEqual(agent(start)["agent"]["phase"],"queued")
        self.assertEqual(agent(launch)["agent"]["phase"],"running")
        self.assertEqual(agent(notice)["agent"]["result"],"已通过")
        self.assertEqual(agent(fake)["kind"],"user")
        self.assertNotIn("childId", agent(notice)["agent"])
        self.assertEqual(agent(notice)["id"],agent(dict(type="user",promptSource="system",origin={},message=dict(content=body)))["id"])

    def test_monitor_event_is_work_only_on_consumption(self):
        body = ('<task-notification>\n<task-id>job42</task-id>\n'
                '<summary>Monitor event: "构建进度"</summary>\n'
                '<event>第一行\n第二行 &lt; 3</event>\n</task-notification>')
        origin = dict(kind="task-notification", producer="monitor")
        user = dict(type="user", promptSource="system", origin=origin, message=dict(content=body))
        attachment = dict(type="attachment", attachment=dict(type="queued_command", origin=origin, prompt=body))
        for operation in ("enqueue", "remove", "dequeue"):
            self.assertFalse(history.events(dict(type="queue-operation", operation=operation, content=body), self.sid, 1))
        for row in (user, attachment, dict(user, message=dict(content=[dict(type="text", text=body)]))):
            item, = history.events(row, self.sid, 2)
            self.assertEqual((item["kind"], item["description"], item["text"]),
                             ("monitor", "构建进度", "第一行\n第二行 < 3"))
            self.assertNotIn("history", item)
            self.assertNotIn("agent", item)
            self.assertFalse(history.is_real_human_user_row(row, self.sid))
        literal, = history.events(dict(type="user", message=dict(content=body)), self.sid, 3)
        self.assertEqual((literal["kind"], literal["text"]), ("user", body))
        self.assertEqual(history.events(dict(user, message=dict(content="<task-notification>")), self.sid, 4), [])

    def test_agent_notice_with_child_id_and_no_tool_use_id(self):
        for original, expected in (("completed", "completed"), ("failed", "failed"),
                                   ("cancelled", "stopped"), ("canceled", "stopped"), ("killed", "stopped")):
            with self.subTest(status=original):
                body = f"<task-notification><task-id>a1234</task-id><status>{original}</status></task-notification>"
                queue = dict(type="queue-operation",operation="enqueue",content=body)
                attachment = dict(type="attachment",attachment=dict(type="queued_command",prompt=body))
                notice, = history.events(queue, self.sid, 1)
                self.assertEqual(notice["agent"], dict(key="", record="notice", taskId="a1234", phase=expected, activity="", result=""))
                self.assertEqual(history.events(attachment, self.sid, 2)[0]["id"], notice["id"])
                self.assertFalse(history.events({**queue, "operation": "remove"}, self.sid, 3))

    def test_tool_result_cancel_is_not_a_failure(self):
        row = dict(type="user", message=dict(content=[dict(type="tool_result",tool_use_id="toolu_task",content="取消",is_error=True)]),
                   toolUseResult=dict(interrupted=True))
        result, = history.events(row, self.sid, 0)
        self.assertEqual((result["kind"], result["agentPhase"]), ("result", "stopped"))
        row["toolUseResult"] = dict(agentId="child", status="cancelled")
        result, = history.events(row, self.sid, 0)
        self.assertEqual(result["agent"]["phase"], "stopped")

    @unittest.skipUnless(os.name=="posix","目录句柄行为在真实 Linux 端验证")
    def test_child_transcript_belongs_to_session_and_agent(self):
        self.log.write_bytes(self.line("主记录"))
        folder = self.log.parent/self.sid/"subagents"
        folder.mkdir(parents=True)
        child, tool = "a1234", "toolu_01"
        (folder/("agent-"+child+".meta.json")).write_text(json.dumps(dict(toolUseId=tool)))
        event, = history.link_agents(str(self.log.parent),self.sid,[tool])
        self.assertEqual(event["agent"]["childId"],child)
        path = folder/("agent-"+child+".jsonl")
        path.write_bytes(self.line("当前委派",agentId=child,isSidechain=True)+self.line("其他任务",agentId="other",isSidechain=True)+self.line("其他会话",sessionId=str(uuid.uuid4()),agentId=child))
        first = history.page(dict(self.req,childId=child,tool=tool))
        self.assertEqual([e["text"] for e in first["events"]],["当前委派"])
        self.assertNotIn("model", first)
        with path.open("ab") as f:
            f.write(self.line("",agentId=child,isSidechain=True,message=dict(model="claude-sonnet-5-5",content="新的回复")))
            f.write(self.line("",agentId="other",message=dict(model="claude-opus-5-5",content="其他会话")))
            f.write(self.line("",agentId=child,isMeta=True,message=dict(model="unrelated",content="内部记录")))
        second = history.page(dict(self.req,childId=child,tool=tool,identity=first["identity"],offset=first["offset"]))
        self.assertEqual([e["text"] for e in second["events"]],["新的回复"])
        self.assertEqual(second["model"],"claude-sonnet-5-5")
        with self.assertRaises(ValueError):
            history.page(dict(self.req,childId="../escape",tool=tool))
        path.unlink()
        path.symlink_to(self.log)
        with self.assertRaises(OSError):
            history.page(dict(self.req,childId=child,tool=tool))

    def test_backlog_batch_preserves_first_page_and_event_order(self):
        messages = ["第 %04d 条 " % i + "abcdef" * 160 for i in range(1600)]
        self.log.write_bytes(b"".join(self.line(message) for message in messages))
        current = history.page(self.req)
        visible = lambda events: [e["text"] for e in events if e["kind"] != "thinking"]
        first_count = len(visible(current["events"]))
        self.assertTrue(current["reset"] and current["more"])
        self.assertLess(first_count, 250)
        received = visible(current["events"])
        current = history.page(dict(self.req, identity=current["identity"], offset=current["offset"]))
        self.assertGreater(len(visible(current["events"])), first_count * 2)
        while True:
            received.extend(visible(current["events"]))
            if not current["more"]:
                break
            current = history.page(dict(self.req, identity=current["identity"], offset=current["offset"]))
        self.assertEqual(received, messages)

    def test_recent_turns_backfill_and_live_append_have_separate_cursors(self):
        def turn(i):
            return self.line("问题%d" % i, type="user") + self.line("回答%d" % i)
        count = 65
        self.log.write_bytes(b"".join(turn(i) for i in range(count)) + self.line("尚未写完")[:-1])
        recent = history.page(dict(self.req, recent=True))
        text = lambda page: [e["text"] for e in page["events"] if e["kind"] != "thinking"]
        self.assertEqual(text(recent), [word + str(i) for i in range(count - 6, count) for word in ("问题", "回答")])
        self.assertFalse(recent["more"])
        with self.log.open("ab") as f:
            f.write(b"\n" + turn(count))
        live = history.page(dict(self.req, recent=True, offset=recent["offset"], identity=recent["identity"]))
        self.assertEqual(text(live), ["尚未写完", "问题65", "回答65"])
        self.assertNotIn("before", live)
        collected, before = text(recent), recent["before"]
        while before:
            older = history.page(dict(self.req, before=before, identity=recent["identity"]))
            self.assertLessEqual(len(text(older)), 48)
            self.assertLess(older["before"], before)
            self.assertEqual(older["offset"], before)
            self.assertFalse(older["more"] or older["reset"])
            before, collected = older["before"], text(older) + collected
        self.assertEqual(collected, [word + str(i) for i in range(count) for word in ("问题", "回答")])
        with self.assertRaises(ValueError):
            history.page(dict(self.req, before=recent["before"], identity="过期"))
        with self.assertRaises(ValueError):
            history.page(dict(self.req, before=recent["before"] - 1, identity=recent["identity"]))

    def test_recent_handles_large_and_unterminated_rows(self):
        self.log.write_bytes(self.line("开始", type="user") + self.line("大" * 180000) + self.line("最后一段"))
        req = dict(self.req, recent=True)
        tail = history.page(req)
        self.assertEqual([e["text"] for e in tail["events"] if e["kind"] != "thinking"], ["最后一段"])
        middle = history.page(dict(self.req, before=tail["before"], identity=tail["identity"]))
        self.assertTrue([e["text"] for e in middle["events"] if e["kind"] != "thinking"][0].startswith("大"))
        first = history.page(dict(self.req, before=middle["before"], identity=tail["identity"]))
        self.assertEqual(first["before"], 0)
        self.assertEqual(first["events"][0]["text"], "开始")
        self.log.write_bytes(b"x" * 200000)
        empty = history.page(req)
        self.assertEqual((empty["before"], empty["offset"], empty["events"], empty["more"]), (0, 0, [], False))

    def test_watch_emits_once_and_closes_each_descriptor(self):
        self.log.write_bytes(self.line("watch"))
        query = json.dumps(dict(self.req, recent=True, watch=True)).encode() + b"\n"
        source = io.TextIOWrapper(io.BytesIO(query * 2))
        output = io.StringIO()
        descriptors = []

        def arm(stream):
            descriptors.append(os.dup(stream.fileno()))
            return descriptors[-1]

        with patch.object(history.sys, "stdin", source), patch.object(history.sys, "stdout", output), \
                patch.object(history, "watch_transcript", side_effect=arm), \
                patch.object(history.select, "select", side_effect=lambda fds, *_: ([fds[1]], [], [])):
            history.serve()
        first, signal, second, again = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(first, second)
        self.assertEqual(signal, {"transcriptChanged": True})
        self.assertEqual(signal, again)
        for fd in descriptors:
            with self.assertRaises(OSError):
                os.fstat(fd)

    def test_persistent_reader_accepts_multiple_queries_after_a_read_error(self):
        self.log.write_bytes(self.line("同一进程读页"))
        requests = (dict(self.req, recent=True), dict(self.req, sid="invalid"), dict(self.req, recent=True))
        source = io.TextIOWrapper(io.BytesIO(b"".join(json.dumps(req).encode() + b"\n" for req in requests)))
        output = io.StringIO()
        with patch.object(history.sys, "stdin", source), patch.object(history.sys, "stdout", output):
            history.serve()
        first, failed, last = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(first, last)
        self.assertEqual([e["text"] for e in first["events"] if e["kind"] != "thinking"], ["同一进程读页"])
        self.assertIn("error", failed)

    def test_native_queue_evidence_from_raw_transcript(self):
        def row(value):
            return dict(value, sessionId=self.sid)
        command = "12345678-1234-4234-8234-123456789abc"
        sender = dict(kind="human")
        entries = [
            row(dict(type="queue-operation", operation="enqueue", content="单独的一条", commandUuid=command)),
            row(dict(type="queue-operation", operation="dequeue")),
            row(dict(type="queue-operation", operation="dequeue", content="另一条", commandUuid="other")),
            row(dict(type="user", message=dict(content="单独的一条\n合并的另一条"))),
            row(dict(type="attachment", uuid="attachment-row", attachment=dict(
                type="queued_command", commandMode="prompt", origin=sender, source_uuid=command,
                prompt=[dict(type="image", source=dict(type="base64", data="fake")), dict(type="text", text="单独的一条")]))),
        ]
        lines = [json.dumps(entry, ensure_ascii=False).encode("utf-8") + b"\n" for entry in entries]
        self.log.write_bytes(b"".join(lines))
        records = history.page(self.req)["events"]
        enqueued, dequeued, merged, consumed = records
        self.assertEqual((enqueued["history"], enqueued["historyText"], enqueued["logOffset"]), ("native_queued", "单独的一条", 0))
        self.assertEqual(enqueued["nativeQueue"]["commandId"], command)
        self.assertEqual((dequeued["history"], dequeued["historyText"]), ("native_dequeue", "另一条"))
        self.assertEqual(merged["historyText"], "单独的一条\n合并的另一条")
        self.assertEqual((consumed["kind"], consumed["history"], consumed["historyText"], consumed["logOffset"]),
                         ("user", "queued_command", "单独的一条", sum(map(len, lines[:-1]))))
        self.assertEqual(consumed["nativeQueue"]["commandId"], command)

    def test_native_queue_ignores_nonhuman_and_unverifiable_records(self):
        def attachment(**fields):
            value = dict(type="queued_command", commandMode="prompt", origin=dict(kind="human"), prompt="确认正文")
            value.update(fields)
            return dict(type="attachment", uuid="row", attachment=value)
        for row in [
            attachment(origin=dict(kind="peer")), attachment(origin=dict(kind="coordinator")),
            attachment(commandMode="task-notification"), attachment(isMeta=True), attachment(origin=None),
            dict(type="attachment", attachment=dict(type="queued_command", commandMode="prompt", origin=dict(kind="human"), prompt="无标识")),
            dict(type="queue-operation", operation="enqueue", content="<task-notification>不完整的通知"),
            dict(type="queue-operation", operation="enqueue", content=None, commandUuid="cmd"),
            dict(type="queue-operation", operation="remove", content="移出的输入", commandUuid="cmd"),
        ]:
            with self.subTest(row=row):
                self.assertEqual(history.events(row, self.sid, 0), [])
        long_text = "长" * 64001 + "\r\n末尾"
        record, = history.events(attachment(prompt=long_text), self.sid, 55)
        self.assertEqual(record["historyDigest"], hashlib.sha256(long_text.replace("\r\n", "\n").encode("utf-8")).hexdigest())
        self.assertNotIn("historyText", record)

    def test_long_prompt_digest_uses_full_normalized_text_without_duplicate_body(self):
        for parts in [("甲" * 64000 + "\r\n尾",), ("甲" * 32000 + "\r乙", "丙" * 32000 + "\r\n尾")]:
            with self.subTest(block_count=len(parts)):
                row = dict(type="user", message=dict(content=[dict(type="text", text=text) for text in parts]))
                events = history.events(row, self.sid, 70)
                primary, = [e for e in events if e.get("history") == "user_message"]
                expected = "\n".join(parts).replace("\r\n", "\n").replace("\r", "\n")
                digest = hashlib.sha256(expected.encode("utf-8")).hexdigest()
                self.assertEqual(primary["historyDigest"], digest)
                self.assertEqual(primary["logOffset"], 70)
                self.assertNotIn("historyText", primary)
                self.assertNotIn("尾", primary["text"])
                self.assertTrue(all("historyDigest" not in e for e in events[1:]))

    def test_real_prompt_tool_text_and_end_are_incremental(self):
        self.log.write_bytes(self.line("既有历史", type="user"))
        baseline = history.page(dict(self.req, recent=True))
        request = dict(self.req, recent=True, identity=baseline["identity"], offset=baseline["offset"])
        prompt = self.line("", type="user", uuid="prompt", message=dict(content=[
            dict(type="text", text="请核查"), dict(type="text", text="并给出结果")
        ]))
        with self.log.open("ab") as f:
            f.write(prompt)
            f.write(self.line("", message=dict(content=[dict(type="tool_use", id="tool-1", name="Read", input={})])))
        first = history.page(request)
        self.assertFalse(first["reset"])
        self.assertEqual([e["kind"] for e in first["events"]], ["user", "user", "start"])
        user, = [e for e in first["events"] if e.get("history")]
        self.assertEqual((user["id"], user["logOffset"], user["historyText"]),
                         ("prompt:0", baseline["offset"], "请核查\n并给出结果"))
        text = self.line("先显示这段正文")
        with self.log.open("ab") as f:
            f.write(text[:-1])
        request["offset"] = first["offset"]
        self.assertEqual(history.page(request)["offset"], first["offset"])
        with self.log.open("ab") as f:
            f.write(text[-1:])
        second = history.page(request)
        self.assertEqual([e["text"] for e in second["events"] if e["kind"] != "thinking"], ["先显示这段正文"])
        with self.log.open("ab") as f:
            f.write(self.line("系统提示", type="user", promptSource="system"))
            f.write(self.line("", type="user", message=dict(content=[
                dict(type="tool_result", tool_use_id="tool-1", content="完成"),
                dict(type="text", text="工具附带内容")
            ])))
            f.write(self.line("", message=dict(content="结束", stop_reason="end_turn"), uuid="answer"))
            f.write(self.line("", type="system", subtype="turn_duration", uuid="duration"))
        request["offset"] = second["offset"]
        third = history.page(request)
        self.assertEqual([(e["id"], e["history"]) for e in third["events"] if e.get("history")],
                         [("answer:end", "end_turn"), ("duration:end", "turn_duration")])
        with self.log.open("ab") as f:
            f.write(self.line("忽略", isMeta=True))
        request["offset"] = third["offset"]
        fourth = history.page(request)
        self.assertGreater(fourth["offset"], third["offset"])
        self.assertEqual(fourth["events"], [])

    def test_stop_reasons_only_close_assistant_messages_without_tool_use(self):
        text = dict(type="text", text="说明")
        tool = dict(type="tool_use", id="t1", name="Read", input={})
        for reason in ("end_turn", "stop_sequence", "max_tokens", "tool_use", None):
            for blocks in ([text], [text, tool]):
                with self.subTest(reason=reason, blocks=blocks):
                    row = dict(type="assistant", uuid="a", message=dict(content=blocks, stop_reason=reason))
                    ended = [e.get("history") for e in history.events(row, self.sid, 0) if e["kind"] == "end"]
                    expected = ["end_turn"] if reason in ("end_turn", "stop_sequence", "max_tokens") and tool not in blocks else []
                    self.assertEqual(ended, expected)

    def test_compact_summary_emits_single_marked_event_without_prompt_history(self):
        row = dict(
            sessionId=self.sid,
            type="user",
            uuid="compact-1",
            timestamp="2026-01-01T00:00:00Z",
            cwd="/workspace/a",
            isCompactSummary=True,
            isVisibleInTranscriptOnly=True,
            message=dict(content=[
                dict(type="text", text="This session is being continued from a previous conversation that ran out of context."),
                dict(type="text", text="Summary:\n要点一"),
            ]),
        )
        items = history.events(row, self.sid, 42)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["kind"], "user")
        self.assertTrue(items[0]["compactSummary"])
        self.assertNotIn("history", items[0])
        self.assertIn("要点一", items[0]["text"])

    def test_partial_reconnect_filter_and_rotation(self):
        second = self.line("second")
        self.log.write_bytes(self.line("first") + self.line("foreign", sessionId=str(uuid.uuid4())) + self.line("child", isSidechain=True) + second[:-1])
        p = history.page(self.req)
        self.assertEqual([r["text"] for r in p["events"] if r["kind"] != "thinking"], ["first"])
        with self.log.open("ab") as f:
            f.write(b"\n")
        request = dict(self.req, identity=p["identity"], offset=p["offset"])
        self.assertEqual([r["text"] for r in history.page(request)["events"] if r["kind"] != "thinking"], ["second"])
        self.log.rename(self.log.with_suffix(".old"))
        self.log.write_bytes(self.line("replaced"))
        result = history.page(request)
        self.assertTrue(result["reset"])
        self.assertEqual([r["text"] for r in result["events"] if r["kind"] != "thinking"], ["replaced"])

    @unittest.skipUnless(os.open in os.supports_dir_fd, "远端 Linux 目录句柄实测")
    def test_snapshot_provenance_requires_original_backup(self):
        backup = self.root / "file-history" / self.sid / "aaa@v1"
        backup.parent.mkdir(parents=True)
        backup.write_text("before")
        stamp = dict(type="file-history-snapshot", snapshot=dict(messageId="user1", trackedFileBackups={
            "src/a.py": dict(backupFileName=backup.name), "unavailable": dict(backupFileName="missing")}))
        event = history.events(stamp, self.sid, 0, str(self.root))[0]
        self.assertEqual(event["files"], {"src/a.py": hashlib.sha256(b"before").hexdigest()})
        self.assertEqual(history.events(dict(stamp,isSnapshotUpdate=True), self.sid, 1), [])

    @unittest.skipUnless(os.open in os.supports_dir_fd, "远端 Linux 目录句柄实测")
    def test_project_scope_and_late_writes(self):
        project = self.root / "project"
        project.mkdir()
        file = project / "结果.bin"
        file.write_bytes(b"\0data")
        (project / "链接").symlink_to(self.root)
        (project / ".git").mkdir()
        (project / ".git" / "config").write_text("忽略")
        os.mkfifo(project / "管道")
        old = time.time_ns()
        sample = history.project_manifest(str(project), old)
        self.assertEqual(sample["files"], {"结果.bin": hashlib.sha256(b"\0data").hexdigest()})
        time.sleep(0.01)
        file.write_bytes(b"\0else")
        with self.assertRaises(ValueError):
            history.project_manifest(str(project), old)
        with self.assertRaises(OSError):
            history.project_manifest(str(project / "链接"), time.time_ns())

    @unittest.skipUnless(os.open in os.supports_dir_fd, "远端 Linux 目录句柄实测")
    def test_snapshot_link_and_missing_backup_are_unknown(self):
        folder = self.root / "file-history" / self.sid
        folder.mkdir(parents=True)
        (folder / "a@v1").symlink_to(self.root / "private")
        (self.root / "private").write_text("目录外内容")
        stamp = dict(type="file-history-snapshot", snapshot=dict(messageId="p", trackedFileBackups={
            "new": dict(backupFileName=None), "link": dict(backupFileName="a@v1"),
            "bad": dict(backupFileName="../../private"), "missing": dict(backupFileName="b@v1")}))
        self.assertEqual(history.events(stamp, self.sid, 0, str(self.root))[0]["files"], {"new": None})

    def test_tools_keep_exit_code_only_when_supplied(self):
        row = dict(type="user", message=dict(content=[dict(type="tool_result",tool_use_id="u",content="error",is_error=True)]))
        event = history.events(row, self.sid, 0)[0]
        self.assertTrue(event["failed"])
        self.assertIsNone(event["code"])
        event = history.events(dict(row, toolUseResult=dict(exitCode=3)), self.sid, 0)[0]
        self.assertEqual(event["code"], 3)

    def test_write_diff(self):
        result = history.events(dict(type="user",message=dict(content=[dict(type="tool_result",tool_use_id="u")]),
                                     toolUseResult=dict(type="update",originalFile="first",content="second")),self.sid,0)[0]
        self.assertIn("-first",result["patch"])
        self.assertIn("+second",result["patch"])

    def test_zero_baseline_transitions_to_first_file_without_skipping_new_prompt(self):
        request = dict(self.req, recent=True)
        initial = history.page(request)
        self.assertEqual(initial, dict(identity="absent:"+self.sid, before=0, offset=0, more=False,
                                       complete=True, reset=True, events=[]))
        request.update(identity=initial["identity"], offset=0)
        self.assertFalse(history.page(request)["reset"])
        prompt = self.line("首条消息", type="user", uuid="first")
        self.log.write_bytes(prompt[:-1])
        created = history.page(request)
        self.assertEqual((created["created"], created["reset"], created["offset"], created["events"]),
                         (True, False, 0, []))
        self.assertFalse(created["complete"] or created["more"])
        with self.log.open("ab") as f:
            f.write(prompt[-1:])
        first = history.page(dict(request, identity=created["identity"], offset=created["offset"]))
        self.assertTrue(first["complete"])
        self.assertEqual([(event["id"], event["logOffset"]) for event in first["events"]], [("first:1", 0)])
        self.assertNotIn("created", first)
        request.update(identity=initial["identity"], offset=0)
        replay = history.page(request)
        self.assertTrue(replay["created"])
        self.assertEqual(replay["events"], first["events"])

    def test_absent_probe_propagates_permission_errors(self):
        original = history.os.stat
        def deny_candidate(path, *args, **kwargs):
            if os.fspath(path) == str(self.log):
                raise PermissionError("测试记录不可访问")
            return original(path, *args, **kwargs)
        with patch.object(history.os, "stat", side_effect=deny_candidate):
            with self.assertRaises(PermissionError):
                history.page(dict(self.req, recent=True))

    def test_tool_text_and_empty_tail_do_not_hash_project(self):
        self.log.write_bytes(self.line("基线", type="user"))
        root = "/opt/claude-code/workspace/a"
        request = dict(self.req, recent=True, root=root)
        with patch.object(history, "project_manifest") as manifest:
            initial = history.page(request)
            request.update(identity=initial["identity"], offset=initial["offset"])
            with self.log.open("ab") as f:
                f.write(self.line("", message=dict(content=[
                    dict(type="tool_use", id="read", name="Read", input={})
                ])))
                f.write(self.line("真实正文"))
            changed = history.page(request)
            history.page(dict(request, offset=changed["offset"]))
            manifest.assert_not_called()

    def test_unknown_or_ambiguous_session(self):
        self.log.write_bytes(b"")
        self.assertRaises(ValueError, history.page, dict(self.req,sid="../other"))
        twin = self.log.parent.parent / "other" / self.log.name
        twin.parent.mkdir()
        twin.write_bytes(b"")
        self.assertRaises(ValueError, history.page, self.req)

    def test_history_turn_budget_is_independent_of_the_live_cursor(self):
        self.log.write_bytes(b"".join(self.line(str(i), type="user") for i in range(48)))
        recent = history.page(dict(self.req, recent=True))
        older = dict(self.req, identity=recent["identity"], before=recent["before"])
        for limit in [2, 9, 24]:
            page = history.page(dict(older, historyTurns=limit))
            prompts = [int(e["text"]) for e in page["events"] if e.get("history") == "user_message"]
            self.assertEqual(prompts, list(range(42-limit, 42)))
            self.assertEqual(page["offset"], recent["before"])
        self.assertEqual(history.page(older), history.page(dict(older, historyTurns=24)))
        for invalid in [0, 65, True]:
            with self.assertRaises(ValueError):
                history.page(dict(older, historyTurns=invalid))
        self.assertFalse(history.page(dict(self.req, identity=recent["identity"], offset=recent["offset"]))["events"])

    def test_local_slash_commands_do_not_consume_recent_turns_or_mark_user_message(self):
        cmd_row = self.line("<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args></command-args>", type="user")
        out_row = self.line("<local-command-stdout>Set effort level to high (this session only)</local-command-stdout>", type="user")
        real_turns = b"".join(self.line(f"真实问题{i}", type="user") + self.line(f"真实回答{i}") for i in range(6))
        self.log.write_bytes(real_turns + cmd_row + out_row)
        recent = history.page(dict(self.req, recent=True))
        user_prompts = [e["text"] for e in recent["events"] if e.get("history") == "user_message"]
        self.assertEqual(user_prompts, [f"真实问题{i}" for i in range(6)])
        cmd_events = [e for e in recent["events"] if "<command-name>" in e["text"] or "<local-command-stdout>" in e["text"]]
        self.assertEqual(len(cmd_events), 2)
        self.assertTrue(all("history" not in e for e in cmd_events))

    def test_turn_boundary_pagination_crosses_tool_and_compact_gaps_with_slimming(self):
        long_prompt = "真实提问2：" + ("详细需求描述" * 120)
        long_answer = "完整正式回答：" + ("保留全部结论与代码细节" * 80)
        long_thinking = "深度推理过程" * 120
        long_tool_out = "命令输出明细" * 260

        def make_turn(prompt_text, answer_text, with_heavy_gap=False):
            chunks = [self.line(prompt_text, type="user")]
            if with_heavy_gap:
                # Simulate compact summary, task notifications, and 30 heavy tool/thinking rounds
                chunks.append(self.line("这是自动生成的上下文压缩摘要", type="user", isCompactSummary=True))
                notice_body = "<task-notification><task-id>a9999</task-id><status>completed</status><summary>子任务结束</summary></task-notification>"
                chunks.append(json.dumps(dict(sessionId=self.sid, type="queue-operation", operation="enqueue", content=notice_body)).encode() + b"\n")
                for idx in range(30):
                    tid = f"toolu_gap_{idx}"
                    chunks.append(self.line("", message=dict(content=[
                        dict(type="thinking", thinking=long_thinking),
                        dict(type="text", text=f"中间过程播报 {idx}"),
                        dict(type="tool_use", id=tid, name="Bash", input=dict(command=f"echo step-{idx} " + ("x" * 400)))
                    ])))
                    chunks.append(json.dumps(dict(
                        sessionId=self.sid, type="user", uuid=str(uuid.uuid4()), timestamp="2026-01-01T00:00:00Z", cwd="/workspace/a",
                        message=dict(content=[dict(type="tool_result", tool_use_id=tid, content=long_tool_out)]),
                        toolUseResult=dict(stdout=long_tool_out)
                    )).encode() + b"\n")
            chunks.append(self.line(answer_text, message=dict(content=[
                dict(type="thinking", thinking=long_thinking),
                dict(type="text", text=answer_text),
            ])))
            return b"".join(chunks)

        payload = b"".join([
            make_turn("真实提问0", "回答0"),
            make_turn("真实提问1", "回答1"),
            make_turn(long_prompt, long_answer, with_heavy_gap=True),
            make_turn("真实提问3", "回答3"),
            make_turn("真实提问4", "回答4"),
        ])
        self.log.write_bytes(payload)

        # 1) Initial open with recentTurns=2 + turnBoundary=True returns exact last 2 real turns
        recent = history.page(dict(self.req, recent=True, recentTurns=2, turnBoundary=True))
        recent_prompts = [e["text"] for e in recent["events"] if e.get("history") == "user_message"]
        self.assertEqual(recent_prompts, ["真实提问3", "真实提问4"])
        self.assertGreater(recent["before"], 0)
        # Initial live load does not slim thinking by default
        recent_thinking = [e["text"] for e in recent["events"] if e["kind"] == "thinking"]
        self.assertTrue(any(len(t) == len(long_thinking) for t in recent_thinking))

        # 2) Pull earlier with historyTurns=2 + turnBoundary=True + compactHistory=True crosses heavy gap in 1 call
        pull1 = history.page(dict(
            self.req, identity=recent["identity"], before=recent["before"],
            historyTurns=2, turnBoundary=True, compactHistory=True
        ))
        pull1_prompts = [e["text"] for e in pull1["events"] if e.get("history") == "user_message"]
        self.assertEqual(pull1_prompts, ["真实提问1", long_prompt])
        self.assertGreater(pull1["before"], 0)
        # Formal user prompt & assistant reply are preserved 100% intact
        self.assertIn(long_prompt, [e["text"] for e in pull1["events"] if e["kind"] == "user"])
        self.assertIn(long_answer, [e["text"] for e in pull1["events"] if e["kind"] == "assistant"])
        # Folded historical thinking, start.text, and tool results are slimmed
        thinking_evts = [e for e in pull1["events"] if e["kind"] == "thinking"]
        result_evts = [e for e in pull1["events"] if e["kind"] == "result"]
        start_evts = [e for e in pull1["events"] if e["kind"] == "start"]
        self.assertTrue(thinking_evts and all(len(e["text"]) <= 321 for e in thinking_evts))
        self.assertTrue(result_evts and all(len(e["text"]) <= 401 for e in result_evts))
        self.assertTrue(start_evts and all(len(e["text"]) <= 301 for e in start_evts))

        # 3) Second pull reaches start of transcript cleanly
        pull2 = history.page(dict(
            self.req, identity=recent["identity"], before=pull1["before"],
            historyTurns=2, turnBoundary=True, compactHistory=True
        ))
        pull2_prompts = [e["text"] for e in pull2["events"] if e.get("history") == "user_message"]
        self.assertEqual(pull2_prompts, ["真实提问0"])
        self.assertEqual(pull2["before"], 0)

    def test_reconcile_agents_recovers_missed_notices_at_eof_and_across_earlier_pages(self):
        spawn_a = self.line("", uuid="sp-a", message=dict(content=[
            dict(type="tool_use", id="toolu_agent_a", name="Agent",
                 input=dict(description="复核任务A", prompt="核对A", run_in_background=True))
        ]))
        launch_a = self.line("", type="user", uuid="ln-a", message=dict(content=[
            dict(type="tool_result", tool_use_id="toolu_agent_a", content="已启动")
        ]), toolUseResult=dict(isAsync=True, status="async_launched", agentId="child_agent_a"))
        spawn_b = self.line("", uuid="sp-b", message=dict(content=[
            dict(type="tool_use", id="toolu_agent_b", name="Agent",
                 input=dict(description="复核任务B", prompt="核对B", run_in_background=True))
        ]))
        launch_b = self.line("", type="user", uuid="ln-b", message=dict(content=[
            dict(type="tool_result", tool_use_id="toolu_agent_b", content="已启动")
        ]), toolUseResult=dict(isAsync=True, status="async_launched", agentId="child_agent_b"))
        notice_a_body = "<task-notification><task-id>child_agent_a</task-id><tool-use-id>toolu_agent_a</tool-use-id><status>completed</status><summary>任务A结束</summary><result>A通过</result></task-notification>"
        notice_b_body = "<task-notification><task-id>child_agent_b</task-id><status>completed</status><summary>任务B结束</summary><result>B通过</result></task-notification>"
        notice_a = json.dumps(dict(sessionId=self.sid, type="queue-operation", operation="enqueue", timestamp="2026-01-01T00:05:00Z", content=notice_a_body)).encode() + b"\n"
        notice_b = json.dumps(dict(sessionId=self.sid, type="user", promptSource="system", origin=dict(kind="task-notification"), timestamp="2026-01-01T00:06:00Z", message=dict(content=notice_b_body))).encode() + b"\n"

        payload = b"".join([
            self.line("第一轮：启动两个后台复核", type="user"),
            spawn_a, launch_a, spawn_b, launch_b,
            self.line("第一轮先返回"),
            self.line("第二轮：继续收尾", type="user"),
            notice_a, notice_b,
            self.line("第二轮汇总完成"),
            self.line("第三轮：最终确认", type="user"),
            self.line("第三轮完成"),
        ])
        self.log.write_bytes(payload)

        # 1) 尾页从第二轮开始，不包含第一轮的 spawn
        tail = history.page(dict(self.req, recent=True, recentTurns=2, turnBoundary=True))
        self.assertGreater(tail["before"], 0)
        eof_offset = tail["offset"]

        # 2) 前翻读取第一轮：即使主进程丢失 pendingAgentNotices，conversation.py 仍应向前扫描并补齐两个完成通知
        earlier = history.page(dict(
            self.req, identity=tail["identity"], before=tail["before"],
            historyTurns=2, turnBoundary=True, compactHistory=True,
        ))
        earlier_notices = {e["agent"]["key"]: e["agent"]["phase"] for e in earlier["events"] if e.get("agent", {}).get("record") == "notice"}
        self.assertEqual(earlier_notices.get("toolu_agent_a"), "completed")
        self.assertEqual(earlier_notices.get("toolu_agent_b"), "completed")

        # 3) 模拟本地缓存停在 EOF 且缺失完成通知：通过 reconcileAgents 一次即可自愈两个子任务（含无 childId 传参场景）
        healed = history.page(dict(
            self.req, identity=tail["identity"], offset=eof_offset,
            recent=True, recentTurns=2, turnBoundary=True, fastForward=True,
            reconcileAgents=[
                dict(key="toolu_agent_a", childId="child_agent_a"),
                dict(key="toolu_agent_b"),
            ],
        ))
        self.assertFalse(healed["reset"])
        self.assertEqual(healed["offset"], eof_offset)
        healed_notices = {e["agent"]["key"]: e["agent"]["phase"] for e in healed["events"] if e.get("agent", {}).get("record") == "notice"}
        self.assertEqual(healed_notices.get("toolu_agent_a"), "completed")
        self.assertEqual(healed_notices.get("toolu_agent_b"), "completed")

    def test_new_notice_does_not_skip_cached_runs_with_same_child(self):
        def notice(tool, minute):
            body = (f"<task-notification><task-id>child</task-id><tool-use-id>{tool}</tool-use-id>"
                    "<status>completed</status></task-notification>")
            return self.line("", type="queue-operation", operation="enqueue", content=body,
                             timestamp=f"2026-01-01T00:{minute:02}:00Z")

        self.log.write_bytes(notice("foreign", 1) + notice("foreign", 3))
        cached = history.page(self.req)
        with self.log.open("ab") as stream:
            stream.write(notice("new", 5))
        healed = history.page(dict(self.req, identity=cached["identity"], offset=cached["offset"],
                                   reconcileAgents=[dict(key=k, childId="child") for k in ("old", "new")]))
        self.assertEqual({e["agent"]["key"]: e["time"] for e in healed["events"]},
                         {"foreign": "2026-01-01T00:01:00Z", "new": "2026-01-01T00:05:00Z"})

    def test_thinking_summary_updates_emit_assistant_and_resumed_agent_emits_spawn(self):
        summary_row = json.loads(self.line(
            "",
            message=dict(content=[dict(type="thinking", thinking="复核结论已通过，接下来开始打包。")]),
            thinkingDisplay="updates",
            staysIfReplyIsCut=True,
        ))
        private_thinking_row = json.loads(self.line(
            "",
            message=dict(content=[dict(type="thinking", thinking="内部私密推理细节")]),
        ))
        resumed_row = dict(
            sessionId=self.sid, type="user", uuid="u-res", timestamp="2026-01-01T00:00:05Z", cwd="/workspace/a",
            message=dict(content=[dict(type="tool_result", tool_use_id="toolu_sm_1", content="ok")]),
            toolUseResult=dict(success=True, message="Resuming agent a19491e", resumedAgentId="a19491e2a3404c8e4"),
        )
        summary_evts = history.events(summary_row, self.sid, 10)
        self.assertEqual(len(summary_evts), 1)
        self.assertEqual(summary_evts[0]["kind"], "assistant")
        self.assertTrue(summary_evts[0].get("thinkingSummary"))
        self.assertEqual(summary_evts[0]["text"], "复核结论已通过，接下来开始打包。")

        priv_evts = history.events(private_thinking_row, self.sid, 20)
        self.assertEqual(priv_evts[0]["kind"], "thinking")
        self.assertNotIn("thinkingSummary", priv_evts[0])

        res_evts = history.events(resumed_row, self.sid, 30)
        self.assertEqual([e["kind"] for e in res_evts], ["agent", "result"])
        self.assertEqual(res_evts[0]["agent"]["record"], "spawn")
        self.assertEqual(res_evts[0]["agent"]["childId"], "a19491e2a3404c8e4")
        self.assertEqual(res_evts[0]["agent"]["phase"], "running")
