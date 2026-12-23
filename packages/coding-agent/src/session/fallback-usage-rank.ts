/** One fallback candidate that has quota room, with what the pass ordering needs. */
export interface PaceRankableFallback<T> {
	candidate: T;
	/** Billed per token, so spent only when every subscription candidate is out of room. */
	paidRoute: boolean;
	/**
	 * Paced days the candidate's window is ahead of its ceiling: 0 within pace, 1 when one more day of
	 * pacing admits it. Undefined when its usage window cannot be measured, which counts as within pace.
	 */
	daysAheadOfPace: number | undefined;
}

/**
 * Candidates in the order the fallback walk should try them. Written chain order is the only order:
 * pass 0 takes subscriptions within their paced ceiling, each later pass raises the ceiling one day and
 * re-walks the chain from the top, and paid routes come after every subscription pass.
 */
export function orderByPacePass<T>(entries: readonly PaceRankableFallback<T>[]): T[] {
	const pass = (entry: PaceRankableFallback<T>): number =>
		entry.paidRoute ? Number.POSITIVE_INFINITY : (entry.daysAheadOfPace ?? 0);
	return entries
		.map((entry, chainIndex) => ({ entry, chainIndex }))
		.sort((a, b) => {
			const left = pass(a.entry);
			const right = pass(b.entry);
			if (left !== right) return left < right ? -1 : 1;
			return a.chainIndex - b.chainIndex;
		})
		.map(({ entry }) => entry.candidate);
}
