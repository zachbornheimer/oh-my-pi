import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/find";
import { findPresenter } from "../../../src/ui/tools/find";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("a past-session result shows resume commands with their matching prompt, not file hits", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const resume = "omp --resume 01a28f90-0490-7786-8ea1-3bb9891a47e2";
	const call = new ToolCall({
		id: "find-sessions",
		name: "find",
		presenter: findPresenter,
		args: { path: "session://?since=yesterday", query: "memory deepseek" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [{ type: "text", text: resume }],
			details: {
				mode: "sessions",
				query: "memory deepseek",
				window: { sinceMs: 0, untilMs: 1, label: "yesterday (2026-12-19, UTC)" },
				hits: [
					{
						id: "01a28f90-0490-7786-8ea1-3bb9891a47e2",
						resume,
						at: "2026-12-19T18:28Z",
						excerpt: "Consolidating this under one agent",
						matched: 2,
						groups: 2,
					},
				],
			},
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain(resume);
	expect(rows).toContain("2/2 ideas");
	expect(rows).toContain("Consolidating this under one agent");
	expect(rows).toContain("1 session");
});
