/**
 * `find`: one search tool over four engines. This file is the tool contract:
 * it selects the mode, hands the call to the engine that owns it, and appends
 * a note for each argument that mode did not use.
 */
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import findDescription from "../../prompts/tools/find.md" with { type: "text" };
import type { ToolSession } from "..";
import { resolveToolTier } from "../approval";
import type { FindSessionsDetails, FindToolDetails } from "../details/find";
import type { GlobToolDetails } from "../details/glob";
import type { GrepToolDetails } from "../details/grep";
import { GlobTool } from "../glob";
import { GrepTool, type GrepToolOptions } from "../grep";
import { searchPathTier } from "../path-utils";
import { searchApprovalCacheTargets } from "../search-approval-targets";
import { cfgFindEnabled } from "../settings";
import { toolResult } from "../tool-result";
import { assertExactCasePath } from "./exact-case";
import {
	contentParams,
	type FindToolInput,
	findSchema,
	inferFindMode,
	nameParams,
	resolveFindCall,
	scopeWithGlob,
} from "./modes";
import { searchSemantic } from "./semantic";
import { formatSessionSearch, searchPastSessions } from "./sessions";
import { explainIgnored } from "./usage";

export { findSchema, type FindToolInput };
export type FindAnyDetails =
	| FindToolDetails
	| (GrepToolDetails & { mode: "content" })
	| (GlobToolDetails & { mode: "names" })
	| FindSessionsDetails;

/** Whether `find.enabled` leaves the tool on. Gates tool creation and the `find` hints in sibling tool prompts. */
export function isFindEnabled(session: ToolSession): boolean {
	return cfgFindEnabled.get(session.settings) !== "off";
}

/**
 * Whether sibling tool descriptions (`grep`, `glob`, `bash`) point at `find`:
 * the prompt-frozen {@link ToolSession.findHintVisible} in a managed session,
 * else the live roster, else the setting.
 */
export function findHintVisible(session: ToolSession): boolean {
	return session.findHintVisible ?? session.isToolActive?.("find") ?? isFindEnabled(session);
}

/** Search files by description, content regex or name, or find a past session and its resume command. */
export class FindTool implements AgentTool<typeof findSchema, FindAnyDetails> {
	readonly name = "find";
	readonly approval = (args: unknown) => {
		const params = (args ?? {}) as FindToolInput;
		if (inferFindMode(params) === "sessions") return "read";
		return searchPathTier({ path: scopeWithGlob(params.path, params.glob) });
	};
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const params = (args ?? {}) as FindToolInput;
		const mode = inferFindMode(params);
		if (mode === "sessions") return undefined;
		if (mode === "content") return this.#grepTool.approvalCacheTargets(contentParams(params));
		if (mode === "names") return this.#globTool.approvalCacheTargets(nameParams(params));
		return searchApprovalCacheTargets(params.path ? [params.path] : [], this.session.cwd, entry => entry);
	};
	readonly loadMode = "essential";
	readonly label = "Find";
	readonly summary =
		"Search files by description (judged), content regex, or name/glob; or find a past session and its resume command";
	readonly description = findDescription;
	readonly parameters = findSchema;
	readonly strict = true;

	readonly #grepTool: GrepTool;
	readonly #globTool: GlobTool;

	constructor(
		private readonly session: ToolSession,
		options?: { content?: GrepToolOptions },
	) {
		this.#grepTool = new GrepTool(session, options?.content);
		this.#globTool = new GlobTool(session, { rootPathAlias: true });
	}

	async execute(
		toolCallId: string,
		params: FindToolInput & { query: string; pattern?: never },
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<FindToolDetails>,
	): Promise<AgentToolResult<FindToolDetails>>;
	async execute(
		toolCallId: string,
		params: FindToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<FindAnyDetails>,
	): Promise<AgentToolResult<FindAnyDetails>>;
	async execute(
		toolCallId: string,
		params: FindToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<FindToolDetails> | AgentToolUpdateCallback<FindAnyDetails>,
	): Promise<AgentToolResult<FindAnyDetails>> {
		const { mode, ignoredKeys } = resolveFindCall(params);
		await assertExactCasePath(params.path, this.session.cwd);
		let result: AgentToolResult<FindAnyDetails>;
		if (mode === "sessions") result = await this.#searchSessions(params, signal);
		else if (mode === "content") {
			const run = await this.#grepTool.execute(toolCallId, contentParams(params), signal);
			result = { ...run, details: run.details && { ...run.details, mode } };
		} else if (mode === "names") {
			const run = await this.#globTool.execute(toolCallId, nameParams(params), signal);
			result = { ...run, details: run.details && { ...run.details, mode } };
		} else {
			result = await searchSemantic(params, {
				session: this.session,
				tier: resolveToolTier(this, params),
				toolCallId,
				signal,
				onUpdate,
			});
		}
		const notes = explainIgnored(mode, ignoredKeys);
		return notes.length
			? { ...result, content: [...result.content, { type: "text", text: notes.join("\n") }] }
			: result;
	}

	async #searchSessions(params: FindToolInput, signal?: AbortSignal): Promise<AgentToolResult<FindSessionsDetails>> {
		const query = (params.query ?? "").trim();
		const result = await searchPastSessions({
			path: params.path ?? "",
			query,
			extraTerms: params.grep_keywords,
			excludeId: this.session.getSessionId?.() ?? undefined,
			signal,
		});
		return toolResult<FindSessionsDetails>({ mode: "sessions", query, ...result })
			.text(formatSessionSearch(query, result))
			.done();
	}
}
