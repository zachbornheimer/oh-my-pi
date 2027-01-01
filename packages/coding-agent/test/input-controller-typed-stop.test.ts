import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createInputContext, type InputContextOptions, pngImage, submitDraft } from "./helpers/tcodingagen16";

const INTERRUPT = { reason: USER_INTERRUPT_LABEL };

function setup(options: InputContextOptions = {}) {
	const onInput = vi.fn();
	const t = createInputContext({
		...options,
		ctx: { onInputCallback: onInput, clearIdleAgentRow: vi.fn(), ...options.ctx },
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	return { ...t, controller, onInput, submit: (text: string) => submitDraft(t.editor, text) };
}

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("InputController typed stop", () => {
	it("aborts a streaming main run and returns queued messages to the editor", async () => {
		const t = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		t.session.clearQueue.mockReturnValue({ steering: [{ text: "next step" }], followUp: [] });

		await t.submit("stop");

		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.session.clearQueue).toHaveBeenCalledWith({ forInterrupt: true });
		expect(t.session.abort).toHaveBeenCalledWith({ ...INTERRUPT, detachTools: true });
		expect(t.editor.expandedText()).toContain("next step");

		const bare = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		await bare.submit("stop");
		expect(bare.session.abort).toHaveBeenCalledWith({ ...INTERRUPT, detachTools: false });
	});

	it.each(["stop", "STOP!", "stop.", "stop..", "  Stop  "])("recognizes %p as a bare stop", async text => {
		const t = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		await t.submit(text);
		expect(t.session.abort).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("leaves /stop, extra words, and a stop with an attachment as ordinary submissions", async () => {
		const slash = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		await slash.submit("/stop");
		expect(slash.session.abort).not.toHaveBeenCalled();
		expect(slash.session.prompt).toHaveBeenCalledWith(
			"/stop",
			expect.objectContaining({ streamingBehavior: "steer" }),
		);

		const prose = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		await prose.submit("stop now");
		expect(prose.session.abort).not.toHaveBeenCalled();
		expect(prose.session.prompt).toHaveBeenCalledWith(
			"stop now",
			expect.objectContaining({ streamingBehavior: "steer" }),
		);

		const image = pngImage();
		const attached = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		attached.editor.pendingImages.push(image);
		attached.editor.pendingImageLinks.push(undefined);
		await attached.editor.onSubmit?.("stop", ["stop", { type: "image", n: 1 }]);
		expect(attached.session.abort).not.toHaveBeenCalled();
		expect(attached.session.prompt).toHaveBeenCalledWith(
			"stop",
			expect.objectContaining({ streamingBehavior: "steer", images: [image] }),
		);
	});

	it("pauses loop mode when it stops the running loop turn", async () => {
		const pauseLoop = vi.fn();
		const t = setup({
			ctx: { loopModeEnabled: true, pauseLoop, working: "turn" },
			session: { isStreaming: true },
		});
		await t.submit("stop");
		expect(pauseLoop).toHaveBeenCalledTimes(1);
		expect(t.session.abort).toHaveBeenCalledWith(expect.objectContaining({ reason: USER_INTERRUPT_LABEL }));
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("ends a wait on background work instead of queueing the stop", async () => {
		const t = setup();
		t.fn.eventController.isAwaitingAsyncWork.mockReturnValue(true);

		await t.submit("stop");

		expect(t.fn.eventController.stopAwaitingAsyncWork).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("cancels a submitted prompt that has not started streaming", async () => {
		const t = setup({ ctx: { working: "turn" } });
		t.fn.cancelPendingSubmission.mockReturnValue(true);

		await t.submit("stop");

		expect(t.fn.cancelPendingSubmission).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["foreground", { isCompacting: true }, "abortCompaction"],
		["background", { isBackgroundCompacting: true }, "abortCompaction"],
	] as const)("aborts %s compaction like Escape does", async (_name, state, abort) => {
		const t = setup({ session: { isStreaming: true, ...state } });

		await t.submit("stop");

		expect(t.session[abort]).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("aborts the focused subagent session, not the main one", async () => {
		const target = {
			isStreaming: true,
			withdrawQueuedInput: vi.fn(async () => []),
			abort: vi.fn(async (_options?: unknown) => {}),
		};
		const t = setup({
			ctx: { focusedAgentId: "Worker", viewSession: target },
			session: { isStreaming: true },
		});

		await t.submit("stop");

		expect(target.withdrawQueuedInput).toHaveBeenCalledTimes(1);
		expect(target.abort).toHaveBeenCalledWith(INTERRUPT);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("sends stop to an idle focused subagent as an ordinary message", async () => {
		const target = {
			isStreaming: false,
			prompt: vi.fn(async () => true),
		};
		const t = setup({
			ctx: { focusedAgentId: "Worker", viewSession: target },
			session: { isStreaming: true },
		});

		await t.submit("stop");

		expect(target.prompt).toHaveBeenCalledWith(
			"stop",
			expect.objectContaining({ streamingBehavior: "steer", images: undefined }),
		);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("halts the main run when an approval dialog owns the composer, even in a focused view", async () => {
		const target = {
			isStreaming: true,
			abort: vi.fn(async (_options?: unknown) => {}),
			withdrawQueuedInput: vi.fn(async () => []),
		};
		const t = setup({
			ctx: { focusedAgentId: "Worker", approvalOwnsComposer: true, viewSession: target, working: "turn" },
			session: { isStreaming: true },
		});

		await t.submit("stop");

		expect(t.session.abort).toHaveBeenCalledWith({ ...INTERRUPT, detachTools: false });
		expect(target.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("sends stop as an ordinary message when nothing is running", async () => {
		const t = setup();

		await t.submit("stop");

		expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
			expect.objectContaining({ text: "stop" }),
			expect.anything(),
		);
		expect(t.onInput).toHaveBeenCalledTimes(1);
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("decides before input hooks run", async () => {
		const extensionRunner = {
			hasHandlers: vi.fn((event: string) => event === "input"),
			emitInput: vi.fn(async () => undefined),
			getShortcuts: () => new Map(),
			getCommand: () => undefined,
		};
		const t = setup({
			ctx: { working: "turn" },
			session: { isStreaming: true, extensionRunner },
		});

		await t.submit("stop");

		expect(extensionRunner.emitInput).not.toHaveBeenCalled();
		expect(t.session.abort).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});
});
