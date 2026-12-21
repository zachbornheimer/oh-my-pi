/**
 * `find`'s judged mode: resolves the scope and the judge, runs {@link runCascade}
 * under the call's wall-clock budget, and writes the model-facing report.
 */
import * as path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ToolTier } from "@oh-my-pi/pi-agent-core";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import { formatBytes, formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import { sessionResolveContext } from "../../internal-urls/context";
import { InternalUrlFilesystem } from "../../internal-urls/url-filesystem";
import {
	type JudgeDeps,
	journalJudgmentUsage,
	nativeJudgeRejection,
	resolveJudge,
	sharedJudgmentCache,
} from "../../judgment";
import { SPOTLIGHT_ENTRY } from "../../spotlight/types";
import type { ToolSession } from "..";
import type { FindToolDetails } from "../details/find";
import { formatPathRelativeToCwd, normalizePathLikeInput, resolveSearchResultPath } from "../path-utils";
import { cfgFindHitThreshold, cfgFindTimeoutMs, cfgFindVerifyModel } from "../settings";
import { ToolError } from "../tool-errors";
import { toolResult } from "../tool-result";
import { type CascadeResult, runCascade } from "./cascade";
import type { FindToolInput } from "./modes";
import { rankedHeat } from "./passages";
import { resolveSearchRoot, type SearchRoot } from "./tree";

/** Line ranges shown per hit in the model-facing text, strongest first. */
const RANGES_SHOWN = 3;

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface SemanticSearchCall {
	session: ToolSession;
	/** Approval tier of the call, handed to the URL filesystem that lists and reads the scope. */
	tier: ToolTier;
	toolCallId: string;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<FindToolDetails>;
}

/**
 * The judges a search asks.
 * @throws {ToolError} the session has no model registry, or its native judge route refuses the account.
 */
function resolveJudges(session: ToolSession) {
	const registry = session.modelRegistry;
	if (!registry) throw new ToolError("find has no model registry to resolve a judge from");
	const sessionModel = session.getActiveModel?.();
	/** Why the native judge route refuses this session, re-read after a search in which every request failed. */
	const rejection = () => nativeJudgeRejection(session.settings, registry, sessionModel);
	const rejected = rejection();
	if (rejected) throw new ToolError(`find is disabled for this session: judge ${rejected}. Use grep.`);
	const deps: JudgeDeps = {
		settings: session.settings,
		registry,
		sessionModel,
		sessionId: session.getSessionId?.() ?? undefined,
		purpose: "find",
		onUsage: journalJudgmentUsage(session.sessionManager),
		telemetry: session.getTelemetry?.(),
		cache: sharedJudgmentCache(),
		costGate: session.costGate,
	};
	const verifyModel = cfgFindVerifyModel.get(session.settings)?.trim();
	return {
		judge: resolveJudge(deps),
		verifyJudge: verifyModel ? resolveJudge({ ...deps, leadModel: verifyModel }) : undefined,
		rejection,
	};
}

/** The cascade ended without a result: say why, and answer with literal keyword lines when the call gave keywords. */
async function literalKeywordReport(
	cause: string,
	grepKeywords: readonly string[],
	root: SearchRoot,
	filesystem: InternalUrlFilesystem,
	cwd: string,
): Promise<AgentToolResult<FindToolDetails>> {
	const keywords = grepKeywords.filter(keyword => keyword.length > 0);
	if (!keywords.length)
		return toolResult<FindToolDetails>()
			.text(`${cause}; no grep_keywords supplied. Use find with pattern/glob for a literal search.`)
			.done();
	const literal = await grep({
		pattern: keywords.map(escapeRegex).join("|"),
		path: root.path,
		ignoreCase: true,
		hidden: false,
		gitignore: true,
		mode: GrepOutputMode.Content,
		maxCount: 200,
		maxColumns: 160,
		timeoutMs: 30_000,
		filesystem: filesystem.shellFilesystem(),
	});
	const rows = literal.matches.map(
		match =>
			`${formatPathRelativeToCwd(resolveSearchResultPath(root.path, match.path), cwd)}:${match.lineNumber}  ${match.line}`,
	);
	return toolResult<FindToolDetails>()
		.text(
			[
				`${cause}; showing literal matches for: ${keywords.join(", ")} (not semantically judged).`,
				...(rows.length ? rows : ["No literal keyword hits."]),
				...(literal.limitReached ? ["Literal keyword hits truncated at 200 matches."] : []),
			].join("\n"),
		)
		.done();
}

/** The report's lines: one coverage verdict, then hits, literal matches and the accounting row. */
function reportLines(
	details: FindToolDetails,
	run: { timeoutMs: number; phase: string; disabled: string | undefined },
): string[] {
	const { query, hits, coverage, stats, threshold, timeout, lexicalFallback = [] } = details;
	const where = details.scopePath === undefined ? "" : ` in ${details.scopePath}`;
	const out: string[] = [];
	if (run.disabled) {
		out.push(
			`find is disabled for this session: judge ${run.disabled}. Nothing was judged for "${query}"${where}; use grep.`,
		);
	} else if (coverage === "unavailable") {
		out.push(
			`find unavailable for "${query}"${where}: all ${stats.requests} judge requests failed, nothing was judged. This is not evidence of absence; use grep.`,
		);
	} else if (timeout?.passages === 0) {
		out.push(
			`find timed out after ${formatDuration(run.timeoutMs)} at "${run.phase}", before any passage was verified. This is not evidence of absence; narrow \`path\`, or use grep.`,
		);
	} else if (stats.listed === 0) {
		out.push(
			`no eligible files${where || " in the workspace"}: find skips gitignored, hidden, binary and credential files and build/vendor dirs (dist, build, out, target, node_modules, …). grep with \`gitignore: false\` searches them.`,
		);
	} else if (hits.length === 0) {
		out.push(`no hits for "${query}"${where} (τ ${threshold.toFixed(2)})`);
		if (stats.filesVerified < stats.listed) {
			out.push(
				`not exhaustive: passages were verified in ${stats.filesVerified} of ${stats.listed} eligible files; the others may still match. Narrow \`path\` or use grep.`,
			);
		}
	} else {
		out.push(`${hits.length} hit(s) for "${query}"${where} (τ ${threshold.toFixed(2)}), strongest first`);
	}
	if (timeout && timeout.passages > 0) {
		out.push(
			`partial: timed out after ${formatDuration(run.timeoutMs)} with ${timeout.verified} of ${timeout.passages} passages verified; unverified files may still match. Narrow \`path\` for a complete search.`,
		);
	}
	if (coverage === "partial" && stats.failed > 0) {
		out.push(`partial: ${stats.failed} of ${stats.requests} judge requests failed; unjudged files may still match`);
	}
	if (hits.length > 0) out.push("");
	for (const hit of hits) {
		const seen = hit.truncated ? `${hit.linesSeen} lines judged, partial` : `${hit.linesSeen} lines judged`;
		out.push(`${hit.rel}  ${hit.contentScore.toFixed(2)}  ${seen}`);
		for (const range of rankedHeat(hit.ranges, RANGES_SHOWN)) {
			const span = range.start === range.end ? String(range.start) : `${range.start}-${range.end}`;
			out.push(`  ${hit.rel}:${span}  ${range.p.toFixed(2)}  ${range.snippet}`);
		}
	}
	if (lexicalFallback.length > 0) {
		out.push("", "unranked literal keyword matches (not semantically judged):");
		for (const match of lexicalFallback) out.push(`  ${match.rel}:${match.line}  ${match.snippet}`);
	}
	const unanswered = stats.unanswered > 0 ? ` · ${stats.unanswered} unanswered` : "";
	out.push(
		"",
		`listed ${stats.listed} · scored ${stats.judged} filenames · read ${stats.filesRead} files (${formatBytes(stats.fileBytes)}) · verified ${stats.windowsJudged} passages · ${stats.requests} requests${unanswered} · ${formatNumber(stats.inputTokens)} tokens · $${stats.cost.toFixed(4)} · ${formatDuration(details.elapsedMs)} wall / ${formatDuration(stats.apiMs)} api`,
	);
	if (stats.failures.length > 0) out.push("failures:", ...stats.failures.map(failure => `  ${failure}`));
	return out;
}

/** Search by description under `find.timeoutMs`; the caller has already established that `query` is non-blank. */
export async function searchSemantic(
	params: FindToolInput,
	call: SemanticSearchCall,
): Promise<AgentToolResult<FindToolDetails>> {
	const { session, signal } = call;
	const cwd = session.cwd;
	const query = (params.query ?? "").trim();
	// Host paths stay native; internal URLs (`local://`, `omp://`, …) are
	// listed, scanned, and read in place through the URL filesystem.
	const filesystem = new InternalUrlFilesystem({
		context: sessionResolveContext(session, { signal, containSkillPaths: true }),
		tier: call.tier,
	});
	const root = await resolveSearchRoot(
		filesystem,
		params.path === undefined ? "" : normalizePathLikeInput(params.path),
		cwd,
	);
	const scopePath =
		root.path === path.resolve(cwd)
			? undefined
			: formatPathRelativeToCwd(root.path, cwd, { trailingSlash: root.type === "directory" });
	const judges = resolveJudges(session);
	const experiment = session.spotlight;
	const started = performance.now();
	const timeoutMs = cfgFindTimeoutMs.get(session.settings);
	const deadline = AbortSignal.timeout(timeoutMs);
	// The phase the deadline interrupts, named when nothing was verified before it.
	let phase = "lexical scan";
	let result: CascadeResult | undefined;
	try {
		result = await runCascade({
			root,
			filesystem,
			query,
			extraKeywords: params.grep_keywords ?? [],
			judge: judges.judge,
			verifyJudge: judges.verifyJudge,
			spotlight: experiment ? { client: experiment.client, thinking: experiment.thinking } : undefined,
			includeHidden: false,
			signal,
			deadline,
			threshold: cfgFindHitThreshold.get(session.settings),
			onProgress: message => {
				// Keep the phase the deadline interrupted; the cascade still reads files after it.
				if (!deadline.aborted) phase = message;
				call.onUpdate?.({ content: [{ type: "text", text: message }] });
			},
		});
	} catch (error) {
		// The cascade rejects when the budget fires during the lexical scan or the caller aborts; both get the literal report.
		if (!deadline.aborted && !signal?.aborted) throw error;
	}
	if (!result) {
		const cause = signal?.aborted
			? "find aborted"
			: `find timed out after ${formatDuration(timeoutMs)} at "${phase}"`;
		return literalKeywordReport(cause, params.grep_keywords ?? [], root, filesystem, cwd);
	}
	const elapsedMs = performance.now() - started;
	const { stats, ranking } = result;
	experiment?.log(SPOTLIGHT_ENTRY.find, {
		toolCallId: call.toolCallId,
		ranker: ranking.ranker,
		candidates: ranking.candidates,
		read: ranking.read,
		hits: result.hits.length,
		spotlightMs: ranking.spotlight?.ms,
		spotlightTokens: ranking.spotlight?.inputTokens,
		spotlightCostUsd: ranking.spotlight?.costUsd,
		spotlightError: ranking.spotlight?.error,
		judgeRequests: stats.requests,
		judgeRequestsSaved: ranking.judgeRequestsSaved,
		judgeCostUsd: stats.cost - (ranking.spotlight?.costUsd ?? 0),
		elapsedMs: Math.round(elapsedMs),
	});
	// Cascade paths are root-relative; the model and renderer want paths
	// `read` resolves (cwd-relative files, URLs under URL scopes, including
	// with `:start-end` selectors) without knowing the scope.
	const readable = (rel: string): string => formatPathRelativeToCwd(resolveSearchResultPath(root.path, rel), cwd);
	const details: FindToolDetails = {
		query,
		keywords: result.keywords,
		threshold: result.threshold,
		hits: result.hits.map(hit => ({ ...hit, rel: readable(hit.rel) })),
		lexicalFallback: result.lexicalFallback.map(match => ({ ...match, rel: readable(match.rel) })),
		coverage: result.coverage,
		stats,
		timeout: result.timeout,
		elapsedMs,
		cwd,
		scopePath,
	};
	const disabled = details.coverage === "unavailable" ? judges.rejection() : undefined;
	const builder = toolResult(details).text(reportLines(details, { timeoutMs, phase, disabled }).join("\n"));
	if (details.coverage === "unavailable") builder.error();
	else if (details.hits.length === 0) builder.useless();
	return builder.done();
}
