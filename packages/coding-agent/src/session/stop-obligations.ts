/**
 * Stop obligations: required work a `session_stop` hook blocked on, tracked until the SAME hook
 * clears it or the user cancels it. A cleared or waived obligation is kept as a settlement (`/obligations`
 * shows it as settled); nothing is owed for one, and the model never sees any of it.
 *
 * A hook-reported block names an obligation (`id`) and the state of the work (`progress`). The
 * host, not the model, counts consecutive stops that leave `progress` unchanged: the second runs
 * the hook's structured `action` (a registered tool plus arguments), the third with nothing left
 * to try pauses the obligation. A paused or pending obligation is never success; it survives
 * reload because the whole state is a custom session entry.
 *
 * This module is pure: it decides and returns the next state. The session owns effects.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { StopObligationAction, StopObligationClaim } from "../extensibility/shared-events";

/** `customType` of the session entry holding the latest {@link StopObligationState}. */
export const STOP_OBLIGATIONS_CUSTOM_TYPE = "stop-obligations";

/** Consecutive stops with unchanged progress before an obligation with nothing left to try pauses. */
export const STOP_OBLIGATION_PAUSE_AFTER_STOPS = 3;
/** Consecutive stops with unchanged progress after which the hook's action runs. */
export const STOP_OBLIGATION_ACTION_AFTER_STOPS = 2;

/** The id a block without an explicit `obligation` is tracked under. */
export const LEGACY_BLOCK_OBLIGATION_ID = "block";

export interface StopObligationRecord {
	/** Extension path of the hook that raised it; only this hook can clear it. */
	issuer: string;
	id: string;
	/** Hook-reported state of the work at the latest stop. */
	progress: string;
	/** Consecutive stops at this `progress`. */
	stops: number;
	/** The hook's action already ran (or was refused) for this `progress`. */
	actionAttempted: boolean;
	status: "pending" | "paused";
	/** Why the obligation is paused, or the hook's latest reason while pending. */
	detail: string;
}

export interface StopObligationCancellation {
	issuer: string;
	id: string;
	progress: string;
}

/** How an obligation stopped being owed. */
export type StopObligationOutcome = "satisfied" | "waived";

/**
 * One obligation that is no longer owed. Kept so `/obligations` can tell settled work apart from open work,
 * and replaced in place when the same obligation settles again.
 */
export interface StopObligationSettlement {
	issuer: string;
	id: string;
	/** The hook cleared it (`satisfied`), or the user waived it (`waived`). */
	outcome: StopObligationOutcome;
	/** How many times this obligation has settled in this session. */
	settlements: number;
	/** Consecutive stops it was held for when it last settled. */
	stops: number;
	/** The hook's latest reason while it was owed. */
	detail: string;
}

export interface StopObligationState {
	records: StopObligationRecord[];
	/** User cancellations not yet reported to their issuer. */
	cancelled: StopObligationCancellation[];
	/**
	 * Obligations already settled this session, oldest first. Display only: nothing is owed for one, and the
	 * cap drops the oldest so the persisted entry cannot grow without bound.
	 */
	settled: StopObligationSettlement[];
}

export const EMPTY_STOP_OBLIGATION_STATE: StopObligationState = { records: [], cancelled: [], settled: [] };

/** Settlements kept for `/obligations`; older ones drop once this many are held. */
export const MAX_STOP_OBLIGATION_SETTLEMENTS = 20;

/** What the session does next about a block. */
export type StopObligationPlan =
	| { kind: "continue" }
	| { kind: "action"; action: StopObligationAction }
	| { kind: "pause"; detail: string };

export function stopObligationKey(issuer: string, id: string): string {
	return `${issuer}\u0000${id}`;
}

function digest(text: string): string {
	return Bun.hash(text).toString(36);
}

function upsert(state: StopObligationState, record: StopObligationRecord): StopObligationState {
	const key = stopObligationKey(record.issuer, record.id);
	const others = state.records.filter(existing => stopObligationKey(existing.issuer, existing.id) !== key);
	return { ...state, records: [...others, record] };
}

/** Decide what a hook's block means for its obligation. */
export function recordStopBlock(
	state: StopObligationState,
	issuer: string,
	claim: StopObligationClaim,
	reason: string,
): { state: StopObligationState; plan: StopObligationPlan } {
	const progress = claim.progress ?? digest(reason);
	const previous = state.records.find(record => record.issuer === issuer && record.id === claim.id);
	const base: StopObligationRecord = {
		issuer,
		id: claim.id,
		progress,
		stops: 1,
		actionAttempted: false,
		status: "pending",
		detail: reason,
	};

	if (claim.unavailable === true) {
		const record: StopObligationRecord = {
			...base,
			stops: (previous?.stops ?? 0) + 1,
			status: "paused",
			detail: reason,
		};
		return { state: upsert(state, record), plan: { kind: "pause", detail: reason } };
	}

	// New obligation or changed progress: counting restarts.
	if (!previous || previous.progress !== progress) {
		return { state: upsert(state, base), plan: { kind: "continue" } };
	}
	// Revived by a new user turn after a pause: the writer gets a fresh run at it, but the hook's action
	// still runs once per progress value.
	if (previous.status === "paused") {
		return {
			state: upsert(state, { ...base, actionAttempted: previous.actionAttempted }),
			plan: { kind: "continue" },
		};
	}

	const stops = previous.stops + 1;
	const next: StopObligationRecord = { ...previous, stops, detail: reason };
	const action = claim.action;
	if (action && !previous.actionAttempted && stops >= STOP_OBLIGATION_ACTION_AFTER_STOPS) {
		// An action is only valid for the exact work state it was computed for.
		if (action.basis !== progress) {
			const detail = `stale action for ${claim.id}: basis ${action.basis ?? "(none)"} is not current progress ${progress}`;
			return {
				state: upsert(state, { ...next, actionAttempted: true, status: "paused", detail }),
				plan: { kind: "pause", detail },
			};
		}
		return { state: upsert(state, { ...next, actionAttempted: true }), plan: { kind: "action", action } };
	}
	if (stops >= STOP_OBLIGATION_PAUSE_AFTER_STOPS) {
		const detail = `${stops} consecutive stops without progress on ${claim.id}: ${reason}`;
		return {
			state: upsert(state, { ...next, status: "paused", detail }),
			plan: { kind: "pause", detail },
		};
	}
	return { state: upsert(state, next), plan: { kind: "continue" } };
}

/**
 * A block answered to a manual recheck, which no model turn follows: the obligation is noted as it stands. Only a
 * stop counts against it, revives it from a pause, or runs its action.
 */
export function observeStopBlock(
	state: StopObligationState,
	issuer: string,
	claim: StopObligationClaim,
	reason: string,
): { state: StopObligationState; plan: StopObligationPlan } {
	const progress = claim.progress ?? digest(reason);
	const previous = state.records.find(record => record.issuer === issuer && record.id === claim.id);
	const unchanged = previous?.progress === progress ? previous : undefined;
	const record: StopObligationRecord = {
		issuer,
		id: claim.id,
		progress,
		stops: unchanged?.stops ?? 0,
		actionAttempted: unchanged?.actionAttempted ?? false,
		// Work first seen here, or that the hook cannot judge, waits for the next turn: nothing follows a recheck.
		status: claim.unavailable === true ? "paused" : (unchanged?.status ?? "paused"),
		detail: reason,
	};
	return {
		state: upsert(state, record),
		plan: record.status === "paused" ? { kind: "pause", detail: reason } : { kind: "continue" },
	};
}
/** Issuer of obligations the host itself holds open (a failed native task), not any hook: only the host clears them. */
export const HOST_STOP_OBLIGATION_ISSUER = "(host)";

/** Required work the host knows is unfinished at a stop, independent of any hook. */
export interface HostStopHold {
	id: string;
	/** State of the work now; the same value on consecutive stops means no progress. */
	progress: string;
	detail: string;
	/** The host is re-checking the work right now: its record is kept, but this stop does not count against it. */
	inFlight?: true;
}

/**
 * Reconcile the host's open holds with the host-issued obligations: holds the host no longer reports are
 * satisfied and drop; each reported hold is counted like a hook's block, so repeated stops with no progress pause.
 * `record` decides what a reported hold does to its obligation: a manual recheck passes {@link observeStopBlock}.
 */
export function reconcileHostHolds(
	state: StopObligationState,
	holds: readonly HostStopHold[],
	record: typeof recordStopBlock = recordStopBlock,
): { state: StopObligationState; pause?: string } {
	const open = new Set(holds.map(hold => hold.id));
	const dropped = state.records.filter(
		record => record.issuer === HOST_STOP_OBLIGATION_ISSUER && !open.has(record.id),
	);
	let next: StopObligationState = {
		...settleObligations(state, dropped, "satisfied"),
		records: state.records.filter(record => record.issuer !== HOST_STOP_OBLIGATION_ISSUER || open.has(record.id)),
	};
	let pause: string | undefined;
	for (const hold of holds) {
		if (hold.inFlight) {
			// A recheck in flight keeps the record and its count, but this stop must not repeat the stale failure text.
			next = {
				...next,
				records: next.records.map(record =>
					record.issuer === HOST_STOP_OBLIGATION_ISSUER && record.id === hold.id
						? { ...record, detail: hold.detail }
						: record,
				),
			};
			continue;
		}
		const recorded = record(next, HOST_STOP_OBLIGATION_ISSUER, hold, hold.detail);
		next = recorded.state;
		if (recorded.plan.kind === "pause") pause ??= recorded.plan.detail;
	}
	return { state: next, pause };
}

/** The issuer's hook ran cleanly and did not block: every obligation it held is satisfied. */
export function clearIssuerObligations(state: StopObligationState, issuer: string): StopObligationState {
	const cleared = state.records.filter(record => record.issuer === issuer);
	if (cleared.length === 0) return state;
	const records = state.records.filter(record => record.issuer !== issuer);
	return settleObligations({ ...state, records }, cleared, "satisfied");
}

/**
 * Record obligations that stopped being owed, for `/obligations` alone: the display's answer to what has
 * been satisfied. Nothing here is owed, and the newest settlement per obligation supersedes its older one.
 */
function settleObligations(
	state: StopObligationState,
	settled: readonly StopObligationRecord[],
	outcome: StopObligationOutcome,
): StopObligationState {
	if (settled.length === 0) return state;
	let entries = state.settled;
	for (const record of settled) {
		const previous = entries.find(entry => entry.issuer === record.issuer && entry.id === record.id);
		const entry: StopObligationSettlement = {
			issuer: record.issuer,
			id: record.id,
			outcome,
			settlements: (previous?.settlements ?? 0) + 1,
			stops: record.stops,
			detail: record.detail,
		};
		entries = [...entries.filter(existing => existing !== previous), entry];
	}
	return { ...state, settled: entries.slice(-MAX_STOP_OBLIGATION_SETTLEMENTS) };
}

/** Id of the obligation recorded when a hook fails before it has raised any: its outage is itself required work. */
export const HOOK_OUTAGE_OBLIGATION_ID = "hook-unavailable";

/**
 * The issuer's hook errored or timed out: its obligations pause, never clear. A hook that holds none yet
 * gets an outage obligation, so a first-run failure cannot read as a clean pass; only that hook's later
 * clean run clears it.
 */
export function pauseIssuerObligations(
	state: StopObligationState,
	issuer: string,
	detail: string,
): { state: StopObligationState; paused: StopObligationRecord[] } {
	const paused: StopObligationRecord[] = [];
	let records = state.records.map(record => {
		if (record.issuer !== issuer) return record;
		const next: StopObligationRecord = { ...record, status: "paused", detail };
		paused.push(next);
		return next;
	});
	if (paused.length === 0) {
		const outage: StopObligationRecord = {
			issuer,
			id: HOOK_OUTAGE_OBLIGATION_ID,
			progress: HOOK_OUTAGE_OBLIGATION_ID,
			stops: 1,
			actionAttempted: true,
			status: "paused",
			detail,
		};
		records = [...records, outage];
		paused.push(outage);
	}
	return { state: { ...state, records }, paused };
}

/** The user cancelled obligations: drop them and remember the exact progress for the issuer. */
export function cancelStopObligations(
	state: StopObligationState,
	selector: { id?: string; issuer?: string },
): { state: StopObligationState; removed: StopObligationRecord[] } {
	const matches = (record: StopObligationRecord): boolean =>
		(selector.id === undefined || record.id === selector.id) &&
		(selector.issuer === undefined || record.issuer === selector.issuer);
	const removed = state.records.filter(matches);
	if (removed.length === 0) return { state, removed };
	const cancelled: StopObligationState = {
		...state,
		records: state.records.filter(record => !matches(record)),
		cancelled: [
			...state.cancelled,
			...removed.map(record => ({ issuer: record.issuer, id: record.id, progress: record.progress })),
		],
	};
	return { state: settleObligations(cancelled, removed, "waived"), removed };
}

/** Issuer of the record standing in for persisted state that could not be read. No hook runs as it, so only a user cancel clears it. */
export const CORRUPT_STOP_OBLIGATION_ISSUER = "(corrupt-stop-obligation-state)";

/**
 * Parse a persisted entry's data. Unreadable state must not read as "nothing owed": whatever could not be
 * parsed is replaced by a paused sentinel obligation the user has to look at.
 */
export function parseStopObligationState(data: unknown): StopObligationState {
	const corrupt: StopObligationRecord = {
		issuer: CORRUPT_STOP_OBLIGATION_ISSUER,
		id: "corrupt",
		progress: "corrupt",
		stops: 0,
		actionAttempted: true,
		status: "paused",
		detail:
			"the saved stop-obligation state is unreadable; required work may be owed. Review it, then /obligations cancel corrupt",
	};
	if (!isRecord(data) || !Array.isArray(data.records) || !Array.isArray(data.cancelled)) {
		return { records: [corrupt], cancelled: [], settled: [] };
	}
	const records = data.records.filter(isObligationRecord);
	const cancelled = data.cancelled.filter(isCancellation);
	// Settlements are display-only: an unreadable one is dropped, never reported as corruption.
	const settled = Array.isArray(data.settled) ? data.settled.filter(isSettlement) : [];
	const intact = records.length === data.records.length && cancelled.length === data.cancelled.length;
	return { records: intact ? records : [...records, corrupt], cancelled, settled };
}

function isObligationRecord(value: unknown): value is StopObligationRecord {
	if (!isRecord(value)) return false;
	const record = value;
	return (
		typeof record.issuer === "string" &&
		typeof record.id === "string" &&
		typeof record.progress === "string" &&
		typeof record.stops === "number" &&
		typeof record.actionAttempted === "boolean" &&
		(record.status === "pending" || record.status === "paused") &&
		typeof record.detail === "string"
	);
}

function isCancellation(value: unknown): value is StopObligationCancellation {
	if (!isRecord(value)) return false;
	const entry = value;
	return typeof entry.issuer === "string" && typeof entry.id === "string" && typeof entry.progress === "string";
}

function isSettlement(value: unknown): value is StopObligationSettlement {
	if (!isRecord(value)) return false;
	const entry = value;
	return (
		typeof entry.issuer === "string" &&
		typeof entry.id === "string" &&
		(entry.outcome === "satisfied" || entry.outcome === "waived") &&
		typeof entry.settlements === "number" &&
		typeof entry.stops === "number" &&
		typeof entry.detail === "string"
	);
}

/** One line per obligation for notices, `/obligations`, print and RPC output. */
export function formatStopObligations(records: readonly StopObligationRecord[]): string {
	return records.map(record => `[${record.status}] ${record.id} (${record.issuer}): ${record.detail}`).join("\n");
}

/** Ticks the listing draws, the same boxes the todo HUD uses: owed, satisfied, waived by the user. */
const OUTSTANDING_GLYPH = "☐";
const SATISFIED_GLYPH = "☑";
const WAIVED_GLYPH = "☒";

function stopCount(stops: number): string {
	return `${stops} stop${stops === 1 ? "" : "s"}`;
}

/** Characters of a reason the listing keeps; the notice and the transcript still carry the whole text. */
const DETAIL_SUMMARY_CHARS = 180;

/**
 * One bounded line from an obligation's reason: the listing is a scan surface, and a hook's refusal can be a
 * whole prompt, so its text is collapsed to a single line and capped.
 */
function summarizeDetail(detail: string): string {
	const collapsed = detail.replace(/\s+/g, " ").trim();
	return collapsed.length > DETAIL_SUMMARY_CHARS ? `${collapsed.slice(0, DETAIL_SUMMARY_CHARS - 1)}…` : collapsed;
}

/**
 * `/obligations`: the todo-style listing — a count line, then one ticked line per obligation with a still-owed
 * one's reason indented under it, so what the session still owes reads apart from what already settled.
 */
export function formatStopObligationListing(state: StopObligationState): string {
	const satisfied = state.settled.filter(settlement => settlement.outcome === "satisfied");
	const waived = state.settled.filter(settlement => settlement.outcome === "waived");
	const lines = [`${state.records.length} outstanding · ${satisfied.length} satisfied · ${waived.length} waived`];
	for (const record of state.records) {
		lines.push(
			`${OUTSTANDING_GLYPH} ${record.id} (${record.issuer}) · ${record.status} · ${stopCount(record.stops)}`,
		);
		const reason = summarizeDetail(record.detail);
		if (reason !== "") lines.push(`    ${reason}`);
	}
	for (const settlement of satisfied) {
		const repeats = settlement.settlements > 1 ? ` (${settlement.settlements}×)` : "";
		lines.push(
			`${SATISFIED_GLYPH} ${settlement.id} (${settlement.issuer}) · satisfied after ${stopCount(settlement.stops)}${repeats}`,
		);
	}
	for (const settlement of waived) {
		lines.push(`${WAIVED_GLYPH} ${settlement.id} (${settlement.issuer}) · waived by you`);
	}
	return lines.join("\n");
}
