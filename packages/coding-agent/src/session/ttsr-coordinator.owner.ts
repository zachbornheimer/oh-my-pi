/**
 * Presentation and context helpers for the TTSR session coordinator. Matching and delivery stay in the
 * coordinator; path display, rule labels, excerpts and tool-call identity live here as pure functions.
 */
import * as os from "node:os";
import * as path from "node:path";
import { relativePathWithinRoot } from "@oh-my-pi/pi-utils";
import type { Rule } from "../capability/rule";
import type { TtsrManager, TtsrMatchContext } from "../export/ttsr";

export function formatAbortReason(rules: readonly Rule[]): string {
	const label = rules.length === 1 ? "rule" : "rules";
	return `TTSR matched ${label}: ${rules.map(rule => rule.name).join(", ")}`;
}

function displayPathWithinRoot(root: string, candidate: string): string | null {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : null;
}

export function displayRulePath(cwd: string, rulePath: string): string {
	const cwdRelative = relativePathWithinRoot(cwd, rulePath) ?? displayPathWithinRoot(cwd, rulePath);
	if (cwdRelative) return cwdRelative;
	const homeRelative = relativePathWithinRoot(os.homedir(), rulePath);
	if (homeRelative) return `~/${homeRelative}`;
	return rulePath;
}

export function matchedExcerpts(
	manager: TtsrManager | undefined,
	rules: Rule[],
	context: TtsrMatchContext,
): Record<string, string> {
	const matched: Record<string, string> = {};
	for (const rule of rules) {
		const excerpt = manager?.matchExcerpt(rule.name, context);
		if (excerpt) matched[rule.name] = excerpt;
	}
	return matched;
}

export function extractToolCallId(matchContext: TtsrMatchContext): string | undefined {
	if (matchContext.source !== "tool") return undefined;
	const key = matchContext.streamKey;
	if (typeof key !== "string" || !key.startsWith("toolcall:")) return undefined;
	const id = key.slice("toolcall:".length);
	return id.length > 0 ? id : undefined;
}

export function displayPathWithinRootOrNull(root: string, candidate: string): string | null {
	return displayPathWithinRoot(root, candidate);
}
