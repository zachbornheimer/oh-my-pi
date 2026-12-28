// TEMPORARY test stub, never committed: the real module lives in a carried fork layer.
export type ShakeMode = "elide" | "images" | "thinking";
export interface ShakeResult {
	mode: ShakeMode;
}
export function formatShakeSummary(_result: ShakeResult): string {
	return "";
}
