import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { createTerminalDriver, type TerminalDriverOptions } from "../../src/driver";
import { MemoryStdin } from "../../src/testing/memory-terminal";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";

const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

function restoreTty(target: object, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) Object.defineProperty(target, "isTTY", descriptor);
	else Reflect.deleteProperty(target, "isTTY");
}

describe("process terminal keep-alive on disconnect", () => {
	let schedule: Mock<typeof setTimeout>;
	beforeEach(() => {
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		vi.spyOn(process, "kill").mockReturnValue(true);
		// Absorb the historical hangup fallback, without leaving a timer in the test worker.
		schedule = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation((() => ({ unref() {} })) as unknown as typeof setTimeout);
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreTty(process.stdin, stdinTty);
		restoreTty(process.stdout, stdoutTty);
	});

	function disconnect(options: TerminalDriverOptions, event: "end" | "close" | "error") {
		const stdin = new MemoryStdin();
		const driver = createTerminalDriver({ stdin, env: {}, ...options });
		const reasons: string[] = [];
		driver.onDisconnect(reason => reasons.push(reason));
		void driver.start();
		schedule.mockClear();
		stdin.emit(event);
		stdin.emit("close");
		expect(reasons).toHaveLength(1);
		expect(postmortem.isTerminalDeclaredDead()).toBe(true);
		return driver;
	}

	for (const event of ["end", "close", "error"] as const) {
		it(`keeps the session running on stdin ${event} when requested`, () => {
			disconnect({ keepAliveOnDisconnect: () => true }, event);
			expect(process.kill).not.toHaveBeenCalled();
		});
	}

	it("keeps the session running when the PTY output fails", () => {
		const driver = createTerminalDriver({ stdin: new MemoryStdin(), env: {}, keepAliveOnDisconnect: () => true });
		const reasons: string[] = [];
		driver.onDisconnect(reason => reasons.push(reason));
		void driver.start();
		process.stdout.emit("error", new Error("PTY disappeared"));
		expect(reasons).toEqual(["stdout failed"]);
		expect(process.kill).not.toHaveBeenCalled();
	});
	it("survives a later failed write to the dead terminal", () => {
		const saved = [process.stdout, process.stderr].map(stream => [stream, stream.listeners("error")] as const);
		for (const [stream] of saved) stream.removeAllListeners("error");
		try {
			disconnect({ keepAliveOnDisconnect: () => true }, "end");
			for (const [stream] of saved) expect(() => stream.emit("error", new Error("EIO"))).not.toThrow();
		} finally {
			for (const [stream, listeners] of saved) {
				stream.removeAllListeners("error");
				for (const listener of listeners) stream.on("error", listener as (error: Error) => void);
			}
		}
	});
	it("preserves the hangup exit when keep-alive is false", () => {
		disconnect({ keepAliveOnDisconnect: () => false }, "end");
		expect(process.kill).toHaveBeenCalledWith(process.pid, "SIGHUP");
	});

	it("preserves the hangup exit when the option is omitted", () => {
		disconnect({}, "close");
		expect(process.kill).toHaveBeenCalledWith(process.pid, "SIGHUP");
	});

	it("reads the predicate at disconnect, after the driver was created", () => {
		let keepAlive = false;
		const stdin = new MemoryStdin();
		const driver = createTerminalDriver({ stdin, env: {}, keepAliveOnDisconnect: () => keepAlive });
		void driver.start();
		keepAlive = true;
		stdin.emit("end");
		expect(process.kill).not.toHaveBeenCalled();
	});
});
