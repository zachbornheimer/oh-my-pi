import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { classifySettingReload } from "@oh-my-pi/pi-coding-agent/config/registry";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgProvidersMaxInFlightRequests, cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { acquireFileLock, getProjectAgentDir, logger } from "@oh-my-pi/pi-utils";
import { readYaml, useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";

const INVALID_LIMITS = "Provider request limits must be positive numbers";

describe("Settings layer refresh", () => {
	const box = useSettingsSandbox();
	let scopedProject: string;
	let bareProject: string;

	beforeEach(async () => {
		scopedProject = box.path("scoped");
		bareProject = box.path("bare");
		fs.mkdirSync(bareProject);
		await writeProjectSettings(scopedProject, { compaction: { enabled: false } });
	});

	const writeConfig = (settings: Record<string, unknown>) => writeYaml(box.configPath, settings);
	const init = (cwd = box.cwd) => Settings.init({ cwd, agentDir: box.agentDir });
	const writeProjectSettings = (project: string, settings: Record<string, unknown>) =>
		Bun.write(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify(settings));

	it("classifies live, request-boundary and unknown settings conservatively", () => {
		expect(classifySettingReload("temperature")).toBe("immediate");
		expect(classifySettingReload("modelRoles")).toBe("next-request");
		expect(classifySettingReload("retry.usageReservePct")).toBe("next-request");
		expect(classifySettingReload("unregistered.setting")).toBe("restart-required");
	});

	it("rejects malformed YAML and primitive documents, deduplicates rejection and announces recovery without values", async () => {
		await writeConfig({ temperature: 0.1 });
		const settings = await init();
		const results: unknown[] = [];
		settings.onReloadResult(result => results.push(result));
		await Bun.write(box.configPath, "temperature: [secret-token\n");
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(results).toHaveLength(1);
		expect(JSON.stringify(results)).not.toContain("secret-token");
		expect(results[0]).toMatchObject({ status: "rejected", error: { file: box.configPath } });
		expect((results[0] as { error: { line?: number } }).error.line).toBeGreaterThan(0);
		await Bun.write(box.configPath, "42\n");
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(cfgTemperature.get(settings)).toBe(0.1);
		await writeConfig({ temperature: 0.2 });
		await settings.reloadFromDisk();
		expect(results.at(-1)).toMatchObject({ status: "applied", changedPaths: ["temperature"], recovered: true });
	});

	it("retains startup-only and unknown active values while adopting live changes", async () => {
		await writeConfig({ temperature: 0.1, autoResume: false, futureOption: "first" });
		const settings = await init();
		const results: unknown[] = [];
		settings.onReloadResult(result => results.push(result));
		await writeConfig({ temperature: 0.2, autoResume: true, futureOption: "next" });
		await settings.reloadFromDisk();
		expect(cfgTemperature.get(settings)).toBe(0.2);
		expect(settings.mirrorState().global).toMatchObject({ autoResume: false, futureOption: "first" });
		expect(results.at(-1)).toMatchObject({ status: "applied", restartRequiredPaths: ["autoResume", "futureOption"] });
		cfgTemperature.set(settings, 0.3);
		await settings.flush();
		expect(cfgTemperature.get(settings)).toBe(0.3);
		expect(settings.mirrorState().global).toMatchObject({ autoResume: false, futureOption: "first" });
		expect(await readYaml(box.configPath)).toMatchObject({
			autoResume: true,
			futureOption: "next",
			temperature: 0.3,
		});
	});

	it("reports unchanged active state for a restart-only edit", async () => {
		await writeConfig({ autoResume: false });
		const settings = await init();
		const results: unknown[] = [];
		settings.onReloadResult(result => results.push(result));
		await writeConfig({ autoResume: true });
		await settings.reloadFromDisk();
		expect(results.at(-1)).toMatchObject({
			status: "unchanged",
			changedPaths: [],
			restartRequiredPaths: ["autoResume"],
		});
		expect(settings.mirrorState().global.autoResume).toBe(false);
	});

	it("defers manual reload through overlays and lets only the last busy session adopt the newest candidate", async () => {
		await writeConfig({ temperature: 0.1, modelRoles: { smol: "mock/first" } });
		const settings = await init();
		const first = settings.overlay({ temperature: 0.7 });
		const second = settings.overlay({});
		const results: unknown[] = [];
		first.onReloadResult(result => results.push(result));
		first.setReloadDeferred(true);
		second.setReloadDeferred(true);
		await writeConfig({ temperature: 0.2, modelRoles: { smol: "mock/second" } });
		await first.reloadFromDisk({ includeParents: true });
		expect(results.at(-1)).toMatchObject({ status: "deferred", changedPaths: [] });
		first.setReloadDeferred(false);
		await first.flushPendingReload();
		expect(settings.getModelRole("smol")).toBe("mock/first");
		await writeConfig({ temperature: 0.3, modelRoles: { smol: "mock/latest" } });
		await second.flushPendingReload();
		expect(settings.getModelRole("smol")).toBe("mock/latest");
		expect(cfgTemperature.get(first)).toBe(0.7);
		expect(cfgTemperature.get(settings)).toBe(0.3);
		second.setReloadDeferred(false);
	});

	it("rejects the full cross-layer candidate even when a runtime override masks the invalid value", async () => {
		await writeConfig({ temperature: 0.1, modelRoles: { smol: "mock/first" } });
		const settings = await init();
		cfgCompactionEnabled.override(settings, true);
		await writeConfig({ temperature: 0.4, modelRoles: { smol: "mock/second" } });
		await writeProjectSettings(box.cwd, { compaction: { enabled: "wrong" } });
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(cfgTemperature.get(settings)).toBe(0.1);
		expect(settings.getModelRole("smol")).toBe("mock/first");
	});

	it("keeps requests running on the last good config when a deferred edit becomes invalid", async () => {
		await writeConfig({ temperature: 0.1 });
		const settings = await init();
		settings.setReloadDeferred(true);
		await writeConfig({ temperature: 0.2 });
		await settings.reloadFromDisk();
		await Bun.write(box.configPath, "temperature: [\n");
		await settings.flushPendingReload();
		expect(cfgTemperature.get(settings)).toBe(0.1);
		settings.setReloadDeferred(false);
	});

	it("reports only unmasked effective changes to overlay subscribers", async () => {
		await writeConfig({ temperature: 0.1 });
		const settings = await init();
		const overlay = settings.overlay({ temperature: 0.7 });
		const results: unknown[] = [];
		overlay.onReloadResult(result => results.push(result));
		await writeConfig({ temperature: 0.2 });
		await settings.reloadFromDisk();
		expect(results.at(-1)).toMatchObject({ status: "applied", changedPaths: [] });
	});

	it("separates leases for sessions sharing the exact same Settings instance", async () => {
		await writeConfig({ temperature: 0.1 });
		const settings = await init();
		const first = {},
			second = {};
		settings.setReloadDeferred(true, first);
		settings.setReloadDeferred(true, second);
		await writeConfig({ temperature: 0.2 });
		await settings.reloadFromDisk();
		settings.setReloadDeferred(false, first);
		await settings.flushPendingReload(first);
		expect(cfgTemperature.get(settings)).toBe(0.1);
		await settings.flushPendingReload(second);
		expect(cfgTemperature.get(settings)).toBe(0.2);
		settings.setReloadDeferred(false, second);
	});

	it("rejects a mixed valid and wrong-type candidate without adopting either field", async () => {
		await writeConfig({ temperature: 0.1, compaction: { enabled: false } });
		const settings = await init();
		await writeConfig({ temperature: 0.8, compaction: { enabled: "yes" } });
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(cfgTemperature.get(settings)).toBe(0.1);
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
	});

	it("refuses a re-scope or reload whose settings fail validation, keeping the previous layers through a merging save", async () => {
		await writeConfig({ providers: { maxInFlightRequests: { openai: 2 } } });
		await writeProjectSettings(bareProject, { providers: { maxInFlightRequests: { openai: -1 } } });
		const settings = await init(scopedProject);
		let notified = false;
		cfgCompactionEnabled.listen(settings, () => {
			notified = true;
		});
		await expect(settings.reloadForCwd(bareProject)).rejects.toThrow(INVALID_LIMITS);
		await Promise.resolve();
		expect(settings.getCwd()).toBe(path.normalize(scopedProject));
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
		expect(notified).toBe(false);

		await writeConfig({ providers: { maxInFlightRequests: { openai: 0 } } });
		await expect(settings.reloadFromDisk()).rejects.toThrow(INVALID_LIMITS);
		cfgTemperature.set(settings, 0.5);
		await settings.flush();
		expect(cfgProvidersMaxInFlightRequests.get(settings)).toEqual({ openai: 2 });
		expect(cfgTemperature.get(settings)).toBe(0.5);
		// The file keeps the external edit for the user to fix, merged with the save.
		expect(await readYaml(box.configPath)).toEqual({
			providers: { maxInFlightRequests: { openai: 0 } },
			temperature: 0.5,
		});
	});

	it("reloads the persisted layers behind an overlay only when asked, keeping its own overrides", async () => {
		await writeConfig({ modelRoles: { review: "mock/target" }, temperature: 0.1 });
		const settings = await Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir });
		const overlay = settings.overlay({ temperature: 0.7 });
		await writeConfig({ temperature: 0.2 });
		await overlay.reloadFromDisk();
		expect(overlay.getModelRole("review")).toBe("mock/target");

		await overlay.reloadFromDisk({ includeParents: true });
		expect(overlay.getModelRole("review")).toBeUndefined();
		expect(cfgTemperature.get(settings)).toBe(0.2);
		expect(cfgTemperature.get(overlay)).toBe(0.7);
	});

	it("keeps global writes made while a save waits on the lock live and persists them next without a stale-edit warning", async () => {
		await writeConfig({ compaction: { enabled: false } });
		const settings = await init();
		const warn = spyOn(logger, "warn");
		const seen: [string, unknown][] = [];
		settings.onEffectiveChange([cfgTemperature, cfgCompactionEnabled, cfgProvidersMaxInFlightRequests], setting => {
			seen.push([setting.id, setting.get(settings)]);
		});

		// Another writer holds config.yml's lock: the save snapshots its pending write, then waits.
		const lock = await acquireFileLock(box.configPath);
		cfgTemperature.set(settings, 0.5);
		const saving = settings.flush();
		cfgCompactionEnabled.unset(settings);
		cfgProvidersMaxInFlightRequests.set(settings, { openai: 3 });
		cfgTemperature.set(settings, 0.7);
		lock.release();
		await saving;
		expect(cfgCompactionEnabled.get(settings)).toBe(true);
		expect(cfgProvidersMaxInFlightRequests.get(settings)).toEqual({ openai: 3 });
		expect(cfgTemperature.get(settings)).toBe(0.7);

		await settings.flush();
		expect(seen).toEqual([
			["temperature", 0.5],
			["compaction.enabled", true],
			["providers.maxInFlightRequests", { openai: 3 }],
			["temperature", 0.7],
		]);
		expect(warn).not.toHaveBeenCalled();
		expect(await readYaml(box.configPath)).toEqual({
			temperature: 0.7,
			providers: { maxInFlightRequests: { openai: 3 } },
		});
	});

	// Root ignores directory permissions and Windows ignores POSIX modes, so the save could not fail.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reloads over a save that fails, keeping the unsaved change live until a later save lands",
		async () => {
			// config.yml is a symlink into a read-only directory (e.g. a Nix store file).
			const storeConfig = box.path("store", "config.yml");
			await writeYaml(storeConfig, { temperature: 0.1, modelRoles: { default: "openai/base" } });
			fs.symlinkSync(storeConfig, box.configPath);
			fs.chmodSync(path.dirname(storeConfig), 0o555);
			const settings = await init();
			const expectLive = () => {
				expect(cfgTemperature.get(settings)).toBe(0.5);
				expect(settings.getModelRole("default")).toBe("openai/session");
				expect(settings.getProjectModelRole("slow")).toBe("openai/project");
			};
			try {
				cfgTemperature.set(settings, 0.5);
				settings.setModelRole("default", "openai/session");
				settings.setProjectModelRole("slow", "openai/project");
				await expect(settings.flush()).rejects.toThrow();

				// Every later reload (task preflight) must still succeed with the in-memory values.
				await settings.reloadFromDisk();
				await settings.reloadFromDisk();
				expectLive();

				fs.chmodSync(path.dirname(storeConfig), 0o755);
				await settings.reloadFromDisk();
				expect(await readYaml(storeConfig)).toEqual({
					temperature: 0.5,
					modelRoles: { default: "openai/session" },
				});
				expectLive();
			} finally {
				fs.chmodSync(path.dirname(storeConfig), 0o755);
			}
		},
	);

	it("rejects malformed global config before flushing pending writes and preserves it for repair", async () => {
		const globalConfig = { temperature: 0.1, compaction: { enabled: false }, modelRoles: { default: "openai/base" } };
		await writeConfig(globalConfig);
		const settings = await init();
		cfgTemperature.set(settings, 0.5);
		await Bun.write(box.configPath, "temperature: [\n");
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(cfgTemperature.get(settings)).toBe(0.5);
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
		expect(settings.getModelRole("default")).toBe("openai/base");
		expect(await Bun.file(box.configPath).text()).toBe("temperature: [\n");
		await writeConfig(globalConfig);
		await settings.reloadFromDisk();
		expect(await readYaml(box.configPath)).toEqual({ ...globalConfig, temperature: 0.5 });
	});

	it("rejects malformed project config before flushing pending roles and preserves it for repair", async () => {
		const projectConfig = path.join(getProjectAgentDir(box.cwd), "config.yml");
		await writeYaml(projectConfig, { modelRoles: { plan: "openai/plan" } });
		const settings = await init();
		settings.setProjectModelRole("slow", "openai/project");
		await Bun.write(projectConfig, "modelRoles: [\n");
		await expect(settings.reloadFromDisk()).rejects.toThrow();
		expect(settings.getProjectModelRole("plan")).toBe("openai/plan");
		expect(settings.getProjectModelRole("slow")).toBe("openai/project");
		expect(await Bun.file(projectConfig).text()).toBe("modelRoles: [\n");
		await writeYaml(projectConfig, { modelRoles: { plan: "openai/plan" } });
		await settings.reloadFromDisk();
		expect(await readYaml(projectConfig)).toEqual({ modelRoles: { plan: "openai/plan", slow: "openai/project" } });
	});

	it("notifies listeners when a reload only reorders a precedence-sensitive record", async () => {
		await writeConfig({ edit: { modelVariants: { claude: "patch", sonnet: "replace" } } });
		const settings = await init();
		const seen: string[][] = [];
		cfgEditModelVariants.listen(settings, value => {
			seen.push(Object.keys(value));
		});

		await writeConfig({ edit: { modelVariants: { sonnet: "replace", claude: "patch" } } });
		await settings.reloadFromDisk();
		await Promise.resolve();
		expect(seen).toEqual([["sonnet", "claude"]]);
	});

	it("never leaves a re-scoped instance on the previous project's layer when a reload overlaps", async () => {
		const settings = await init(scopedProject);
		for (let round = 0; round < 4; round++) {
			await settings.reloadForCwd(scopedProject);
			expect(cfgCompactionEnabled.get(settings)).toBe(false);

			await Promise.all([settings.reloadFromDisk(), settings.reloadForCwd(bareProject)]);
			expect(settings.getCwd()).toBe(path.normalize(bareProject));
			expect(cfgCompactionEnabled.get(settings)).toBe(true);
		}
	});

	it("drops a pinned default once a reloaded or cloned scope configures the setting", async () => {
		const settings = await init();
		cfgCompactionEnabled.pinDefault(settings);
		expect(cfgCompactionEnabled.provenance(settings)).toBe("runtime");

		const clone = await settings.cloneForCwd(scopedProject);
		expect(cfgCompactionEnabled.get(clone)).toBe(false);
		expect(cfgCompactionEnabled.provenance(clone)).toBe("project");

		await writeConfig({ compaction: { enabled: false } });
		await settings.reloadFromDisk();
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
		expect(cfgCompactionEnabled.provenance(settings)).toBe("global");
	});
});
