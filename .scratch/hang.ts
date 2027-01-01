import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const LOG = process.env.HANG_LOG ?? join(import.meta.dir, "hang.log");
const log = (line: string) => appendFileSync(LOG, `${new Date().toISOString()} ${process.pid} ${line}\n`);

/** A tool that ignores its abort signal, like the stuck session search did. */
export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "hang",
		label: "Hang",
		description: "Waits for a long time. Call it when asked to hang.",
		parameters: pi.zod.object({}),
		async execute(_id, _params, signal) {
			log("hang started");
			signal?.addEventListener("abort", () => log("hang got abort signal (ignored)"));
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 600_000);
			await promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	});
	pi.on("agent_end", () => log("agent_end"));
}
