import { describe, expect, it } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import { type ArchiveRetainSession, ArchiveRetainer } from "../../src/memory-backend/archive/retain";
import type { AgentSessionEvent } from "../../src/session/agent-session";
import type { SessionEntry } from "../../src/session/session-entries";

const message = (role: "user" | "assistant", text: string) =>
	({
		type: "message",
		id: role,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role, content: [{ type: "text", text }], timestamp: 0 },
	}) as unknown as SessionEntry;

describe("ArchiveRetainer at process exit", () => {
	it("holds the exit until the turn that just ended is stored with its vectors", async () => {
		const stored: unknown[] = [];
		const client: ArchiveClient = {
			url: "fake",
			query: async <T>(text: string, values?: readonly unknown[]) => {
				if (!text.startsWith("insert")) return [] as T[];
				stored.push(values?.at(-1));
				return [{ id: values?.[0] }] as T[];
			},
			end: async () => {},
		};
		let emit: ((event: AgentSessionEvent) => void) | undefined;
		const session: ArchiveRetainSession = {
			subscribe: listener => {
				emit = listener;
				return () => {};
			},
			sessionManager: {
				getEntries: () => [message("user", "deploy window is Tuesday"), message("assistant", "ok")],
				getSessionFile: () => "/s/exit.jsonl",
			},
		};
		const route = Promise.withResolvers<void>();
		const retainer = new ArchiveRetainer({
			client,
			session,
			repository: "r",
			scope: "personal",
			enabled: () => true,
			everyNTurns: () => 1,
			// A route that has not answered by the time the session is torn down.
			embed: async () => {
				await route.promise;
				return [0.5];
			},
		});
		retainer.attach();

		emit?.({ type: "agent_end" } as unknown as AgentSessionEvent);
		// What `omp -p` runs on its way out, right after disposing the session.
		let exited = false;
		const exit = postmortem.cleanup().then(() => {
			exited = true;
		});
		await new Promise(resolve => setImmediate(resolve));
		expect(exited).toBe(false);
		route.resolve();
		await exit;

		expect(stored).toEqual(["[0.5]", "[0.5]"]);
		retainer.detach();
	});
});
