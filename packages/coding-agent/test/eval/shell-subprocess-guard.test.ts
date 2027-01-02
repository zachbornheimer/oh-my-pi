import { describe, expect, it } from "bun:test";
import { shellCapability } from "@oh-my-pi/pi-coding-agent/eval/shell-subprocess-guard";

/**
 * ZYS-13986: a subprocess shell call is refused with the covering capability
 * named, and in-process work (no shell command) is not classified as one.
 */
describe("shell subprocess capability", () => {
	it("names the capability covering a shell subprocess", () => {
		expect(shellCapability(["ssh", "nas", "tail", "-f", "log"])).toBe("ssh");
		expect(shellCapability(["bash", "-c", "ssh nas tail -f log"])).toBe("ssh");
		expect(shellCapability(["/usr/bin/bash", "-lc", "sleep 270"])).toBe("bash");
		expect(shellCapability("git status")).toBe("bash");
		expect(shellCapability({ cmd: ["bash", "-c", "git status"] })).toBe("bash");
		expect(shellCapability("git status", { shell: true })).toBe("bash");
		expect(shellCapability(["status"], { shell: "/bin/bash" })).toBe("bash");
	});

	it("does not classify in-process work as a shell subprocess", () => {
		expect(shellCapability(["python3", "-c", "import csv; print(1+1)"])).toBeUndefined();
		expect(shellCapability(["node", "-e", "console.log(2+2)"])).toBeUndefined();
		expect(shellCapability([])).toBeUndefined();
		expect(shellCapability(undefined)).toBeUndefined();
	});
});
