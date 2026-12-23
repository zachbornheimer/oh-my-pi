// Characterization of providers/openai-completions.ts as it behaves today: the exported Gemini-signature
// envelope helpers, progress-chunk detection, usage parsing, message conversion, and one streamed round trip.
import { describe, expect, it } from "bun:test";
import {
	completionsDropsOwnThinking,
	convertMessages,
	dropToolCallReasoningDetail,
	geminiToolCallExtraContent,
	geminiToolCallFunctionSignature,
	getReasoningOpaqueReplay,
	isLiteLLMThinkingSignature,
	isOpenAICompletionsProgressChunk,
	parseChunkUsage,
	rawGeminiToolCallSignature,
	storeGeminiToolCallSignature,
} from "./openai-completions";
import {
	assistantMessage,
	completionsModel,
	deltaStream,
	genericCompat,
	runStream,
	toolResult,
	userContext,
} from "../../test/helpers/tai8";

describe("Gemini tool-call signature envelope", () => {
	it("stores nothing when the call carries no signature", () => {
		expect(storeGeminiToolCallSignature(undefined)).toBeUndefined();
		expect(storeGeminiToolCallSignature({ function: { name: "read" } })).toBeUndefined();
		expect(storeGeminiToolCallSignature({ extra_content: { google: { thought_signature: "" } } })).toBeUndefined();
	});

	it("stores a per-call signature under perCall, preferring google over vertex", () => {
		const stored = storeGeminiToolCallSignature({
			extra_content: { vertex: { thought_signature: "v" }, google: { thought_signature: "g" } },
		});
		expect(JSON.parse(stored!)).toEqual({ perCall: { google: { thought_signature: "g" } } });
	});

	it("stores a function-level and a per-call signature together", () => {
		const stored = storeGeminiToolCallSignature({
			function: { thought_signature: "fn" },
			extra_content: { vertex: { thought_signature: "v" } },
		});
		expect(JSON.parse(stored!)).toEqual({ perCall: { vertex: { thought_signature: "v" } }, function: "fn" });
	});

	it("reads extra_content and the function signature back out of the envelope", () => {
		const stored = storeGeminiToolCallSignature({
			function: { thought_signature: "fn" },
			extra_content: { google: { thought_signature: "g" } },
		});
		expect(geminiToolCallExtraContent(stored)).toEqual({ google: { thought_signature: "g" } });
		expect(geminiToolCallFunctionSignature(stored)).toBe("fn");
		expect(rawGeminiToolCallSignature(stored)).toBe("g");
	});

	it("wraps a raw non-JSON signature as a google extra_content", () => {
		expect(geminiToolCallExtraContent("raw-signature")).toEqual({ google: { thought_signature: "raw-signature" } });
		expect(geminiToolCallFunctionSignature("raw-signature")).toBeUndefined();
		expect(rawGeminiToolCallSignature("raw-signature")).toBe("raw-signature");
	});

	it("reads nothing from an absent signature", () => {
		expect(geminiToolCallExtraContent(undefined)).toBeUndefined();
		expect(geminiToolCallExtraContent("")).toBeUndefined();
		expect(geminiToolCallFunctionSignature(undefined)).toBeUndefined();
		expect(rawGeminiToolCallSignature(undefined)).toBeUndefined();
	});

	it("falls back to the function signature when there is no per-call one", () => {
		const stored = JSON.stringify({ function: "fn-only" });
		expect(geminiToolCallExtraContent(stored)).toBeUndefined();
		expect(rawGeminiToolCallSignature(stored)).toBe("fn-only");
	});

	it("drops an encrypted reasoning detail but keeps the function and message signatures", () => {
		const encrypted = { type: "reasoning.encrypted", data: "blob" };
		expect(dropToolCallReasoningDetail(JSON.stringify({ perCall: encrypted }))).toBeUndefined();
		const kept = dropToolCallReasoningDetail(
			JSON.stringify({ perCall: encrypted, function: "fn", message: { thought_signature: "m" } }),
		);
		expect(JSON.parse(kept!)).toEqual({ function: "fn", message: { thought_signature: "m" } });
	});

	it("leaves any other signature untouched", () => {
		const google = JSON.stringify({ perCall: { google: { thought_signature: "g" } } });
		expect(dropToolCallReasoningDetail(google)).toBe(google);
		expect(dropToolCallReasoningDetail("raw")).toBe("raw");
		expect(dropToolCallReasoningDetail(undefined)).toBeUndefined();
	});
});

describe("isLiteLLMThinkingSignature", () => {
	it("accepts an opaque Anthropic signature and rejects empty, field-name and replay-envelope ones", () => {
		expect(isLiteLLMThinkingSignature("EuYBCkQYAiJA-opaque")).toBe(true);
		expect(isLiteLLMThinkingSignature(undefined)).toBe(false);
		expect(isLiteLLMThinkingSignature("")).toBe(false);
		expect(isLiteLLMThinkingSignature("reasoning_content")).toBe(false);
		expect(isLiteLLMThinkingSignature("reasoning_text")).toBe(false);
	});
});

describe("isOpenAICompletionsProgressChunk", () => {
	const withDelta = (delta: Record<string, unknown>) => ({ choices: [{ index: 0, delta }] });

	it("counts usage, a finish reason and model-produced deltas as progress", () => {
		expect(isOpenAICompletionsProgressChunk({ usage: { prompt_tokens: 1 } })).toBe(true);
		expect(isOpenAICompletionsProgressChunk({ choices: [{ delta: {}, finish_reason: "stop" }] })).toBe(true);
		expect(isOpenAICompletionsProgressChunk({ choices: [{ delta: {}, usage: { total_tokens: 1 } }] })).toBe(true);
		for (const delta of [
			{ content: "hi" },
			{ content: [{ type: "text", text: "hi" }] },
			{ tool_calls: [{ index: 0 }] },
			{ reasoning: "r" },
			{ reasoning_content: "r" },
			{ reasoning_text: "r" },
			{ reasoning_opaque: "o" },
			{ reasoning_details: [{ type: "reasoning.text" }] },
			{ refusal: "no" },
		]) {
			expect(isOpenAICompletionsProgressChunk(withDelta(delta)), JSON.stringify(delta)).toBe(true);
		}
	});

	it("does not count a role-only preamble, empty fields, or a non-chunk", () => {
		expect(isOpenAICompletionsProgressChunk(withDelta({ role: "assistant" }))).toBe(false);
		expect(isOpenAICompletionsProgressChunk(withDelta({ content: "", tool_calls: [], reasoning: "" }))).toBe(false);
		expect(isOpenAICompletionsProgressChunk({ choices: [] })).toBe(false);
		expect(isOpenAICompletionsProgressChunk({ choices: [{ index: 0 }] })).toBe(false);
		expect(isOpenAICompletionsProgressChunk({})).toBe(false);
		expect(isOpenAICompletionsProgressChunk(null)).toBe(false);
		expect(isOpenAICompletionsProgressChunk("data")).toBe(false);
	});
});

describe("parseChunkUsage", () => {
	const model = completionsModel({
		id: "m",
		provider: "custom",
		baseUrl: "https://example.com/v1",
		cost: { input: 1_000_000, output: 2_000_000, cacheRead: 500_000, cacheWrite: 0 },
	});

	it("splits cached tokens out of the prompt and prices each bucket", () => {
		const usage = parseChunkUsage(
			{ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } },
			model,
			undefined,
		);
		expect(usage.input).toBe(60);
		expect(usage.cacheRead).toBe(40);
		expect(usage.output).toBe(10);
		expect(usage.totalTokens).toBe(110);
		expect(usage.cost.input).toBeCloseTo(60);
		expect(usage.cost.cacheRead).toBeCloseTo(20);
		expect(usage.cost.output).toBeCloseTo(20);
		expect(usage).not.toHaveProperty("premiumRequests");
	});

	it("takes cached tokens from the Fireworks header only when the body is silent", () => {
		const silent = parseChunkUsage({ prompt_tokens: 100, completion_tokens: 1 }, model, undefined, undefined, 30);
		expect(silent.cacheRead).toBe(30);
		expect(silent.input).toBe(70);
		const explicitZero = parseChunkUsage(
			{ prompt_tokens: 100, completion_tokens: 1, cached_tokens: 0 },
			model,
			undefined,
			undefined,
			30,
		);
		expect(explicitZero.cacheRead).toBe(0);
		const bodyWins = parseChunkUsage(
			{ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 10 } },
			model,
			undefined,
			undefined,
			30,
		);
		expect(bodyWins.cacheRead).toBe(10);
	});

	it("carries premium requests and tolerates a missing token count", () => {
		const usage = parseChunkUsage({}, model, 3);
		expect(usage.premiumRequests).toBe(3);
		expect(usage.input).toBe(0);
		expect(usage.output).toBe(0);
	});
});

describe("getReasoningOpaqueReplay / completionsDropsOwnThinking", () => {
	const target = { api: "openai-completions", provider: "custom", id: "m" } as const;
	const turn = (stopReason: "stop" | "error" | "aborted") =>
		assistantMessage([{ type: "text", text: "x" }], {
			api: "openai-completions",
			provider: "custom",
			model: "m",
			stopReason,
		});

	it("is disabled, absent-model, or error/aborted -> no replay", () => {
		expect(getReasoningOpaqueReplay(turn("stop"), target, false)).toBeUndefined();
		expect(getReasoningOpaqueReplay(turn("stop"), undefined, true)).toBeUndefined();
		expect(getReasoningOpaqueReplay(turn("error"), target, true)).toBeUndefined();
		expect(getReasoningOpaqueReplay(turn("aborted"), target, true)).toBeUndefined();
	});

	it("is undefined when the turn carries no opaque reasoning state", () => {
		expect(getReasoningOpaqueReplay(turn("stop"), target, true)).toBeUndefined();
	});

	it("only a resolved openai-completions model with a replay flag can drop its own thinking", () => {
		expect(completionsDropsOwnThinking(undefined)).toBe(false);
		expect(completionsDropsOwnThinking({ api: "anthropic-messages", compat: genericCompat })).toBe(false);
		expect(completionsDropsOwnThinking({ api: "openai-completions" })).toBe(false);
	});
});

describe("convertMessages", () => {
	const model = completionsModel({ id: "m", provider: "custom", baseUrl: "https://example.com/v1" });

	it("emits a system prompt, a user turn, a tool call and its result in order", () => {
		const context = {
			systemPrompt: ["be brief"],
			messages: [
				{ role: "user" as const, content: "run it", timestamp: 1 },
				assistantMessage([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }], {
					api: "openai-completions",
					provider: "custom",
					model: "m",
				}),
				toolResult("call_1", "ok", { toolName: "read" }),
			],
			tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }],
		};
		const wire = convertMessages(model, context as never, model.compat);
		expect(wire.map(message => message.role)).toEqual(["system", "user", "assistant", "tool"]);
		expect(wire[1]).toMatchObject({ role: "user", content: "run it" });
		const assistant = wire[2] as { tool_calls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> };
		expect(assistant.tool_calls).toHaveLength(1);
		expect(assistant.tool_calls[0]).toMatchObject({ id: "call_1", type: "function" });
		expect(assistant.tool_calls[0].function.name).toBe("read");
		expect(JSON.parse(assistant.tool_calls[0].function.arguments)).toEqual({ path: "a" });
		expect(wire[3]).toMatchObject({ role: "tool", tool_call_id: "call_1" });
	});

	it("sends no assistant tool_calls for a plain text turn", () => {
		const context = userContext("hi", {
			messages: [
				{ role: "user", content: "hi", timestamp: 1 },
				assistantMessage([{ type: "text", text: "hello" }], {
					api: "openai-completions",
					provider: "custom",
					model: "m",
					stopReason: "stop",
				}),
				{ role: "user", content: "again", timestamp: 2 },
			],
		});
		const wire = convertMessages(model, context, model.compat);
		expect(wire.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		expect(wire[1]).toMatchObject({ role: "assistant", content: "hello" });
		expect(wire[1]).not.toHaveProperty("tool_calls");
	});
});

describe("streamOpenAICompletions", () => {
	const model = completionsModel({ id: "m", provider: "custom", baseUrl: "https://example.com/v1" });

	it("streams text deltas into one assistant message and posts to /chat/completions", async () => {
		const { result, fetch } = await runStream(
			model,
			userContext("hello"),
			[
				deltaStream(
					[{ role: "assistant", content: "Hel" }, { content: "lo" }],
					"stop",
					[{ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }],
				),
			],
		);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(result.usage.input).toBe(3);
		expect(result.usage.output).toBe(2);
		expect(fetch.urls).toHaveLength(1);
		expect(fetch.urls[0]).toBe("https://example.com/v1/chat/completions");
		expect(fetch.bodies[0].stream).toBe(true);
		expect(fetch.bodies[0].model).toBe("m");
		expect(fetch.bodies[0].messages.at(-1)).toMatchObject({ role: "user", content: "hello" });
	});

	it("assembles a streamed tool call into a toolUse turn", async () => {
		const { result } = await runStream(model, userContext("go"), [
			deltaStream(
				[
					{ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"pa' } }] },
					{ tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] },
				],
				"tool_calls",
			),
		]);
		expect(result.stopReason).toBe("toolUse");
		const call = result.content.find(block => block.type === "toolCall");
		expect(call).toMatchObject({ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } });
	});

	it("reports a non-retryable HTTP error as an error turn", async () => {
		const { result } = await runStream(model, userContext("go"), [
			() => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400, headers: { "content-type": "application/json" } }),
		]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bad request");
	});
});
