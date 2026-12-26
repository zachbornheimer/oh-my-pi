import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { BashResult } from "../exec/bash-executor";
import type { ParkedJobOutcome } from "../session/exit-diagnostics";
import type { ToolSession } from ".";
import { formatEmptyOutputNotice, formatExitCodeNotice, type BashToolDetails } from "./details/bash";
import { readBrokerJobMeta } from "./job-owner";
import {
	resolveInlineByteCapBudget,
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkWindows,
} from "./output-meta";
import { OutputSink, type OutputSummary, enforceInlineByteCap, saveOutputArtifact } from "./streaming-output";
import { toolResult } from "./tool-result";

async function readJobOutput(dir: string): Promise<string> {
	try {
		return await readFile(path.join(dir, "output"), "utf8");
	} catch {
		// A vanished output file still leaves the exit status worth reporting.
		return "";
	}
}

/** Run the whole job output through the same output sink an ordinary foreground call uses. */
async function summarizeJobOutput(session: ToolSession, dir: string, sanitizeOutput?: (text: string) => string): Promise<OutputSummary> {
	const settings = session.settings;
	const sink = new OutputSink({
		allocateArtifact: session.allocateOutputArtifact,
		...resolveOutputSinkWindows(settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
		chunkThrottleMs: 0,
	});
	try {
		const raw = await readJobOutput(dir);
		// Redact the complete output as one string so a secret spanning any process chunk boundary is caught.
		sink.push(sanitizeOutput ? sanitizeOutput(raw) : raw);
		return await sink.dump();
	} finally {
		await sink.dispose();
	}
}

/**
 * Settle a running foreground parked bash call into the same {@link BashResult} the ordinary executor
 * would hand to the tool's result builder: head and tail windows, per-line column cap, and the session
 * artifact all come from the session's output sink, and secrets are redacted from the whole output.
 */
export async function settleParkedBashResult(
	session: ToolSession,
	dir: string,
	exitCode: number,
	cancelled: boolean,
	timedOut: boolean,
	sanitizeOutput?: (text: string) => string,
): Promise<BashResult> {
	const summary = await summarizeJobOutput(session, dir, sanitizeOutput);
	return {
		...summary,
		exitCode,
		cancelled,
		timedOut,
	};
}

/**
 * Rebuild a settled broker-owned bash job as the result the ordinary foreground path would have
 * produced: full job output through the session's output sink (head and tail windows, per-line
 * column cap, session artifact), the same notices, and the session's secret redaction applied to
 * the whole output before any of it reaches the transcript.
 */
export async function buildParkedBashOutcome(
	session: ToolSession,
	outcome: ParkedJobOutcome,
	sanitizeOutput?: (text: string) => string,
): Promise<ParkedJobOutcome> {
	const dir = outcome.dir;
	if (!dir) return outcome;
	const settings = session.settings;
	const meta = await readBrokerJobMeta(dir);
	const summary = await summarizeJobOutput(session, dir, sanitizeOutput);
	const sanitize = sanitizeOutput ?? ((text: string) => text);
	const exitCode = outcome.exitCode ?? 143;
	const failedExit = exitCode !== 0;
	const outputLines = [summary.output || formatEmptyOutputNotice(exitCode)];
	const notices: string[] = [];
	if (meta?.notices) {
		for (const notice of meta.notices) if (notice) notices.push(sanitize(notice));
	}
	if (notices.length > 0) outputLines.push("", ...notices);
	if (failedExit) outputLines.push("", formatExitCodeNotice(exitCode));
	const cappedOutputText = await enforceInlineByteCap(outputLines.join("\n"), {
		maxBytes: resolveInlineByteCapBudget(settings),
		saveArtifact: full => saveOutputArtifact(session, sanitize(full)),
	});
	const details: BashToolDetails = { wallTimeNoticeEmitted: false };
	if (meta?.timeoutSec === undefined) details.timeoutDisabled = true;
	else details.timeoutSeconds = meta.timeoutSec;
	if (failedExit) details.exitCode = exitCode;
	const builder = toolResult(details)
		.content([{ type: "text", text: cappedOutputText }])
		.truncationFromSummary(summary, { direction: "tail" });
	if (failedExit) builder.error();
	const built = builder.done();
	const text = built.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
	return { ...outcome, text, isError: built.isError === true };
}
