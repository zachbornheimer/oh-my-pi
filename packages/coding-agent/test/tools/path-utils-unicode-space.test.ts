import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expandPath, resolveReadPath } from "../../src/tools/path-utils";

// ZYS-10325: a pasted non-ASCII path must stay byte-exact. macOS screenshot
// names carry U+202F (NARROW NO-BREAK SPACE) before the meridiem; rich-text
// paste can also deliver U+00A0 and U+2011. None may be folded, and a real
// filename that contains one must win by its own bytes.
const NARROW_NO_BREAK_SPACE = "\u202F";
const NO_BREAK_SPACE = "\u00A0";
const NON_BREAKING_HYPHEN = "\u2011";

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "zys10325-"));
}

describe("pasted non-ASCII path byte-exactness", () => {
	test("expandPath leaves Unicode spaces and a non-breaking hyphen untouched", () => {
		const p = `/tmp/inbox/Screenshot 2026-11-20 at 10.06.57${NARROW_NO_BREAK_SPACE}AM.png`;
		expect(expandPath(p)).toBe(p);
		expect(expandPath(`/tmp/a${NO_BREAK_SPACE}b${NON_BREAKING_HYPHEN}c.png`)).toBe(
			`/tmp/a${NO_BREAK_SPACE}b${NON_BREAKING_HYPHEN}c.png`,
		);
	});

	test("plain ASCII paths are unchanged", () => {
		const p = "/tmp/inbox/Screenshot 2026-11-20 at 10.06.57 AM.png";
		expect(expandPath(p)).toBe(p);
	});

	test("resolveReadPath returns the literal U+202F path byte-for-byte", () => {
		const dir = tmpDir();
		const name = `Screenshot 2026-11-20 at 10.06.57${NARROW_NO_BREAK_SPACE}AM.png`;
		fs.writeFileSync(path.join(dir, name), "x");

		const resolved = resolveReadPath(name, dir);
		expect(resolved).toBe(path.join(dir, name));
		expect(Buffer.from(resolved, "utf8").includes(Buffer.from([0xe2, 0x80, 0xaf]))).toBe(true);
	});

	test("a literal file wins over a folded sibling that also exists", () => {
		const dir = tmpDir();
		const literal = `a${NARROW_NO_BREAK_SPACE}b.txt`;
		fs.writeFileSync(path.join(dir, literal), "literal");
		fs.writeFileSync(path.join(dir, "a b.txt"), "folded");

		expect(resolveReadPath(literal, dir)).toBe(path.join(dir, literal));
	});

	test("an ASCII-space path still finds the U+202F file, existence-checked", () => {
		const dir = tmpDir();
		const real = `Screenshot 2026-11-20 at 10.06.57${NARROW_NO_BREAK_SPACE}AM.png`;
		fs.writeFileSync(path.join(dir, real), "x");

		const asked = "Screenshot 2026-11-20 at 10.06.57 AM.png";
		expect(resolveReadPath(asked, dir)).toBe(path.join(dir, real));
	});

	test("U+00A0 and U+2011 round-trip unchanged into a resolved path", () => {
		const dir = tmpDir();
		const name = `report${NO_BREAK_SPACE}2026${NON_BREAKING_HYPHEN}11.pdf`;
		fs.writeFileSync(path.join(dir, name), "x");
		expect(resolveReadPath(name, dir)).toBe(path.join(dir, name));
	});
});
