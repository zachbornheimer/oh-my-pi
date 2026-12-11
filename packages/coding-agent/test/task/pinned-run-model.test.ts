import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgPinTaskModel } from "@oh-my-pi/pi-coding-agent/config/pinned-run-model";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSubagentInheritedRetryFallbackChain } from "@oh-my-pi/pi-coding-agent/task/executor";

function model(id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		api: "test-pin",
		provider: "llama.cpp",
		baseUrl: "http://127.0.0.1:8080/v1",
	} as ModelSpec<Api>) as Model<Api>;
}

const registry = {
	getAvailable: () => [model("one"), model("two")],
} as unknown as ModelRegistry;

describe("task run model pin", () => {
	it("does not inherit the default fallback chain", () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": { default: ["llama.cpp/two"] },
		});
		expect(cfgPinTaskModel.get(settings)).toBe(true);
		expect(resolveSubagentInheritedRetryFallbackChain(settings, registry, "task")).toBeUndefined();
	});

	it("keeps a chain configured for the task's own role", () => {
		const settings = Settings.isolated({
			"retry.fallbackChains": { task: ["llama.cpp/two"], default: ["llama.cpp/one"] },
		});
		expect(resolveSubagentInheritedRetryFallbackChain(settings, registry, "task")).toEqual(["llama.cpp/two"]);
	});

	it("inherits the default chain when the pin is off", () => {
		const settings = Settings.isolated({
			"models.pinTask": false,
			"retry.fallbackChains": { default: ["llama.cpp/two"] },
		});
		expect(resolveSubagentInheritedRetryFallbackChain(settings, registry, "task")).toEqual(["llama.cpp/two"]);
	});
});
