import { describe, expect, it, vi } from "bun:test";
import { run } from "../src/cli";
import { BUILD_IDENTITY, VERSION, VERSION_LABEL } from "../src/dirs";


describe("release build identity", () => {
	it("labels the banner with the identity when a release build names one", () => {
		expect(VERSION_LABEL).toBe(BUILD_IDENTITY || `v${VERSION}`);
	});

	it("prints a second line naming the exact build, after the parseable first line", async () => {
		const writes: string[] = [];
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			writes.push(String(chunk));
			return true;
		}) as typeof process.stdout.write);
		try {
			await run({
				bin: "omp",
				version: "1.2.3",
				identity: "github.com/acme/fork@build-abc123",
				argv: ["--version"],
				commands: [],
			});
		} finally {
			spy.mockRestore();
		}
		expect(writes).toEqual(["omp/1.2.3\n", "github.com/acme/fork@build-abc123\n"]);
	});

	it("prints only the parseable line for a source run", async () => {
		const writes: string[] = [];
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			writes.push(String(chunk));
			return true;
		}) as typeof process.stdout.write);
		try {
			await run({ bin: "omp", version: "1.2.3", argv: ["--version"], commands: [] });
		} finally {
			spy.mockRestore();
		}
		expect(writes).toEqual(["omp/1.2.3\n"]);
	});
});
