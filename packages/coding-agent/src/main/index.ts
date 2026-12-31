/**
 * Process entry point: register local inference and hand argv to the CLI mode dispatcher.
 * Session, model, and TUI procedures live in `main.owner.ts` and the CLI/mode owners it delegates to.
 *
 * This is a directory index on purpose: with no `main.ts`, git sees it as renamed to
 * `root-launch.ts` and applies other branches' edits to it there.
 */
import { registerLocalInferenceApi } from "../tiny/local-inference-api";

export * from "../main.owner";

export async function main(args: string[]): Promise<void> {
	registerLocalInferenceApi();
	// Lazy: the CLI graph loads only after local inference is registered.
	const { runCli } = await import("../cli");
	await runCli(args.length === 0 ? ["launch"] : args);
}
