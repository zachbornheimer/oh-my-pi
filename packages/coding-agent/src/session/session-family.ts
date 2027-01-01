/**
 * The stored session a resume selector opens and every copy linked to it by
 * `continuationOf`, running or not.
 */
import * as path from "node:path";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { isSessionPathArg } from "../cli/flag-tables";
import { sessionIdFromSessionPath } from "./session-header-id";
import { loadEntriesFromFile } from "./session-loader";
import { resolveResumableSession, type SessionInfo } from "./session-listing";
import { SessionManager } from "./session-manager";

export async function sessionFamily(selector: string, sessionDir: string | undefined): Promise<Set<string>> {
	const cwd = getProjectDir();
	const file = isSessionPathArg(selector) ? path.resolve(cwd, selector) : undefined;
	if (file) {
		const id = sessionIdFromSessionPath(file);
		// Resolving in a directory that holds nothing opens the session store without reading a transcript.
		await resolveResumableSession(id ?? selector, cwd, path.join(path.dirname(file), ".none"));
		// A session with no turn is stored nowhere: listing its directory would read every transcript in it.
		if ((await loadEntriesFromFile(file)).length === 0) return new Set(id ? [id] : []);
	}
	const target = file ?? (await resolveResumableSession(selector, cwd, sessionDir))?.session.path;
	if (!target) return new Set();
	const stored = await SessionManager.list(cwd, path.dirname(target));
	const picked = stored.find(session => session.path === target);
	if (!picked) {
		// A path from another machine, or one only the session store holds: its file name still names the session.
		const id = sessionIdFromSessionPath(target);
		return new Set(id ? [id] : []);
	}
	return closeContinuation(stored, picked.id);
}

function closeContinuation(stored: readonly SessionInfo[], root: string): Set<string> {
	const byId = new Map(stored.map(session => [session.id, session]));
	const family = new Set([root]);
	for (let at = byId.get(root)?.continuationOf; at && !family.has(at); at = byId.get(at)?.continuationOf) {
		family.add(at);
	}
	for (let grew = true; grew;) {
		grew = false;
		for (const session of stored) {
			if (family.has(session.id) || !session.continuationOf || !family.has(session.continuationOf)) continue;
			family.add(session.id);
			grew = true;
		}
	}
	return family;
}
