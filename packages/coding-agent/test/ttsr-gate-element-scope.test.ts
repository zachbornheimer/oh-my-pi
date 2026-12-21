import { describe, expect, it } from "bun:test";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";

/**
 * A `scope: text` condition must not fire on text that lives inside a gate-owned reply
 * element (`<evidence-check>`, `<happiness-check>`): the reader never sees that text, so
 * nothing in it is prose addressed to anyone. The same condition on the same words in
 * visible prose must still fire.
 *
 * Regression case for ZYS-14095: the `no-atask-filing-chatter` rule aborted a reply whose
 * `<claim>` named an atask objective.
 */
const CONDITION = "\\b(file|filing)\\b[^.\\n]{0,40}\\batask\\b|\\batask`?\\s+objectives?\\b";
const RULE_NAME = "no-atask-filing-chatter";

function rule(): Rule {
	return {
		name: RULE_NAME,
		path: `${RULE_NAME}.md`,
		content: "Test reminder",
		condition: [CONDITION],
		scope: ["text"],
		_source: {
			provider: "test",
			providerName: "test",
			path: `${RULE_NAME}.md`,
			level: "project",
		},
	};
}

const TEXT_CONTEXT: TtsrMatchContext = { source: "text" };

/** Rules a whole prose snapshot triggers, through the manager's real text-scope path. */
function matches(snapshot: string): string[] {
	const manager = new TtsrManager({ enabled: true });
	manager.addRule(rule());
	return manager.checkSnapshot(snapshot, TEXT_CONTEXT).map(matched => matched.name);
}

/** Rules a streamed prose reply triggers, split into the deltas a provider would send. */
function matchesDeltas(deltas: string[]): string[] {
	const manager = new TtsrManager({ enabled: true });
	manager.addRule(rule());
	const matched: string[] = [];
	deltas.forEach((delta, index) => {
		const rules = manager.checkDelta(delta, TEXT_CONTEXT, { final: index === deltas.length - 1 });
		for (const hit of rules) if (!matched.includes(hit.name)) matched.push(hit.name);
	});
	return matched;
}

const ELEMENT_REPLY =
	"Slices are in the final commit. <evidence-check><claim>atask objective at-fyztpf</claim></evidence-check>";

describe("text-scope matching and gate-owned reply elements", () => {
	it("ignores an atask mention inside a closed evidence-check element", () => {
		expect(matches(ELEMENT_REPLY)).toEqual([]);
	});

	it("ignores an atask mention in a still-streaming element", () => {
		expect(matches("Done. <evidence-check>\n<claim>atask objective at-fyztpf</claim>")).toEqual([]);
	});

	it("ignores an atask mention inside a happiness-check element", () => {
		expect(
			matches('Checked. <happiness-check checksum="abc"><claim>atask objective at-fyztpf</claim></happiness-check>'),
		).toEqual([]);
	});

	it("ignores an atask mention inside an element split across streaming deltas", () => {
		expect(
			matchesDeltas([
				"Slices are in the final commit. <evidence-ch",
				"eck><claim>atask obj",
				"ective at-fyztpf</claim></evidence-check>",
			]),
		).toEqual([]);
	});

	it("still catches a question about filing an atask objective in prose", () => {
		expect(matches("Should I file an atask objective for this?")).toEqual([RULE_NAME]);
	});

	it("still catches a sentence about filing an atask objective in prose", () => {
		expect(matches("I am filing an atask objective now.")).toEqual([RULE_NAME]);
	});

	it("still catches an atask mention after a closed element, in the same reply", () => {
		expect(matches(`${ELEMENT_REPLY}\nShould I file an atask objective for this?`)).toEqual([RULE_NAME]);
	});
});
