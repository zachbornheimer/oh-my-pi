/** Node-shaped `ENOENT` error for a missing path in an indexed session storage backend. */
export function enoent(p: string): NodeJS.ErrnoException {
	const err = new Error(`ENOENT: no such file, '${p}'`) as NodeJS.ErrnoException;
	err.code = "ENOENT";
	err.errno = -2;
	err.path = p;
	err.syscall = "open";
	return err;
}

/** A catalog read the storage's budget refused: before dispatch, or instead of returning part of it. */
export class SessionCatalogError extends Error {
	readonly code: "SESSION_CATALOG_UNBOUNDED" | "SESSION_CATALOG_BUDGET";

	constructor(code: SessionCatalogError["code"], detail: string) {
		super(`${code}: ${detail}`);
		this.name = "SessionCatalogError";
		this.code = code;
	}
}

/** Node-shaped `ENOTDIR` error for a regular file where a directory component is required. */
export function enotdir(p: string): NodeJS.ErrnoException {
	const err = new Error(`ENOTDIR: not a directory, open '${p}'`) as NodeJS.ErrnoException;
	err.code = "ENOTDIR";
	err.errno = -20;
	err.path = p;
	err.syscall = "open";
	return err;
}
