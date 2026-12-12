/**
 * Decides whether a changed `modelRoles.default` applies to a live session.
 *
 * A session follows the default role until the user picks a model. The pick is
 * observed by comparing the active model with the identity resolved from the
 * previous default: they match only while the session still follows it.
 */

export type DefaultModelFollowAction = "ignore" | "track" | "switch";

export interface DefaultModelFollowInput {
	/** Model identity resolved from the default role before this change. */
	previousDefault: string | undefined;
	/** Identity of the session's active model. */
	current: string | undefined;
	/** Model identity resolved from the new default role. */
	nextDefault: string | undefined;
}

/**
 * `switch` only when the session still runs the previous default and the new
 * default resolves to a different model. A first observation has no previous
 * default, so it tracks without switching; a user-picked model is ignored.
 */
export function defaultModelFollowAction(input: DefaultModelFollowInput): DefaultModelFollowAction {
	if (input.nextDefault === undefined || input.current === input.nextDefault) return "track";
	if (input.previousDefault !== undefined && input.current === input.previousDefault) return "switch";
	return "ignore";
}
