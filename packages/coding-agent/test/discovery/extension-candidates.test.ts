import { describe, expect, it } from "bun:test";
import { extensionCandidates } from "@oh-my-pi/pi-coding-agent/discovery/builtin";

describe("extensionCandidates", () => {
	it("suggests the close installed extension for a misspelled name instead of another one", () => {
		expect(extensionCandidates("/extensions/plgins.ts", ["plugins", "unrelated-extension"])).toEqual(["plugins"]);
		expect(extensionCandidates("/extensions/my-extnesion.ts", ["my-extension", "rules"])).toEqual(["my-extension"]);
		expect(extensionCandidates("/extensions/nothing-like-this", ["alpha", "beta"])).toEqual([]);
	});

	it("ranks closer matches first and caps the candidate list", () => {
		expect(extensionCandidates("/extensions/notes-helpr", ["notes-helper", "notes-helpr-extra"])).toEqual([
			"notes-helpr-extra",
			"notes-helper",
		]);
		expect(
			extensionCandidates("/extensions/ext", ["ext-b", "ext-a", "ext-c", "ext-e", "ext-d", "ext-f"]),
		).toHaveLength(5);
	});
});
