import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { transcriptText } from "./helpers/transcript-text";

describe("required assistant rewrite terminal finalization", () => {
	useEventControllerEnv();

	it.each(["accepted", "rejected"] as const)(
		"replaces provisional streaming content in place when %s",
		async outcome => {
			const ctx = createInteractiveModeContext(
				Object.assign(thinkingTracker(), {
					session: { getToolByName: () => undefined },
					lastAssistantUsage: assistant().usage,
				}),
			);
			const controller = new EventController(ctx);
			const showPinnedError = vi.spyOn(ctx, "showPinnedError");
			const provisional = assistant("original provisional answer");
			await emit(controller, "message_start", { message: assistant() });
			await emit(controller, "message_update", {
				message: provisional,
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "original provisional answer",
					partial: provisional,
				},
			});
			const finalized =
				outcome === "accepted"
					? assistant("accepted replacement")
					: assistant([], {
							stopReason: "error",
							errorMessage: "Required assistant_message review unavailable",
							errorFromAgentLoop: true,
						});
			await emit(controller, "message_end", { message: finalized });
			const text = transcriptText(ctx.shell);
			expect(text).not.toContain("original provisional answer");
			if (outcome === "accepted") expect(text).toContain("accepted replacement");
			else expect(showPinnedError).toHaveBeenCalledWith("Required assistant_message review unavailable");
		},
	);
});
