import { expect, it } from "bun:test";
import { installLegacyPiSpecifierShim } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";

// The shim serves the bare `@oh-my-pi/pi-ai` root and itself imports that root; once the
// resolver is installed, the shim must still link against the real package instead of itself.
it("links the pi-ai root shim against the real package after the resolver is installed", async () => {
	installLegacyPiSpecifierShim();
	const shim = await import("@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim");
	expect(typeof shim.streamSimple).toBe("function");
	expect(typeof shim.Type.Object).toBe("function");
});
