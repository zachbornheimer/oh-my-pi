import { describe, expect, it } from "bun:test";
import { saveIssueWrittenStatePrefix } from "../../src/mcp/save-issue-prefix";

const issue = (status: string) =>
	JSON.stringify({
		description: "daily drift ".repeat(400),
		id: "SAH-14846",
		status,
		title: "OpenTofu drift",
	});

describe("save_issue written state prefix", () => {
	it("puts id and the written status ahead of a description longer than 2000 characters", () => {
		const shown = saveIssueWrittenStatePrefix("save_issue", issue("Canceled"));
		const head = shown.slice(0, 2000);
		expect(head).toContain('"id":"SAH-14846"');
		expect(head).toContain('"status":"Canceled"');
		expect(head.indexOf('"status"')).toBeLessThan(head.indexOf('"description"'));
		expect(shown).toContain("daily drift");
		expect(JSON.parse(shown)).toEqual(JSON.parse(issue("Canceled")));
	});

	it("leaves a get_issue result in the server's field order", () => {
		const body = issue("Triage");
		expect(saveIssueWrittenStatePrefix("get_issue", body)).toBe(body);
		expect(body.slice(0, 2000)).not.toContain('"status":"Triage"');
	});
});
