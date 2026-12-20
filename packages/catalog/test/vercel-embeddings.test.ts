import { describe, expect, test } from "bun:test";
import { vercelAiGatewayModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const embeddings = [
	{
		id: "openai/text-embedding-3-small",
		type: "embedding",
		context_window: 0,
		max_tokens: 0,
		pricing: { input: "0.00000002" },
	},
	{ id: "openai/text-embedding-3-large", type: "embedding", context_window: 8191, pricing: { input: "0.00000013" } },
];

describe("Vercel embeddings discovery", () => {
	test.each([
		[undefined, "https://ai-gateway.vercel.sh/v1"],
		["https://gateway.example", "https://gateway.example/v1"],
		["https://gateway.example/v1/", "https://gateway.example/v1"],
	])("routes embeddings through the OpenAI API at %p", async (baseUrl, endpoint) => {
		const { fetch, calls } = listFetch(embeddings);
		const models = await discoverById(vercelAiGatewayModelManagerOptions({ baseUrl, fetch }));
		expect(calls.map(call => call.url)).toEqual([`${endpoint}/models`]);
		for (const [id, cost, contextWindow] of [
			["openai/text-embedding-3-small", 0.02, null],
			["openai/text-embedding-3-large", 0.13, 8191],
		] as const) {
			expect(models.get(id)).toMatchObject({
				id,
				provider: "vercel-ai-gateway",
				api: "openai-embeddings",
				kind: "embedding",
				baseUrl: endpoint,
				reasoning: false,
				supportsTools: false,
				input: ["text"],
				cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: null,
			});
		}
	});

	test("preserves chat tool-use filtering and the Anthropic endpoint", async () => {
		const { fetch } = listFetch([
			...embeddings,
			{
				id: "anthropic/claude-sonnet-4-5",
				type: "language",
				tags: ["tool-use", "vision", "reasoning"],
				context_window: 200000,
				max_tokens: 8192,
			},
			{ id: "chat-without-tools", type: "language", tags: [] },
			{ id: "image-only", type: "image" },
			{ id: "unknown-type" },
		]);
		const models = await discoverById(vercelAiGatewayModelManagerOptions({ fetch }));
		expect([...models.keys()]).toEqual([
			"anthropic/claude-sonnet-4-5",
			"openai/text-embedding-3-large",
			"openai/text-embedding-3-small",
		]);
		expect(models.get("anthropic/claude-sonnet-4-5")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://ai-gateway.vercel.sh",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 200000,
			maxTokens: 8192,
		});
	});
});
