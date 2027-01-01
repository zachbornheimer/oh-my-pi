/**
 * Full PostgreSQL transcript reads served from machine-local copies of immutable revisions, so one revision's body
 * crosses the database link once. The cache is opt-in: without `OMP_TRANSCRIPT_CACHE_DIR` nothing is read from or
 * written to disk. The directory layout and the revision version are shared with the other readers of the session
 * store (`~/.omp/agent/tools/_shared/transcript_revision_cache.ts`): a blob is named by the sha256 of its bytes and
 * re-hashed on every read, and `paths/<sha256 of path>.json` says which blob a path last held. Transcripts are
 * private, so files are owner-only and nothing here logs.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SqlSessionStorageClient, SqlSessionStorageTransaction } from "./sql-session-storage";

/** Past this, the least recently used blobs are evicted down to three quarters of it. */
const MAX_BYTES = 4 * 1024 ** 3;
/** Rows one entry query returns. */
const PAGE_ROWS = 512;
const BLOB_NAME_RE = /^[0-9a-f]{64}$/;

export interface RevisionQueries {
	/** Lengths and row versions of one file, never a body. Binds the path and the cached revision's last `seq`. */
	revision: string;
	/** `seq`, byte length and md5 of the entries past a `seq`. Binds the path and the `seq`. */
	digests: string;
	/** `seq` and line of the entries past a `seq`. Binds the path and the `seq`. */
	entries: string;
	/** The inline `content` that follows the entries. Binds the path. */
	inline: string;
}

export function revisionQueries(table: string, entriesTable: string): RevisionQueries {
	// An entry's `xmin` changes whenever its line is rewritten, so an equal version of the rows through a `seq` proves
	// a cached copy of them is current. It is an order-independent sum, so the server holds no per-row state for it.
	const version =
		"count(*)::text || ':' || coalesce(sum(hashtextextended(e.seq::text || ':' || e.xmin::text, 0)::numeric), 0)::text";
	const after = ` FROM ${entriesTable} e WHERE e.path = $1 AND e.seq > $2::bigint ORDER BY e.seq LIMIT ${PAGE_ROWS}`;
	return {
		revision: `SELECT md5(f.content) AS inline_md5, octet_length(f.content)::text AS inline_bytes, t.bytes::text AS entry_bytes, t.last_seq::text AS last_seq, p.version AS prefix_version, t.version FROM ${table} f CROSS JOIN LATERAL (SELECT coalesce(sum(octet_length(e.line)), 0) AS bytes, max(e.seq) AS last_seq, ${version} AS version FROM ${entriesTable} e WHERE e.path = f.path) t CROSS JOIN LATERAL (SELECT ${version} AS version FROM ${entriesTable} e WHERE e.path = f.path AND e.seq <= $2::bigint) p WHERE f.path = $1`,
		digests: `SELECT e.seq::text AS seq, octet_length(e.line)::text AS bytes, md5(e.line) AS md5${after}`,
		// `e.seq` keeps the order numeric: a bare `seq` would name the text output column.
		entries: `SELECT e.seq::text AS seq, e.line${after}`,
		inline: `SELECT content FROM ${table} WHERE path = $1`,
	};
}

interface Revision {
	entry_bytes: string;
	inline_bytes: string;
	inline_md5: string;
	last_seq: string | null;
	prefix_version: string;
	version: string;
}

/** What a path's cached revision was made of: enough to prove its appended entries are still a prefix. */
interface PathIndex {
	sha256: string;
	/** Highest entry `seq` in the blob. */
	seq: string;
	/** The store's version of the entry rows through `seq`. */
	version: string;
	/** Bytes of the inline tail that follows the entries. */
	inlineBytes: number;
}

const digest = (algorithm: "md5" | "sha256", data: string | Uint8Array): string =>
	new Bun.CryptoHasher(algorithm).update(data).digest("hex");

/** The cache is off unless `OMP_TRANSCRIPT_CACHE_DIR` is set: no default location writes plaintext transcripts. */
const directory = (): string | undefined => process.env.OMP_TRANSCRIPT_CACHE_DIR || undefined;

const indexFile = (root: string, sessionPath: string): string =>
	path.join(root, "paths", `${digest("sha256", sessionPath)}.json`);

/** A full disk or an unwritable directory costs the next reader a fetch; it never fails this read. */
async function writePrivate(file: string, data: string | Uint8Array): Promise<boolean> {
	const temp = `${file}.${Bun.randomUUIDv7()}.tmp`;
	try {
		await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		await fs.writeFile(temp, data, { mode: 0o600 });
		await fs.rename(temp, file);
		return true;
	} catch {
		await fs.rm(temp, { force: true }).catch(() => {});
		return false;
	}
}

async function readPathIndex(sessionPath: string): Promise<PathIndex | undefined> {
	const root = directory();
	if (!root) return undefined;
	try {
		return (await Bun.file(indexFile(root, sessionPath)).json()) as PathIndex;
	} catch {
		// Missing, unreadable or half-written: a cache miss, and this read rewrites it.
		return undefined;
	}
}

async function writePathIndex(sessionPath: string, index: PathIndex): Promise<void> {
	const root = directory();
	if (root) await writePrivate(indexFile(root, sessionPath), JSON.stringify(index));
}

async function cachedBlob(sha256: string): Promise<Buffer | undefined> {
	const root = directory();
	if (!root) return undefined;
	const file = path.join(root, sha256);
	const bytes = await fs.readFile(file).catch(() => undefined);
	if (!bytes) return undefined;
	if (digest("sha256", bytes) !== sha256) {
		await fs.rm(file, { force: true }).catch(() => {});
		return undefined;
	}
	const now = new Date();
	await fs.utimes(file, now, now).catch(() => {});
	return bytes;
}

async function blobs(): Promise<{ name: string; size: number; used: number }[]> {
	const root = directory();
	if (!root) return [];
	// An unusable cache directory is an empty cache: the database still serves the read.
	const names = await fs.readdir(root).catch(() => []);
	const found = await Promise.all(
		names
			.filter(name => BLOB_NAME_RE.test(name))
			.map(async name => {
				// Another process may evict between the listing and the stat.
				const info = await fs.stat(path.join(root, name)).catch(() => undefined);
				return info && { name, size: info.size, used: info.mtimeMs };
			}),
	);
	return found.filter(blob => blob !== undefined);
}

let held: { directory: string; bytes: number } | undefined;

async function storeBlob(sha256: string, bytes: Uint8Array): Promise<void> {
	const root = directory();
	if (!root || bytes.length > MAX_BYTES || !(await writePrivate(path.join(root, sha256), bytes))) return;
	// Scanned once per process and again only past the ceiling.
	if (held?.directory === root && (held.bytes += bytes.length) <= MAX_BYTES) return;
	const all = (await blobs()).sort((a, b) => a.used - b.used);
	let total = all.reduce((sum, blob) => sum + blob.size, 0);
	if (total > MAX_BYTES) {
		for (const blob of all) {
			if (total <= (MAX_BYTES * 3) / 4) break;
			await fs.rm(path.join(root, blob.name), { force: true }).catch(() => {});
			total -= blob.size;
		}
	}
	held = { directory: root, bytes: total };
}

/**
 * Whether `blob`, stored by another reader under its digest alone, is this session's current text: every entry's md5
 * and the inline tail's must match, so it is proven without transferring a line.
 */
async function holdsSession(
	tx: SqlSessionStorageTransaction,
	queries: RevisionQueries,
	sessionPath: string,
	blob: Buffer,
	inlineMd5: string,
): Promise<boolean> {
	let offset = 0;
	let cursor = "-1";
	for (;;) {
		const rows = (await tx.unsafe(queries.digests, [sessionPath, cursor])) as {
			seq: string;
			bytes: string;
			md5: string;
		}[];
		if (!rows.length) return digest("md5", blob.subarray(offset)) === inlineMd5;
		for (const row of rows) {
			const end = offset + Number(row.bytes);
			if (digest("md5", blob.subarray(offset, end)) !== row.md5) return false;
			offset = end;
		}
		cursor = rows[rows.length - 1]!.seq;
	}
}

export interface RevisionSource {
	client: SqlSessionStorageClient;
	queries: RevisionQueries;
	/** Reads with more than this many bytes still to fetch are left to `readLarge`. */
	largeBytes: number;
	/** The wide paged read, for a large fetch. */
	readLarge: (sessionPath: string) => Promise<string | null>;
}

/**
 * The whole transcript at `sessionPath` (entry rows in `seq` order, then inline `content`), or `null` when absent.
 * An unchanged revision comes from the local cache and one that only grew fetches the new entries.
 */
export async function readTranscriptRevision(source: RevisionSource, sessionPath: string): Promise<string | null> {
	const { client, queries } = source;
	const known = await readPathIndex(sessionPath);
	let text: string | null = null;
	let large: Revision | undefined;
	// One snapshot, so the versions and the rows describe the same revision.
	await client.transaction(async tx => {
		await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
		const [revision] = (await tx.unsafe(queries.revision, [sessionPath, known?.seq ?? "-1"])) as Revision[];
		if (!revision) return;
		const inlineBytes = Number(revision.inline_bytes);
		const size = Number(revision.entry_bytes) + inlineBytes;
		const lastSeq = revision.last_seq ?? "-1";
		const index = { seq: lastSeq, version: revision.version, inlineBytes };

		const cached = known && revision.prefix_version === known.version ? await cachedBlob(known.sha256) : undefined;
		if (cached) {
			const unchanged = revision.version === known!.version && cached.length === size;
			if (unchanged && digest("md5", cached.subarray(size - inlineBytes)) === revision.inline_md5) {
				text = cached.toString();
				return;
			}
		} else {
			// Only a blob of exactly this length can be this revision.
			for (const blob of await blobs()) {
				if (blob.size !== size) continue;
				const same = await cachedBlob(blob.name);
				if (same && (await holdsSession(tx, queries, sessionPath, same, revision.inline_md5))) {
					await writePathIndex(sessionPath, { sha256: blob.name, ...index });
					text = same.toString();
					return;
				}
			}
		}
		// What is still to fetch decides: a small cached prefix does not make a huge suffix cheap on one connection.
		if (size - (cached ? cached.length - known!.inlineBytes : 0) > source.largeBytes) {
			large = revision;
			return;
		}

		const parts: string[] = [];
		let cursor = "-1";
		if (cached) {
			parts.push(cached.toString("utf8", 0, cached.length - known!.inlineBytes));
			cursor = known!.seq;
		}
		// With a cached prefix, an unchanged entry list needs no further query.
		while (!cached || BigInt(lastSeq) > BigInt(cursor)) {
			const rows = (await tx.unsafe(queries.entries, [sessionPath, cursor])) as { seq: string; line: string }[];
			if (!rows.length) break;
			for (const row of rows) parts.push(row.line);
			cursor = rows[rows.length - 1]!.seq;
		}
		if (inlineBytes > 0) {
			const tail = cached?.subarray(cached.length - known!.inlineBytes);
			if (tail && digest("md5", tail) === revision.inline_md5) parts.push(tail.toString());
			else {
				const [file] = (await tx.unsafe(queries.inline, [sessionPath])) as { content: string }[];
				parts.push(file!.content);
			}
		}
		const body = parts.join("");
		const bytes = Buffer.from(body);
		if (bytes.length !== size) {
			throw new Error(`Session revision mismatch: read ${bytes.length} of ${size} bytes for ${sessionPath}`);
		}
		const sha256 = digest("sha256", bytes);
		await storeBlob(sha256, bytes);
		await writePathIndex(sessionPath, { sha256, ...index });
		text = body;
	});
	if (!large) return text;

	const body = await source.readLarge(sessionPath);
	if (body === null) return null;
	const bytes = Buffer.from(body);
	const sha256 = digest("sha256", bytes);
	await storeBlob(sha256, bytes);
	// The paged read takes its own snapshot: index the blob only if nothing was written in between.
	const lastSeq = large.last_seq ?? "-1";
	const [now] = (await client.unsafe(queries.revision, [sessionPath, lastSeq])) as Revision[];
	if (now?.version === large.version && now.inline_md5 === large.inline_md5) {
		await writePathIndex(sessionPath, {
			sha256,
			seq: lastSeq,
			version: large.version,
			inlineBytes: Number(large.inline_bytes),
		});
	}
	return body;
}
