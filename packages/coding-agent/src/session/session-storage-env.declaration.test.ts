import { expect, test } from "bun:test";
import { readSessionStoreDeclaration } from "./session-storage-env";

test("a missing or blank SESSIONS_DB_URL is refused with the exclusive-store message", () => {
	expect(() => readSessionStoreDeclaration({})).toThrow("SESSIONS_DB_URL must be set");
	expect(() => readSessionStoreDeclaration({ SESSIONS_DB_URL: "  " })).toThrow("exclusive session transcript");
});

test("the declaration carries url, table override and server pool options", () => {
	const declaration = readSessionStoreDeclaration({
		SESSIONS_DB_URL: " postgres://u:p@h/db ",
		SESSIONS_DB_TABLE: " t ",
	});
	expect(declaration.envVar).toBe("SESSIONS_DB_URL");
	expect(declaration.url).toBe("postgres://u:p@h/db");
	expect(declaration.table).toBe("t");
	expect(declaration.pathAlias).toBeUndefined();
	expect(declaration.pool).not.toEqual({});
});

test("embedded stores get no pool options", () => {
	expect(readSessionStoreDeclaration({ SESSIONS_DB_URL: "sqlite::memory:" }).pool).toEqual({});
});
