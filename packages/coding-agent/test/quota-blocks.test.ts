import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { QuotaBlockStore, quotaGroupOf } from "@oh-my-pi/pi-coding-agent/session/quota-blocks";

const HOUR = 3_600_000;

describe("quotaGroupOf", () => {
	it("names the upstream key a gateway model spends and leaves other providers whole", () => {
		expect(quotaGroupOf("gw", "anthropic/claude-sonnet-5-5", ["gw"])).toBe("gw/anthropic");
		expect(quotaGroupOf("gw", "openai-codex/gpt-6.1-sol", ["gw"])).toBe("gw/openai-codex");
		expect(quotaGroupOf("gw", "vercel-ai-gateway/deepseek/deepseek-v4.1-flash", ["gw"])).toBe("gw/vercel-ai-gateway");
		expect(quotaGroupOf("anthropic", "claude-sonnet-4-5", ["gw"])).toBe("anthropic");
		// A provider not declared a gateway is one key even when its ids contain slashes.
		expect(quotaGroupOf("openrouter", "z-ai/glm-5.3", ["gw"])).toBe("openrouter");
		expect(quotaGroupOf("gw", "no-slash-id", ["gw"])).toBe("gw");
	});
});

describe("QuotaBlockStore", () => {
	let dir: string;
	let file: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-blocks-"));
		file = path.join(dir, "state", "quota-blocks.json");
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("stops reporting a block once its reset passes", () => {
		const store = new QuotaBlockStore();
		const now = Date.now();
		store.block("anthropic", now + HOUR, { authoritative: true, reason: "weekly limit" });
		expect(store.get("anthropic", now)?.untilMs).toBe(now + HOUR);
		expect(store.get("anthropic", now + HOUR + 1)).toBeUndefined();
	});

	it("never lets a guessed deadline shorten or replace a provider-stated one", () => {
		const store = new QuotaBlockStore();
		const now = Date.now();
		store.block("k", now + 5 * HOUR, { authoritative: true, reason: "stated" });
		store.block("k", now + HOUR, { authoritative: true, reason: "earlier stated" });
		store.block("k", now + 10 * HOUR, { authoritative: false, reason: "guess" });
		expect(store.get("k")).toMatchObject({ untilMs: now + 5 * HOUR, authoritative: true, reason: "stated" });
	});

	it("lets a stated deadline replace a guess even when the guess was later", () => {
		const store = new QuotaBlockStore();
		const now = Date.now();
		store.block("k", now + 10 * HOUR, { authoritative: false, reason: "guess" });
		store.block("k", now + HOUR, { authoritative: true, reason: "stated" });
		expect(store.get("k")).toMatchObject({ untilMs: now + HOUR, authoritative: true });
	});

	it("shares blocks with another process through the file and picks up its later writes", () => {
		const first = new QuotaBlockStore(file);
		const second = new QuotaBlockStore(file);
		const now = Date.now();
		first.block("gw/anthropic", now + 2 * HOUR, { authoritative: true, reason: "daily limit" });
		expect(second.get("gw/anthropic")).toMatchObject({ untilMs: now + 2 * HOUR, authoritative: true });

		// The second process extends the block; the first must see the longer deadline, not overwrite it.
		second.block("gw/anthropic", now + 4 * HOUR, { authoritative: true, reason: "weekly limit" });
		expect(first.get("gw/anthropic")?.untilMs).toBe(now + 4 * HOUR);
	});

	it("drops expired entries from the file and survives a corrupt one", () => {
		const store = new QuotaBlockStore(file);
		const now = Date.now();
		store.block("old", now - 1, { authoritative: true, reason: "expired" });
		store.block("live", now + HOUR, { authoritative: true, reason: "live" });
		expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual(["live"]);

		fs.writeFileSync(file, "{ not json");
		const reader = new QuotaBlockStore(file);
		expect(reader.get("live")).toBeUndefined();
		reader.block("fresh", now + HOUR, { authoritative: false, reason: "after corruption" });
		expect(new QuotaBlockStore(file).get("fresh")?.untilMs).toBe(now + HOUR);
	});

	it("clears a block for an explicit override", () => {
		const store = new QuotaBlockStore(file);
		store.block("k", Date.now() + HOUR, { authoritative: true, reason: "limit" });
		store.clear("k");
		expect(store.get("k")).toBeUndefined();
		expect(new QuotaBlockStore(file).get("k")).toBeUndefined();
	});
});
