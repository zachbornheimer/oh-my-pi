/**
 * Pace and runway of one usage window: how fast the quota is burning against
 * the clock that resets it. Pure arithmetic over a {@link UsageLimit}; callers
 * pass the reserve (`retry.usageReservePct`) and the clock.
 */
import { isWithinUsageReserve, resolveUsedFraction, type UsageLimit } from "./usage";

const HOUR_MS = 3_600_000;
const DAY_HOURS = 24;

/** Where a window stands: inside the reserve, ahead of the paced ceiling, or within it. */
export type UsagePaceTier = "healthy-paced" | "healthy-ahead" | "reserve";

export interface UsagePace {
	tier: UsagePaceTier;
	/** Used fraction, clamped to 0..1. */
	usedFraction: number;
	/** Fraction the window may have used by now to still reach the reserve only in its final day. */
	pacedCeilingFraction: number;
	/** Fraction of the whole allowance consumed per day since the window opened. */
	burnPerDay: number;
	/** Hours until the allowance is gone at the cycle-average burn; infinite when nothing was used. */
	runwayHours: number;
	/**
	 * Paced days this window is ahead of its ceiling, rounded up: 0 within the ceiling, 1 when one more day of
	 * pacing would admit the used fraction, and so on. Infinite inside the reserve, where no day of pacing helps.
	 */
	daysAheadOfPace: number;
	resetsInHours: number;
	/** True when the allowance runs out before the window resets. */
	emptyBeforeReset: boolean;
}

/** Reach the reserve boundary during the final day, not at the start of a weekly/monthly window. */
export function computePacedCeiling(remainingHours: number, windowHours: number, reserveFraction = 0.1): number {
	const maxUsable = Math.max(0, 1 - reserveFraction);
	if (!Number.isFinite(remainingHours) || remainingHours <= DAY_HOURS || windowHours <= DAY_HOURS) return maxUsable;
	const remaining = Math.min(windowHours, Math.max(0, remainingHours));
	return maxUsable * Math.min(1, Math.max(0, (windowHours - remaining + DAY_HOURS) / windowHours));
}

/** Whole paced days until the ceiling admits `used`; infinite inside the reserve. */
function paceDaysAhead(used: number, resetsInHours: number, windowHours: number, reserveFraction: number): number {
	if (isWithinUsageReserve(1 - used, reserveFraction)) return Number.POSITIVE_INFINITY;
	const lastDay = Math.ceil(resetsInHours / DAY_HOURS);
	for (let day = 0; day < lastDay; day++) {
		if (used <= computePacedCeiling(resetsInHours - day * DAY_HOURS, windowHours, reserveFraction) + 1e-6) return day;
	}
	return lastDay;
}

/**
 * Pace of `limit` at `nowMs`
 * duration or reset time, a reset already past, or no time elapsed since the window opened.
 */
export function usagePace(limit: UsageLimit, nowMs: number, reserveFraction: number): UsagePace | undefined {
	const window = limit.window;
	const resolved = resolveUsedFraction(limit);
	if (resolved === undefined || !Number.isFinite(resolved) || !window) return undefined;
	const { durationMs, resetsAt } = window;
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return undefined;
	if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= nowMs) return undefined;
	const windowHours = durationMs / HOUR_MS;
	const resetsInHours = (resetsAt - nowMs) / HOUR_MS;
	const elapsedHours = windowHours - resetsInHours;
	if (elapsedHours <= 0) return undefined;
	const used = Math.min(1, Math.max(0, resolved));
	const burnPerHour = used / elapsedHours;
	const runwayHours = burnPerHour === 0 ? Number.POSITIVE_INFINITY : (1 - used) / burnPerHour;
	const daysAheadOfPace = paceDaysAhead(used, resetsInHours, windowHours, reserveFraction);
	const pacedCeilingFraction = computePacedCeiling(resetsInHours, windowHours, reserveFraction);
	const tier: UsagePaceTier = isWithinUsageReserve(1 - used, reserveFraction)
		? "reserve"
		: used <= pacedCeilingFraction + 1e-6
			? "healthy-paced"
			: "healthy-ahead";
	return {
		tier,
		usedFraction: used,
		pacedCeilingFraction,
		burnPerDay: burnPerHour * DAY_HOURS,
		runwayHours,
		daysAheadOfPace,
		resetsInHours,
		emptyBeforeReset: runwayHours < resetsInHours,
	};
}

/** `3d 4h`, `16h`, `40m`: the countdown shape quota-axi prints. */
export function formatPaceDuration(hours: number): string {
	if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
	const whole = Math.round(hours);
	if (whole < DAY_HOURS) return `${whole}h`;
	const days = Math.floor(whole / DAY_HOURS);
	const rest = whole % DAY_HOURS;
	return rest === 0 ? `${days}d` : `${days}d ${rest}h`;
}

/** `on pace` or `empty in 1d 4h`, the labels quota-axi uses. */
export function formatUsagePace(pace: UsagePace): string {
	return pace.emptyBeforeReset ? `empty in ${formatPaceDuration(pace.runwayHours)}` : "on pace";
}
