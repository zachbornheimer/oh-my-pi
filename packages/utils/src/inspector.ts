/**
 * On-demand Node inspector startup. Kept apart from the shutdown executor so
 * that module only installs the SIGUSR1 signal, and a normal launch never
 * constructs the inspector.
 */

let inspectorOpened = false;

/**
 * Open the Node inspector once per process. `node:inspector` is imported
 * dynamically, not statically: a normal launch must never construct the
 * inspector, and the specifier is unavailable in runtimes that do not ship it,
 * so the module is resolved only at the SIGUSR1 boundary. The URL is reported
 * on stderr for the user to attach a debugger to.
 */
export async function openInspectorOnce(): Promise<void> {
	if (inspectorOpened) return;
	inspectorOpened = true;
	const { default: inspector } = await import("node:inspector");
	inspector.open(undefined, undefined, false);
	const url = inspector.url();
	process.stderr.write(`Inspector opened: ${url}\n`);
}
