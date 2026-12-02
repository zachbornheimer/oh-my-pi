import { describe, expect, it } from "bun:test";
import { normalizeRow } from "../src/driver/output/ansi";

// Scroll-push integrity is covered by the writer's own suite
// (packages/tui/test/driver-output/writer.test.ts: "unsynchronized frames"). This keeps the
// carried regression that a row must not carry a control that moves the cursor between rows.
describe("history scroll-push row grid", () => {
	it("quarantines control characters that would move the cursor between rows", () => {
		expect(normalizeRow("a\x08b", 80)).toBe("a b");
		expect(normalizeRow("a\x0bb", 80)).toBe("a b");
		expect(normalizeRow("a\x0cb", 80)).toBe("a b");
		expect(normalizeRow("a\rb", 80)).toBe("a b");
		expect(normalizeRow("a\nb", 80)).toBe("a b");
	});
	it("keeps structural CSI/OSC bytes that are not cursor movement", () => {
		expect(normalizeRow("x\x1b[8m", 80)).toContain("\x1b[8m");
	});
	it("keeps a scrolling commit on the row grid by fitting the width", () => {
		expect(normalizeRow("abcdef", 3)).toBe("abc");
	});
});
