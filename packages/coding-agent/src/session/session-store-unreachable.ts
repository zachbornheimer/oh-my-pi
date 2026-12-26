/**
 * The declared session store could not be reached, so the caller must abort: a
 * session written now would land on local disk while every other arm reads the
 * shared store, which is exactly the divergence this guard exists to stop.
 */
export class SessionStoreUnreachableError extends Error {
	/** The environment variable naming the store. */
	readonly envVar: string;
	/** `protocol//host/path` of the declared store; credentials are never included. */
	readonly target: string;

	constructor(envVar: string, url: string, cause: unknown) {
		const target = describeStoreTarget(url);
		const reason = redactCredentials(url, cause instanceof Error ? cause.message : String(cause));
		super(
			`Session store unreachable: ${envVar} names ${target}, which could not be reached (${reason}). ` +
				`Refusing to continue — sessions would be written to local files instead of the declared store. ` +
				`Fix ${envVar} to point to the reachable Neon session transcript store.`,
			{ cause },
		);
		this.name = "SessionStoreUnreachableError";
		this.envVar = envVar;
		this.target = target;
	}
}

/**
 * The declared store's address with credentials removed: scheme, host, port and
 * path are enough to tell an operator which store failed, and a connection URL
 * carries a password this message should not reach a log or a terminal.
 */
function describeStoreTarget(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return "<unparseable connection URL>";
	}
}

/**
 * A driver's own error text can quote the connection string it was handed, so
 * every occurrence of the URL or its password is replaced before the reason
 * reaches a message an operator may print, paste or log.
 */
function redactCredentials(url: string, reason: string): string {
	let redacted = reason.split(url).join("<connection URL>");
	try {
		const { password } = new URL(url);
		if (password) redacted = redacted.split(password).join("***");
	} catch {
		// An unparseable URL has no parsed password to strip; the whole-string
		// replacement above already covers the literal the caller passed.
	}
	return redacted;
}
