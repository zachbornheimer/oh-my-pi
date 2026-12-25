import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

/** One exhausted upstream key (a quota group) and when it serves again. */
export interface QuotaBlock {
	/** Epoch ms at which the key is expected to serve requests again. */
	untilMs: number;
	/** The provider stated the reset (header, error text or complete usage report), as opposed to a guessed backoff. */
	authoritative: boolean;
	/** The provider's own words for why the key is blocked, truncated. */
	reason: string;
	recordedAtMs: number;
}

const MAX_REASON_LENGTH = 300;

/**
 * Remembers which upstream keys hit a usage limit and until when, across turns, sessions and processes.
 * A key is a quota group: every model that spends the same quota shares one entry, so a limit hit on
 * one chain entry takes the whole group out of every fallback walk until its reset.
 *
 * Backed by a small JSON file that every omp process re-reads when its mtime changes; without a path
 * the store lives in memory only.
 */
export class QuotaBlockStore {
	readonly #filePath: string | undefined;
	#blocks = new Map<string, QuotaBlock>();
	/** Identity of the file version last read or written: every write renames a new inode into place. */
	#stamp: string | undefined;

	constructor(filePath?: string) {
		this.#filePath = filePath;
	}

	/** The active block on `group`, or undefined once it expired or when none was recorded. */
	get(group: string, nowMs = Date.now()): QuotaBlock | undefined {
		this.#reload();
		const block = this.#blocks.get(group);
		return block && block.untilMs > nowMs ? block : undefined;
	}

	/**
	 * Record that `group` is exhausted. A guessed deadline never shortens or replaces a deadline the
	 * provider stated; a stated one replaces a guess even when earlier, and two of a kind keep the later.
	 */
	block(group: string, untilMs: number, options: { authoritative: boolean; reason: string }): void {
		this.#reload();
		const nowMs = Date.now();
		const prior = this.#blocks.get(group);
		const priorActive = prior !== undefined && prior.untilMs > nowMs;
		const keepPrior =
			priorActive &&
			((prior.authoritative && !options.authoritative) ||
				(prior.authoritative === options.authoritative && prior.untilMs >= untilMs));
		if (keepPrior) return;
		this.#blocks.set(group, {
			untilMs,
			authoritative: options.authoritative,
			reason: options.reason.slice(0, MAX_REASON_LENGTH),
			recordedAtMs: nowMs,
		});
		this.#persist(nowMs);
	}

	/** Drop the block on `group`, for an explicit user override. */
	clear(group: string): void {
		this.#reload();
		if (!this.#blocks.delete(group)) return;
		this.#persist(Date.now());
	}

	/** Drop every block, as a full reset of retry-fallback cooldown state. */
	clearAll(): void {
		this.#reload();
		if (this.#blocks.size === 0) return;
		this.#blocks.clear();
		this.#persist(Date.now());
	}
	#stampOf(): string {
		const stat = fs.statSync(this.#filePath as string, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
	}
	#reload(): void {
		if (!this.#filePath) return;
		let stamp: string;
		try {
			stamp = this.#stampOf();
		} catch {
			return;
		}
		if (stamp === this.#stamp) return;
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
			const next = new Map<string, QuotaBlock>();
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [group, value] of Object.entries(parsed)) {
					const block = value as Partial<QuotaBlock> | null;
					if (
						block &&
						typeof block.untilMs === "number" &&
						Number.isFinite(block.untilMs) &&
						typeof block.authoritative === "boolean"
					) {
						next.set(group, {
							untilMs: block.untilMs,
							authoritative: block.authoritative,
							reason: typeof block.reason === "string" ? block.reason : "",
							recordedAtMs: typeof block.recordedAtMs === "number" ? block.recordedAtMs : 0,
						});
					}
				}
			}
			this.#blocks = next;
			this.#stamp = stamp;
		} catch (error) {
			// A torn or hand-edited file must not take retry recovery down; memory stays authoritative.
			logger.warn("Quota block file unreadable; keeping in-memory blocks", {
				path: this.#filePath,
				error: error instanceof Error ? error.message : String(error),
			});
			this.#stamp = stamp;
		}
	}

	#persist(nowMs: number): void {
		for (const [group, block] of this.#blocks) {
			if (block.untilMs <= nowMs) this.#blocks.delete(group);
		}
		if (!this.#filePath) return;
		const tempPath = `${this.#filePath}.${process.pid}.tmp`;
		try {
			fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
			fs.writeFileSync(tempPath, `${JSON.stringify(Object.fromEntries(this.#blocks), null, 2)}\n`);
			fs.renameSync(tempPath, this.#filePath);
			this.#stamp = this.#stampOf();
		} catch (error) {
			logger.warn("Quota blocks could not be persisted; they hold for this process only", {
				path: this.#filePath,
				error: error instanceof Error ? error.message : String(error),
			});
			fs.rmSync(tempPath, { force: true });
		}
	}
}

/**
 * The quota group a model spends. A gateway provider fronts several upstream keys and names the key in
 * the first segment of the model id (`gw/anthropic/claude-x` spends the `gw/anthropic` key); every other
 * provider is one key.
 */
export function quotaGroupOf(provider: string, modelId: string, gatewayProviders: readonly string[]): string {
	const separator = modelId.indexOf("/");
	return gatewayProviders.includes(provider) && separator > 0
		? `${provider}/${modelId.slice(0, separator)}`
		: provider;
}
