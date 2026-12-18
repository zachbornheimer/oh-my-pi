import { describe, expect, test } from "bun:test";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";

describe("Vercel Token Pass provider", () => {
	test("serves the authored static roster without discovering the metered Gateway catalog", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === "vercel-token-pass");
		expect(descriptor).toBeDefined();
		const options = descriptor?.createModelManagerOptions({
			apiKey: "k",
			baseUrl: "https://ai-gateway.vercel.sh",
		});
		expect(options?.fetchDynamicModels).toBeUndefined();
		expect(options?.staticModels?.map(model => model.id)).toEqual([
			"deepseek/deepseek-v4.1-flash",
			"zai/glm-5.3",
		]);
		expect(options?.staticModels?.map(model => model.baseUrl)).toEqual([
			"https://ai-gateway.vercel.sh/v1",
			"https://ai-gateway.vercel.sh/v1",
		]);
	});
});
