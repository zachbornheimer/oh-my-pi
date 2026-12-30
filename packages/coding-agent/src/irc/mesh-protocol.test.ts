import { describe, expect, it } from "bun:test";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	formatPeerAddress,
	lineReader,
	parsePeerAddress,
} from "./mesh-protocol";

describe("agent mesh protocol constants", () => {
	it("names the agents module, one global room, and the current wire version", () => {
		expect(AGENT_MESH_KIND).toBe("agents");
		expect(AGENT_MESH_ROOM_KEY).toBe("room");
		expect(AGENT_MESH_VERSION).toBe(4);
	});
});

describe("lineReader", () => {
	it("emits each LF-delimited JSON value in a single chunk, skipping blank lines", () => {
		const seen: unknown[] = [];
		const read = lineReader(message => seen.push(message));

		read(new TextEncoder().encode('{"t":"roster","peers":[]}\n\n   \n{"t":"peer","peer":{"pid":7}}\n'));

		expect(seen).toEqual([{ t: "roster", peers: [] }, { t: "peer", peer: { pid: 7 } }]);
	});

	it("buffers partial lines across chunks and decodes split multi-byte UTF-8", () => {
		const seen: unknown[] = [];
		const read = lineReader(message => seen.push(message));
		const bytes = new TextEncoder().encode('{"body":"héllo"}\n{"body":"ok"}\n');

		// Split between the two UTF-8 bytes of `é`, and again inside the second line.
		const splitInsideChar = bytes.indexOf(0xc3) + 1;
		const firstLineEnd = bytes.indexOf(0x0a) + 1;
		read(bytes.subarray(0, splitInsideChar));
		expect(seen).toEqual([]);
		read(bytes.subarray(splitInsideChar, firstLineEnd + 3));
		expect(seen).toEqual([{ body: "héllo" }]);
		read(bytes.subarray(firstLineEnd + 3));
		expect(seen).toEqual([{ body: "héllo" }, { body: "ok" }]);
	});

	it("skips malformed JSON lines and keeps reading the next valid message", () => {
		const seen: unknown[] = [];
		const read = lineReader(message => seen.push(message));

		read(new TextEncoder().encode("not json\n{\"t\":\"receipt\"}\n{broken\n{\"t\":\"peer\"}\n"));

		expect(seen).toEqual([{ t: "receipt" }, { t: "peer" }]);
	});

	it("ignores a trailing line until its newline arrives", () => {
		const seen: unknown[] = [];
		const read = lineReader(message => seen.push(message));

		read(new TextEncoder().encode('{"t":"roster","peers":[]}'));
		expect(seen).toEqual([]);
		read(new TextEncoder().encode("\n"));
		expect(seen).toEqual([{ t: "roster", peers: [] }]);
	});
});

describe("peer addresses", () => {
	it("parses <pid> as an instance's main agent", () => {
		expect(parsePeerAddress("4321")).toEqual({ pid: 4321 });
	});

	it("parses <pid>/<id> as a subagent of that instance", () => {
		expect(parsePeerAddress("4321/Task_A-1.2")).toEqual({ pid: 4321, id: "Task_A-1.2" });
	});

	it("reads leading-zero pids as their number", () => {
		expect(parsePeerAddress("0000")).toEqual({ pid: 0 });
		expect(parsePeerAddress("007")).toEqual({ pid: 7 });
	});

	it.each([
		"",
		"main",
		"-1",
		"12a",
		"/abc",
		"12/",
		"12/a/b",
		"12/a b",
		"12/a:b",
		" 12",
		"12 ",
	])("rejects %j as a remote address", address => {
		expect(parsePeerAddress(address)).toBeUndefined();
	});

	it("formats an address back to its wire text", () => {
		expect(formatPeerAddress({ pid: 4321 })).toBe("4321");
		expect(formatPeerAddress({ pid: 4321, id: "Task_A-1.2" })).toBe("4321/Task_A-1.2");
	});

	it("round-trips addresses through parse and format", () => {
		for (const text of ["1", "12345/Main", "77/worker-3"]) {
			expect(formatPeerAddress(parsePeerAddress(text)!)).toBe(text);
		}
	});
});
