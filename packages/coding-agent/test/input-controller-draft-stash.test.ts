import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Settings, resetSettingsForTest } from "../src/config/settings";
import { InputController } from "../src/modes/controllers/input-controller";
import { createInputContext, type InputContextOptions, pngImage } from "./helpers/tcodingagen16";

function setup(options: InputContextOptions = {}) {
	const t = createInputContext({ ...options, ctx: { onInputCallback: vi.fn(), ...options.ctx } });
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	return { ...t, controller, esc: () => controller.handleInterrupt(), submit: (text: string) => t.editor.onSubmit?.(text) };
}

beforeEach(async () => { await Settings.init({ inMemory: true }); });
afterEach(() => { resetSettingsForTest(); });

describe("composer draft stash routing", () => {
	it("restores after dispatch, but never overwrites text typed meanwhile", async () => {
		for (const meanwhile of ["", "typed meanwhile"]) {
			const t = setup();
			t.editor.setText("long draft");
			t.esc();
			expect(t.editor.text()).toBe("");
			t.editor.setText(meanwhile);
			await t.submit("quick question");
			expect(t.editor.text()).toBe(meanwhile || "long draft");
			expect(t.editor.shelvedDraftCount).toBe(meanwhile ? 1 : 0);
		}
	});

	it("stashes a typed draft separately when Esc restores queued messages", async () => {
		const t = setup({ ctx: { working: "turn" }, session: { isStreaming: true } });
		t.session.clearQueue.mockReturnValue({ steering: [{ text: "queued message" }], followUp: [] });
		t.editor.setDraft("typed draft [Image #1]", [pngImage()]);
		t.esc();
		expect(t.editor.expandedText()).toContain("queued message");
		expect(t.editor.expandedText()).not.toContain("typed draft");
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.shelvedDraftCount).toBe(1);
		t.editor.clearDraft({ recall: false });
		await t.submit("queued message");
		expect(t.editor.expandedText()).toContain("typed draft");
		expect(t.editor.pendingImages).toHaveLength(1);
	});

	it("interrupts a stream without stashing when there is no queue", () => {
		const t = setup({ session: { isStreaming: true } });
		t.editor.setText("typed draft");
		t.esc();
		expect(t.editor.text()).toBe("typed draft");
		expect(t.editor.shelvedDraftCount).toBe(0);
		expect(t.session.abort).toHaveBeenCalled();
	});

	it("toggles with Alt+S and honors a rebound stash chord", () => {
		for (const chord of ["alt+s", "ctrl+s"]) {
			const t = setup({ keys: { "app.draft.stash": chord } });
			t.press(chord);
			expect(t.fn.showStatus).toHaveBeenLastCalledWith("Nothing stashed");
			t.editor.setText("first");
			t.press(chord);
			expect(t.editor.text()).toBe("");
			t.press(chord);
			expect(t.editor.text()).toBe("first");
			expect(t.fn.showStatus).toHaveBeenLastCalledWith("Draft restored (0 left)");
		}
	});

	it("archives every stash and restore", () => {
		const t = setup();
		t.editor.setText("keep me");
		t.esc();
		t.press("alt+s");
		const appended = t.fn.sessionManager.appendStashRecord as Mock<(...args: any[]) => Promise<void>>;
		expect(appended.mock.calls.map(([record]) => record.event)).toEqual(["stashed", "restored"]);
	});

	it("recovers leftovers from an earlier process without rearchiving them", async () => {
		const readLeftoverDrafts = vi.fn(async () => [{ id: "old", at: "2026-11-20T12:00:00.000Z", text: "from last time" }]);
		const appendStashRecord = vi.fn(async () => {});
		const t = setup({ ctx: { sessionManager: { readLeftoverDrafts, appendStashRecord } } });
		await t.controller.recoverStashedDrafts();
		expect(t.editor.shelvedDraftCount).toBe(1);
		expect(appendStashRecord).not.toHaveBeenCalled();
		t.press("alt+s");
		expect(t.editor.text()).toBe("from last time");
		expect(appendStashRecord).toHaveBeenCalledTimes(1);
	});
});
