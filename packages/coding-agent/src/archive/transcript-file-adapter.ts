import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

function countMessages(content: string): number {
	let count = 0;
	let start = 0;
	while (start < content.length) {
		const newline = content.indexOf("\n", start);
		const end = newline === -1 ? content.length : newline;
		let record: unknown;
		try { record = JSON.parse(content.slice(start, end)); } catch { record = undefined; }
		if (record && typeof record === "object" && "type" in record && record.type === "message") count++;
		start = end + 1;
	}
	return count;
}

/** Preserve append rows followed by catalog content, as written by the archive writer. */
export async function withTranscriptFile<T>(
	lines: readonly string[], content: string, mtimeMs: number,
	read: (local: string, messages: number) => Promise<T>,
): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-read-"));
	let failed = false;
	try {
		const local = path.join(dir, "session.jsonl");
		const handle = await fs.open(local, "wx", 0o600);
		let messages = countMessages(content);
		try {
			for (const line of lines) {
				await handle.writeFile(line);
				messages += countMessages(line);
			}
			await handle.writeFile(content);
		} finally { await handle.close(); }
		await fs.utimes(local, mtimeMs / 1000, mtimeMs / 1000);
		return await read(local, messages);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		try { await fs.rm(dir, { recursive: true, force: true }); }
		catch (error) { if (!failed) throw error; }
	}
}
