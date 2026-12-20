import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { configReloadNotice } from "@oh-my-pi/pi-coding-agent/session-config-reload";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const first = createMockModel({ provider: "mock", id: "reload-first", handler: { content: ["first"] } });
const second = createMockModel({ provider: "mock", id: "reload-second", handler: { content: ["second"] } });
const selector = (id: string) => `mock/${id}`;

// This exercises SDK composition, not a standalone Settings or ModelControls fake.
describe("SDK configuration reload", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	async function start(selection: "role" | "literal" | "deferred-role" | "implicit-default") {
		kit = new LeanSessionKit("pi-sdk-config-reload-", { keys: ["mock"] });
		const config = kit.dir.join("config.yml");
		await Bun.write(
			config,
			`modelRoles:\n  slow: ${selector(first.model.id)}\n  default: ${selector(first.model.id)}\ntemperature: 0.1\n`,
		);
		const settings = await Settings.loadIsolated({ cwd: kit.dir.path(), agentDir: kit.dir.path() });
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([first.model, second.model]);
		vi.spyOn(kit.modelRegistry, "getAll").mockReturnValue([first.model, second.model]);
		vi.spyOn(kit.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => model);
		const session = await kit.start({
			settings,
			...(selection === "deferred-role"
				? { model: undefined, modelPattern: "@slow" }
				: selection === "implicit-default"
					? { model: undefined }
					: { model: first.model, modelRole: selection === "role" ? "slow" : undefined }),
			getApiKey: async () => "test-key",
			cacheWarming: "off",
		});
		session.agent.streamFn = first.stream;
		return { session, settings, config };
	}

	it.each(["role", "deferred-role", "implicit-default"] as const)(
		"follows a changed %s selection on the next real request",
		async selection => {
			const { session, settings, config } = await start(selection);
			expect(session.model?.id).toBe(first.model.id);
			await Bun.write(
				config,
				`modelRoles:\n  slow: ${selector(second.model.id)}\n  default: ${selector(second.model.id)}\n`,
			);
			await settings.reloadFromDisk();
			expect(session.model?.id).toBe(first.model.id);
			await session.prompt("hello");
			await session.waitForIdle();
			expect(session.model?.id).toBe(second.model.id);
		},
	);

	it("keeps an explicit literal pinned even when it initially equals a role", async () => {
		const { session, settings, config } = await start("literal");
		await Bun.write(
			config,
			`modelRoles:\n  default: ${selector(second.model.id)}\n  slow: ${selector(second.model.id)}\n`,
		);
		await settings.reloadFromDisk();
		await session.prompt("hello");
		await session.waitForIdle();
		expect(session.model?.id).toBe(first.model.id);
	});

	it("retains in-flight settings and adopts deferred disk edits before the next request", async () => {
		const { session, settings, config } = await start("role");
		const opened = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const blocked = createMockModel({
			provider: "mock",
			id: first.model.id,
			handler: async () => {
				opened.resolve();
				await finish.promise;
				return { content: ["done"] };
			},
		});
		session.agent.streamFn = blocked.stream;
		const pending = session.prompt("first request");
		try {
			await opened.promise;
			await Bun.write(config, `modelRoles:\n  slow: ${selector(second.model.id)}\ntemperature: 0.7\n`);
			await settings.reloadFromDisk();
			expect(cfgTemperature.get(settings)).toBe(0.1);
			expect(session.model?.id).toBe(first.model.id);
		} finally {
			finish.resolve();
			await pending;
		}
		await session.waitForIdle();
		session.agent.streamFn = first.stream;
		await session.prompt("second request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(second.model.id);
		expect(cfgTemperature.get(settings)).toBe(0.7);
	});

	it.each(["credentials", "role", "cost-cap", "abort"] as const)(
		"releases a %s preflight lease for this session and a Settings-sharing session",
		async failure => {
			const { session, settings, config } = await start("role");
			const sibling = await kit!.start({ settings, model: first.model, cacheWarming: "off" });
			sibling.agent.streamFn = first.stream;
			if (failure === "credentials") {
				vi.spyOn(kit!.modelRegistry, "getApiKey").mockResolvedValue(undefined);
				await expect(session.prompt("rejected")).rejects.toThrow("No API key");
			} else if (failure === "role") {
				await Bun.write(config, "modelRoles:\n  slow: mock/unavailable\n");
				await settings.reloadFromDisk();
				await expect(session.prompt("rejected")).rejects.toThrow("Model role @slow is unavailable");
			} else if (failure === "cost-cap") {
				vi.spyOn(session.costGate, "check").mockReturnValue({ spent: 1, cap: 1, message: "Cost cap reached" });
				await session.prompt("refused");
			} else {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				vi.spyOn(kit!.modelRegistry, "getApiKey").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					return "test-key";
				});
				const pending = session.prompt("dropped");
				await entered.promise;
				await session.abort();
				release.resolve();
				await pending;
			}
			vi.restoreAllMocks();
			vi.spyOn(kit!.modelRegistry, "getAvailable").mockReturnValue([first.model, second.model]);
			vi.spyOn(kit!.modelRegistry, "getAll").mockReturnValue([first.model, second.model]);
			vi.spyOn(kit!.modelRegistry, "getApiKey").mockResolvedValue("test-key");
			await Bun.write(config, `modelRoles:\n  slow: ${selector(first.model.id)}\ntemperature: 0.7\n`);
			await settings.reloadFromDisk();
			expect(cfgTemperature.get(settings)).toBe(0.7);
			await sibling.prompt("sibling adopts reload");
			await sibling.waitForIdle();
			await session.prompt("rejected session recovers");
			await session.waitForIdle();
			expect(cfgTemperature.get(session.settings)).toBe(0.7);
			expect(cfgTemperature.get(sibling.settings)).toBe(0.7);
		},
	);

	it("does not release an active session's lease when a sharing session rejects preflight", async () => {
		const { session, settings, config } = await start("role");
		const sibling = await kit!.start({ settings, model: first.model, cacheWarming: "off" });
		const opened = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		session.agent.streamFn = createMockModel({
			provider: "mock",
			id: first.model.id,
			handler: async () => {
				opened.resolve();
				await finish.promise;
				return { content: ["done"] };
			},
		}).stream;
		const pending = session.prompt("active request");
		try {
			await opened.promise;
			vi.spyOn(sibling.costGate, "check").mockReturnValue({ spent: 1, cap: 1, message: "Cost cap reached" });
			await sibling.prompt("refused");
			await Bun.write(config, `modelRoles:\n  slow: ${selector(first.model.id)}\ntemperature: 0.8\n`);
			await settings.reloadFromDisk();
			expect(cfgTemperature.get(settings)).toBe(0.1);
		} finally {
			finish.resolve();
			await pending;
		}
		await session.waitForIdle();
		await settings.flushPendingReload();
		expect(cfgTemperature.get(settings)).toBe(0.8);
	});

	it("keeps the last valid configuration after an atomic invalid replacement and recovers", async () => {
		const { session, settings, config } = await start("role");
		await Bun.write(`${config}.new`, "modelRoles: [\n");
		await fs.rename(`${config}.new`, config);
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(settings.getModelRole("slow")).toBe(selector(first.model.id));
		expect(session.model?.id).toBe(first.model.id);
		await Bun.write(`${config}.new`, `modelRoles:\n  slow: ${selector(second.model.id)}\n`);
		await fs.rename(`${config}.new`, config);
		await settings.reloadFromDisk();
		await session.prompt("recovered request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(second.model.id);
	});

	it("reports restart-only edits without claiming they are active", () => {
		const notice = configReloadNotice(Settings.isolated(), {
			status: "unchanged",
			changedPaths: [],
			restartRequiredPaths: ["shellPath"],
			recovered: false,
		});
		expect(notice).toEqual({ level: "warning", message: "Restart required: shellPath." });
	});
});
