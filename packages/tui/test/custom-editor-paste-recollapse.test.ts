/**
 * A restored draft keeps its paste content. A large paste collapses into a text
 * chip (`📄 #1`) whose expansion lives in the draft's atom table. Restoring that
 * draft from its collapsed text (`setDraft`, the rewind/tree-jump/detached-draft
 * hand-back) must not drop the paste: the submission expands the chip back to the
 * pasted text instead of sending the placeholder label.
 */
import { describe, expect, test } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { chipLabel, Composer } from "../../coding-agent/src/ui/composer";

/** A paste over the collapse threshold (10 lines / 1000 characters). */
const PASTE = Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n");
const PASTE_2 = Array.from({ length: 12 }, (_, i) => `m${i}`).join("\n");

function make(): { composer: Composer; sent: string[] } {
	const sent: string[] = [];
	const composer = createRoot(() => {
		const made = new Composer({ onSubmit: text => sent.push(text) });
		paintNode(corpusEnvironment("dark"), made.node, 80);
		return made;
	});
	return { composer, sent };
}

describe("paste chips survive a restored draft", () => {
	test("a paste restored from its collapsed text expands to the pasted text", () => {
		const { composer, sent } = make();
		composer.insertTextAttachment(PASTE);
		expect(composer.text()).toBe(`${chipLabel("paste", 1)} `);

		// A draft handed back from its collapsed text: the chip token is all that is
		// left of the paste in `text`, and `setDraft` resets the draft's atom table.
		composer.setDraft(composer.text());

		composer.submit();
		expect(sent).toEqual([`${PASTE} `]);
		expect(composer.text()).toBe("");
	});

	test("every paste in a restored draft expands, and new pastes keep numbering", () => {
		const { composer, sent } = make();
		composer.insertTextAttachment(PASTE);
		composer.insertText(PASTE_2);
		composer.insertTextAttachment(PASTE_2);
		const collapsed = composer.text();
		expect(collapsed).toBe(`${chipLabel("paste", 1)} ${PASTE_2}${chipLabel("paste", 2)} `);

		composer.setDraft(collapsed);
		expect(composer.chips().map(chip => chip.n)).toEqual([1, 2]);

		// A paste added to a restored draft numbers after the restored chips, so its
		// label can never collide with a restored one.
		composer.insertTextAttachment(PASTE);
		expect(composer.text()).toBe(`${collapsed}${chipLabel("paste", 3)} `);

		composer.submit();
		expect(sent).toEqual([`${PASTE} ${PASTE_2}${PASTE_2} ${PASTE} `]);
	});
});
