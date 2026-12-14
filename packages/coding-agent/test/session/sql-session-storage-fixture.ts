import { afterEach } from "bun:test";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

/** Each importing test file owns its clients and closes them even when an assertion fails. */
export function sqliteFixture() {
	const clients: SQL[] = [];
	afterEach(async () => {
		await Promise.all(clients.splice(0).map(client => client.end()));
	});
	function newClient(): SQL {
		const client = new SQL("sqlite::memory:");
		clients.push(client);
		return client;
	}
	return {
		newClient,
		async createSqlite() {
			const client = newClient();
			return { client, storage: await SqlSessionStorage.create({ client }) };
		},
	};
}

/** Records rendered statements, optionally forwarding execution to a real backend. */
export function capturingClient(adapter: string, real?: SQL) {
	const queries: { sql: string; values: unknown[] | undefined }[] = [];
	const client: SqlSessionStorageClient = {
		options: { adapter },
		async unsafe(sql, values) {
			queries.push({ sql, values });
			return real ? real.unsafe(sql, values) : [];
		},
		async transaction(callback) {
			return real ? real.transaction(async transaction => callback(transaction)) : callback(client);
		},
	};
	return { client, queries };
}
