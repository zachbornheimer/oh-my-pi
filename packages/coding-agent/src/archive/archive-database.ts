/** Query capability only: archive reads never install or backfill the index. */
export interface ArchiveDatabase {
	unsafe(query: string, values?: unknown[]): Promise<unknown[]>;
}


/** One bounded connection per invocation. Unknown failures retain their original cause. */
export async function withArchiveDatabase<T>(dsn: string, work: (database: ArchiveDatabase) => Promise<T>): Promise<T> {
	const database = new Bun.SQL(dsn, { max: 1, connectionTimeout: 10, idleTimeout: 5 });
	try {
		await database.unsafe("SET statement_timeout = 15000");
		return await work(database);
	} finally {
		await database.close();
	}
}

