import type { MemoryRetainDetails } from "./details/memory";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { formatCount, prompt, withLoopPhase } from "@oh-my-pi/pi-utils";
import retainDescription from "../prompts/tools/retain.md" with { type: "text" };
import type { ToolSession } from ".";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { cfgMemoryBackend } from "../memory-backend/settings";
import {
	hasRetainRecallBackend,
	openArchiveMemory,
	partialRetainError,
	rememberToolFact,
	requireHindsight,
	requireMnemopi,
} from "./memory-tool-support";

const retainItem = {
	content: type("string").describe("information to remember"),
	"context?": type("string").describe("source context"),
};

const memoryRetainSchemaBase = type({
	items: type(retainItem).array().atLeastLength(1).describe("memories to retain"),
});

/** Offered only where every project recalls a global item; see {@link isGlobalMemoryScopeAvailable}. */
const memoryRetainSchemaWithScope = type({
	items: type({
		...retainItem,
		"scope?": type("'project' | 'global'").describe(
			"storage scope; defaults to project, global is for durable cross-project knowledge",
		),
	})
		.array()
		.atLeastLength(1)
		.describe("memories to retain"),
});

type MemoryRetainSchema = typeof memoryRetainSchemaBase | typeof memoryRetainSchemaWithScope;

export type MemoryRetainParams = typeof memoryRetainSchemaWithScope.infer;
export class MemoryRetainTool implements AgentTool<MemoryRetainSchema, MemoryRetainDetails> {
	readonly name = "retain";
	/** A global item reaches every project's recall, so it needs the same approval as a file write. */
	readonly approval = (args: unknown) =>
		(args as Partial<MemoryRetainParams>).items?.some(item => item.scope === "global") ? "write" : "read";
	readonly label = "Retain";
	get description(): string {
		return prompt.render(retainDescription, { globalScope: isGlobalMemoryScopeAvailable(this.session) });
	}
	get parameters(): MemoryRetainSchema {
		return isGlobalMemoryScopeAvailable(this.session) ? memoryRetainSchemaWithScope : memoryRetainSchemaBase;
	}
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Store important facts in long-term memory";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRetainTool | null {
		return hasRetainRecallBackend(session) ? new MemoryRetainTool(session) : null;
	}

	async execute(toolCallId: string, params: MemoryRetainParams): Promise<AgentToolResult<MemoryRetainDetails>> {
		const { items } = params;
		const count = items.length;
		const anyGlobal = items.some(item => item.scope === "global");
		if (cfgMemoryBackend.get(this.session.settings) === "archive") {
			const { backend, context } = await openArchiveMemory(this.session);
			const storedIds: string[] = [];
			for (const [index, item] of items.entries()) {
				try {
					const saved = await backend.save?.(context, {
						content: item.content,
						context: item.context,
						// The archive stores any other value verbatim; omitted means this directory's scope.
						scope: item.scope === "global" ? "global" : undefined,
						source: "coding-agent-retain",
					});
					if (!saved?.stored) throw new Error("the item was empty after sanitization");
					storedIds.push(...(saved.ids ?? []));
				} catch (error) {
					throw partialRetainError("Archive", index, count, storedIds, error);
				}
			}
			return { content: [{ type: "text", text: `${formatCount("memory", count)} stored.` }], details: { count } };
		}
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return withLoopPhase("mnemopi.retain", () => {
				// Resolve the global bank first, so an unsupported scoping mode rejects the batch before any item is stored.
				const globalTarget = anyGlobal ? state.getGlobalRetainTarget() : undefined;
				// A failed write stored nothing. Stop there and say why, and what the batch kept, so the caller retries
				// only what failed instead of trusting a success count.
				const storedIds: string[] = [];
				for (const [index, item] of items.entries()) {
					try {
						const target = item.scope === "global" ? globalTarget : undefined;
						const fact = { tool: "retain", importance: 0.75, context: item.context } as const;
						storedIds.push(rememberToolFact(state, item.content, fact, target));
					} catch (error) {
						throw partialRetainError("Mnemopi", index, count, storedIds, error);
					}
				}
				return { content: [{ type: "text", text: `${formatCount("memory", count)} stored.` }], details: { count } };
			});
		}

		const state = requireHindsight(this.session);
		// Check before queueing anything, so a disabled or unsupported global scope rejects the whole batch.
		if (anyGlobal) state.assertGlobalRetainAvailable();
		// Acknowledge only once the whole call is on disk; delivery happens on a later flush.
		await state.enqueueRetain(toolCallId, items);
		return { content: [{ type: "text", text: `${formatCount("memory", count)} queued.` }], details: { count } };
	}
}
