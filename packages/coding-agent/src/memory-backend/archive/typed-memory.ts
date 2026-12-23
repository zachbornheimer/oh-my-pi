/**
 * Typed memory records live in the `body` column as a JSON envelope; legacy prose is unchanged. A record is
 * readable only inside its `valid_from`/`valid_to` window and only while none of the memory ids it cites has been
 * retired by a newer fact. Sessions, URLs and paths a record cites are never retired by identity.
 */
import type { ArchiveClient } from "./client";

const PREFIX = '{"memory_record":1,';
const MEMORY_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/;
const NATIVE_EVIDENCE = /^(?:session|tool|turn|entry):/;

export interface TypedMemory {
	content: string;
	metadata: { subject: string; valid_from: string; valid_to: string | null; source_ids: string[] };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function instant(value: unknown, name: string): string {
	if (typeof value !== "string" || Number.isNaN(Date.parse(value)))
		throw new Error(`memory ${name} must be a timestamp`);
	return value;
}

/** The decoded envelope; `undefined` for legacy prose. A recognised but malformed envelope throws. */
export function decodeTypedMemory(body: string): TypedMemory | undefined {
	if (!body.startsWith(PREFIX)) return undefined;
	const value: unknown = JSON.parse(body);
	if (!isObject(value) || typeof value.content !== "string" || !value.content.trim() || !isObject(value.metadata)) {
		throw new Error("invalid typed memory");
	}
	const meta = value.metadata;
	const valid_from = instant(meta.valid_from, "valid_from");
	const valid_to = meta.valid_to == null ? null : instant(meta.valid_to, "valid_to");
	if (valid_to !== null && Date.parse(valid_to) <= Date.parse(valid_from)) {
		throw new Error("memory valid_to must follow valid_from");
	}
	const source_ids = Array.isArray(meta.source_ids)
		? meta.source_ids.filter((source): source is string => typeof source === "string")
		: [];
	return {
		content: value.content,
		metadata: { subject: typeof meta.subject === "string" ? meta.subject : "", valid_from, valid_to, source_ids },
	};
}

/** Legacy prose is always current; a typed record is current inside its window; a malformed one never is. */
export function typedMemoryCurrent(body: string, atMs: number): boolean {
	try {
		const record = decodeTypedMemory(body);
		if (!record) return true;
		const { valid_from, valid_to } = record.metadata;
		return Date.parse(valid_from) <= atMs && (valid_to === null || atMs < Date.parse(valid_to));
	} catch {
		return false;
	}
}

/** The same test as SQL, so invalid windows never consume a candidate slot before ORDER BY/LIMIT. */
export function typedMemoryCurrentSql(body: string, at: string): string {
	const envelope = `(case when starts_with(${body}, '${PREFIX}') and pg_input_is_valid(${body}, 'jsonb') then ${body}::jsonb else null end)`;
	const from = `(${envelope} #>> '{metadata,valid_from}')`;
	const to = `(${envelope} #>> '{metadata,valid_to}')`;
	return `(case when not starts_with(${body}, '${PREFIX}') then true
    when not pg_input_is_valid(${from}, 'timestamptz') then false
    when ${to} is not null and not pg_input_is_valid(${to}, 'timestamptz') then false
    else ${from}::timestamptz <= ${at} and (${to} is null or ${at} < ${to}::timestamptz) end)`;
}

/** A source the history table can retire: a memory id, not a session, URL or path. */
export function isMemorySourceId(source: string): boolean {
	return (
		MEMORY_ID.test(source) &&
		!NATIVE_EVIDENCE.test(source) &&
		!/^[a-z][a-z0-9+.-]*:\/\//i.test(source) &&
		!source.startsWith("/") &&
		!source.startsWith("./") &&
		!source.startsWith("../")
	);
}

const quoted = (id: string): string => `"${id.replace(/(["\\])/g, "\\$&")}"`;
const historyPresence = new WeakMap<ArchiveClient, boolean>();

/**
 * Records whose cited memory id a newer fact had replaced by `atMs`, plus records with a malformed envelope.
 * A store without `public.memory_fact_history` retires nothing. A store that cannot answer throws, because recall
 * must not claim sources are current when it could not check.
 */
export async function retractedRecordIds(
	client: ArchiveClient,
	records: readonly { id: string; body: string }[],
	atMs: number,
): Promise<ReadonlySet<string>> {
	const cited = new Map<string, string[]>();
	const retracted = new Set<string>();
	for (const record of records) {
		try {
			const decoded = decodeTypedMemory(record.body);
			if (decoded) cited.set(record.id, decoded.metadata.source_ids.filter(isMemorySourceId));
		} catch {
			retracted.add(record.id);
		}
	}
	const ids = [...new Set([...cited.values()].flat())];
	if (ids.length === 0) return retracted;
	let present = historyPresence.get(client);
	if (present === undefined) {
		const rows = await client.query<{ present?: boolean }>(
			"select to_regclass('public.memory_fact_history') is not null as present",
		);
		present = rows[0]?.present === true;
		historyPresence.set(client, present);
	}
	if (!present) return retracted;
	const rows = await client.query<{ id?: string; superseded_at?: string | Date }>(
		"select id, superseded_at from public.memory_fact_history where id = any($1::text[]) and superseded_by is not null",
		[`{${ids.map(quoted).join(",")}}`],
	);
	const retired = new Set(
		rows.flatMap(row => {
			const at =
				row.superseded_at instanceof Date
					? row.superseded_at.getTime()
					: Date.parse(String(row.superseded_at ?? ""));
			return typeof row.id === "string" && (Number.isFinite(at) ? at : Number.POSITIVE_INFINITY) <= atMs
				? [row.id]
				: [];
		}),
	);
	for (const [id, sources] of cited) if (sources.some(source => retired.has(source))) retracted.add(id);
	return retracted;
}
