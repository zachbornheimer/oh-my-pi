import { describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const REPLACEMENT = "File writes: use the `write` tool.";

const rule = (frontmatter: string[]) => ["---", ...frontmatter, "---", "Rule body.", ""].join("\n");

/** Real SDK session over rule files on disk; bash calls go through the same TTSR gate as a model's. */
async function startSession(kit: LeanSessionKit) {
	const rules = {
		"no-heredoc-writes": rule([
			"description: Never write files with a heredoc",
			`replacement: "${REPLACEMENT}"`,
			"condition: 'cat\\s*>>?\\s*\\S+\\s*<<'",
			'scope: ["tool:bash"]',
		]),
		"no-raw-worktrees": rule(["description: Use wt, not raw worktree commands", "condition: 'git\\s+worktree'"]),
		"warn-only": rule([
			"description: A warning that lets the call run",
			"condition: 'ls'",
			"interruptMode: never",
			'scope: ["tool:bash"]',
		]),
		"write-only": rule(["description: A rule for another tool", "condition: 'x'", 'scope: ["tool:write"]']),
	};
	for (const [name, body] of Object.entries(rules)) await Bun.write(kit.dir.join("rules", `${name}.md`), body);
	const settings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
	const session = await kit.start({ settings, toolNames: ["bash", "write"] });
	const bash = session.getToolByName("bash");
	if (!bash) throw new Error("bash tool is not active");
	const run = (command: string) =>
		bash.execute(`call-${command.length}`, { command }, undefined, undefined, {
			settings,
			autoApprove: true,
		} as unknown as AgentToolContext);
	return { bash, run };
}

describe("rule replacements at call time", () => {
	it("lists blocking bash rules in the bash description and repeats the replacement on rejection", async () => {
		await using kit = new LeanSessionKit("pi-rule-replacement-");
		const { bash, run } = await startSession(kit);

		expect(bash.description).toContain(`no-heredoc-writes: ${REPLACEMENT}`);
		// A rule without `replacement` is still listed, under its description.
		expect(bash.description).toContain("no-raw-worktrees: Use wt, not raw worktree commands");
		expect(bash.description).not.toContain("warn-only");
		expect(bash.description).not.toContain("write-only");

		const rejection = await run("cat > notes.txt <<EOF\nhi\nEOF").then(
			() => "",
			error => String(error),
		);
		expect(rejection).toContain(`Use instead: ${REPLACEMENT}`);
		expect(await Bun.file(kit.dir.join("notes.txt")).exists()).toBe(false);
	});

	it("lets a heredoc that writes no file run without the replacement text", async () => {
		await using kit = new LeanSessionKit("pi-rule-replacement-");
		const { run } = await startSession(kit);

		const result = await run('cat <<EOF | jq .\n{"a": 1}\nEOF');
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(text).toContain('"a": 1');
		expect(text).not.toContain(REPLACEMENT);
	});
});
