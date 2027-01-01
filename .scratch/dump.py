import json
import re
import subprocess
import sys
import threading
import time

p = subprocess.Popen([sys.argv[1], "--mode", "rpc", "--no-session"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
threading.Timer(220, p.kill).start()
t0 = time.time()
for line in p.stdout:
    try:
        m = json.loads(line)
    except ValueError:
        continue
    if m.get("type") == "ready":
        p.stdin.write(json.dumps({"id": "s", "type": "get_state"}) + "\n")
        p.stdin.flush()
    if m.get("id") == "s":
        st = m.get("data") or {}
        tools = st.get("dumpTools") or []
        sp = st.get("systemPrompt") or ""
        sp = "\n".join(sp) if isinstance(sp, list) else sp
        print("ready after", round(time.time() - t0), "s")
        print("tools", [t.get("name") for t in tools])
        print("orient in tool list:", any(t.get("name") == "orient" for t in tools))
        for x in list(re.finditer(r"(?i)\borient\b|`find` FIRST", sp))[:8]:
            print("PROMPT:", sp[max(0, x.start() - 200) : x.end() + 200].replace("\n", " | "))
        for t in tools:
            desc = t.get("description") or ""
            for x in list(re.finditer(r"(?i)\borient\b", desc))[:2]:
                print("IN", t["name"], ":", desc[max(0, x.start() - 150) : x.end() + 150].replace("\n", " | "))
        break
p.kill()
