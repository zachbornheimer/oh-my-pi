import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

/** A tool named `edit`; `editor` and `edits` do not count. */
const EDIT_TOOL_NAME = /\bedit\b/;

/**
 * The `write` card of a session that asks for `edit` with `edit.mode: none`, after the session
 * activated `extensionTools` beside the built-ins, as the SDK does for extension tools.
 */
async function writeCardWithoutEdit(extensionTools: readonly string[] = []): Promise<string> {
	const active = new Set<string>();
	const session: ToolSession = {
		cwd: "/tmp/write-card-without-edit",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "edit.mode": "none" }),
		isToolActive: name => active.has(name),
		setActiveToolNames: names => {
			active.clear();
			for (const name of names) active.add(name);
		},
	};
	const tools = await createTools(session, ["read", "edit", "write"]);
	expect(tools.map(tool => tool.name)).not.toContain("edit");
	for (const name of extensionTools) active.add(name);
	const write = tools.find(tool => tool.name === "write");
	if (!write) throw new Error("createTools built no write tool");
	return write.description;
}

describe("write card without the built-in edit tool", () => {
	it("names no edit tool when nothing replaces it", async () => {
		const card = await writeCardWithoutEdit();
		expect(card).not.toMatch(EDIT_TOOL_NAME);
		expect(card).not.toContain("`editor`");
		expect(card).toContain("`write` for required new files or whole-file replacement");
	});

	it("sends existing-file changes to the `editor` extension tool that replaces it", async () => {
		const card = await writeCardWithoutEdit(["editor"]);
		expect(card).not.toMatch(EDIT_TOOL_NAME);
		expect(card).toContain("SHOULD change existing files with `editor`");
	});

	it("names no edit tool for a session that does not track active tools", () => {
		const tool = new WriteTool({
			cwd: "/tmp/write-card-without-edit",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "edit.mode": "none" }),
		});
		expect(tool.description).not.toMatch(EDIT_TOOL_NAME);
	});
});
