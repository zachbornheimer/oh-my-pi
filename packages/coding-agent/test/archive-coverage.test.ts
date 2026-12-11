import { expect, it } from "bun:test";
import { coverageNotice } from "../src/archive/coverage-notice";

const covered = "/Users/other/.omp/agent/sessions/-work/2026-12-04T10-00-00-000Z_01a24325-5942-7634-b939-df5e79bd0234.jsonl";
const uncovered =
	"/Users/other/.omp/agent/sessions/-work/2026-12-04T09-00-00-000Z_01a24325-5942-7634-b939-df5e79bd0999.jsonl";

it("returns covered hits when incomplete coverage leaves one file uncovered", () => {
	const notice = coverageNotice([uncovered]);
	expect(notice).toContain(uncovered);
	expect(notice).toContain(`bun tools/archive_index/archive-index.ts backfill ${uncovered}`);
	expect(notice).not.toContain("archive:index");
	expect(notice).not.toContain(covered);
});

it("names no notice when the window is fully covered", () => {
	expect(coverageNotice([])).toBe("");
});
