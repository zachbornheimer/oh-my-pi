/**
 * Test preload: Neon is the exclusive session transcript location, so the suite declares an embedded
 * SQLite store the way production declares Neon, and pins a file-backed process store for suites that
 * assert on-disk layout (renames, symlinks, permissions). The declaration is forced, never inherited: a
 * developer shell exports the real Neon URL and a test must not read or write production transcripts.
 * Spawned child processes inherit the declaration and open their own in-memory store. Tests that probe
 * the missing-declaration path unset it themselves.
 */
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { setSessionStorageForTesting } from "@oh-my-pi/pi-coding-agent/session/session-storage-env";

process.env.SESSIONS_DB_URL = "sqlite::memory:";
delete process.env.SESSIONS_DB_TABLE;
// SQL behaviour has its own suites that pass an explicit SqlSessionStorage.
setSessionStorageForTesting(new FileSessionStorage());
