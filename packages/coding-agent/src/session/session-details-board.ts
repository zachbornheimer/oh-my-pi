import { truncateToWidth } from "../utils/text-width";

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

const FIELDS = [
	"Name",
	"Id",
	"Directory",
	"Created",
	"Modified",
	"Model",
	"Mode",
	"Activity",
	"End state",
	"Goal",
	"First",
	"Last asked",
	"Last reply",
] as const;

export type DetailsField = (typeof FIELDS)[number];

export interface BoardStream {
	write(text: string): unknown;
	isTTY?: boolean;
	columns?: number;
}

/**
 * The live tree `--resume <text> --details` draws while answers arrive: one row per fact, a spinner on each row
 * without one. Draws nothing on a stream that is not a terminal.
 */
export class SessionDetailsBoard {
	readonly #out: BoardStream;
	readonly #query: string;
	readonly #values = new Map<DetailsField, string>();
	#status = "finding the session";
	#frame = 0;
	#drawn = 0;
	#timer: NodeJS.Timeout | undefined;

	constructor(out: BoardStream, query: string, intervalMs = 80) {
		this.#out = out;
		this.#query = query;
		if (!out.isTTY) return;
		this.#draw();
		this.#timer = setInterval(() => {
			this.#frame++;
			this.#draw();
		}, intervalMs);
	}

	status(text: string): void {
		this.#status = text;
		if (this.#timer) this.#draw();
	}

	/** Answers rows. A key present with no value shows a dash: the question is settled, there is nothing to show. */
	fill(values: Partial<Record<DetailsField, string | undefined>>): void {
		for (const field of FIELDS) {
			if (field in values) this.#values.set(field, values[field] || "-");
		}
		if (this.#timer) this.#draw();
	}

	/** Stops the spinners and erases the tree, leaving the cursor where it began. */
	close(): void {
		if (!this.#timer) return;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#erase();
	}

	#erase(): void {
		if (this.#drawn) this.#out.write(`\x1b[${this.#drawn}A\r\x1b[J`);
		this.#drawn = 0;
	}

	#draw(): void {
		const spinner = FRAMES[this.#frame % FRAMES.length];
		const lines = [
			`Session "${this.#query}"`,
			...FIELDS.map((field, i) => {
				const branch = i === FIELDS.length - 1 ? "└─" : "├─";
				return `${branch} ${field.padEnd(11)}${this.#values.get(field) ?? spinner}`;
			}),
			`${spinner} ${this.#status}`,
		];
		// One terminal row each, or the cursor math that redraws in place breaks.
		const width = Math.max(20, (this.#out.columns ?? 80) - 1);
		const text = lines.map(line => truncateToWidth(line.replace(/[\x00-\x1f\x7f-\x9f]+/g, " "), width)).join("\n");
		this.#erase();
		this.#out.write(`${text}\n`);
		this.#drawn = lines.length;
	}
}
