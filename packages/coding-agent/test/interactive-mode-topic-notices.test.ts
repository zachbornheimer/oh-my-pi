/**
 * Reload reports and extension errors stay current: a newer report of a topic replaces the older block,
 * and an extension's error line disappears once a reload touches that extension.
 *
 * Ported from the pre-reactive `chatContainer` suite. The legacy `mode.chatContainer.children`
 * (rendered components) is now the reactive `mode.shell.transcript.blocks()` (transcript blocks),
 * and a scrollback-clearing replay is the shell host's `replayHistory()`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { extensionErrorTopic } from "@oh-my-pi/pi-coding-agent/session/notice-topics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AnsiText } from "../src/ui/transcript/ansi-text";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

import type { UiNode } from "@oh-my-pi/pi-tui";

/** The text the transcript's blocks describe, without the terminal look (a screen reader's view). */
function describedText(node: UiNode): string {
	const props = node.props() as { text?: string; spans?: readonly { t?: string }[] };
	const out: string[] = [];
	if (typeof props.text === "string") out.push(props.text);
	for (const span of props.spans ?? []) if (span && typeof span.t === "string") out.push(span.t);
	if (node.disposed) return out.join("\n");
	return [...out, ...node.children().map(describedText)].join("\n");
}

const WIDTH = 100;

function rendered(mode: InteractiveMode): string {
	return mode.shell.transcript.nodes().map(describedText).filter(Boolean).join("\n");
}

describe("InteractiveMode topic notices", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let term: ModeTerminal;

	beforeAll(async () => {
		await initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-topic-notices-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: WIDTH, rows: 16 });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("replaces the previous report of a topic instead of stacking another one", () => {
		mode.showTopicNotice("warning", "extensions unchanged: +0 ~0 -0, 1 failed\n  index.ts: boom", "extensions");
		mode.showTopicNotice("info", "extensions reloaded: +0 ~1 -0\n  recovered: index.ts", "extensions");

		const text = rendered(mode);
		expect(text).toContain("recovered: index.ts");
		expect(text).not.toContain("index.ts: boom");
		expect(text.match(/extensions (reloaded|unchanged)/g)).toHaveLength(1);
	});

	it("retracts an extension's error line once a reload touches that extension", () => {
		const broken = "/agent/extensions/auto-goal/index.ts";
		const other = "/agent/extensions/other.ts";
		mode.presentTopic(extensionErrorTopic(broken), () =>
			AnsiText({ text: `Extension "${broken}" error: boom`, padX: 1 }),
		);
		expect(mode.shell.transcript.blocks()).toHaveLength(1);
		mode.retractTopics([extensionErrorTopic(other)]);
		expect(mode.shell.transcript.blocks()).toHaveLength(1);

		mode.showTopicNotice("info", "extensions reloaded: +0 ~1 -0", "extensions", [extensionErrorTopic(broken)]);

		expect(mode.shell.transcript.blocks()).toHaveLength(1);
		expect(rendered(mode)).toContain("extensions reloaded");
		expect(rendered(mode)).not.toContain("boom");
	});

	it("leaves notices without a topic alone", () => {
		mode.showWarning("first");
		mode.showTopicNotice("warning", "second", undefined);
		const text = rendered(mode);
		expect(text).toContain("first");
		expect(text).toContain("second");
	});

	it("clears a topic block already retired into native scrollback by replaying the transcript", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		session.sessionManager.appendMessage({ role: "user", content: "keep this turn", timestamp: Date.now() });
		await mode.renderInitialMessages();

		const broken = "/agent/extensions/auto-goal/index.ts";
		mode.presentTopic(extensionErrorTopic(broken), () =>
			AnsiText({ text: `Extension "${broken}" error: boom`, padX: 1 }),
		);
		const stale = mode.shell.transcript.blocks().at(-1)!;

		// Retire the block into committed scrollback, where nothing can delete it in place.
		const retired = () => term.scrollback().some(row => row.includes("boom"));
		for (let i = 0; i < 30 && !retired(); i++) {
			mode.present(() => AnsiText({ text: `Filler answer ${i}.`, padX: 1 }));
			await term.settle();
		}
		expect(retired()).toBe(true);
		expect(mode.shell.transcript.retired(stale)).toBe(true);

		const replays = vi.spyOn(mode.shell.host!, "replayHistory");

		mode.showTopicNotice("info", "extensions reloaded: +0 ~1 -0", "extensions", [extensionErrorTopic(broken)]);
		await term.settle();

		expect(mode.shell.transcript.blocks()).not.toContain(stale);
		const text = rendered(mode);
		expect(text).not.toContain("boom");
		expect(text).toContain("extensions reloaded");
		// The scrollback-clearing replay rebuilds from the transcript, so the turn survives.
		expect(text).toContain("keep this turn");
		expect(replays).toHaveBeenCalledWith();
	});
});
