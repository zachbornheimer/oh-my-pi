import { sanitizeText } from "@oh-my-pi/pi-utils";
import { markdownFenceFor } from "@oh-my-pi/pi-utils/template";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { jobDisplayLabel } from "../../async/job-label";
import { formatCoarseDuration } from "../../modes/view-model/chrome/format";
import { buildJobTree, jobTreeGuide, jobTreeIndent } from "../../modes/view-model/overlays/job-tree";
import type { AgentSession } from "../../session/agent-session";
import { shortenEmbeddedPaths } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";

/**
 * `/jobs kill <id>|all`: cancel one running background job this session owns,
 * or every running one. Routes through the same owner-scoped
 * `AgentSession.cancelAsyncJob` the jobs sheet's `x`-to-cancel and
 * `proc://<id>/kill` use, so it can only touch jobs `/jobs` lists.
 */
export function jobsKillReply(arg: string, session: AgentSession): string {
	const target = arg.trim();
	if (!target) return "Usage: /jobs kill <id>|all";
	const snapshot = session.getAsyncJobSnapshot({ recentLimit: 0 });
	if (!snapshot) return "Async background jobs are unavailable in this session.";
	if (target === "all") {
		const cancelled = snapshot.running.filter(job => session.cancelAsyncJob(job.id)).length;
		return cancelled === 0
			? "No running background jobs to cancel."
			: `Cancelled ${cancelled} background job${cancelled === 1 ? "" : "s"}.`;
	}
	const displayedJobId = truncateToWidth(sanitizeText(target).replace(/\s+/g, " ").trim(), 60);
	if (!snapshot.running.some(job => job.id === target)) {
		return `No running background job with id "${displayedJobId}".`;
	}
	return session.cancelAsyncJob(target)
		? `Cancelled background job ${displayedJobId}.`
		: `Could not cancel background job ${displayedJobId}.`;
}

/** `/jobs [full]` as plain text: one fenced block keeps the tree rails aligned. */
export function renderJobsText(session: AgentSession, full: boolean): string {
	if (full) session.requestJobCaptions();
	const tree = session.getAsyncJobTree();
	if (!tree || (tree.running.length === 0 && tree.recent.length === 0)) {
		return "No background jobs running. (Background jobs run async tools — e.g. long-running bash, debug, or task subagents that would otherwise tie up a turn. They appear here while alive and briefly after (until their result is delivered; at most ~5 minutes).)";
	}
	const now = Date.now();
	const rows: string[] = [];
	for (const row of buildJobTree([...tree.running, ...tree.recent], tree.agents, tree.rootId)) {
		const guide = jobTreeGuide(row, currentTheme().symbols);
		if (row.kind === "agent") {
			rows.push(`${guide}${row.agent.id}`);
			continue;
		}
		const { job } = row;
		// A spawned subagent's task job takes the agent's id as its id and label: name it once.
		const agent = row.agent && row.agent.id !== job.id ? ` ${row.agent.id}` : "";
		rows.push(
			`${guide}[${job.id}] ${job.type} (${job.status}) — ${formatCoarseDuration((job.endTime ?? now) - job.startTime)}${agent}`,
		);
		// What the job is for leads; full mode follows it with what the command does and the whole command.
		const lines = full ? [job.intent, job.caption, job.command ?? job.label] : [jobDisplayLabel(job)];
		const indent = jobTreeIndent(row, currentTheme().symbols);
		for (const entry of lines) {
			if (!entry) continue;
			const text = shortenEmbeddedPaths(sanitizeText(entry));
			if (text === job.id) continue;
			for (const line of text.split("\n")) rows.push(`${indent}${line}`);
		}
	}
	// The fence outgrows any run inside a command.
	const body = rows.join("\n");
	const fence = markdownFenceFor(body);
	return ["Background Jobs", `Running: ${tree.running.length}`, "", `${fence}text`, body, fence].join("\n");
}
