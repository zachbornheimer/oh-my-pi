import { describe, expect, test } from "bun:test";
import { Composer } from "./composer";
import { composerStateEqual } from "./composer-state";

describe("composer draft", () => {
	test("setText replaces the draft with the caret at its end, and undo restores the previous text", () => {
		const composer = new Composer({ text: "one" });
		composer.setText("two words");
		expect(composer.text()).toBe("two words");
		expect(composer.cursor()).toBe(9);
		composer.undo();
		expect(composer.text()).toBe("one");
	});

	test("submit sends the draft, applies the submit transform, and clears the draft", () => {
		const sent: string[] = [];
		const composer = new Composer({ text: "hello", onSubmit: text => sent.push(text) });
		composer.setSubmitTransform(text => text.toUpperCase());
		composer.submit();
		expect(sent).toEqual(["HELLO"]);
		expect(composer.text()).toBe("");
	});

	test("a submit transform returning undefined cancels and keeps the draft", () => {
		const sent: string[] = [];
		const composer = new Composer({ text: "keep", onSubmit: text => sent.push(text) });
		composer.setSubmitTransform(() => undefined);
		composer.submit();
		expect(sent).toEqual([]);
		expect(composer.text()).toBe("keep");
	});
});

describe("composerStateEqual", () => {
	test("compares viewing lineage and shell mode by value", () => {
		expect(composerStateEqual({ viewing: ["a", "b"], shell: { kind: "bash" } }, { viewing: ["a", "b"], shell: { kind: "bash" } })).toBe(true);
		expect(composerStateEqual({ viewing: ["a"] }, { viewing: ["a", "b"] })).toBe(false);
		expect(composerStateEqual({ shell: { kind: "bash" } }, { shell: { kind: "python" } })).toBe(false);
		expect(composerStateEqual({ running: true }, {})).toBe(false);
	});
});
