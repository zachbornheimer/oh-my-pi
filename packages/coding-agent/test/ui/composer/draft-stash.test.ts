import { describe, expect, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { Composer } from "../../../src/ui/composer";
import { DraftStashController } from "../../../src/modes/controllers/draft-stash-controller";
import { encodeRecord, leftoverDrafts, StashEvent, type StashArchiveRecord } from "../../../src/session/stash-archive";
import { sendPaste } from "./harness";

function fixture() {
	return createRoot(() => {
		const composer = new Composer();
		const records: StashArchiveRecord[] = [];
		const statuses: string[] = [];
		const controller = new DraftStashController({
			composer,
			appendStashRecord: async record => {
				records.push(record);
			},
			readLeftoverDrafts: async () => leftoverDrafts(records.map(encodeRecord).join("")),
			showStatus: message => {
				statuses.push(message);
			},
			updateEditorBorderColor: () => {},
		});
		return { composer, controller, records, statuses };
	});
}

describe("native composer draft stash", () => {
	test("toggle shelves text and restores LIFO; blank drafts do not consume slots", () => {
		const { composer, controller } = fixture();
		composer.setText("first");
		controller.toggle();
		composer.setText("second");
		controller.toggle();
		expect(composer.text()).toBe("");
		expect(composer.shelvedDraftCount).toBe(2);
		controller.toggle();
		expect(composer.text()).toBe("second");
		composer.clearDraft();
		controller.toggle();
		expect(composer.text()).toBe("first");
		composer.clearDraft();
		expect(composer.stashDraft()).toBeUndefined();
	});

	test("post-send restore never overwrites newer typing or pending images", () => {
		const { composer, controller } = fixture();
		composer.setText("shelved");
		controller.stashComposer();
		composer.setText("newer");
		controller.restoreAfterSend("sent");
		expect(composer.text()).toBe("newer");
		composer.clearDraft();
		composer.pendingImages.push({ type: "image", data: "a", mimeType: "image/png" });
		controller.restoreAfterSend("sent");
		expect(composer.text()).toBe("");
		composer.pendingImages.length = 0;
		controller.restoreAfterSend(" ");
		expect(composer.text()).toBe("");
		controller.restoreAfterSend("sent");
		expect(composer.text()).toBe("shelved");
	});

	test("collapsed paste expansion and image attachments survive shelving", () => {
		const { composer, controller } = fixture();
		const paste = Array.from({ length: 15 }, (_, n) => `line ${n}`).join("\n");
		sendPaste(composer.node, composer.field, paste);
		const image = { type: "image" as const, data: "a", mimeType: "image/png" };
		composer.pendingImages.push(image);
		composer.pendingImageLinks.push("/tmp/image.png");
		const text = composer.text();
		controller.stashComposer();
		expect(composer.pendingImages).toHaveLength(0);
		controller.toggle();
		expect(composer.text()).toBe(text);
		expect(composer.expandedText()).toContain(paste);
		expect(composer.pendingImages).toEqual([image]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/image.png"]);
	});

	test("shelf caps at twenty and archive retains evicted, unrestored text", async () => {
		const { composer, controller, records } = fixture();
		for (let n = 0; n < 22; n++) {
			composer.setText(`draft ${n}`);
			controller.stashComposer();
		}
		expect(composer.shelvedDraftCount).toBe(20);
		expect(leftoverDrafts(records.map(encodeRecord).join(""))).toHaveLength(22);
		controller.toggle();
		expect(records.at(-1)?.event).toBe(StashEvent.Restored);
		expect(leftoverDrafts(records.map(encodeRecord).join(""))).toHaveLength(21);
	});

	test("recovering archived text is idempotent and malformed records are skipped", async () => {
		const { composer, controller, records } = fixture();
		records.push({ event: StashEvent.Stashed, id: "old", at: "now", text: "recovered" });
		await controller.recoverLeftovers();
		await controller.recoverLeftovers();
		expect(composer.shelvedDraftCount).toBe(1);
		controller.toggle();
		expect(composer.text()).toBe("recovered");
		expect(leftoverDrafts("broken\nnull\n{}")).toEqual([]);
	});
});
