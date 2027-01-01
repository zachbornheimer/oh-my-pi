import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

function createRuntime() {
	const handleBtwCommand = vi.fn(async (_question: string, _images?: ImageContent[]) => true);
	const clearDraft = vi.fn();
	const addToHistory = vi.fn();
	return {
		handleBtwCommand,
		clearDraft,
		addToHistory,
		runtime: {
			ctx: {
				editor: { clearDraft, addToHistory } as unknown as InteractiveModeContext["editor"],
				handleBtwCommand,
			} as unknown as InteractiveModeContext,
		},
	};
}

describe("/btw slash command", () => {
	it("preserves the raw multi-word suffix after /btw", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand(
			"/btw    explain why the cache reuse matters here",
			harness.runtime,
		);

		expect(handled).toBe(true);
		expect(harness.handleBtwCommand).toHaveBeenCalledWith("explain why the cache reuse matters here", undefined);
	});

	it("handles a blank /btw invocation without error", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/btw   ", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.clearDraft).toHaveBeenCalled();
		expect(harness.handleBtwCommand).toHaveBeenCalledWith("", undefined);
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
					editor: { clearDraft, addToHistory } as unknown as InteractiveModeContext["editor"],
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
