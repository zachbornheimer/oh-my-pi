/**
 * Shared plumbing for the ExtensionRunner suite: runner/extension loading, the typed recorder that inline
 * extension sources write to, and fake-timer + microtask helpers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { vi } from "bun:test";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionError, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { MemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Microtask turns drained after a timer fires: enough for the runner's timeout promise chain to settle. */
const MICROTASK_TURNS_AFTER_TIMER = 10;

/** Awaits `turns` microtask turns. */
export const drainMicrotasks = async (turns = MICROTASK_TURNS_AFTER_TIMER): Promise<void> => {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve();
};

/**
 * Under fake timers: advances the clock by `ms`, flushes the microtasks and zero-delay timers that follow,
 * and reports whether `promise` has settled (resolved or rejected) by then.
 */
export const settleWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	vi.advanceTimersByTime(ms);
	await drainMicrotasks();
	vi.advanceTimersByTime(0);
	await drainMicrotasks();
	return settled;
};

/** What the `ext-approval.ts` extension observes and is told to do, shared with the test through the recorder. */
export interface ApprovalProbe {
	requested: Array<{
		approvalId: string;
		toolCallId: string;
		prompt: { session?: string };
		safetyChecks: boolean;
		answerable: boolean;
	}>;
	resolved: Array<{ approved: boolean; by: string; reason?: string }>;
	ctx?: {
		resolveToolApproval(id: string, answer: unknown): boolean;
		getPendingToolApprovals(): Array<{ toolCallId: string }>;
	};
	/** Answer given inside the requested handler, if any. */
	inHandler?: unknown;
	inHandlerResult?: boolean;
	/** Runs at the end of the requested handler. */
	afterHandler?: () => void;
	/** The requested handler awaits this before returning, like a remote round-trip. */
	hold?: Promise<void>;
	/** Runs in the resolved handler. */
	onResolved?: () => void;
	/** Runs first in the requested handler, with the event it received. */
	mutate?: (event: {
		prompt: { full: string; session?: string; grants?: unknown[] };
		signal?: AbortSignal;
	}) => void;
	/** When set, the handler answers the moment the call's signal aborts, and stores the result. */
	answerOnAbort?: boolean;
	abortResult?: boolean;
	/** A second `tool_approval_requested` handler awaits this, ignoring every signal. */
	laterHold?: Promise<void>;
	/** The `tool_approval_resolved` handler awaits this, ignoring every signal. */
	resolvedHold?: Promise<void>;
}

/**
 * Extensions load into this process from source strings, so they cannot close over test variables. They reach
 * this object as `globalThis.__recorder`; the slot is the only global the suite uses.
 */
export interface Recorder {
	/** Everything the inline extensions pushed, in order. */
	log: unknown[];
	/** Resolved by a test to release a `link_activate` handler waiting on the user. */
	linkRelease?: Promise<void>;
	/** Resolved by an extension handler once it is running. */
	started?: PromiseWithResolvers<void>;
	approvalProbe?: ApprovalProbe;
}

const RECORDER_SLOT = "__recorder";

export const installRecorder = (): Recorder => {
	const recorder: Recorder = { log: [] };
	Reflect.set(globalThis, RECORDER_SLOT, recorder);
	return recorder;
};

export const uninstallRecorder = (): void => {
	Reflect.deleteProperty(globalThis, RECORDER_SLOT);
};

export interface RunnerOptions {
	settings?: Settings;
	sessionManager?: SessionManager;
	memory?: () => MemoryRuntimeContext | undefined;
}

/** The per-test environment a runner is built from. */
export interface RunnerEnv {
	cwd: string;
	extensionsDir: string;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
}

export const collectErrors = (runner: ExtensionRunner): ExtensionError[] => {
	const errors: ExtensionError[] = [];
	runner.onError(error => errors.push(error));
	return errors;
};

/** Loads the extensions in `env.extensionsDir` (name order) plus `configuredPaths`, scoped to those roots. */
export const loadTestExtensions = async (
	env: RunnerEnv,
	configuredPaths: string[] = [],
): Promise<LoadExtensionsResult> => {
	const discoveredPaths = fs
		.readdirSync(env.extensionsDir, { withFileTypes: true })
		.filter(entry => entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".js")))
		.map(entry => path.join(env.extensionsDir, entry.name))
		.sort();
	const explicitPaths = configuredPaths.map(configuredPath => path.resolve(env.cwd, configuredPath));
	const result = await loadExtensions([...discoveredPaths, ...explicitPaths], env.cwd);
	const testRoots = [env.extensionsDir, ...explicitPaths];
	const isTestScoped = (candidate: string): boolean =>
		testRoots.some(root => {
			const relative = path.relative(path.resolve(root), path.resolve(candidate));
			return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
		});
	return {
		...result,
		extensions: result.extensions.filter(extension => isTestScoped(extension.path)),
		errors: result.errors.filter(error => isTestScoped(error.path)),
	};
};

export const makeRunner = (env: RunnerEnv, loaded: LoadExtensionsResult, options: RunnerOptions = {}): ExtensionRunner =>
	new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		env.cwd,
		options.sessionManager ?? env.sessionManager,
		env.modelRegistry,
		options.memory,
		options.settings,
	);

/** Writes `files` into the discovered extensions dir and builds a runner over the loaded extensions. */
export const loadRunnerFixture = async (
	env: RunnerEnv,
	files: Record<string, string> = {},
	options: RunnerOptions = {},
) => {
	for (const name in files) fs.writeFileSync(path.join(env.extensionsDir, name), files[name]);
	const loaded = await loadTestExtensions(env);
	const runner = makeRunner(env, loaded, options);
	return { runner, loaded, errors: collectErrors(runner) };
};
