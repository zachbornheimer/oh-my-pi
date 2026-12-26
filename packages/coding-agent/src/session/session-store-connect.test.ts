import { afterEach, expect, spyOn, test } from "bun:test";
import type { SQL } from "bun";
import { readSessionStoreDeclaration, resetSessionStorageForTesting } from "./session-storage-env";
import { openDeclaredSessionStore } from "./session-store-connect";
import { SessionStoreUnreachableError } from "./session-store-unreachable";
import { SqlSessionStorage } from "./sql-session-storage";

const declaration = readSessionStoreDeclaration({ SESSIONS_DB_URL: "postgres://user:secret@localhost/sessions" });
afterEach(() => resetSessionStorageForTesting());

test("failed creates release each client, spend fixed gaps, and retain the last cause", async () => {
	const gaps: number[] = [];
	const sleep = async (ms: number) => { gaps.push(ms); };
	const causes = [new Error("first"), new Error("second"), new Error("last")];
	let opened = 0;
	let closed = 0;
	const create = spyOn(SqlSessionStorage, "create").mockImplementation(async () => { throw causes[opened - 1]; });
	try {
		const error = await openDeclaredSessionStore(declaration, {
			sleep,
			openClient: () => {
				opened++;
				return { close: async () => { closed++; throw new Error("close failed"); } } as unknown as SQL;
			},
		}).catch(error => error);
		expect(error).toBeInstanceOf(SessionStoreUnreachableError);
		expect(error.cause).toBe(causes[2]);
		expect(opened).toBe(3);
		expect(closed).toBe(3);
		expect(gaps).toEqual([250, 1000]);
	} finally { create.mockRestore(); }
});

test("reconstruction failure is terminal and successful creation preserves options", async () => {
	resetSessionStorageForTesting({ sleep: async () => {} });
	const cause = new Error("constructor failed");
	const client = { close: async () => {} } as unknown as SQL;
	const storage = {} as SqlSessionStorage;
	const create = spyOn(SqlSessionStorage, "create").mockRejectedValueOnce(new Error("wake"));
	let opened = 0;
	try {
		const error = await openDeclaredSessionStore(declaration, { sleep: async () => {}, openClient: () => {
			if (opened++) throw cause;
			return client;
		} }).catch(error => error);
		expect(error.cause).toBe(cause);
		expect(create).toHaveBeenCalledTimes(1);
		create.mockResolvedValue(storage);
		expect(await openDeclaredSessionStore(declaration, { openClient: () => client })).toBe(storage);
		expect(create).toHaveBeenLastCalledWith({ client, table: declaration.table, pathAlias: declaration.pathAlias });
	} finally { create.mockRestore(); }
});
