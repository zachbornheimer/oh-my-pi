import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { AGGRESSIVE_SHAKE_CONFIG, collectShakeRegions, DEFAULT_SHAKE_CONFIG, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core/compaction";
const tokenizer = new Tokenizer();
const open = { protectTokens: 0, minSavings: 0 };
const big = (tag: string) => "<" + tag + ">\n" + "contract line\n".repeat(800) + "</" + tag + ">";
const custom = (id: string, customType: string, content: string) => ({ type: "custom_message", id, parentId: null, timestamp: new Date().toISOString(), customType, content }) as any;
const owners = (entries: any[], config: any = DEFAULT_SHAKE_CONFIG) => collectShakeRegions(entries, tokenizer, { ...config, ...open }).map((r: any) => r.entry.id);
const checks: [string, boolean][] = [
  ["1 lone agent-hooks-context is kept", owners([custom("h1", "agent-hooks-context", big("system-context"))]).length === 0],
  ["2 tool-command-mount-notice is kept", owners([custom("m1", "tool-command-mount-notice", big("system-notice"))]).length === 0],
  ["3 superseded agent-hooks-context stays elidable, newest is kept", JSON.stringify(owners([custom("h1", "agent-hooks-context", big("system-context")), custom("h2", "agent-hooks-context", big("system-context"))])) === JSON.stringify(["h1"])],
  ["4 control: unprotected customType still elides", owners([custom("o1", "other-thing", big("system-context"))]).length === 1],
  ["5 manual /shake and rescue still elide agent-hooks-context", [AGGRESSIVE_SHAKE_CONFIG, RESCUE_SHAKE_CONFIG].every((c) => owners([custom("h1", "agent-hooks-context", big("system-context"))], c).length === 1)],
];
for (const [name, ok] of checks) console.log(ok ? "PASS" : "FAIL", name);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
