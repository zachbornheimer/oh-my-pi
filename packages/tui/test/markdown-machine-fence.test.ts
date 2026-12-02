import { describe, expect, it } from "bun:test";
import { plainRows } from "../src/testing/cells";
import { renderMarkdown } from "../src/text/markdown";
import { withoutMachineFences } from "../src/text/markdown/lexer";
import { loadThemeSync } from "../src/theme";

const theme = loadThemeSync("dark");
const EVIDENCE = '```evidence\n{"claim":"fixed","type":"test","ref":"x","scope":"y"}\n```';
const BARE = '{"claim":"fixed","type":"command","ref":"bun test","scope":"tui"}';

function rows(text: string): string[] {
	return plainRows(renderMarkdown(text, 80, { theme })).map(line => line.trimEnd());
}

describe("Markdown machine fences", () => {
	it("draws nothing for a trailing evidence fence, not even its blank line", () => {
		expect(rows(`Done.\n\n${EVIDENCE}`)).toEqual(["Done."]);
		expect(rows(`Done.\n${EVIDENCE}`)).toEqual(["Done."]);
	});
	it("keeps one blank line between the text around a mid-message fence", () => {
		expect(rows(`Done.\n\n${EVIDENCE}\n\nAfter.`)).toEqual(["Done.", "", "After."]);
	});
	it("hides a fence still streaming in, and one inside a list item", () => {
		expect(rows('Done.\n\n```evidence\n{"claim":')).toEqual(["Done."]);
		expect(rows("- item\n\n  ```evidence\n  {}\n  ```\n- two")).toEqual(["- item", "- two"]);
	});
	it("draws nothing for a bare one-line evidence payload, at the end or mid-message", () => {
		expect(rows(`Done.\n\n${BARE}`)).toEqual(["Done."]);
		expect(rows(`Done.\n\n${BARE}\n`)).toEqual(["Done."]);
		expect(rows(`Done.\n\n${BARE}\n\nAfter.`)).toEqual(["Done.", "", "After."]);
	});
	it("hides a bare payload still streaming in, and one inside a list item", () => {
		expect(rows('Done.\n\n{"claim":"wav')).toEqual(["Done."]);
		expect(rows(`- item\n\n  ${BARE}\n- two`)).toEqual(["- item", "- two"]);
	});
	it("stays hidden when a streaming render grows into the fence", () => {
		const text = `Done.\n\n${EVIDENCE}`;
		for (let end = 1; end <= text.length; end++) renderMarkdown(text.slice(0, end), 80, { theme });
		expect(rows(text)).toEqual(["Done."]);
	});
	it("still draws other JSON lines and multi-line claim objects", () => {
		expect(rows('Done.\n\n{"a":1}')).toContain('{"a":1}');
		expect(rows('Done.\n\n{"claim":"x",\n"type":"test"}').join("\n")).toContain('{"claim":"x",');
	});
	it("leaves evidence out of the source a native terminal draws", () => {
		const fenced = withoutMachineFences(`Done.\n\n${EVIDENCE}\n\nAfter.`);
		expect(fenced).not.toContain("evidence");
		expect(fenced).toContain("After.");
		const bare = withoutMachineFences(`Done.\n\n${BARE}\n\nAfter.`);
		expect(bare).not.toContain("claim");
		expect(bare).toContain("After.");
	});
});
