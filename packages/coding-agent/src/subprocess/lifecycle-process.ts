/** Ownership facts for lifecycle observers. The spawn owner, never an executable-name list,
 * says whether its exact live child is accepting/performing work. Descendants are not inherited.
 * Observers must also bind kernel start identity, census stability and CPU before disposal.
 */
export interface LifecycleProcessOwner {
	registeredAt: number;
	alive(): boolean;
	busy(): boolean;
}
const registryKey = Symbol.for("omp.lifecycle.process-owners.v1");
const globals = globalThis as Record<symbol, unknown>;
const owners = (globals[registryKey] ??= new Map<number, LifecycleProcessOwner>()) as Map<number, LifecycleProcessOwner>;

export function registerLifecycleHelper(pid: number, facts: Pick<LifecycleProcessOwner, "alive" | "busy">): () => void {
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid helper process id");
	const owner: LifecycleProcessOwner = { ...facts, registeredAt: Date.now() };
	owners.set(pid, owner);
	return () => { if (owners.get(pid) === owner) owners.delete(pid); };
}
