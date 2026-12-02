import { describe, expect, it } from "bun:test";
import type { ToolViewState } from "../../../src/ui/tools/contract";
import { findPresenter } from "../../../src/ui/tools/find";
import { globPresenter } from "../../../src/ui/tools/glob";
import { grepPresenter } from "../../../src/ui/tools/grep";

const state: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

describe("findPresenter mode dispatch", () => {
	it("presents a pattern call with the content presenter", () => {
		const args = { pattern: "x" };
		expect(findPresenter.call?.(args, state)).toEqual(grepPresenter.call?.(args as never, state));
	});
	it("presents a glob call with the names presenter", () => {
		const args = { glob: "*.ts" };
		expect(findPresenter.call?.(args, state)).toEqual(
			globPresenter.call?.({ ...args, pattern: "*.ts" } as never, state),
		);
	});
	it("presents a query call with neither the content nor the names presenter", () => {
		const view = findPresenter.call?.({ query: "where" }, state);
		expect(view).not.toEqual(grepPresenter.call?.({ query: "where" } as never, state));
		expect(view).not.toEqual(globPresenter.call?.({ query: "where" } as never, state));
	});
});
