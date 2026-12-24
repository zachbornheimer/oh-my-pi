import { afterEach, describe, expect, it } from "bun:test";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	setSessionStorageForTesting,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";

describe("requireResolvedSessionStorage without a resolved store", () => {
	afterEach(() => {
		// Restore the file-backed store the bunfig preload pins for the rest of the process.
		setSessionStorageForTesting(new FileSessionStorage());
	});

	it("names the owning bunfig and the current cwd so a root-directory `bun test` is diagnosable", () => {
		resetSessionStorageForTesting();
		let message = "";
		try {
			requireResolvedSessionStorage();
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("Session storage is not resolved yet");
		expect(message).toContain("packages/coding-agent/bunfig.toml");
		expect(message).toContain(process.cwd());
	});
});
