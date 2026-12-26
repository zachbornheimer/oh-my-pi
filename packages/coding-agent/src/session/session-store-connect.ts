import { SQL } from "bun";
import type { SessionStoreDeclaration } from "./session-storage-env";
import { SessionStoreUnreachableError } from "./session-store-unreachable";
import { SqlSessionStorage } from "./sql-session-storage";

/** Gaps between attempts; each attempt also has the pool's connection timeout. */
export const SQL_CONNECT_RETRY_GAPS_MS: readonly number[] = [250, 1000];

export interface SessionStoreConnectDeps {
	openClient?: (url: string, pool: SessionStoreDeclaration["pool"]) => SQL;
	sleep?: (ms: number) => Promise<void>;
}

/** Opens the declared store or fails closed, retrying failed creates on fresh clients. */
export async function openDeclaredSessionStore(
	declaration: SessionStoreDeclaration,
	deps: SessionStoreConnectDeps = {},
): Promise<SqlSessionStorage> {
	const openClient = deps.openClient ?? ((url, pool) => new SQL(url, pool));
	const sleep = deps.sleep ?? (ms => Bun.sleep(ms));
	const unreachable = (cause: unknown) => new SessionStoreUnreachableError(declaration.envVar, declaration.url, cause);

	let client = constructClient(openClient, declaration);
	for (let attempt = 0; ; attempt++) {
		try {
			return await SqlSessionStorage.create({
				client,
				table: declaration.table,
				pathAlias: declaration.pathAlias,
			});
		} catch (error) {
			await releaseFailedClient(client);
			const gap = SQL_CONNECT_RETRY_GAPS_MS[attempt];
			if (gap === undefined) throw unreachable(error);
			await sleep(gap);
			client = constructClient(openClient, declaration);
		}
	}
}

function constructClient(
	openClient: NonNullable<SessionStoreConnectDeps["openClient"]>,
	declaration: SessionStoreDeclaration,
): SQL {
	try {
		return openClient(declaration.url, declaration.pool);
	} catch (error) {
		throw new SessionStoreUnreachableError(declaration.envVar, declaration.url, error);
	}
}

/** Release the failed pool without replacing the create failure with a close failure. */
async function releaseFailedClient(client: SQL): Promise<void> {
	await client.close().catch(() => undefined);
}
