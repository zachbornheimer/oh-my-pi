// Contract under test (ported from the pre-reactive ToolExecutionComponent suite):
// a live tool card paints a spinner frame tied to the paint clock's spinner
// cadence, and stops repainting once the call settles. The legacy component
// (`@oh-my-pi/pi-tui/chat/tool-execution`) is gone; these regressions now ride
// the `ToolCall`/`ToolBlock` lifecycle and `printRows`' static paint
// environment, whose clock a test sets directly (`now`, `motion`).
import { beforeAll, describe, expect, it } from "bun:test";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-tui/term/paint";
import "../../../src/ui/styles/tools";
import "../../../src/ui/tools";
import { initTheme } from "../../../src/ui/theme/service";
import { ToolCall, ToolBlock, type ToolCallOptions } from "../../../src/ui/transcript/tool-block";
import { printRows } from "../../../src/ui/print-rows";
import { stripVTControlCharacters } from "node:util";

/** The application clock every call in a test reads (ms). */
const clock = { t: 0 };

function newCall(options: Omit<ToolCallOptions, "id" | "now">): ToolCall {
	clock.t = 0;
	return new ToolCall({ id: "call-1", now: () => clock.t, ...options });
}

/** Paint `call`'s block at `now`, animating spinners when `motion` is set. */
function blockRows(call: ToolCall, now: number, motion: boolean, width = 80): string[] {
	clock.t = now;
	return printRows(() => ToolBlock({ call }), width, { now, motion }).map(row => stripVTControlCharacters(row));
}

describe("ToolCall live preview spinners", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("paints a running bash card's elapsed time from the paint clock", () => {
		const call = newCall({ name: "bash", args: { command: "sleep 600" } });
		call.setArgsComplete();
		call.setExecutionStarted();

		const first = blockRows(call, 1_000, true).join("\n");
		const second = blockRows(call, 3_000, true).join("\n");
		expect(first).toContain("sleep 600");
		expect(second).toContain("sleep 600");
		expect(first).toContain("1.0s");
		expect(second).toContain("3.0s");
	});

	it("animates a live compact card's spinner frame with the paint clock", () => {
		const call = newCall({ name: "ext_tool", label: "Catalog", args: {} });
		call.setArgsComplete();
		call.setExecutionStarted();

		const first = blockRows(call, 1_000, true, 24).join("\n");
		const second = blockRows(call, 1_000 + DEFAULT_SPINNER_INTERVAL_MS, true, 24).join("\n");
		expect(first).toContain("Catalog");
		expect(second).toContain("Catalog");
		// The spinner glyph advanced between ticks.
		expect(second).not.toBe(first);
	});

	it("keeps a still paint from animating a pending card", () => {
		const call = newCall({ name: "bash", args: { command: "sleep 600" } });
		call.setArgsComplete();

		// `motion !== true` paints still (spinnerInterval 0): the pending card
		// is final regardless of the clock, matching a static spinner interval.
		const still = blockRows(call, 0, false).join("\n");
		expect(still).toContain("sleep 600");
		expect(blockRows(call, DEFAULT_SPINNER_INTERVAL_MS * 5, false).join("\n")).toBe(still);
	});

	it("stops repainting a settled card: elapsed time freezes and the frame is final", () => {
		const call = newCall({ name: "bash", args: { command: "sleep 600" } });
		call.setArgsComplete();
		call.setExecutionStarted();
		clock.t = 3_000;
		call.updateResult({ content: [{ type: "text", text: "done" }] }, false);
		call.seal();

		const settled = blockRows(call, 30_000, true).join("\n");
		expect(settled).toContain("done");
		// The card stopped animating: repainting at a later clock is identical.
		expect(blockRows(call, 60_000, true).join("\n")).toBe(settled);
	});

	it("animates the compact fallback only while it is running", () => {
		// A tool with no renderer falls back to the compact `label` row.
		const call = newCall({ name: "ext_tool", label: "Catalog", args: {} });
		call.setArgsComplete();
		clock.t = 1_000;
		call.setExecutionStarted();

		const running = blockRows(call, 3_200, true, 24).join("\n");
		expect(running).toContain("Catalog");

		call.updateResult({ content: [{ type: "text", text: "done" }] }, false);
		const settledRow = blockRows(call, 60_000, true, 24).join("\n");
		expect(settledRow).toContain("Catalog");
		expect(settledRow).toContain("done");
		expect(settledRow).not.toContain("running");
		// Settled: the frame is final at any later clock.
		expect(blockRows(call, 90_000, true, 24).join("\n")).toBe(settledRow);
	});

	it("renders a pending wait block as its label and a settled one with its result", () => {
		const call = newCall({ name: "wait", label: "Wait", args: {} });
		call.setArgsComplete();

		const pending = blockRows(call, 0, false).join("\n");
		expect(pending).toContain("Wait");

		call.updateResult({ content: [{ type: "text", text: "line1\nline2\nline3\nline4" }] }, false);
		const settled = blockRows(call, 0, false, 200).join("\n");
		expect(settled).toContain("Wait");
		expect(settled).toContain("line4");
	});
});
