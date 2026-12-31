import { describe, expect, it } from "bun:test";
import { openArchiveClient } from "../src/memory-backend/archive/client";

describe("openArchiveClient query", () => {
	it("sends each statement under a server-side limit that ends with its transaction", async () => {
		const sent: string[] = [];
		const unsafe = async (text: string, values?: readonly unknown[]) => {
			sent.push(values === undefined ? text : `${text} ${JSON.stringify(values)}`);
			return [{ n: 1 }];
		};
		const bun = Bun as unknown as { SQL: unknown };
		const realSql = bun.SQL;
		bun.SQL = class {
			unsafe = unsafe;
			async begin(run: (tx: { unsafe: typeof unsafe }) => Promise<unknown>) {
				sent.push("begin");
				const result = await run({ unsafe });
				sent.push("commit");
				return result;
			}
		};
		try {
			const client = openArchiveClient({ env: { SESSIONS_DB_URL: "postgres://store.invalid/db" } });
			expect(await client.query<{ n: number }>("select $1", ["x"])).toEqual([{ n: 1 }]);
			await client.query("select 2", undefined, 600_000);
		} finally {
			bun.SQL = realSql;
		}

		expect(sent).toEqual([
			"begin",
			"set local statement_timeout = 25000",
			'select $1 ["x"]',
			"commit",
			"begin",
			"set local statement_timeout = 600000",
			"select 2",
			"commit",
		]);
	});
});
