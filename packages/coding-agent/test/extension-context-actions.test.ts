import { describe, expect, it, vi } from "bun:test";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionContextActions,
	ExtensionHandlerSettledEvent,
	ExtensionShakeOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ShakeResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { normalizeExtensionShakeCall } from "@oh-my-pi/pi-coding-agent/session/extension-shake";

type TestHandler = (...args: unknown[]) => Promise<unknown>;

/** A loaded extension with only event handlers, which is all these tests exercise. */
function makeExtension(path: string, handlers: Record<string, TestHandler[]>): Extension {
	return {
		path,
		resolvedPath: path,
		handlers: new Map(Object.entries(handlers)),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function createRunner(extensions: Extension[] = []): ExtensionRunner {
	return new ExtensionRunner(
		extensions,
		new ExtensionRuntime(),
		"/test",
		SessionManager.inMemory("/test"),
		{} as never,
	);
}

function contextActions(overrides: Partial<ExtensionContextActions> = {}): ExtensionContextActions {
	return {
		getModel: () => undefined,
		isIdle: () => true,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: async () => {},
		getSystemPrompt: () => [],
		getSkills: () => [],
		setSkillHidden: async () => {},
		...overrides,
	};
}

function settledObserver(settled: ExtensionHandlerSettledEvent[]): Extension {
	return makeExtension("/test/observer.ts", {
		extension_handler_settled: [
			async (event: unknown) => {
				settled.push(event as ExtensionHandlerSettledEvent);
			},
		],
	});
}

describe("normalizeExtensionShakeCall", () => {
	it("defaults to mode elide with requireArtifact: true when called without arguments", () => {
		expect(normalizeExtensionShakeCall()).toEqual({ mode: "elide", options: { requireArtifact: true } });
	});

	it("preserves explicit mode and options", () => {
		const signal = new AbortController().signal;
		const options: ExtensionShakeOptions = { toolResultsOnly: true, requireArtifact: false, signal };
		expect(normalizeExtensionShakeCall("images", options)).toEqual({
			mode: "images",
			options: { toolResultsOnly: true, requireArtifact: false, signal },
		});
	});

	it("interprets options as first argument when mode is omitted", () => {
		expect(normalizeExtensionShakeCall({ toolResultsOnly: true })).toEqual({
			mode: "elide",
			options: { toolResultsOnly: true, requireArtifact: true },
		});
	});

	it("preserves explicit requireArtifact: false when options is first argument", () => {
		expect(normalizeExtensionShakeCall({ requireArtifact: false })).toEqual({
			mode: "elide",
			options: { requireArtifact: false },
		});
	});
});

describe("ExtensionRunner ctx.shake", () => {
	it("throws if called before the runner is initialized", async () => {
		const ctx = createRunner().createContext();
		await expect(ctx.shake()).rejects.toThrow("Session shake is not initialized");
	});

	it("forwards dual-signature ctx.shake(mode, options) to the host shake", async () => {
		const result: ShakeResult = { mode: "elide", toolResultsDropped: 2, blocksDropped: 1, tokensFreed: 500 };
		const shakeSpy = vi.fn().mockResolvedValue(result);
		const runner = createRunner();
		runner.initialize({} as never, contextActions({ shake: shakeSpy }));
		await expect(
			runner.createContext().shake("elide", { toolResultsOnly: true, requireArtifact: true }),
		).resolves.toBe(result);
		expect(shakeSpy).toHaveBeenCalledWith("elide", { toolResultsOnly: true, requireArtifact: true });
	});

	it("forwards single-signature ctx.shake(options) defaulting to elide", async () => {
		const result: ShakeResult = { mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 200 };
		const shakeSpy = vi.fn().mockResolvedValue(result);
		const runner = createRunner();
		runner.initialize({} as never, contextActions({ shake: shakeSpy }));
		await expect(runner.createContext().shake({ toolResultsOnly: true })).resolves.toBe(result);
		expect(shakeSpy).toHaveBeenCalledWith("elide", { toolResultsOnly: true, requireArtifact: true });
	});

	it("forwards mode thinking through ctx.shake(mode)", async () => {
		const result: ShakeResult = {
			mode: "thinking",
			toolResultsDropped: 0,
			blocksDropped: 0,
			thinkingBlocksDropped: 4,
			tokensFreed: 1200,
		};
		const shakeSpy = vi.fn().mockResolvedValue(result);
		const runner = createRunner();
		runner.initialize({} as never, contextActions({ shake: shakeSpy }));
		await expect(runner.createContext().shake("thinking")).resolves.toBe(result);
		expect(shakeSpy).toHaveBeenCalledWith("thinking", {});
	});
});

describe("ExtensionRunner ctx.hasBackgroundWork", () => {
	it("reports background work as present when the host cannot say", () => {
		const runner = createRunner();
		runner.initialize({} as never, contextActions());
		expect(runner.createContext().hasBackgroundWork()).toBe(true);
	});

	it("reports the host's answer when it supplies one", () => {
		let busy = false;
		const runner = createRunner();
		runner.initialize({} as never, contextActions({ hasBackgroundWork: () => busy }));
		const ctx = runner.createContext();
		expect(ctx.hasBackgroundWork()).toBe(false);
		busy = true;
		expect(ctx.hasBackgroundWork()).toBe(true);
	});
});

describe("extension_handler_settled", () => {
	it("reports how a handler ended and how long it ran", async () => {
		const settled: ExtensionHandlerSettledEvent[] = [];
		const worker = makeExtension("/test/worker.ts", { session_start: [async () => undefined] });
		const runner = createRunner([worker, settledObserver(settled)]);
		runner.initialize({} as never, contextActions());

		await runner.emit({ type: "session_start", cwd: "/test" } as never);

		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({
			extensionPath: "/test/worker.ts",
			handledEvent: "session_start",
			outcome: "ok",
		});
		expect(settled[0]!.durationMs).toBeGreaterThanOrEqual(0);
		expect(settled[0]!.timeoutMs).toBeGreaterThan(0);
	});

	it("does not report per-delta streaming events", async () => {
		const settled: ExtensionHandlerSettledEvent[] = [];
		const worker = makeExtension("/test/worker.ts", { message_update: [async () => undefined] });
		const runner = createRunner([worker, settledObserver(settled)]);
		runner.initialize({} as never, contextActions());

		await runner.emit({ type: "message_update", delta: "" } as never);

		expect(settled).toHaveLength(0);
	});

	it("composes a handler's cancellation into the shake it starts and waits for it", async () => {
		const settled: ExtensionHandlerSettledEvent[] = [];
		const never = Promise.withResolvers<void>();
		let shakeSignal: AbortSignal | undefined;
		const result: ShakeResult = { mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 10 };
		// The shake ends only when the handler's own signal aborts, so a runner that reports the
		// handler settled before its rewrite finishes would leave this test waiting forever.
		const shake = (_mode: unknown, options?: ExtensionShakeOptions) => {
			shakeSignal = options?.signal;
			const { promise, resolve } = Promise.withResolvers<ShakeResult>();
			options?.signal?.addEventListener("abort", () => resolve(result), { once: true });
			return promise;
		};
		const worker = makeExtension("/test/rewriter.ts", {
			session_start: [
				async (_event: unknown, ctx: unknown) => {
					await (ctx as { shake: () => Promise<ShakeResult> }).shake();
					await never.promise;
				},
			],
		});
		const runner = createRunner([worker, settledObserver(settled)]);
		runner.initialize({} as never, contextActions({ shake }));
		testSetExtensionHandlerTimeoutMs(10);
		try {
			await runner.emit({ type: "session_start", cwd: "/test" } as never);
			expect(settled).toContainEqual(
				expect.objectContaining({ extensionPath: "/test/rewriter.ts", outcome: "timeout" }),
			);
			expect(shakeSignal?.aborted).toBe(true);
		} finally {
			testSetExtensionHandlerTimeoutMs(30_000);
			never.resolve();
		}
	});

	it("reports a handler that hits the runner's time limit as a timeout", async () => {
		const settled: ExtensionHandlerSettledEvent[] = [];
		// The handler never settles; the runner's own limit is what ends it, so no test timer runs.
		const never = Promise.withResolvers<void>();
		const slow = makeExtension("/test/slow.ts", { session_start: [async () => await never.promise] });
		const runner = createRunner([slow, settledObserver(settled)]);
		runner.initialize({} as never, contextActions());
		testSetExtensionHandlerTimeoutMs(10);
		try {
			await runner.emit({ type: "session_start", cwd: "/test" } as never);
			expect(settled).toContainEqual(
				expect.objectContaining({
					extensionPath: "/test/slow.ts",
					handledEvent: "session_start",
					outcome: "timeout",
				}),
			);
		} finally {
			testSetExtensionHandlerTimeoutMs(30_000);
			never.resolve();
		}
	});
});
