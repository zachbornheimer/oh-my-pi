import { expect, it, vi } from "bun:test";
import { AppFrame } from "../src/modes/interactive/frame";
import { initTheme } from "../src/ui/theme/service";

it("reads the prepaint frame's disconnect policy after start, so adoption and settings changes take effect", async () => {
	await initTheme();
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	const start = vi.spyOn(frame.shell, "start").mockResolvedValue(undefined);
	try {
		await frame.start({ resizeScrollback: "preserve" });
		const keepAlive = start.mock.calls[0][0].driver?.keepAliveOnDisconnect;
		expect(keepAlive?.()).toBe(true);
		frame.keepAliveOnDisconnect = false;
		expect(keepAlive?.()).toBe(false);
		frame.keepAliveOnDisconnect = true;
		expect(keepAlive?.()).toBe(true);
	} finally {
		start.mockRestore();
	}
});
