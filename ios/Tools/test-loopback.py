"""Run the iOS tests with a real SSH transport and an isolated session fixture.

Install asyncssh in a test venv. Run python test-loopback.py SIMULATOR_UDID.
Use an Apple Silicon iOS Simulator. The listener only accepts the ephemeral
test key, binds to loopback, and handles a small set of fixture operations.
"""
import asyncio
import base64
import json
from datetime import datetime, timezone
import os
from pathlib import Path
import sys
import uuid
import zlib

import asyncssh


def one_page_pdf():
    content = b"BT /F1 18 Tf 24 140 Td (Quarterly report) Tj ET\n"
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
               b"<< /Length %d >>\nstream\n" % len(content) + content + b"endstream"]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(pdf)
    size = len(objects) + 1
    pdf.extend(f"xref\n0 {size}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        pdf.extend(f"{offset:010} 00000 n \n".encode())
    return bytes(pdf) + f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()


async def main(device):
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    client_key = asyncssh.generate_private_key("ssh-ed25519")
    password = uuid.uuid4().hex[:12]
    approved = {client_key.export_public_key().split()[1]}
    primary_sid = str(uuid.uuid4())
    footer_sid = str(uuid.uuid4())
    scrolling_sid = str(uuid.uuid4())
    table_sid = str(uuid.uuid4())
    history_sid = str(uuid.uuid4())
    sessions = {key: {"token": "", "receipt": ""} for key in (primary_sid, footer_sid, scrolling_sid, table_sid, history_sid)}
    channels = {}

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == "tester" and key.export_public_key().split()[1] in approved

        def password_auth_supported(self):
            return True

        def validate_password(self, username, candidate):
            return username == "tester" and candidate == password

    def question_lines(state):
        if state.get("review"):
            return [" ← ✔ 功能  ✔ Submit →", "Review your answers", "  • 功能 → 自动保存", "",
                    " Enter to submit · Esc to cancel"]
        options = ["[ ] 深色模式", ("[x]" if state["checked"] else "[ ]") + " 自动保存", "[ ] Type something.", "Next"]
        return ["────────────────────────────────", " ← ☐ 功能  ✔ 提交 →", "需要启用哪些功能？"] + [
            (" ❯ " if i == state["cursor"] else "   ") + str(i+1) + ". " + label for i,label in enumerate(options)
        ] + ["", " Space to toggle · Enter to select · ↑/↓ to navigate · Esc to cancel"]

    def open_question(state):
        state.update(question=True, review=False, cursor=0, checked=False)

    async def process(channel):
        sid = primary_sid
        state = sessions[sid]
        command = channel.command or ""
        response = None
        if command.startswith('umask 077; mkdir -p "$HOME/.ssh"') and "authorized_keys" in command:
            public_key = asyncssh.import_public_key((await channel.stdin.read()).strip())
            approved.add(public_key.export_public_key().split()[1])
            response = ""
        elif command.startswith("CLAUDE_CONFIG_DIR="):
            await channel.stdin.read()
            response = "\n".join(json.dumps({"id": key, "summary": title, "mtime": stamp,
                                             "cwd": "/workspace/claude", "hasConversation": True}, ensure_ascii=False)
                                 for key, title, stamp in ((primary_sid, "测试会话", 2), (footer_sid, "复制回归会话", 1), (scrolling_sid, "运行中翻阅历史", 0), (table_sid, "长表格验收", -1), (history_sid, "历史分页验收", -2)))
        elif command == "/usr/local/bin/serversync-session version":
            response = "1"
        elif command.startswith("grep -q ") and "/usr/local/bin/serversync-session" in command:
            response = "LAUNCH_OK"
        elif command.startswith("/usr/local/bin/serversync-session new managed "):
            sid = str(uuid.UUID(command.split()[3]))
            sessions.setdefault(sid,{"token":"","receipt":""})
            response = {"state": "active", "instances": [{"pid": 123, "canonical": True}], "unidentified": []}
        elif command.startswith("/usr/local/bin/serversync-session ensure managed ") and command.split()[3] in sessions:
            response = {"state": "active", "instances": [{"pid": 123, "canonical": True}], "unidentified": []}
        elif command.startswith(("/usr/local/bin/serversync-session attach managed ", "/usr/local/bin/serversync-session launch managed ")):
            sid = str(uuid.UUID(command.split()[3]))
            if command.split()[1] == "launch":
                sessions.setdefault(sid, {"token":"","receipt":""})
            state = sessions[sid]
            channels[command.split()[4]] = channel
            state["token"] = command.split()[4]
            state.pop("setting",None)
            state.update(receipt="", question=False, answered=False, model="Sonnet", mode="default", effort="medium", menu="", cursor=0, checked=False)
            buffer = ""
            while True:
                chunk = await channel.stdin.read(4096)
                if not chunk:
                    break
                if state.get("rawPrompt"):
                    if chunk in ("\x1b","\r"): state["rawPrompt"] = False
                    continue
                if state.get("steerFixture"):
                    state["typed"] = state.get("typed","") + chunk
                    continue
                if state.get("question"):
                    if state.get("review"):
                        if chunk == "\r":
                            state.update(question=False, review=False, answered=state["checked"])
                    elif chunk in ("\x1b[A","\x1b[B"):
                        state["cursor"] = max(0,min(3,state["cursor"] + (1 if chunk.endswith("B") else -1)))
                    elif chunk == " " and state["cursor"] == 1:
                        state["checked"] = not state["checked"]
                    elif chunk == "\r" and state["cursor"] == 3:
                        state.update(review=True)
                    continue
                buffer += chunk
                if buffer.startswith("\x1b[200~") and buffer.endswith("\x1b[201~\r"):
                    state["receipt"] = buffer[6:-7]
                    state["actionTime"] = datetime.now(timezone.utc).isoformat()
                    buffer = ""
            if channels.pop(command.split()[4], None) is not None:
                channel.exit(0)
            return
        elif command.startswith("test-takeover "):
            target = channels.pop(command.split()[1])
            target.stdout.write("[detached]\n")
            target.exit(0)
            response = "detached"
        elif command == "test-blocking-read":
            await channel.channel.wait_closed()
            return
        elif command == "test-drop-transport":
            channel.channel.get_connection().abort()
            return
        elif command == "test-unparsed":
            state.update(rawPrompt=True, question=False)
            response = "ready"
        elif command == "test-steer-busy":
            state.update(steerFixture=True,typed="",queued=False)
            response = "ready"
        elif command == "test-steer-queued":
            state["queued"] = True
            response = "ready"
        elif command == "test-steer-bytes":
            response = base64.b64encode(state["typed"].encode()).decode()
        elif command == "test-steer-end":
            state.update(steerFixture=False,queued=False)
            response = "ready"
        elif command == "test-read-count":
            response = str(state.get("reads",0))
        elif command == "test-question":
            open_question(state)
            response = "ready"
        elif command == "test-receipt":
            response = state["receipt"]
        elif command.startswith("python3 -I -B - "):
            await channel.stdin.read()
            req = json.loads(base64.b64decode(command.split()[-1].strip("'")))
            if req["op"] == "exists-batch":
                response = {"exists": {item["key"]: "report.csv" in item["paths"] for item in req["items"]}}
            elif req["op"] == "list":
                workspace = "/opt/claude-code/workspace"
                tree = {workspace: [("claude","dir")],
                        workspace + "/claude": [("子项目","dir"),("说明.txt","file")],
                        workspace + "/claude/子项目": [("结果.txt","file")]}
                path = req["root"] + ("/" + req["path"] if req["path"] else "")
                if path in tree:
                    response = {"entries":[{"name":name,"kind":kind,"size":0} for name,kind in tree[path]],"more":False}
            elif req.get("path") == "reports/季度 报告.PDF" and req["op"] in ("inspect","open-preview"):
                pdf = one_page_pdf()
                response = {"kind":"file","version":"fixture-pdf-1","size":len(pdf)}
                if req["op"] == "open-preview":
                    response.update(encoding="zlib+b64",data=base64.b64encode(zlib.compress(pdf)).decode())
            elif req["op"] == "inspect":
                response = {"kind":"file", "size":len("item,count\ninput,2\ntotal,3\n")}
            elif req["op"] == "open-preview":
                response = {"kind":"file","version":"fixture-1","size":len("item,count\ninput,2\ntotal,3\n")}
            elif req["op"] == "stat":
                response = {"version":"fixture-1", "size":len("item,count\ninput,2\ntotal,3\n")}
            elif req["op"] == "read":
                response = "item,count\ninput,2\ntotal,3\n"
        elif command.startswith("python3") and "serve" not in command:
            await channel.stdin.read()
            events = json.loads((Path(__file__).resolve().parents[1] / "Tests/conversation.json").read_text())
            req = json.loads(base64.b64decode(command.split()[-1].strip("'")))
            state = sessions[req["sid"]]
            for index, event in enumerate(events):
                event["logOffset"] = index
            if state["receipt"]:
                events.append({"id": "e3", "kind": "user", "text": state["receipt"], "logOffset": len(events)})
                events.extend([
                    {"id":"plan2", "kind":"assistant", "text":"正在检查生成的明细。"},
                    {"id":"check2", "kind":"start", "tool":"b2", "name":"Bash", "text":"npm test", "time":state["actionTime"]},
                ])
            if state["receipt"] == "New chat from home":
                events.extend([{"id":"pdf-result","kind":"result","tool":"b2","text":"ok"},
                               {"id":"pdf-answer","kind":"assistant","text":"[打开 PDF](<reports/季度 报告.PDF>)"},
                               {"id":"pdf-end","kind":"end","text":""}])
            if state.get("answered"):
                events.extend([{"id":"e-summary","kind":"user","text":"Summary: 报告检查已完成。","compactSummary":True},
                               {"id":"e-reply","kind":"assistant","text":"已启用自动保存。\n\n取值为 $x^2$。\n\n"+r"\[\sum_{i=1}^{n} i=\frac{n(n+1)}{2}\]"},{"id":"e-done","kind":"end","text":""}])
            if req["sid"] == table_sid:
                wrapped = "表格长行需要自动换行，完整保留每一行内容，并且下一行应当显示在其下方。"
                lines = ["| 项目 | 文件 | 状态 | 备注 |", "| --- | --- | --- | --- |"]
                for i in range(1,76):
                    first = wrapped if i == 74 else f"测试行 {i}"
                    link = "[打开季度报告](<reports/季度 报告.PDF>)" if i == 75 else "文件"
                    lines.append(f"| {first} | {link} | 完成 | 右侧备注 {i} |")
                events = [{"id":"table-user","kind":"user","text":"查看表格"}, {"id":"table","kind":"assistant","text":"\n".join(lines)}, {"id":"table-end","kind":"end","text":""}]
            if req["sid"] == scrolling_sid:
                events = []
                for i in range(44):
                    events.append({"kind":"user", "id":f"u{i}", "text":f"历史问题 {i}"})
                    events.append({"kind":"assistant", "id":f"a{i}", "text":f"第 {i} 份记录。" + "已完成校对，等待归档。" * 12})
                events.append({"kind":"user", "id":"latest", "text":"继续后台检查"})
                state["updates"] = state.get("updates", 0) + 1
                for i in range(state["updates"]):
                    events.append({"kind":"start", "id":f"s{i}", "tool":f"t{i}", "name":"Bash", "text":f"echo progress-{i}"})
                    if i < state["updates"]-1:
                        events.append({"kind":"result", "id":f"r{i}", "tool":f"t{i}", "text":"ok"})
            reset = req.get("identity") != "log-1"
            cursor = 0 if reset else req.get("offset", 0)
            response = {"identity": "log-1", "offset": len(events), "reset": reset, "events": events[cursor:]}
            if reset:
                response["before"] = 0

            if req["sid"] == history_sid:
                recent = [{"id":"recent-u","kind":"user","text":"当前分页问题"},
                          {"id":"recent-a","kind":"assistant","text":"当前分页回复"}]
                if "before" in req:
                    assert req["before"] == 2
                    older = "\n\n".join(f"### 历史小节 {i}\n\n这是旧页第 {i} 条正文。" for i in range(1,51))
                    response = {"identity":"log-1","offset":2,"before":0,"reset":False,
                                "events":[{"id":"older-u","kind":"user","text":"旧页问题"},
                                          {"id":"older-a","kind":"assistant","text":older}]}
                else:
                    response = {"identity":"log-1","offset":4,"reset":reset,"events":recent if reset else []}
                    if reset:
                        response["before"] = 2

        elif command.startswith("python3") and "serve" in command:
            req = json.loads((await channel.stdin.read()).splitlines()[1])
            state = sessions.get(req["sid"],{})
            if req["token"] != state.get("token"):
                response = {"ok": False, "data": {"reason": "身份已变化"}}
            elif req["op"] == "host-confirm":
                response = {"ok": True, "data": {"confirmed": True, "identity": "tty-1", "session": "tmux-1"}}
            elif req["op"] == "read":
                state["reads"] = state.get("reads",0) + 1
                phase = "menu" if state.get("rawPrompt") or state["question"] or state["menu"] else "busy" if req["sid"] == scrolling_sid or state.get("steerFixture") or state["receipt"] and not state["answered"] else "idle"
                response = {"ok":True, "data":{"exclusive":True, "promptLines":["Fixture control prompt"] if state.get("rawPrompt") else question_lines(state) if state["question"] else [],
                    "view":{"phase":phase,"nativeInput":phase,"generation":"g1","model":state["model"],"mode":state["mode"],"canCycle":phase == "idle","queuedOnScreen":state.get("queued",False),"sendNowHint":"alt+enter","effort":state["effort"],"effortSampledAt":state["reads"]*1000,"openMenuField":state["menu"]}}}
                if state.get("setting"):
                    # The post-switch footer omits effort. Only this binding's confirmation survives.
                    view = response["data"]["view"]
                    view.pop("effort",None)
                    if req.get("confirmation") == state["setting"]:
                        view["effort"] = state["setting"]["effort"]
                        response["data"]["confirmation"] = state["setting"]
            elif req["op"] == "interrupt":
                open_question(state)
                response = {"ok":True, "data":{}}
            elif req["op"] == "set-mode" and req["expectedMode"] == state["mode"] and req["targetMode"] == "plan":
                state["mode"] = req["targetMode"]
                response = {"ok":True,"data":{"mode":state["mode"],"receipt":state["mode"]}}
            elif req["op"] == "open" and req["field"] == "model":
                state["menu"] = "model"
                selected = 1 if state["model"] == "Opus" else 0
                response = {"ok":True,"data":{"menu":{"revision":"models","choices":["Sonnet","Opus"],
                                                        "checked":selected,"modelTypes":["Sonnet 5.5","Opus 5.5"]}}}
            elif req["op"] == "apply" and req.get("revision") == "models" and req.get("expectedLabel") == "Sonnet" and req.get("checkedModelType") == "Opus 5.5":
                state.update(model="claude-sonnet-5-5",menu="",setting=None)
                response = {"ok":False,"data":{"reason":"未收到此次会话级切换的回执，请在终端模式中核对"}}
            elif req["op"] == "apply" and req.get("field") == "model" and req.get("revision") == "models" and req.get("expectedLabel") == "Opus" and req.get("index") == 1 and req.get("checkedModelType") == "Sonnet 5.5":
                setting = {"model":"Opus","generation":"g1","at":100,"effort":"max","effortAt":100000}
                state.update(model="Opus",menu="",setting=setting)
                response = {"ok":True,"data":{"receipt":"Opus","model":"Opus","snapshot":{
                    "exclusive":True,"confirmation":setting,"view":{"phase":"idle","nativeInput":"idle",
                    "generation":"g1","model":"Opus","mode":state["mode"],"canCycle":True,"effort":"max"}}}}
            elif req["op"] == "open" and req["field"] == "effort":
                state["menu"] = "effort"
                response = {"ok":True,"data":{"menu":{"revision":"menu1","choices":["medium","high"]},"priorReceipt":"medium"}}
            elif req["op"] == "apply" and req.get("field") == "effort" and req.get("revision") == "menu1" and req.get("index") == 1 and req.get("expectedLabel") == "high":
                state.update(effort="high",menu="")
                # Native state changed but the transient receipt scrolled away.
                response = {"ok":False,"data":{"reason":"未收到此次会话级切换的回执，请在终端模式中核对"}}

        if response is None:
            channel.exit(1)
        else:
            channel.stdout.write(response if isinstance(response, str) else json.dumps(response, ensure_ascii=False))
            channel.exit(0)

    async with await asyncssh.listen("127.0.0.1", 0, server_factory=Server,
                                     server_host_keys=[host_key], process_factory=process, line_editor=False) as listener:
        env = dict(os.environ, TEST_RUNNER_CR_PORT=str(listener.get_port()), TEST_RUNNER_CR_PIN=host_key.get_fingerprint(),
                   TEST_RUNNER_CR_PASSWORD=password, TEST_RUNNER_CR_KEY=base64.b64encode(client_key.export_private_key()).decode())
        task = await asyncio.create_subprocess_exec(
            "xcodebuild", "-jobs", "2", "-project", "ClaudeRemote.xcodeproj", "-scheme", "ClaudeRemote",
            "-derivedDataPath", os.getenv("CR_TEST_BUILD_DIR", str(Path.home() / "Library/Developer/Xcode/DerivedData/ClaudeRemote-Loopback")),
            "-destination", "id=" + device, "-parallel-testing-enabled", "NO", "-collect-test-diagnostics", "never", "test",
            cwd=Path(__file__).resolve().parents[1], env=env)
        return await task.wait()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("用法: python test-loopback.py SIMULATOR_UDID")
    raise SystemExit(asyncio.run(main(sys.argv[1])))
