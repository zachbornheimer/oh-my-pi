import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

const EDIT_GUIDANCE = "SHOULD `edit` existing files; `write` for required new files or whole-file replacement";

/** The `write` card of a session with the built-in edit tool, after it activated `extensionTools` beside it. */
async function writeCardWithEdit(extensionTools: readonly string[] = []): Promise<string> {
	const active = new Set<string>();
	const session: ToolSession = {
		cwd: "/tmp/write-card-with-edit",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		isToolActive: name => active.has(name),
		setActiveToolNames: names => {
			active.clear();
			for (const name of names) active.add(name);
		},
	};
	const tools = await createTools(session, ["read", "edit", "write"]);
	expect(tools.map(tool => tool.name)).toContain("edit");
	for (const name of extensionTools) active.add(name);
	const write = tools.find(tool => tool.name === "write");
	if (!write) throw new Error("createTools built no write tool");
	return write.description;
}

describe("write card with the built-in edit tool", () => {
	it("sends existing-file changes to `edit`", async () => {
		expect(await writeCardWithEdit()).toContain(EDIT_GUIDANCE);
	});

	it("keeps naming `edit` when an `editor` extension tool is active beside it", async () => {
		const card = await writeCardWithEdit(["editor"]);
		expect(card).toContain(EDIT_GUIDANCE);
		expect(card).not.toContain("`editor`");
	});

	it("sends existing-file changes to `edit` for a session that does not track active tools", () => {
		const tool = new WriteTool({
			cwd: "/tmp/write-card-with-edit",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		});
		expect(tool.description).toContain(EDIT_GUIDANCE);
	});
});
