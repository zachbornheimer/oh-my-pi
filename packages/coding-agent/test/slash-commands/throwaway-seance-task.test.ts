import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { sanitizeErrorLine } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/error-block";
import type { SingleResult } from "../../src/task/task-details";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import type { TaskParams, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle";
import * as seanceResolver from "@oh-my-pi/pi-coding-agent/task/seance";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import commandPrompt from "../../src/prompts/system/seance-command.md" with { type: "text" };
import commandSolutionSpace from "../../src/prompts/system/seance-command-solution-space.md" with { type: "text" };

import { TaskTool } from "../../src/task";
import * as structured from "../../src/task/structured-subagent";
import { taskSession, taskResult as result } from "../helpers/Ucodingagen10";
import { TempDir, getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { resolveSessionStorage } from "../../src/session/session-storage-env";
import { CURRENT_SESSION_VERSION } from "../../src/session/session-entries";
import { ModelRegistry } from "../../src/config/model-registry";
import { AuthStorage } from "../../src/session/auth-storage";

it("dispatches /seance through the real TaskTool to the structured runner", async () => {
 using temp = TempDir.createSync("@merged-seance-command-");
 const oldAgentDir=getAgentDir(); setAgentDir(temp.join("agent"));
 const source = temp.join("source.jsonl");
 const storage = await resolveSessionStorage();
 await storage.writeText(source, JSON.stringify({type:"session", version:CURRENT_SESSION_VERSION,id:"source-command",cwd:temp.path(),timestamp:new Date().toISOString()})+"\n");
 const auth=await AuthStorage.create(":memory:"); auth.keys.setRuntime("anthropic","test-key");
 const modelRegistry=new ModelRegistry(auth);
 const session = taskSession({"async.enabled":false,"task.batch":false,"task.isolation.enabled":false}, {cwd:temp.path(),modelRegistry});
 const task = await TaskTool.create(session);
 const runner = vi.spyOn(structured,"runStructuredSubagent").mockImplementation(async request => ({ result: result(request.identity?.id ?? "Consult", "seance", {output:"Historical answer"}), policy:{discovery:{projectAgentsDir:null}} } as never));
 try {
  const ctx=createInteractiveModeContext();
  (ctx.session as any).cwd=temp.path();
  (ctx.sessionManager as any).getStorage=()=>storage;
  (ctx.sessionManager as any).getCwd=()=>temp.path();
  ctx.session.agent.state.tools=[task] as never;
  const command=BUILTIN_LIFECYCLE_SLASH_COMMANDS.find(c=>c.name==="seance");
  if(!command?.handleTui) throw new Error("Missing seance command");
  await command.handleTui({name:"seance",args:source+" --model anthropic/claude-sonnet-4-5",text:"/seance"},{ctx});
await new Promise(resolve => setTimeout(resolve, 20));
 console.log("errors", (ctx.showError as any).mock.calls, "status", (ctx.showStatus as any).mock.calls);
  expect(runner).toHaveBeenCalledTimes(1);
  expect(runner.mock.calls[0][0]).toMatchObject({agent:"seance",sourceSession:source,invocationKind:"task"});
  expect(ctx.showError).not.toHaveBeenCalled();
  expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("Seance completed"));
 } finally {runner.mockRestore(); setAgentDir(oldAgentDir); auth.close();}
});
