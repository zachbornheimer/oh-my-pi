import { describe, expect, it } from "bun:test";
import { findToolRenderer } from "../src/tools/find";
import { nameSearchRenderer } from "../src/tools/glob";
import { contentSearchRenderer } from "../src/tools/grep";

describe("findToolRenderer mode dispatch", () => {
	it("shows session resume commands without interpreting them as file hits", () => {
		const args = { path: "session://?since=yesterday", query: "memory deepseek" };
		const output = "omp --resume 01a28f90-0490-7786-8ea1-3bb9891a47e2";
		const result = {
			content: [{ type: "text", text: output }],
			details: {
				mode: "sessions" as const,
				query: args.query,
				window: { sinceMs: 0, untilMs: 1, label: "yesterday" },
				hits: [],
			},
		};
		const view = findToolRenderer.describeResult(result, { expanded: true, isPartial: false }, args);
		expect(JSON.stringify(view.body)).toContain(output);
		const component = findToolRenderer.renderResult(
			result,
			{ expanded: true, isPartial: false },
			undefined as never,
			args,
		);
		expect(component.render(120).join("\n")).toContain(output);
	});
	it("renders a pattern call with the content renderer", () => {
		expect(findToolRenderer.describeCall({ pattern: "x" } as never)).toEqual(
			contentSearchRenderer.describeCall({ pattern: "x" } as never),
		);
	});

	it("renders a glob call with the names renderer", () => {
		expect(findToolRenderer.describeCall({ glob: "*.ts" } as never)).toEqual(
			nameSearchRenderer.describeCall({ glob: "*.ts" } as never),
		);
	});

	it("renders a query call with neither the content nor the names renderer", () => {
		const view = findToolRenderer.describeCall({ query: "where" } as never);
		expect(view).not.toEqual(contentSearchRenderer.describeCall({ query: "where" } as never));
		expect(view).not.toEqual(nameSearchRenderer.describeCall({ query: "where" } as never));
	});
});
