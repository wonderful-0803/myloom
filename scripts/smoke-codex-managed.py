#!/usr/bin/env python3
"""Run with python3 scripts/smoke-codex-managed.py on Linux.

Requires Codex CLI 0.157.0, bubblewrap with user namespaces, and a running
systemd user manager on cgroup v2. The App Server uses a synthetic loopback
Responses fixture. Transient services check termination of Codex and independent fixture processes.
"""

import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Literal, TypedDict
from uuid import UUID, uuid4

PYTHON = "/usr/bin/python3"
CODEX = "/usr/bin/codex"
VERSION = "codex-cli 0.157.0"
PATH = "/usr/bin:/usr/sbin"
TIMEOUT = 12
SCRATCH = Path("/scratch")
WORK = SCRATCH / "work"
CODEX_HOME = SCRATCH / "home/.codex"
MODEL = "loom-synthetic"
DRAFT_PROMPT = "Write the synthetic Loom Markdown draft."
HOLD_PROMPT = "Start the synthetic Loom turn for the interruption check."
DRAFT = "# Synthetic Loom draft\n\nLOOM_MANAGED_CODEX_SMOKE"
SELFCHECK = "--inside-codex-sandbox"
STOPCHECK = "--inside-codex-stop"

RpcMethod = Literal["initialize", "thread/start", "turn/start", "turn/interrupt"]


class RpcRequest(TypedDict):
    id: int
    method: RpcMethod
    params: dict[str, object]


class RpcReceipt(TypedDict):
    method: RpcMethod
    status: Literal["ok"]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def evidence(check, **fields):
    print(json.dumps({"check": check, **fields}), flush=True)


class Stdio:
    def __init__(self, process):
        self.process = process
        self.next_id = 1
        self.receipts: dict[int, RpcReceipt] = {}
        self.notifications = deque()
        self.buffer = b""

    def send(self, message):
        self.process.stdin.write(json.dumps(message).encode() + b"\n")
        self.process.stdin.flush()

    def receive(self, deadline):
        while b"\n" not in self.buffer:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "App Server stdio timed out")
            require(select.select([self.process.stdout], [], [], remaining)[0], "App Server stdio timed out")
            chunk = os.read(self.process.stdout.fileno(), 65536)
            require(chunk, "App Server closed stdout")
            self.buffer += chunk
            require(len(self.buffer) <= 1024 * 1024, "App Server message exceeds 1 MiB")
        line, _, self.buffer = self.buffer.partition(b"\n")
        message = json.loads(line)
        require(isinstance(message, dict), "Invalid App Server message")
        require("method" not in message or "id" not in message, "Unexpected App Server request")
        if message.get("method") in ("item/started", "item/completed"):
            require(message["params"]["item"]["type"] in ("userMessage", "agentMessage"),
                    "App Server attempted a non-text item")
        return message

    def request(self, method: RpcMethod, params: dict[str, object]) -> dict:
        request_id = self.next_id
        self.next_id += 1
        request: RpcRequest = {"id": request_id, "method": method, "params": params}
        self.send(request)
        deadline = time.monotonic() + TIMEOUT
        while True:
            message = self.receive(deadline)
            if "method" in message:
                self.notifications.append(message)
                continue
            require(type(message.get("id")) is int and message["id"] == request_id, f"Unexpected response to {method}")
            result = message.get("result")
            require(isinstance(result, dict), f"{method} failed for id {request_id}: {message.get('error')}")
            self.receipts[request_id] = {"method": method, "status": "ok"}
            return result

    def start_turn(self, thread_id, text):
        turn = self.request("turn/start", {
            "threadId": thread_id,
            "input": [{"type": "text", "text": text, "text_elements": []}],
        })["turn"]
        require(turn["status"] == "inProgress", "Expected a started turn")
        return str(UUID(turn["id"]))

    def wait_for(self, method, thread_id, turn_id, *, item_type=None):
        deadline = time.monotonic() + TIMEOUT
        while True:
            if self.notifications:
                message = self.notifications.popleft()
            else:
                message = self.receive(deadline)
                require("method" in message, "Unexpected App Server response")
            params = message.get("params", {})
            turn = params.get("turn", {})
            if (message["method"], params.get("threadId"), params.get("turnId", turn.get("id"))) == (
                method, thread_id, turn_id,
            ) and (item_type is None or params.get("item", {}).get("type") == item_type):
                return params


class MockResponses(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), MockHandler)
        self.holding = threading.Event()
        self.release = threading.Event()
        self.prompts = []
        self.errors = []


class MockHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        fixture = self.server
        try:
            require(self.path == "/v1/responses", "Unexpected fixture route")
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 256 * 1024, "Invalid fixture request size")
            request = json.loads(self.rfile.read(size))
            require(request.get("model") == MODEL and request.get("stream") is True, "Unexpected fixture model request")
            user_messages = [item for item in request["input"] if item.get("role") == "user"]
            prompt = "".join(part.get("text", "") for part in user_messages[-1]["content"])
            require(prompt in (DRAFT_PROMPT, HOLD_PROMPT), "Unexpected fixture prompt")
            fixture.prompts.append(prompt)
            require(all((tool.get("type"), tool.get("name")) == ("function", "request_user_input")
                        for tool in request.get("tools", [])),
                    "Unexpected executable tool in fixture request")
        except (KeyError, IndexError, ValueError, RuntimeError) as error:
            fixture.errors.append(str(error))
            self.send_error(400)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.flush()

        item = {
            "id": "msg_synthetic", "type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": DRAFT, "annotations": []}],
        }
        response = {"id": "resp_synthetic", "object": "response", "status": "in_progress", "output": []}
        self.event("response.created", response=response)
        if prompt == HOLD_PROMPT:
            fixture.holding.set()
            fixture.release.wait(TIMEOUT * 2)
            return
        self.event("response.output_item.added", output_index=0, item={**item, "status": "in_progress", "content": []})
        self.event("response.output_text.delta", item_id=item["id"], output_index=0, content_index=0, delta=DRAFT)
        self.event("response.output_item.done", output_index=0, item=item)
        self.event("response.completed", response={
            **response, "status": "completed", "output": [item],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2,
                      "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}},
        })

    def event(self, kind, **fields):
        self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **fields})}\n\n".encode())
        self.wfile.flush()


def run_app_server(wait_for_stop=False):
    require([name for _, name in socket.if_nameindex()] == ["lo"], "Expected an isolated loopback-only network")
    require(not Path("/home").exists() and not Path("/root").exists(), "Host home directories are visible")
    version = subprocess.check_output([CODEX, "--version"], cwd=WORK, text=True, timeout=TIMEOUT).strip()
    require(version == VERSION, f"Expected {VERSION}, found {version}")
    with MockResponses() as fixture:
        (CODEX_HOME / "config.toml").write_text(f'''
model = "{MODEL}"
model_provider = "synthetic"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false

[analytics]
enabled = false

[features]
shell_tool = false
shell_snapshot = false
goals = false
image_generation = false
multi_agent = false
skill_search = false
skip_host_skill_discovery = true
view_image = false

[model_providers.synthetic]
name = "Loom synthetic fixture"
base_url = "http://127.0.0.1:{fixture.server_port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
''', encoding="utf-8")
        threading.Thread(target=fixture.serve_forever, daemon=True).start()
        try:
            with subprocess.Popen(
                [CODEX, "app-server", "--listen", "stdio://", "--strict-config"],
                cwd=WORK, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            ) as app:
                try:
                    rpc = Stdio(app)
                    rpc.request("initialize", {
                        "clientInfo": {"name": "loom_synthetic_smoke", "version": "1"},
                        "capabilities": {"experimentalApi": False},
                    })
                    rpc.send({"method": "initialized"})
                    thread = rpc.request("thread/start", {"cwd": str(WORK), "ephemeral": True})["thread"]
                    thread_id = str(UUID(thread["id"]))
                    require(thread.get("cwd") == str(WORK) and thread.get("ephemeral") is True,
                            "Expected a new ephemeral thread rooted in the empty work directory")
                    evidence("app-server-thread", version=version, threadId=thread_id, ephemeral=True)

                    draft_turn = rpc.start_turn(thread_id, DRAFT_PROMPT)
                    item = rpc.wait_for("item/completed", thread_id, draft_turn, item_type="agentMessage")["item"]
                    require(item.get("text") == DRAFT, "Unexpected synthetic Markdown")
                    done = rpc.wait_for("turn/completed", thread_id, draft_turn)["turn"]
                    require(done["status"] == "completed", "Synthetic draft turn did not complete")
                    evidence("app-server-draft", threadId=thread_id, turnId=draft_turn, marker=DRAFT.splitlines()[-1])

                    held_turn = rpc.start_turn(thread_id, HOLD_PROMPT)
                    require(held_turn != draft_turn, "Expected a distinct turn id")
                    require(fixture.holding.wait(TIMEOUT), f"Fixture did not receive the held turn: {fixture.errors}")
                    if wait_for_stop:
                        (SCRATCH / "codex-ready").touch()
                        threading.Event().wait(TIMEOUT * 2)
                        raise RuntimeError("Timed out waiting for whole-unit Codex stop")
                    rpc.request("turn/interrupt", {"threadId": thread_id, "turnId": held_turn})
                    done = rpc.wait_for("turn/completed", thread_id, held_turn)["turn"]
                    require(done["status"] == "interrupted", "Interrupted turn did not settle")
                    require(app.poll() is None, "App Server stopped with the turn")
                    evidence("app-server-interrupt", threadId=thread_id, turnId=held_turn,
                             status=done["status"], appServerRunning=True)

                    require(fixture.prompts == [DRAFT_PROMPT, HOLD_PROMPT] and not fixture.errors,
                            f"Unexpected Responses requests: {fixture.errors}")
                    require(list(WORK.iterdir()) == [], "App Server wrote to the work directory")
                    evidence("app-server-rpc", receipts=rpc.receipts, loopbackOnly=True, workdirEmpty=True)
                finally:
                    app.stdin.close()
                    try:
                        app.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        app.kill()
                        app.wait(timeout=3)
        finally:
            fixture.release.set()
            fixture.shutdown()


PROCESS_FIXTURE = """
import os, subprocess, sys, time
from pathlib import Path

child = subprocess.Popen(
    [sys.executable, "-I", "-B", "-c", "import signal; signal.pause()"], start_new_session=True
)
Path("ready.tmp").write_text(str(child.pid))
os.replace("ready.tmp", "ready")
while not Path("exit").exists():
    time.sleep(0.05)
"""


def systemctl(*args, check=True):
    return subprocess.run(
        ["/usr/bin/systemctl", "--user", *args], check=check, capture_output=True, text=True, timeout=TIMEOUT,
    ).stdout


def show_unit(unit):
    properties = ("MainPID", "ControlGroup", "InvocationID", "ActiveState", "Result")
    output = systemctl("show", unit, "--property=" + ",".join(properties))
    return dict(line.split("=", 1) for line in output.splitlines())


def eventually(condition, description):
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.05)
    raise RuntimeError(f"Timed out waiting for {description}")


def cgroup_empty(cgroup):
    try:
        return "populated 0" in (cgroup / "cgroup.events").read_text().splitlines()
    except FileNotFoundError:
        return True


def sandbox_command(scratch, mode):
    return [
        "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--bind", str(scratch), str(SCRATCH), "--ro-bind", str(Path(__file__).resolve()), "/probe.py",
        "--clearenv", "--setenv", "PATH", PATH, "--setenv", "HOME", str(SCRATCH / "home"),
        "--setenv", "CODEX_HOME", str(CODEX_HOME), "--setenv", "TMPDIR", "/tmp",
        "--chdir", str(WORK), "--", PYTHON, "-I", "-B", "/probe.py", mode,
    ]


def unit_cgroup(unit, state):
    name = Path(state["ControlGroup"])
    require(name.is_absolute() and name.name == unit and ".." not in name.parts, "Unexpected unit cgroup")
    return Path("/sys/fs/cgroup").joinpath(*name.parts[1:])


def run_codex_unit(scratch):
    unit = f"loom-codex-smoke-{uuid4().hex}.service"
    try:
        subprocess.run([
            "/usr/bin/systemd-run", "--user", "--quiet", "--service-type=exec", f"--unit={unit}",
            "--property=KillMode=control-group", "--property=TimeoutStopSec=1s",
            "--property=RuntimeMaxSec=45s", "--property=LimitCORE=0", *sandbox_command(scratch, STOPCHECK),
        ], check=True, timeout=TIMEOUT)
        eventually((scratch / "codex-ready").is_file, "Codex synthetic turn in the managed unit")
        state = show_unit(unit)
        cgroup = unit_cgroup(unit, state)
        main = int(state["MainPID"])
        members = [int(pid) for pid in (cgroup / "cgroup.procs").read_text().splitlines()]
        codex = [pid for pid in members if Path(f"/proc/{pid}/exe").resolve().name == "codex"
                 and b"app-server" in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\x00")]
        require(main in members and len(codex) == 1 and codex[0] != main, "Expected the actual App Server in the managed unit")
        with ExitStack() as stack:
            exited = select.poll()
            for pid in (main, codex[0]):
                pidfd = os.pidfd_open(pid)
                stack.callback(os.close, pidfd)
                exited.register(pidfd, select.POLLIN)
            require(not exited.poll(0), "Expected the unit and App Server to be running before stop")
            systemctl("stop", unit)
            eventually(lambda: len(exited.poll(0)) == 2 and cgroup_empty(cgroup), "App Server whole-unit exit")
            evidence("app-server-cgroup-stop", unit=unit, mainExited=True, codexExited=True, cgroupEmpty=True)
    finally:
        try:
            systemctl("stop", unit, check=False)
        finally:
            systemctl("reset-failed", unit, check=False)


def run_unit_probe(scratch, mode):
    unit = f"loom-codex-smoke-{uuid4().hex}.service"
    directory = scratch / mode
    directory.mkdir()
    limit = 4 if mode == "runtime-limit" else 20
    properties = ["KillMode=control-group", "TimeoutStopSec=1s", f"RuntimeMaxSec={limit}s", "LimitCORE=0"]
    if mode == "watchdog":
        properties += ["WatchdogSec=4s", "WatchdogSignal=SIGTERM"]
    try:
        subprocess.run(
            ["/usr/bin/systemd-run", "--user", "--quiet", "--service-type=exec", f"--unit={unit}",
             f"--working-directory={directory}", *[f"--property={option}" for option in properties],
             "/usr/bin/env", "-i", f"HOME={directory}", f"PATH={PATH}", PYTHON, "-I", "-B", "-c", PROCESS_FIXTURE],
            check=True, timeout=TIMEOUT,
        )
        ready = directory / "ready"
        eventually(ready.is_file, f"{mode} fixture readiness")
        state = show_unit(unit)
        invocation = UUID(state["InvocationID"])
        require(invocation.int != 0, "Missing transient unit invocation")
        cgroup = unit_cgroup(unit, state)
        name = Path(state["ControlGroup"])
        main_pid, child_pid = int(state["MainPID"]), int(ready.read_text())
        require(main_pid > 1 and child_pid > 1 and main_pid != child_pid, "Expected separate fixture processes")
        with ExitStack() as stack:
            exited = select.poll()
            for pid in (main_pid, child_pid):
                pidfd = os.pidfd_open(pid)
                stack.callback(os.close, pidfd)
                exited.register(pidfd, select.POLLIN)
                require(Path(f"/proc/{pid}/cgroup").read_text().strip() == f"0::{name}",
                        "Fixture process is outside its cgroup")
            require(os.getsid(child_pid) == child_pid and os.getsid(main_pid) != child_pid,
                    "Child did not create a separate session")
            require("populated 1" in (cgroup / "cgroup.events").read_text().splitlines() and not exited.poll(0),
                    "Expected a populated unit with both fixture processes alive")

            if mode == "explicit-stop":
                systemctl("stop", unit)
            elif mode == "normal-exit":
                (directory / "exit").touch()

            eventually(lambda: len(exited.poll(0)) == 2 and cgroup_empty(cgroup), f"{mode} whole-unit exit")
            result = {"watchdog": "watchdog", "runtime-limit": "timeout"}.get(mode)
            if result:
                def failed_as_expected():
                    state = show_unit(unit)
                    return state["ActiveState"] == "failed" and state["Result"] == result
                eventually(failed_as_expected, f"systemd Result={result}")
            evidence("systemd-cgroup", mode=mode, unit=unit, invocationId=str(invocation),
                     systemdResult=result, mainExited=True, separateSessionChildExited=True, cgroupEmpty=True)
    finally:
        try:
            systemctl("stop", unit, check=False)
        finally:
            systemctl("reset-failed", unit, check=False)


def main():
    require(sys.platform == "linux" and os.geteuid() != 0, "The managed Codex smoke requires non-root Linux")
    require(Path("/sys/fs/cgroup/cgroup.controllers").is_file() and hasattr(os, "pidfd_open"),
            "The managed Codex smoke requires cgroup v2 and pidfd")
    with tempfile.TemporaryDirectory(prefix="loom-codex-smoke-", dir="/tmp") as temp:
        scratch = Path(temp)
        (scratch / "work").mkdir()
        (scratch / "home/.codex").mkdir(parents=True)
        subprocess.run(sandbox_command(scratch, SELFCHECK), check=True, timeout=TIMEOUT * 6)
        run_codex_unit(scratch)
        for mode in ("normal-exit", "explicit-stop", "watchdog", "runtime-limit"):
            run_unit_probe(scratch, mode)


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[0] == "/probe.py" and sys.argv[1] in (SELFCHECK, STOPCHECK) and Path("/scratch").is_mount():
        run_app_server(wait_for_stop=sys.argv[1] == STOPCHECK)
    elif len(sys.argv) == 1:
        main()
    else:
        raise SystemExit("Usage: python3 scripts/smoke-codex-managed.py")
