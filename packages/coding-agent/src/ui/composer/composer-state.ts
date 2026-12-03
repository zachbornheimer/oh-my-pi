/** Live state the composer shows (set by the app). */
export interface ComposerState {
	/** A turn runs: Stop replaces Send, the composer reads as pending. */
	readonly running?: boolean;
	/**
	 * The draft's mode: code for a shell (`!` bash, `$` python) or a `/btw` side question (`?`).
	 * Natively a chip stands in for the sigil and the composer's role names the mode
	 * (`omp.editor.<kind>`; btw's is `omp.editor.btw-ask`).
	 */
	readonly shell?: { readonly kind: "bash" | "python" | "btw"; readonly excluded?: boolean };
	/** Drafts go to the `/btw` note the user clicked, as its follow-ups: role `omp.editor.btw`, a `btw` chip that leads back to the chat. */
	readonly btw?: boolean;
	/**
	 * The viewed subagent's lineage, outermost first and the viewed agent last; undefined on the main
	 * session. Natively the viewing header (`omp.composer.focus`) names it over the draft.
	 */
	readonly viewing?: readonly string[];
	/**
	 * Sending the draft skips the ask waiting above the composer: natively a `skips ask` chip leads
	 * the input and Send reads Skip & send (`omp.composer.skip`).
	 */
	readonly skipsAsk?: boolean;
}

/** Whether two composer states draw the same composer. */
export function composerStateEqual(a: ComposerState, b: ComposerState): boolean {
	if (a.running !== b.running || a.btw !== b.btw || a.skipsAsk !== b.skipsAsk) return false;
	if (a.viewing?.length !== b.viewing?.length || a.viewing?.some((id, i) => id !== b.viewing?.[i])) return false;
	if (a.shell === b.shell) return true;
	return (
		a.shell !== undefined &&
		b.shell !== undefined &&
		a.shell.kind === b.shell.kind &&
		a.shell.excluded === b.shell.excluded
	);
}
