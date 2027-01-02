import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionsDir, isEnoent } from "@oh-my-pi/pi-utils";
import type { SessionIndexFilter, SessionStorageBackend, SessionStorageIndexEntry } from "./indexed-session-storage";
import {
	type SessionCatalogBudget,
	type SessionCatalogPager,
	type SessionUserLine,
	SessionWriteConflictError,
} from "./session-storage";
import { enoent } from "./session-storage-errors";
import { overlayTitleSlotContent, parseTitleSlotFromContent, type SessionTitleUpdate } from "./session-title-slot";

/**
 * Where throwaway runs (a temp-dir HOME or `--session-dir`) keep sessions. Fixed rather than `os.tmpdir()`:
 * a sandbox may point TMPDIR under /home, and its sessions are real. A project *in* a temp directory is
 * unaffected, because its transcripts live under the sessions root in HOME.
 */
const TEMP_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];

function isTempPath(file: string): boolean {
	return TEMP_ROOTS.some(root => file.startsWith(root));
}

async function readOrNull(file: string): Promise<string | null> {
	try {
		return await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** Replace `file` through a rename, so an interrupted rewrite keeps the old body; `createOnly` refuses one. */
async function write(file: string, content: string, mtimeMs: number, createOnly = false): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const target = createOnly ? file : `${file}.${process.pid}.tmp`;
	await fs.writeFile(target, content, { flag: createOnly ? "wx" : "w" });
	await fs.utimes(target, mtimeMs / 1000, mtimeMs / 1000);
	if (!createOnly) await fs.rename(target, file);
}

/**
 * Index the files of `dir` and of its sessions' artifact directories (`x/` beside `x.jsonl`), so a temp
 * directory full of unrelated trees is not walked. `projects` also descends every directory, for a sessions root.
 */
async function indexDir(dir: string, out: SessionStorageIndexEntry[], projects = false): Promise<void> {
	// An unreadable directory (another user's, under /tmp) holds none of this run's sessions.
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
	const names = new Set(entries.map(entry => entry.name));
	for (const entry of entries) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (projects || names.has(`${entry.name}.jsonl`)) await indexDir(file, out);
		} else if (entry.isFile()) {
			try {
				const stat = await fs.stat(file);
				const slot = file.endsWith(".jsonl")
					? parseTitleSlotFromContent(await Bun.file(file).slice(0, 4096).text())
					: undefined;
				out.push({
					path: file,
					size: stat.size,
					mtimeMs: Math.trunc(stat.mtimeMs),
					title: slot?.title,
					titleSource: slot?.source,
					titleUpdatedAt: slot?.updatedAt,
				});
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
	}
}

/** Keeps every path under a temp root on local disk, so it never reaches the shared `remote` store. */
export class TempSessionPathBackend implements SessionStorageBackend {
	readonly #remote: SessionStorageBackend;

	constructor(remote: SessionStorageBackend) {
		this.#remote = remote;
	}

	init(): Promise<void> {
		return this.#remote.init();
	}

	outsideCatalog(file: string): boolean {
		return isTempPath(file);
	}

	catalogPager(
		root: string,
		pageSize: number,
		budget?: SessionCatalogBudget,
		mode?: "buckets" | "directory" | "root",
		options?: { directories?: readonly string[]; pinnedIds?: readonly string[] },
	): SessionCatalogPager<SessionStorageIndexEntry> | undefined {
		// A temp sessions root lives on local disk, outside the paged store.
		if (isTempPath(root) || options?.directories?.some(isTempPath)) return undefined;
		const pages = this.#remote.catalogPager?.(root, pageSize, budget, mode, options);
		if (!pages) return undefined;
		return async () => {
			const { items, done } = await pages();
			return { items: items.filter(row => !isTempPath(row.path)), done };
		};
	}

	async loadIndex(filter?: SessionIndexFilter): Promise<Iterable<SessionStorageIndexEntry>> {
		const local: SessionStorageIndexEntry[] = [];
		if (filter && "prefix" in filter && isTempPath(filter.prefix)) {
			await indexDir(filter.prefix, local, filter.prefix === getSessionsDir() + path.sep);
			return local;
		}
		const sessionsRoot = getSessionsDir();
		if (!(filter && "prefix" in filter) && isTempPath(sessionsRoot)) {
			await indexDir(sessionsRoot, local, true);
		}
		const rows = Array.from(await this.#remote.loadIndex(filter)).filter(row => !isTempPath(row.path));
		const needle = filter && "nameContains" in filter ? filter.nameContains.toLowerCase() : "";
		return rows.concat(local.filter(row => row.path.toLowerCase().includes(needle)));
	}

	readFull(file: string): Promise<string | null> {
		return isTempPath(file) ? readOrNull(file) : this.#remote.readFull(file);
	}

	async contentMatches(file: string, expected: string, skipBytes: number): Promise<boolean | null> {
		if (!isTempPath(file) && this.#remote.contentMatches) {
			return this.#remote.contentMatches(file, expected, skipBytes);
		}
		const content = await this.readFull(file);
		if (content === null) return null;
		return Buffer.from(content).subarray(skipBytes).toString() === expected;
	}

	async readSlices(file: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		if (!isTempPath(file)) return this.#remote.readSlices(file, prefixBytes, suffixBytes);
		const source = Bun.file(file);
		if (!(await source.exists())) throw enoent(file);
		return [
			await source.slice(0, prefixBytes).text(),
			await source.slice(Math.max(0, source.size - suffixBytes), source.size).text(),
		];
	}

	async readPrefixes(files: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		const remote = files.filter(file => !isTempPath(file));
		const batch = this.#remote.readPrefixes;
		const prefixes = batch ? await batch.call(this.#remote, remote, prefixBytes) : new Map<string, string>();
		for (const file of batch ? files.filter(isTempPath) : files) {
			try {
				prefixes.set(file, (await this.readSlices(file, prefixBytes, 0))[0]);
			} catch {
				// A file that vanished mid-batch reads as missing.
			}
		}
		return prefixes;
	}

	async userLines(files: readonly string[], likePattern: string): Promise<SessionUserLine[]> {
		const remote = files.filter(file => !isTempPath(file));
		const lines = (await this.#remote.userLines?.(remote, likePattern)) ?? [];
		for (const file of files.filter(isTempPath)) {
			for (const line of (await this.readFull(file))?.split("\n") ?? []) lines.push({ path: file, line });
		}
		return lines;
	}

	async writeFull(
		file: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		if (!isTempPath(file)) return this.#remote.writeFull(file, content, mtimeMs, title, expectedSize);
		if (expectedSize !== undefined) {
			const current = await readOrNull(file);
			const actualSize = current === null ? null : Buffer.byteLength(current);
			if (actualSize !== expectedSize) throw new SessionWriteConflictError(file, expectedSize, actualSize);
		}
		await write(file, content, mtimeMs, expectedSize === null);
	}

	async append(file: string, line: string, mtimeMs: number): Promise<void> {
		if (!isTempPath(file)) return this.#remote.append(file, line, mtimeMs);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.appendFile(file, line);
		await fs.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
	}

	async updateSessionTitle(file: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		if (!isTempPath(file)) return this.#remote.updateSessionTitle(file, title, mtimeMs);
		const content = await readOrNull(file);
		if (content === null) return;
		await write(
			file,
			parseTitleSlotFromContent(content) ? overlayTitleSlotContent(content, title) : content,
			mtimeMs,
		);
	}

	truncate(file: string, mtimeMs: number): Promise<void> {
		return isTempPath(file) ? write(file, "", mtimeMs) : this.#remote.truncate(file, mtimeMs);
	}

	async remove(files: string[]): Promise<void> {
		const remote = files.filter(file => !isTempPath(file));
		if (remote.length) await this.#remote.remove(remote);
		for (const file of files) if (isTempPath(file)) await fs.rm(file, { force: true });
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		if (!isTempPath(src) && !isTempPath(dst)) return this.#remote.move(src, dst, mtimeMs);
		const content = await this.readFull(src);
		if (content === null) throw enoent(src);
		if (src === dst) return;
		await this.writeFull(dst, content, mtimeMs);
		// A stored session moved under a temp directory keeps its rows: temp files do not last.
		if (isTempPath(src)) await this.remove([src]);
	}
}
