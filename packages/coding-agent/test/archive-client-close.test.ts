import { describe, expect, it } from "bun:test";
import { openArchiveClient } from "../src/memory-backend/archive/client";

/** A backend message: one tag byte, the big-endian length, the body. */
function message(tag: string, body: number[]): Uint8Array {
	const out = new Uint8Array(5 + body.length);
	out[0] = tag.charCodeAt(0);
	new DataView(out.buffer).setInt32(1, 4 + body.length);
	out.set(body, 5);
	return out;
}

describe("openArchiveClient end", () => {
	// Real sockets and Bun's own pool timer: a fake clock cannot drive either.
	it("returns while a query the server never answers is still pending", async () => {
		const queried = Promise.withResolvers<void>();
		const greeted = new WeakSet<object>();
		using server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket) {
					if (greeted.has(socket)) return queried.resolve();
					greeted.add(socket);
					socket.write(message("R", [0, 0, 0, 0]));
					socket.write(message("Z", ["I".charCodeAt(0)]));
				},
			},
		});
		const client = openArchiveClient({
			env: { SESSIONS_DB_URL: `postgres://u:p@127.0.0.1:${server.port}/db?sslmode=disable` },
		});
		const rejected = client.query("select 1").then(
			() => false,
			() => true,
		);
		await queried.promise;

		await client.end();

		expect(await rejected).toBe(true);
	}, 10_000);
});
