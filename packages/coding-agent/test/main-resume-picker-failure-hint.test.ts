import { expect, it, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { writeSessionFile } from "./helpers/Ucodingagen27";

it("names the picked session in the fatal recovery hint when opening it fails", async () => {
	using temp = TempDir.createSync("@omp-resume-hint-");
	const file = await writeSessionFile(temp, "picked-session");
	const picked = await readSessionInfo(file, new FileSessionStorage());
	const providers = new Set<Parameters<typeof postmortem.registerFatalRecoveryHint>[0]>();
	const register = vi.spyOn(postmortem, "registerFatalRecoveryHint").mockImplementation(provider => {
		providers.add(provider);
		return () => providers.delete(provider);
	});
	const open = vi.spyOn(SessionManager, "open").mockRejectedValue(new Error("out of memory"));
	let stderr = "";
	const errors = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	const auth = await AuthStorage.create(temp.join("auth.db"));
	try {
		const raw = ["--resume", "--print", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const parsed = parseArgs(raw);
		parsed.sessionDir = temp.path();

		await expect(
			runRootCommand(parsed, raw, {
				discoverAuthStorage: async () => auth,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				selectSession: async () => picked!,
			}),
		).rejects.toThrow("out of memory");

		// Named as soon as it is picked, and again by the fatal report.
		expect(Bun.stripANSI(stderr)).toContain('Resuming "prior work" (picked-session)');
		expect([...providers].map(provider => provider())).toEqual([
			{ label: 'Selected "prior work"', command: "omp --resume picked-session" },
		]);
	} finally {
		errors.mockRestore();
		open.mockRestore();
		register.mockRestore();
		auth.close();
	}
}, 15_000);
