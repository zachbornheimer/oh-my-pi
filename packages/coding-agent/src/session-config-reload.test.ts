import { describe, expect, it } from "bun:test";
import type { Settings, SettingsReloadResult } from "./config/settings";
import { configReloadNotice } from "./session-config-reload";

type Notice = ReturnType<typeof configReloadNotice>;
type AppliedReloadResult = Exclude<SettingsReloadResult, { status: "rejected" }> & { status: "applied" };

function noticeFor(roles: ReturnType<Settings["getModelRoles"]>, result: SettingsReloadResult): Notice {
	return configReloadNotice({ getModelRoles: () => roles }, result);
}

function applied(overrides: Partial<AppliedReloadResult> = {}): AppliedReloadResult {
	return {
		status: "applied",
		changedPaths: [],
		restartRequiredPaths: [],
		recovered: false,
		...overrides,
	};
}

describe("configReloadNotice", () => {
	describe("rejected transactions", () => {
		it("reports the source location and retains the previous config", () => {
			const notice = noticeFor(
				{ default: "anthropic/claude" },
				{
					status: "rejected",
					changedPaths: [],
					restartRequiredPaths: [],
					recovered: false,
					error: { file: "/home/user/.omp/config.yml", line: 12, message: "invalid yaml" },
				},
			);

			expect(notice).toEqual({
				level: "error",
				message: "/home/user/.omp/config.yml:12: invalid yaml; previous config retained.",
			});
		});

		it("omits the line suffix when the error has no line", () => {
			const notice = noticeFor(
				{},
				{
					status: "rejected",
					changedPaths: [],
					restartRequiredPaths: [],
					recovered: false,
					error: { file: "/home/user/.omp/config.yml", message: "unreadable" },
				},
			);

			expect(notice).toEqual({
				level: "error",
				message: "/home/user/.omp/config.yml: unreadable; previous config retained.",
			});
		});

		it("renders an explicit line of zero instead of treating it as missing", () => {
			const notice = noticeFor(
				{},
				{
					status: "rejected",
					changedPaths: [],
					restartRequiredPaths: [],
					recovered: false,
					error: { file: "config.yml", line: 0, message: "bad" },
				},
			);

			expect(notice).toEqual({
				level: "error",
				message: "config.yml:0: bad; previous config retained.",
			});
		});

		it("stays an error even when restart-required paths are present", () => {
			const notice = noticeFor(
				{ default: "model/a" },
				{
					status: "rejected",
					changedPaths: ["modelRoles"],
					restartRequiredPaths: ["theme"],
					recovered: false,
					error: { file: "config.yml", line: 3, message: "bad" },
				},
			);

			expect(notice).toEqual({
				level: "error",
				message: "config.yml:3: bad; previous config retained.",
			});
		});

		it("does not read model roles", () => {
			let reads = 0;
			const notice = configReloadNotice(
				{
					getModelRoles: () => {
						reads++;
						return { default: "model/a" };
					},
				},
				{
					status: "rejected",
					changedPaths: [],
					restartRequiredPaths: [],
					recovered: false,
					error: { file: "config.yml", message: "bad" },
				},
			);

			expect(notice?.level).toBe("error");
			expect(reads).toBe(0);
		});
	});

	it("returns undefined for a deferred reload without inspecting the result", () => {
		let reads = 0;
		const notice = configReloadNotice(
			{
				getModelRoles: () => {
					reads++;
					return { default: "model/a" };
				},
			},
			{ status: "deferred", changedPaths: [], restartRequiredPaths: [], recovered: false },
		);

		expect(notice).toBeUndefined();
		expect(reads).toBe(0);
	});

	describe("applied reloads", () => {
		it("reports a generic reload when only non-role settings changed", () => {
			expect(noticeFor({ default: "secret/model" }, applied({ changedPaths: ["theme"] }))).toEqual({
				level: "info",
				message: "Config reloaded.",
			});
		});

		it("reports the selector of a changed role", () => {
			expect(
				noticeFor(
					{ default: "anthropic/claude", plan: "openai/gpt" },
					applied({ changedPaths: ["modelRoles.plan"] }),
				),
			).toEqual({
				level: "info",
				message: "Config reloaded: @plan → openai/gpt.",
			});
		});

		it("reports every role when the modelRoles setting itself changed", () => {
			expect(
				noticeFor(
					{ default: "anthropic/claude", smol: "anthropic/haiku" },
					applied({ changedPaths: ["modelRoles"] }),
				),
			).toEqual({
				level: "info",
				message: "Config reloaded: @default → anthropic/claude; @smol → anthropic/haiku.",
			});
		});

		it("lists only changed roles in configured role order", () => {
			expect(
				noticeFor(
					{ default: "opus", plan: "sonnet", smol: "haiku" },
					applied({ changedPaths: ["modelRoles.smol", "modelRoles.default"] }),
				),
			).toEqual({
				level: "info",
				message: "Config reloaded: @default → opus; @smol → haiku.",
			});
		});

		it("does not duplicate a role matched by both the parent and leaf paths", () => {
			expect(
				noticeFor({ default: "opus" }, applied({ changedPaths: ["modelRoles", "modelRoles.default"] })),
			).toEqual({
				level: "info",
				message: "Config reloaded: @default → opus.",
			});
		});

		it("falls back to a generic reload when the changed role is absent from effective roles", () => {
			expect(noticeFor({ default: "opus" }, applied({ changedPaths: ["modelRoles.removed"] }))).toEqual({
				level: "info",
				message: "Config reloaded.",
			});
		});

		it("reports restart-required paths as a warning", () => {
			expect(noticeFor({}, applied({ restartRequiredPaths: ["theme", "keybindings"] }))).toEqual({
				level: "warning",
				message: "Restart required: theme, keybindings.",
			});
		});

		it("combines reloaded roles and restart-required paths as a warning", () => {
			expect(
				noticeFor(
					{ default: "opus" },
					applied({
						changedPaths: ["modelRoles.default"],
						restartRequiredPaths: ["theme"],
					}),
				),
			).toEqual({
				level: "warning",
				message: "Config reloaded: @default → opus. Restart required: theme.",
			});
		});

		it("reports recovery when the previously invalid config is valid again", () => {
			expect(noticeFor({}, applied({ recovered: true }))).toEqual({
				level: "info",
				message: "Config valid again.",
			});
		});

		it("prefers the reloaded message over recovery when paths also changed", () => {
			expect(noticeFor({}, applied({ changedPaths: ["theme"], recovered: true }))).toEqual({
				level: "info",
				message: "Config reloaded.",
			});
		});

		it("combines recovery with restart-required paths as a warning", () => {
			expect(noticeFor({}, applied({ recovered: true, restartRequiredPaths: ["theme"] }))).toEqual({
				level: "warning",
				message: "Config valid again. Restart required: theme.",
			});
		});

		it("returns undefined when nothing observable changed", () => {
			expect(noticeFor({ default: "opus" }, applied())).toBeUndefined();
		});

		it("does not render role selectors for unrelated changed settings", () => {
			const notice = noticeFor(
				{ default: "secret/model", apiKey: "sk-secret" },
				applied({ changedPaths: ["apiKey"] }),
			);

			expect(notice).toEqual({ level: "info", message: "Config reloaded." });
			expect(notice?.message).not.toContain("secret");
		});
	});
});
