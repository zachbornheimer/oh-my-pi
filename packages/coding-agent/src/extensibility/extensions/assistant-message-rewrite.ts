import type { AssistantMessage, TextContent } from "@oh-my-pi/pi-ai";

function textMetadata(block: TextContent) {
	const { text: _text, textSignature: _signature, ...metadata } = block;
	return metadata;
}

/** Owns accepted text; every other field remains owned by the original message. */
export class AssistantMessageRewrite {
	readonly #texts: (string | undefined)[];

	constructor(private readonly original: AssistantMessage) {
		this.#texts = original.content.map(block => (block.type === "text" ? block.text : undefined));
	}

	/** Handlers cannot mutate the source message, including usage and provider metadata. */
	snapshot(): AssistantMessage {
		return structuredClone({ ...this.original, content: this.#content() });
	}

	/** Validate before committing any text, comparing against an unexposed snapshot. */
	accept(replacement: unknown): boolean {
		const expected = structuredClone(this.#content());
		if (
			!Array.isArray(replacement) ||
			replacement.length !== expected.length ||
			expected.some((previous, index) => {
				const block = replacement[index];
				if (!block || typeof block !== "object" || block.type !== previous.type) return true;
				if (block.type !== "text") return !Bun.deepEquals(block, previous);
				return (
					typeof block.text !== "string" ||
					previous.type !== "text" ||
					!Bun.deepEquals(textMetadata(block), textMetadata(previous))
				);
			})
		) return false;
		for (const [index, block] of replacement.entries()) {
			if (block.type === "text") this.#texts[index] = block.text;
		}
		return true;
	}

	result(): AssistantMessage["content"] | undefined {
		return this.original.content.some((_block, index) => this.#changed(index)) ? this.#content() : undefined;
	}

	#changed(index: number): boolean {
		const block = this.original.content[index];
		return block?.type === "text" && this.#texts[index] !== block.text;
	}

	#content(): AssistantMessage["content"] {
		return this.original.content.map((block, index) => {
			// Reuse original blocks so symbol-keyed provider execution markers survive.
			if (block.type !== "text" || !this.#changed(index)) return block;
			const { textSignature: _stale, ...metadata } = block;
			return { ...metadata, text: this.#texts[index] as string };
		});
	}
}
