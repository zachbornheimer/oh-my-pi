import { afterEach, describe, expect, it } from "bun:test";
import { renderBtwSteerPrompt } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
});

describe("AgentSession.interject", () => {
	it("starts a turn with the text verbatim, never expanding a slash command", async () => {
		const { session } = createTestSession({ responses: [{ content: ["ok"] }] });
		await session.interject({ prompt: "/not-a-command run this as plain text" });
		await session.waitForIdle();
		const user = session.messages.find(message => message.role === "user");
		expect(JSON.stringify(user?.content)).toContain("/not-a-command run this as plain text");
	});
});

describe("renderBtwSteerPrompt", () => {
	it("tells the agent the threads came from the /btw side channel and were shared by the user", () => {
		const text = renderBtwSteerPrompt(["Q: one\n\nA: first", "Q: two\n\nA: second"]);
		expect(text).toContain("/btw side conversations");
		expect(text).toContain("The user chose to share it here");
		expect(text).toContain('<btw-conversation index="1">');
		expect(text).toContain('<btw-conversation index="2">');
		expect(text).toContain("A: second");
	});
});
