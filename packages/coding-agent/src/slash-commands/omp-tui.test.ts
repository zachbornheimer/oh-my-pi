import { describe, expect, it, mock } from "bun:test";

const copyToClipboard = mock(async (_text: string) => {});
mock.module("@oh-my-pi/pi-coding-agent/utils/clipboard", () => ({ copyToClipboard }));

// Dynamic import is required here: the clipboard mock must be registered before
// builtin-session binds its copyToClipboard import, which a static import cannot
// guarantee.
mock.module("@oh-my-pi/pi-coding-agent/utils/clipboard", () => ({ copyToClipboard }));

const { BUILTIN_SESSION_SLASH_COMMANDS } = await import("./builtin-session");

describe("/omp TUI handler", () => {
	it("copies the session id to the clipboard and reports it", async () => {
		const spec = BUILTIN_SESSION_SLASH_COMMANDS.find(command => command.name === "omp");
		if (!spec?.handleTui) throw new Error("no TUI handler for /omp");
		const showStatus = mock(() => {});
		const setText = mock(() => {});
		const runtime = {
			ctx: { session: { sessionId: "sess-42" }, showStatus, composer: { setText } },
		};
		await spec.handleTui({ name: "omp", args: "", text: "/omp" }, runtime as never);

		expect(copyToClipboard).toHaveBeenCalledWith("sess-42");
		expect(showStatus).toHaveBeenCalledWith("Session ID copied: sess-42");
		expect(setText).toHaveBeenCalledWith("");
	});
});
