import { describe, expect, it } from "bun:test";
import type { Rule } from "../capability/rule";
import { TtsrManager } from "./ttsr";

function rule(name: string, overrides: Partial<Rule> = {}): Rule {
	return {
		name,
		path: `${name}.md`,
		content: "Avoid forbidden output",
		condition: ["FORBIDDEN"],
		_source: { provider: "test", providerName: "test", path: `${name}.md`, level: "project" },
		...overrides,
	};
}
const text = { source: "text" } as const;

describe("TTSR observable matching contract", () => {
	it("matches across chunks but isolates named tool streams and thinking", () => {
		const manager = new TtsrManager();
		const guard = rule("isolation");
		manager.addRule(guard);
		expect(manager.checkDelta("FOR", { source: "tool", toolName: "write", streamKey: "a" })).toEqual([]);
		expect(manager.checkDelta("BIDDEN", { source: "tool", toolName: "write", streamKey: "b" })).toEqual([]);
		expect(manager.checkDelta("FORBIDDEN", { source: "thinking" })).toEqual([]);
		expect(manager.checkDelta("BIDDEN", { source: "tool", toolName: "write", streamKey: "a" })).toEqual([guard]);
	});

	it("defers non-interrupting matches until finalization and does not consume them by matching", () => {
		const manager = new TtsrManager({ interruptMode: "never" });
		const guard = rule("deferred");
		manager.addRule(guard);
		expect(manager.checkDelta("FORBIDDEN", text)).toEqual([]);
		expect(manager.checkDelta("", text, { final: true })).toEqual([guard]);
		expect(manager.checkDelta("", text, { final: true })).toEqual([guard]);
		manager.markInjected([guard]);
		expect(manager.checkDelta("", text, { final: true })).toEqual([]);
	});

	it("includes deferred violations when another rule interrupts the same output", () => {
		const manager = new TtsrManager();
		const immediate = rule("immediate");
		const deferred = rule("deferred", { interruptMode: "never" });
		manager.addRule(immediate);
		manager.addRule(deferred);
		expect(manager.checkDelta("FORBIDDEN", text)).toEqual([immediate, deferred]);
	});

	it("replaces snapshots instead of appending discarded partial arguments", () => {
		const manager = new TtsrManager();
		const guard = rule("snapshot");
		manager.addRule(guard);
		const context = { source: "tool", toolName: "write", streamKey: "call" } as const;
		expect(manager.checkSnapshot("FOR", context)).toEqual([]);
		expect(manager.checkSnapshot("BIDDEN", context)).toEqual([]);
		expect(manager.checkSnapshot("FORBIDDEN", context)).toEqual([guard]);
	});

	it("retains only complete safe paragraphs preceding the violating paragraph", () => {
		const manager = new TtsrManager();
		const guard = rule("paragraphs");
		manager.addRule(guard);
		const matches = manager.checkDelta("Safe paragraph.\n\nUnsafe FORBIDDEN continuation", text);
		expect(matches).toEqual([guard]);
		expect(manager.acceptedParagraphs(text, matches)).toBe("Safe paragraph.\n\n");
		expect(manager.acceptedParagraphs({ source: "thinking" }, matches)).toBe("");
	});

	it("binds repeat cooldown to the delivery turn and never moves it backwards", () => {
		const manager = new TtsrManager();
		const guard = { ...rule("cooldown"), repeatMode: "always" as const };
		manager.addRule(guard);
		manager.markInjectedByNames([guard.name], 2);
		manager.markInjectedByNames([guard.name], 0);
		for (let turn = 0; turn < 3; turn++) {
			expect(manager.checkSnapshot("FORBIDDEN", text)).toEqual([]);
			manager.incrementMessageCount();
		}
		expect(manager.checkSnapshot("FORBIDDEN", text)).toEqual([guard]);
	});

	it("resets transient buffers without forgetting once-only injections, but a new session forgets both", () => {
		const manager = new TtsrManager();
		const guard = rule("session");
		manager.addRule(guard);
		manager.checkDelta("FOR", text);
		manager.resetBuffer();
		expect(manager.checkDelta("BIDDEN", text)).toEqual([]);
		manager.markInjected([guard]);
		manager.incrementMessageCount();
		manager.resetBuffer();
		expect(manager.checkSnapshot("FORBIDDEN", text)).toEqual([]);
		manager.resetSession();
		expect(manager.checkSnapshot("FORBIDDEN", text)).toEqual([guard]);
		expect(manager.getMessageCount()).toBe(0);
	});
});
