import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

S = os.path.dirname(os.path.abspath(__file__))
binary, mode, label = sys.argv[1], sys.argv[2], sys.argv[3]
discover = sys.argv[4:] == ["discover"]
extra = f"-e {sys.argv[4]}" if len(sys.argv) > 4 and not discover else ""
isolation = "" if discover else "--no-extensions"
requests = []


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        last = body["messages"][-1]
        content = last.get("content")
        text = content if isinstance(content, str) else json.dumps(content)
        call = last["role"] == "user" and "please hang" in text
        requests.append((time.time(), last["role"], text[-60:], "tool_call" if call else "text"))
        if call:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "hang", "arguments": "{}"}}]}
        else:
            delta = {"role": "assistant", "content": "ok"}
        base = {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "fake-model"}
        frames = [
            {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if call else "stop"}]},
        ]
        out = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(out.encode())


server = ThreadingHTTPServer(("127.0.0.1", 18765), Fake)
threading.Thread(target=server.serve_forever, daemon=True).start()

hang_log = f"{S}/{label}-{mode}.log"
sock = ["tmux", "-L", f"esc-{label}-{mode}"]


def tmux(*args):
    return subprocess.run(sock + list(args), check=False, capture_output=True, text=True).stdout


def events():
    return open(hang_log).read().splitlines() if os.path.exists(hang_log) else []


def pane():
    return "\n".join(line.rstrip() for line in tmux("capture-pane", "-p", "-t", "s").splitlines() if line.strip())


def wait_for(predicate, seconds):
    end = time.time() + seconds
    while time.time() < end:
        if predicate():
            return True
        time.sleep(0.25)
    return False


command = (
    f"env -i PATH=/usr/bin:/bin TERM=xterm-256color LANG=C.UTF-8 HOME={S}/home HANG_LOG={hang_log} {binary} "
    f"--no-session {isolation} -e {S}/hang.ts {extra} --no-skills --no-rules --no-context-files --no-lsp --no-title "
    f"--approval-mode yolo --model fake/fake-model; sleep 600"
)
tmux("new-session", "-d", "-s", "s", "-x", "150", "-y", "45", "-c", f"{S}/cwd", command)
try:
    time.sleep(8)
    tmux("send-keys", "-t", "s", "-l", "please hang")
    time.sleep(1)
    tmux("send-keys", "-t", "s", "Enter")
    if not wait_for(lambda: any("hang started" in e for e in events()), 30):
        print("HANG NEVER STARTED\n" + pane())
        sys.exit(1)
    time.sleep(2)
    t0 = time.time()
    if mode == "esc":
        tmux("send-keys", "-t", "s", "Escape")
    else:
        if mode == "queued":
            tmux("send-keys", "-t", "s", "-l", "then count the files")
            time.sleep(0.5)
            tmux("send-keys", "-t", "s", "Enter")
            time.sleep(1)
            t0 = time.time()
        tmux("send-keys", "-t", "s", "-l", "stop")
        time.sleep(0.5)
        tmux("send-keys", "-t", "s", "Enter")
    ended = wait_for(lambda: any("agent_end" in e for e in events()), 30)
    waited = time.time() - t0
    print(f"== {label} {mode}: run ended within 30s: {ended} (observed at {waited:.1f}s)")
    time.sleep(3)
    for e in events():
        print("  ext:", e.split(" ", 2)[2])
    for at, role, text, reply in requests:
        print(f"  model request {at - t0:+.1f}s last={role} reply={reply} text={text!r}")
    print("--- screen")
    print("\n".join(pane().splitlines()[-14:]))
    if mode != "esc" and not ended:
        tmux("send-keys", "-t", "s", "Escape")
        later = wait_for(lambda: any("agent_end" in e for e in events()), 20)
        print(f"== then Escape: run ended: {later}")
finally:
    tmux("kill-server")
    server.shutdown()
