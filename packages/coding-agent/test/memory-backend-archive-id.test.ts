import { describe, expect, it } from "bun:test";
import type { RetryFallbackAppliedEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import type { MemoryBackendSaveInput } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

describe("archive memory backend id", () => {
	it("accepts memory.backend = archive as a selectable backend", () => {
		const settings = Settings.isolated({ "memory.backend": "archive" });
		expect(cfgMemoryBackend.get(settings)).toBe("archive");
	});

	it("resolves a backend for the archive id without throwing", async () => {
		const settings = Settings.isolated({ "memory.backend": "archive" });
		// The archive backend module lands with the archive topic; until then the id falls back
		// to the no-op backend rather than failing session start.
		await expect(resolveMemoryBackend(settings)).resolves.toMatchObject({ id: "off" });
	});

	it("carries a save scope through the backend input", () => {
		const input: MemoryBackendSaveInput = { content: "a fact", scope: "project" };
		expect(input.scope).toBe("project");
	});
});

describe("advisor retry-fallback target", () => {
	it("marks an advisor-only transition without claiming a session model change", () => {
		const event: RetryFallbackAppliedEvent = {
			type: "retry_fallback_applied",
			from: "anthropic/claude-sonnet-4-5",
			to: "anthropic/claude-haiku-4-5",
			role: "advisor",
			target: "advisor",
		};
		expect(event.target).toBe("advisor");
		expect(event.role).toBe("advisor");
	});

	it("leaves target absent for a session transition", () => {
		const event: RetryFallbackAppliedEvent = {
			type: "retry_fallback_applied",
			from: "anthropic/claude-sonnet-4-5",
			to: "anthropic/claude-haiku-4-5",
			role: "main",
		};
		expect(event.target).toBeUndefined();
	});
});
