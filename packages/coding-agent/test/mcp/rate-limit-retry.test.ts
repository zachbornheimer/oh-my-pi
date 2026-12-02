import { describe, expect, test } from "bun:test";
import { MCPTransportError, mcpRateLimitDelayMs } from "../../src/mcp/errors";
import { isRetriableConnectionError } from "../../src/mcp/tool-bridge";
import { rateLimitDelayMs } from "../../src/mcp/transports/http";

function transportError(code: number, retryAfterMs?: number): MCPTransportError {
	return new MCPTransportError({
		transport: "http",
		stage: "receive",
		failure: "http_status",
		message: `HTTP ${code}: test`,
		retryable: true,
		code,
		retryAfterMs,
	});
}

describe("MCP rate-limit retry", () => {
	test("a 429 is retryable and carries the wait it named", () => {
		expect(isRetriableConnectionError(transportError(429, 1_500))).toBe(true);
		expect(mcpRateLimitDelayMs(transportError(429, 1_500))).toBe(1_500);
		expect(mcpRateLimitDelayMs(transportError(429))).toBe(0);
	});

	test("only an HTTP 429 counts as a rate limit", () => {
		expect(mcpRateLimitDelayMs(transportError(503))).toBeUndefined();
		expect(mcpRateLimitDelayMs(new Error("HTTP 429"))).toBeUndefined();
		expect(isRetriableConnectionError(transportError(503))).toBe(true);
	});

	test("Retry-After is read as seconds or an HTTP date", () => {
		const now = Date.parse("2026-12-02T16:00:00Z");
		expect(rateLimitDelayMs(new Headers({ "Retry-After": "5" }), "", now)).toBe(5_000);
		expect(rateLimitDelayMs(new Headers({ "Retry-After": "Wed, 02 Dec 2026 16:00:30 GMT" }), "", now)).toBe(30_000);
	});

	test("the body's retryAfter and requestsResetAt are read when the header is absent", () => {
		const now = Date.parse("2026-12-02T16:00:00Z");
		expect(rateLimitDelayMs(new Headers(), '{"retryAfter":7}', now)).toBe(7_000);
		expect(rateLimitDelayMs(new Headers(), '{"requestsResetAt":"2026-12-02T16:01:00Z"}', now)).toBe(60_000);
		expect(rateLimitDelayMs(new Headers(), "no hint in the body", now)).toBeUndefined();
	});
});
