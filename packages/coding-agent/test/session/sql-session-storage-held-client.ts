import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";

/** Holds one selected statement, preserving the executor supplied by the real transaction. */
export class HeldSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	holdNextReplace = false;
	holdQueryPrefix = "INSERT INTO omp_session_files";
	readonly statements: string[] = [];
	readonly replaceStarted = Promise.withResolvers<void>();
	readonly allowReplace = Promise.withResolvers<void>();
	readonly #client: SQL;

	constructor(client: SQL) {
		this.#client = client;
		this.options = client.options;
	}
	unsafe(query: string, values?: unknown[]) {
		return this.#run(this.#client, query, values);
	}
	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		return this.#client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#run(transaction, query, values) }),
		);
	}
	#run(executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) {
		this.statements.push(query);
		if (this.holdNextReplace && query.startsWith(this.holdQueryPrefix)) {
			this.holdNextReplace = false;
			this.replaceStarted.resolve();
			return this.allowReplace.promise.then(() => executor.unsafe(query, values));
		}
		return executor.unsafe(query, values);
	}
}
