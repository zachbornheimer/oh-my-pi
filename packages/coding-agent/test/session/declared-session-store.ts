import { SQL } from "bun";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	setSessionStorageForTesting,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

/** A store the process will resolve from `SESSIONS_DB_URL`, plus the way back to the suite's pinned store. */
export interface DeclaredSessionStore {
	/** The URL `SESSIONS_DB_URL` names while this declaration is active. */
	readonly url: string;
	/** Opens a second writer on the same database, as another omp process would. */
	openWriter(): Promise<{ storage: SqlSessionStorage; close(): Promise<void> }>;
	/** Drops the cached process store so the next resolve connects afresh, as a new process would. */
	resolveAfresh(): void;
	/** Puts the environment and the suite's pinned store back. */
	restore(): void;
}

/**
 * Declare `dbFile` as the machine's session store the way production declares Neon: through
 * `SESSIONS_DB_URL`. The suite preload pins one process store; `restore` puts it back so the other test
 * files that share this process keep seeing it.
 */
export function declareSessionStore(dbFile: string): DeclaredSessionStore {
	const url = `sqlite://${dbFile}`;
	const previousUrl = process.env.SESSIONS_DB_URL;
	const pinned: SessionStorage = requireResolvedSessionStorage();
	process.env.SESSIONS_DB_URL = url;
	resetSessionStorageForTesting();
	return {
		url,
		async openWriter() {
			const client = new SQL(url);
			const storage = await SqlSessionStorage.create({ client });
			return { storage, close: () => client.close().catch(() => undefined) as Promise<void> };
		},
		resolveAfresh: () => resetSessionStorageForTesting(),
		restore() {
			if (previousUrl === undefined) delete process.env.SESSIONS_DB_URL;
			else process.env.SESSIONS_DB_URL = previousUrl;
			resetSessionStorageForTesting();
			setSessionStorageForTesting(pinned);
		},
	};
}
