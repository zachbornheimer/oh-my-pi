import * as path from "node:path";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { cfgRetryFallbackChains, cfgRetryMaxRetries } from "../../src/session/settings";
import {
	bundled,
	emptyUsage,
	errorStream,
	GPT4O,
	HAIKU,
	MINI,
	sel,
	SONNET,
	textStream,
	turn,
	scriptedAgent,
	useRetryFallbackHarness,
} from "../helpers/retry-fallback-harness";

describe("config reload at session request boundaries", () => {
	const h = useRetryFallbackHarness();

	it("keeps the in-flight role and thinking stable, then applies both before the next prompt", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const run = h.fallback({
			roles: { slow: `${SONNET}:low` },
			session: { modelRole: "slow", thinkingLevel: Effort.Low },
			respond: (model, { attempt }) => {
				if (attempt > 0 || sel(model) !== SONNET) return textStream(model, "done");
				const stream = new AssistantMessageEventStream();
				started.resolve();
				void finish.promise.then(() => {
					const message = {
						role: "assistant" as const,
						content: [{ type: "text" as const, text: "done" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: emptyUsage(),
						stopReason: "stop" as const,
						timestamp: Date.now(),
					};
					stream.push({ type: "done", reason: "stop", message });
					stream.end();
				});
				return stream;
			},
		});
		const first = turn(run.session, "first");
		await started.promise;
		run.settings.setModelRole("slow", `${HAIKU}:high`);
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(run.session.thinkingLevel).toBe(Effort.Low);
		finish.resolve();
		await first;
		await turn(run.session, "second");
		expect(run.requested).toEqual([SONNET, HAIKU]);
		expect(run.session.thinkingLevel).toBe(Effort.High);
	});

	it("drains staged settings before resolving the role", async () => {
		const agentDir = path.join(h.tempDir.path(), "reload-agent");
		const configPath = path.join(agentDir, "config.yml");
		const config = (role: string) => JSON.stringify({ compaction: { enabled: false }, modelRoles: { slow: role } });
		await Bun.write(configPath, config(SONNET));
		const settings = await Settings.init({ agentDir, cwd: h.tempDir.path() });
		const run = h.fallback({ session: { settings, modelRole: "slow" } });
		settings.setReloadDeferred(true);
		await Bun.write(configPath, config(HAIKU));
		await settings.reloadFromDisk();
		expect(settings.getModelRole("slow")).toBe(SONNET);
		settings.setReloadDeferred(false);
		await turn(run.session);
		expect(run.requested).toEqual([HAIKU]);
	});

	it.each([undefined, null])(
		"keeps a concrete selection pinned even when initially equal to a role (%s)",
		async modelRole => {
			const run = h.fallback({ roles: { slow: SONNET, default: SONNET }, session: { modelRole } });
			run.settings.setModelRole("slow", HAIKU);
			run.settings.setModelRole("default", MINI);
			await turn(run.session);
			expect(run.requested).toEqual([SONNET]);
		},
	);

	it("keeps the original retry policy, chain and role assignment until the next prompt", async () => {
		const run = h.fallback({
			chains: [MINI, GPT4O],
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET) {
					cfgRetryFallbackChains.override(run.settings, { default: [HAIKU] });
					if (run.requested.length === 1) cfgRetryMaxRetries.override(run.settings, 0);
					run.settings.setModelRole("default", HAIKU);
					return errorStream(model, { errorMessage: "503 overloaded_error" });
				}
				if (sel(model) === MINI) return errorStream(model, { errorMessage: "503 overloaded_error" });
				return textStream(model, `done:${attempt}`);
			},
		});
		await turn(run.session, "first");
		expect(run.requested).toEqual([SONNET, MINI, GPT4O]);
		await run.session.setModel(bundled(SONNET));
		await turn(run.session, "second");
		expect(run.requested).toEqual([SONNET, MINI, GPT4O, SONNET]);
		cfgRetryMaxRetries.override(run.settings, 8);
		run.settings.setModelRole("default", SONNET);
		await turn(run.session, "third");
		expect(run.requested).toEqual([SONNET, MINI, GPT4O, SONNET, SONNET, HAIKU]);
	});

	it("keeps a retry chain frozen when a steer is dequeued during the saga", async () => {
		const run = h.fallback({
			chains: [MINI, GPT4O],
			respond: model =>
				sel(model) === SONNET || sel(model) === MINI
					? errorStream(model, { errorMessage: "503 overloaded_error" })
					: textStream(model, "done"),
		});
		let queued = false;
		run.session.subscribe(event => {
			if (event.type !== "auto_retry_start" || queued) return;
			queued = true;
			cfgRetryFallbackChains.override(run.settings, { default: [HAIKU] });
			run.agent.steer({ role: "user", content: "queued detail", timestamp: Date.now() });
		});
		await turn(run.session);
		expect(run.requested).toEqual([SONNET, MINI, GPT4O]);
	});

	it("preserves an unchanged role's pinned fallback", async () => {
		const run = h.fallback({
			roles: { slow: SONNET },
			chains: { slow: [MINI] },
			session: { modelRole: "slow" },
			settings: { "retry.fallbackRevertPolicy": "never" },
			respond: { [SONNET]: { throw: "503 overloaded_error" } },
		});
		await turn(run.session, "first");
		run.settings.setModelRole("slow", SONNET);
		await turn(run.session, "second");
		expect(run.requested).toEqual([SONNET, MINI, MINI]);
	});

	it("follows manual role cycling, but a literal selection detaches even on the same model", async () => {
		const run = h.fallback({ roles: { slow: SONNET, smol: HAIKU }, session: { modelRole: "slow" } });
		await run.session.cycleRoleModels(["slow", "smol"]);
		run.settings.setModelRole("smol", MINI);
		await turn(run.session, "role follows");
		expect(run.requested).toEqual([MINI]);
		await run.session.setModel(bundled(MINI));
		run.settings.setModelRole("smol", GPT4O);
		await turn(run.session, "literal stays");
		expect(run.requested).toEqual([MINI, MINI]);
	});

	it("restores explicit role provenance and its resolution receipt on resume", async () => {
		const run = h.fallback({ roles: { slow: SONNET }, session: { modelRole: "slow" } });
		run.settings.setModelRole("slow", HAIKU);
		const resumed = scriptedAgent(bundled(SONNET));
		const session = h.session({ agent: resumed.agent, settings: run.settings, sessionManager: run.sessionManager });
		await turn(session);
		expect(resumed.requested).toEqual([HAIKU]);
	});

	it("lets an explicit literal override stored role provenance on resume", async () => {
		const run = h.fallback({ roles: { slow: SONNET }, session: { modelRole: "slow" } });
		run.settings.setModelRole("slow", HAIKU);
		const resumed = scriptedAgent(bundled(SONNET));
		const session = h.session({
			agent: resumed.agent,
			settings: run.settings,
			sessionManager: run.sessionManager,
			modelRole: null,
		});
		await turn(session);
		expect(resumed.requested).toEqual([SONNET]);
	});

	it("rejects an unavailable role without changing the active model", async () => {
		const run = h.fallback({ roles: { slow: SONNET }, session: { modelRole: "slow" } });
		run.settings.setModelRole("slow", "missing/nonexistent");
		await expect(run.session.prompt("must not dispatch")).rejects.toThrow("Model role @slow is unavailable");
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(run.requested).toEqual([]);
	});

	it("loads a models.yml edit before judging a reassigned role unavailable", async () => {
		const modelsPath = path.join(h.tempDir.path(), "late-models.yml");
		h.registry = new ModelRegistry(h.authStorage, modelsPath);
		const run = h.fallback({ session: { modelRole: "default" } });
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					gw: {
						baseUrl: "http://127.0.0.1:1/v1",
						apiKey: "test-key",
						api: "openai-completions",
						models: [{ id: "added-later" }],
					},
				},
			}),
		);
		run.settings.setModelRole("default", "gw/added-later");
		await turn(run.session);
		expect(run.requested).toEqual(["gw/added-later"]);
	});
	it("restores literal provenance when navigating to a different branch in the same session", async () => {
		const run = h.fallback({ roles: { slow: SONNET }, session: { modelRole: "slow" } });
		await run.session.setModel(bundled(SONNET));
		const literalLeaf = run.sessionManager.getLeafId()!;
		run.sessionManager.appendCustomEntry("model-role-binding", { role: "slow", resolution: "old" });
		// Restore the explicitly role-bound branch in the existing controls.
		run.sessionManager.branch(run.sessionManager.getLeafId()!);
		await turn(run.session, "role branch");
		run.sessionManager.branch(literalLeaf);
		run.settings.setModelRole("slow", HAIKU);
		await turn(run.session, "literal branch");
		expect(run.requested).toEqual([SONNET, SONNET]);
	});

	it("captures the installed role receipt before asynchronous model metadata refresh", async () => {
		const run = h.fallback({ roles: { slow: SONNET }, session: { modelRole: "slow" } });
		const registry = run.session.modelRegistry;
		const refresh = registry.refreshSelectedModelMetadata.bind(registry);
		let edited = false;
		registry.refreshSelectedModelMetadata = async model => {
			if (!edited && sel(model) === HAIKU) {
				edited = true;
				run.settings.setModelRole("slow", MINI);
			}
			return refresh(model);
		};
		run.settings.setModelRole("slow", HAIKU);
		await turn(run.session, "install first edit");
		await turn(run.session, "follow second edit");
		expect(run.requested).toEqual([HAIKU, MINI]);
	});

	it("respects an explicit retry disable inside a captured prompt", async () => {
		const run = h.fallback({
			chains: [MINI],
			respond: model => {
				run.session.setAutoRetryEnabled(false);
				return errorStream(model, { errorMessage: "503 overloaded_error" });
			},
		});
		await turn(run.session);
		expect(run.requested).toEqual([SONNET]);
	});
});
