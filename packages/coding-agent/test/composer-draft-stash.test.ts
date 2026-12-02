import { describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { chipLabel } from "../src/ui/composer/attachments";
import { Composer } from "../src/ui/composer/composer";
import type { ShelvedDraft } from "../src/modes/view-model/prompt/draft-stash";

const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };


describe("CustomEditor draft stash", () => {
	it("shelves a draft, clears the composer, and brings the text back", () => {
		const editor = new Composer();
		editor.setText("half a thought");
		expect(editor.stashDraft()?.text).toBe("half a thought");
		expect(editor.text()).toBe("");
		expect(editor.shelvedDraftCount).toBe(1);

		expect(editor.unstashDraft()?.text).toBe("half a thought");
		expect(editor.text()).toBe("half a thought");
		expect(editor.shelvedDraftCount).toBe(0);
	});

	it("ignores a blank composer", () => {
		const editor = new Composer();
		editor.setText("   ");
		expect(editor.stashDraft()).toBeUndefined();
		expect(editor.shelvedDraftCount).toBe(0);
		expect(editor.unstashDraft()).toBeUndefined();
	});

	it("returns drafts newest first", () => {
		const editor = new Composer();
		for (const text of ["first", "second"]) {
			editor.setText(text);
			editor.stashDraft();
		}
		editor.unstashDraft();
		expect(editor.text()).toBe("second");
		editor.clearDraft();
		editor.unstashDraft();
		expect(editor.text()).toBe("first");
	});

	it("keeps a pasted block, its chip, and its expansion across a stash", () => {
		const editor = new Composer();
		editor.insertTextAttachment("line one\nline two");
		const wire = editor.expandedText();
		expect(wire).toContain("line one");

		const shelved = editor.stashDraft();
		expect(shelved?.expandedText).toBe(wire);
		expect(editor.hasPendingAttachments()).toBe(false);

		editor.unstashDraft();
		expect(editor.expandedText()).toBe(wire);
		expect(editor.expandedText()).toBe("line one\nline two ");
	});

	it("keeps image attachments across a stash", () => {
		const editor = new Composer();
		editor.setDraft("look [Image #1, 800x600]", [image]);
		expect(editor.stashDraft()?.attachments).toEqual({ images: 1, texts: 0 });
		expect(editor.pendingImages).toEqual([]);

		editor.unstashDraft();
		expect(editor.pendingImages).toEqual([image]);
		expect(editor.text()).toBe(`look ${chipLabel("image", 1)}`);
	});

	it("does not leak a stashed draft's attachments into the next draft", () => {
		const editor = new Composer();
		editor.setDraft("[Image #1]", [image]);
		editor.stashDraft();
		editor.setText("unrelated");
		expect(editor.pendingImages).toEqual([]);
		expect(editor.hasPendingAttachments()).toBe(false);
	});

	it("reports each shelved and restored draft to the host", () => {
		const editor = new Composer();
		const seen: string[] = [];
		editor.onDraftShelved = (d: ShelvedDraft) => seen.push(`shelved:${d.id}`);
		editor.onDraftUnshelved = (d: ShelvedDraft) => seen.push(`restored:${d.id}`);
		editor.setText("keep me");
		const id = editor.stashDraft()?.id;
		editor.unstashDraft();
		expect(seen).toEqual([`shelved:${id}`, `restored:${id}`]);
	});

});
