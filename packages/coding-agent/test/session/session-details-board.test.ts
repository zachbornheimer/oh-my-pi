import { describe, expect, it } from "bun:test";
import { SessionDetailsBoard } from "@oh-my-pi/pi-coding-agent/session/session-details-board";

const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]$/;

function terminal() {
	const writes: string[] = [];
	return {
		isTTY: true,
		columns: 80,
		write(text: string) {
			writes.push(text);
		},
		/** The rows of the newest frame, by field name. */
		rows(): Map<string, string> {
			const frame = writes.findLast(text => !text.startsWith("\x1b")) ?? "";
			return new Map(
				frame
					.split("\n")
					.filter(line => /^[├└]─ /.test(line))
					.map(line => [line.slice(3, 14).trim(), line.slice(14)]),
			);
		},
		writes,
	};
}

describe("SessionDetailsBoard", () => {
	it("spins every unanswered row and shows each answer as it arrives", () => {
		const out = terminal();
		const board = new SessionDetailsBoard(out, "MISE", 60_000);
		try {
			expect([...out.rows().values()].every(value => SPINNER.test(value))).toBe(true);

			board.fill({ Id: "01a2c360", Directory: "/Users/me/tmp" });
			const partial = out.rows();
			expect(partial.get("Id")).toBe("01a2c360");
			expect(partial.get("Directory")).toBe("/Users/me/tmp");
			for (const [field, value] of partial) {
				if (field !== "Id" && field !== "Directory") expect(value).toMatch(SPINNER);
			}

			board.fill({ Name: "MISE: Autoinstall", Mode: undefined });
			expect(out.rows().get("Name")).toBe("MISE: Autoinstall");
			expect(out.rows().get("Mode")).toBe("-");
			expect(out.rows().get("Model")).toMatch(SPINNER);
		} finally {
			board.close();
		}
		expect(out.writes.at(-1)).toContain("\x1b[J");
	});

	it("writes nothing when the output is not a terminal", () => {
		const writes: string[] = [];
		const board = new SessionDetailsBoard({ write: text => writes.push(text) }, "MISE");
		board.status("matching titles");
		board.fill({ Id: "x" });
		board.close();
		expect(writes).toEqual([]);
	});
});
