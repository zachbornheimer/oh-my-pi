import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/btw slash command", () => {
	it.each([
		["/btw    explain why the cache reuse matters here", "explain why the cache reuse matters here"],
		["/btw   ", ""],
	])("routes the raw suffix of %j to the btw handler", async (input, question) => {
		const h = tuiSlash({ handleBtwCommand: vi.fn(async (_question: string, _images?: ImageContent[]) => true) });
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalled();
		expect(h.handleBtwCommand).toHaveBeenCalledWith(question, undefined);
	});
});

describe("/btw-share slash command", () => {
	function shareRuntime() {
		const handleBtwShareCommand = vi.fn(async (_selection: unknown) => true);
		const showStatus = vi.fn();
		const clearDraft = vi.fn();
		const addToHistory = vi.fn();
		return {
			handleBtwShareCommand,
			showStatus,
			runtime: {
				ctx: {
					composer: { clearDraft, addToHistory } as unknown as InteractiveModeContext["composer"],
					handleBtwShareCommand,
					showStatus,
				} as unknown as InteractiveModeContext,
			},
		};
	}

	it.each([
		["/btw-share", { kind: "recent", indices: [1] }],
		["/inject all", { kind: "all" }],
		["/inject 2 1", { kind: "recent", indices: [2, 1] }],
	])("%s shares the parsed selection", async (line, selection) => {
		const harness = shareRuntime();
		await executeBuiltinSlashCommand(line, harness.runtime);
		expect(harness.handleBtwShareCommand).toHaveBeenCalledWith(selection);
	});

	it("rejects a malformed selection without sharing anything", async () => {
		const harness = shareRuntime();
		await executeBuiltinSlashCommand("/inject latest", harness.runtime);
		expect(harness.handleBtwShareCommand).not.toHaveBeenCalled();
		expect(harness.showStatus).toHaveBeenCalled();
	});
});
