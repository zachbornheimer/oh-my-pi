/**
 * A display-less host cannot show a window, so an open that does not say `headed` launches
 * headless even when the synced `browser.headless` setting asks for a window. An explicit
 * `headed: true` is not rewritten; it fails naming the host fact and `headed: false`.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

function session(headless: boolean): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"browser.webkit": false,
			"browser.relay": false,
			"browser.headless": headless,
		}),
	};
}

const OPEN = { action: "open", app: "chromium" } as const;
/** No display server: the host fact the setting cannot override. */
const DISPLAY_LESS = { DISPLAY: "", WAYLAND_DISPLAY: "" };
const DISPLAY = { DISPLAY: ":0" };

describe("chromium kind on a display-less host", () => {
	it("launches headless when the open does not say headed, even with browser.headless false", async () => {
		expect(await resolveBrowserKind(OPEN, session(false), DISPLAY_LESS)).toMatchObject({
			kind: "headless",
			headless: true,
		});
	});

	it("keeps a window when a display is present and browser.headless is false", async () => {
		expect(await resolveBrowserKind(OPEN, session(false), DISPLAY)).toMatchObject({
			kind: "headless",
			headless: false,
		});
	});

	it("keeps a window on a display-less host when the setting asks for one and a display is named by WAYLAND_DISPLAY", async () => {
		expect(await resolveBrowserKind(OPEN, session(false), { WAYLAND_DISPLAY: "wayland-0" })).toMatchObject({
			kind: "headless",
			headless: false,
		});
	});

	it("refuses an explicit headed open on a display-less host, naming the host fact and headed: false", async () => {
		await expect(resolveBrowserKind({ ...OPEN, headed: true }, session(false), DISPLAY_LESS)).rejects.toThrow(
			/no display server.*headed: false/,
		);
	});
});
