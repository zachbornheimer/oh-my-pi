/** One fallback candidate that has quota room, with what ranking it needs. */
export interface RankableFallback<T> {
	candidate: T;
	/** Billed per token, so spent only when every subscription candidate is out of room. */
	paidRoute: boolean;
	/** Hours to the reserve at the cycle-average burn; undefined when its usage window cannot be measured. */
	spareRunwayHours: number | undefined;
}

/**
 * Candidates in the order the fallback walk should try them: subscriptions by most spare runway first,
 * those with no measurable runway after the measured ones, paid routes last. Ties keep chain order.
 */
export function orderBySpareRunway<T>(entries: readonly RankableFallback<T>[]): T[] {
	const tier = (entry: RankableFallback<T>): number =>
		entry.paidRoute ? 2 : entry.spareRunwayHours === undefined ? 1 : 0;
	return entries
		.map((entry, chainIndex) => ({ entry, chainIndex }))
		.sort((a, b) => {
			const byTier = tier(a.entry) - tier(b.entry);
			if (byTier !== 0) return byTier;
			const left = a.entry.spareRunwayHours ?? 0;
			const right = b.entry.spareRunwayHours ?? 0;
			if (left !== right) return right > left ? 1 : -1;
			return a.chainIndex - b.chainIndex;
		})
		.map(({ entry }) => entry.candidate);
}
