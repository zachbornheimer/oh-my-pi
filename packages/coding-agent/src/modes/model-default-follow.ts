/**
 * Decides whether a changed `modelRoles.default` applies to a live session.
 *
 * A session follows the default role until the user picks a model. The live
 * model alone cannot tell those apart once retry fallback has moved it, so the
 * caller also passes the selector the active fallback replaced.
 */

export type DefaultModelFollowAction = "ignore" | "track" | "switch";

export interface DefaultModelFollowInput {
	/** Model identity resolved from the default role before this change. */
	previousDefault: string | undefined;
	/** Identity of the session's active model. */
	current: string | undefined;
	/** Model identity resolved from the new default role. */
	nextDefault: string | undefined;
	/** Selector the active retry fallback replaced, when one is armed. */
	fallbackFrom?: string | undefined;
}

/**
 * `switch` only when the session still follows the default role and the new
 * default resolves to a different model. A session follows it while its active
 * model is the previous default, or while an armed retry fallback replaced that
 * default: a fallback swap is not a user pick, so a new default still takes
 * over and clears the chain. A first observation has no previous default, so it
 * tracks without switching; a user-picked model is ignored.
 */
export function defaultModelFollowAction(input: DefaultModelFollowInput): DefaultModelFollowAction {
	if (input.nextDefault === undefined || input.current === input.nextDefault) return "track";
	if (input.previousDefault !== undefined && input.current === input.previousDefault) return "switch";
	if (
		input.fallbackFrom !== undefined &&
		input.previousDefault !== undefined &&
		input.fallbackFrom === input.previousDefault
	) {
		return "switch";
	}
	return "ignore";
}
