/**
 * `/schema`: one prompt of a live session whose result is a schema-valid value. It follows the
 * `--output-schema` contract: the run returns through `yield`, is reminded when it skips the call, and
 * is validated strictly. The `yield` tool exists only for the duration of the turn.
 */
import schemaTurnPrompt from "../prompts/system/schema-turn.md" with { type: "text" };
import { finalizeSubprocessOutput } from "../task/executor";
import type { YieldItem } from "../task/task-details";
import {
	endedByDeliberateStop,
	MAX_YIELD_TOOL_ERRORS,
	remindUntilYield,
	supersedesYield,
	toolResultText,
} from "../task/yield-driver";
import { endsRunOnYield, yieldItem } from "../task/yield-sections";
import { resetYieldTurnState } from "../tools/yield";
import type { AgentSession } from "./agent-session";
import { USER_INTERRUPT_LABEL } from "./messages";

export type SchemaTurnResult = { ok: true; data: unknown } | { ok: false; error: string };

export async function runSchemaTurn(session: AgentSession, schema: unknown, text: string): Promise<SchemaTurnResult> {
	const uninstall = await session.installSchemaYield(schema);
	// Any abort ends the command: a reminder after one would restart a cancelled turn, or land in another session.
	const scope = session.openCommandAbortScope();
	// A follow-up is the user's next request, not part of this one.
	const releaseFollowUps = session.holdFollowUps();
	const items: YieldItem[] = [];
	let done = false;
	let consecutiveErrors = 0;
	let rejected: string | undefined;
	const unsubscribe = session.subscribe(event => {
		// A background result that lands after the yield makes its payload stale: it is owed again.
		if (event.type === "message_start" && done && supersedesYield(event.message)) {
			items.length = 0;
			done = false;
			resetYieldTurnState(session.getToolByName("yield"));
			return;
		}
		if (event.type !== "tool_execution_end" || event.toolName !== "yield") return;
		if (event.isError) {
			if (session.isAborting || rejected !== undefined || ++consecutiveErrors < MAX_YIELD_TOOL_ERRORS) return;
			rejected = `the model submitted ${consecutiveErrors} invalid results in a row: ${toolResultText(event.result)}`;
			session.abort({ reason: USER_INTERRUPT_LABEL }).catch(() => {});
			return;
		}
		consecutiveErrors = 0;
		const item = yieldItem(event.result?.details);
		// The first terminal result answers this prompt; input queued behind it is a different request.
		if (!item || done) return;
		items.push(item);
		done ||= endsRunOnYield(item, session.forcedFinalYield);
	});
	try {
		await session.sendCustomMessage(
			{ customType: "schema-turn", content: schemaTurnPrompt, display: false, attribution: "agent" },
			{ deliverAs: "nextTurn" },
		);
		if (!scope.signal.aborted) await session.prompt(text, { runCommands: false });
		await session.waitForRunEnd();
		await remindUntilYield({
			session,
			structured: true,
			yielded: () => done,
			stopped: () => scope.signal.aborted || endedByDeliberateStop(session),
			send: async (reminder, options) => {
				await session.prompt(reminder, { ...options, runCommands: false });
				session.forcedFinalYield = false;
				await session.waitForRunEnd();
			},
		});
		if (rejected !== undefined) return { ok: false, error: rejected };
		if (!done) {
			const reason =
				scope.signal.aborted || endedByDeliberateStop(session)
					? "interrupted before a result"
					: (session.getLastAssistantMessage()?.errorMessage ?? "the run ended without a result");
			return { ok: false, error: reason };
		}
		const finalized = finalizeSubprocessOutput({
			rawOutput: "",
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: false,
			yieldItems: items,
			outputSchema: schema,
			outputSchemaMode: "strict",
		});
		if (finalized.abortedViaYield || finalized.exitCode !== 0) return { ok: false, error: finalized.stderr };
		return { ok: true, data: finalized.structuredOutput?.data };
	} finally {
		unsubscribe();
		scope.close();
		try {
			await uninstall();
		} finally {
			// Released only now, so the follow-up runs without this turn's `yield`.
			releaseFollowUps();
		}
	}
}
