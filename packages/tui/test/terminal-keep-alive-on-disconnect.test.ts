import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TUI } from "@oh-my-pi/pi-tui";
import { ProcessTerminal, type TerminalStartOptions } from "@oh-my-pi/pi-tui/terminal";
import { postmortem, setTerminalHeadless } from "@oh-my-pi/pi-utils";
import {
	createProcessTerminalRenderHarness,
	type ProcessTerminalRenderHarness,
} from "./process-terminal-render-harness";
import { VirtualTerminal } from "./virtual-terminal";

// `autostop_after` of `never` (the default) must keep an interactive session
// alive when its terminal goes away: the process runs on so in-flight work
// survives and the session stays resumable. A duration keeps the historical
// exit-129 path — a SIGHUP lets the launching shell resume.
//
// The keep-alive choice is a predicate consulted at disconnect time, not a value
// snapshotted by start(): the CLI prepaint starts the terminal before the app's
// settings resolve, and interactive mode then skips its own composer.start(), so
// a snapshot would stay false for the whole session.

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const stdinIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutIsTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const stdinSetRawModeDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "setRawMode");

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) {
		Object.defineProperty(target, key, descriptor);
		return;
	}
	delete (target as Record<string, unknown>)[key];
}

describe("ProcessTerminal keep-alive on disconnect", () => {
	let previousHeadless: boolean;
	let signals: string[];
	let disconnectCalls: number;

	beforeEach(() => {
		signals = [];
		disconnectCalls = 0;
		previousHeadless = setTerminalHeadless(false);
		// SIGHUP is the POSIX disconnect exit; Windows calls postmortem.quit(129),
		// which would end the test worker.
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdin, "setRawMode", { value: () => process.stdin, configurable: true });
		// No real signal reaches the test runner: the spy absorbs SIGHUP.
		vi.spyOn(process, "kill").mockImplementation(((_pid: number, signal: string) => {
			signals.push(signal);
			return true;
		}) as unknown as typeof process.kill);
		vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockImplementation(() => process.stdin);
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreProperty(process.stdin, "isTTY", stdinIsTtyDescriptor);
		restoreProperty(process.stdout, "isTTY", stdoutIsTtyDescriptor);
		restoreProperty(process.stdin, "setRawMode", stdinSetRawModeDescriptor);
		setTerminalHeadless(previousHeadless);
		restoreProperty(process, "platform", platformDescriptor);
	});

	function startTerminal(options?: TerminalStartOptions): ProcessTerminal {
		const terminal = new ProcessTerminal();
		terminal.start(
			() => {},
			() => {},
			() => {
				disconnectCalls++;
				terminal.stop();
			},
			options,
		);
		return terminal;
	}

	it("keeps the process running when the keep-alive predicate returns true", () => {
		const terminal = startTerminal({ keepAliveOnDisconnect: () => true });

		expect(() => process.stdin.emit("end")).not.toThrow();

		expect(signals).not.toContain("SIGHUP");
		// The TUI is still torn down: the terminal is marked dead and the app's
		// disconnect handler ran.
		expect(disconnectCalls).toBe(1);
		expect(postmortem.isTerminalDeclaredDead()).toBe(true);
		terminal.stop();
	});

	it("signals SIGHUP when the keep-alive predicate returns false", () => {
		startTerminal({ keepAliveOnDisconnect: () => false });

		expect(() => process.stdin.emit("end")).not.toThrow();

		expect(signals).toContain("SIGHUP");
	});

	it("defaults to the exit-129 SIGHUP when the option is omitted", () => {
		startTerminal();

		expect(() => process.stdin.emit("close")).not.toThrow();

		expect(signals).toContain("SIGHUP");
	});
});

describe("TUI keepAliveOnDisconnect forwarding", () => {
	it("forwards a predicate that reads the field, so a post-start flip takes effect", () => {
		const terminal = new VirtualTerminal(80, 24);
		const startSpy = vi.spyOn(terminal, "start");
		const tui = new TUI(terminal);
		try {
			tui.start();
			const startOptions = (startSpy.mock.calls[0] as unknown as unknown[])[3] as TerminalStartOptions | undefined;
			const predicate = startOptions?.keepAliveOnDisconnect;
			expect(predicate).toBeTypeOf("function");

			tui.keepAliveOnDisconnect = false;
			expect(predicate?.()).toBe(false);
			tui.keepAliveOnDisconnect = true;
			expect(predicate?.()).toBe(true);
		} finally {
			tui.stop();
		}
	});
});

describe("keep-alive reaches a terminal started before settings resolve", () => {
	let harness: ProcessTerminalRenderHarness | undefined;

	afterEach(() => {
		harness?.dispose();
		harness = undefined;
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		vi.restoreAllMocks();
	});

	it("honours a keep-alive flip made after start()", async () => {
		// The prepaint start() runs with the default false; the session's settings
		// resolve later, so the predicate must be read at disconnect time.
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		harness = createProcessTerminalRenderHarness(100, 30);
		await harness.settle();
		const signalsBeforeDisconnect = harness.signals.length;

		harness.tui.keepAliveOnDisconnect = true;
		await harness.endInput();
		await harness.settle();

		expect(harness.signals.slice(signalsBeforeDisconnect)).not.toContainEqual({
			pid: process.pid,
			signal: "SIGHUP",
		});
	});
});
