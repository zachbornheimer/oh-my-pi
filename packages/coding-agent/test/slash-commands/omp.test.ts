import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("/omp slash command", () => {
	it("copies the session id to the clipboard and reports it", async () => {
		const copied = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const h = tuiSlash({ session: { sessionId: "sess-1" } });

		expect(await h.run("/omp")).toBe(true);

		expect(copied).toHaveBeenCalledWith("sess-1");
		expect(h.showStatus).toHaveBeenCalledWith("Session ID copied: sess-1");
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("prints the session id in ACP mode", async () => {
		const h = acpSlash({ sessionId: "sess-1" });

		await h.run("/omp");

		expect(h.output).toHaveBeenCalledWith("sess-1");
	});
});
