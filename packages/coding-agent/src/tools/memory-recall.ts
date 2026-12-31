import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import {
	hasRetainRecallBackend,
	logFailure,
	openArchiveMemory,
	requireHindsight,
	requireMnemopi,
} from "./memory-tool-support";

const memoryRecallSchema = type({
	query: type("string").describe("natural language search query"),
});

export type MemoryRecallParams = typeof memoryRecallSchema.infer;

export class MemoryRecallTool implements AgentTool<typeof memoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	get description(): string {
		const backend = cfgMemoryBackend.get(this.session.settings);
		return prompt.render(recallDescription, { reflect: backend !== "archive", memoryEdit: backend === "mnemopi" });
	}
	readonly parameters = memoryRecallSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		return hasRetainRecallBackend(session) ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const found = await this.#recall(params.query, signal);
			if (!found)
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			const text = `Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`;
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	#recall(query: string, signal?: AbortSignal): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) === "archive") {
			return logFailure("recall", { backend: "archive" }, async () => {
				const { backend, context } = await openArchiveMemory(this.session);
				const result = await backend.search?.(context, query, { signal });
				if (!result?.count) {
					// A message with no items means the search did not run, which is not "nothing matched".
					if (result?.message) throw new Error(result.message);
					return undefined;
				}
				const formatted = result.items
					.map(item => `- ${item.content}\n  (${[item.timestamp, item.source].filter(Boolean).join(", ")})`)
					.join("\n");
				return { count: result.count, formatted };
			});
		}
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("recall", { bankId: state.bankId }, async () => {
			const response = await state.client.recall(state.bankId, query, {
				budget: state.config.recallBudget,
				maxTokens: state.config.recallMaxTokens,
				types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			const results = response.results ?? [];
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: formatMemories(results) };
		});
	}
}
