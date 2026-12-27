import { expect, test } from "bun:test";
import { InputController, shouldSkipHistory } from "./input-controller";

test("secret-bearing slash arguments are excluded from history", () => {
 for (const command of ["/login code", "/login:?code=secret", "/join room", "/mcp add server --token secret"]) expect(shouldSkipHistory(command)).toBe(true);
 for (const command of ["/login", "/join", "login code", "/mcp list", "/model fast"]) expect(shouldSkipHistory(command)).toBe(false);
});

test("non-file image URL reaches an image-accepting prompt unchanged", async () => {
 const delivered: string[] = [];
 const statuses: string[] = [];
 let clipboardReads = 0;
 const prompt = { acceptsImages: true, pasteText: (text: string) => delivered.push(text) };
 const controller = new InputController({ ui: { getFocused: () => prompt, requestRender() {} }, editor: {}, showStatus: (text: string) => statuses.push(text) } as any, {
  readImage: async () => { clipboardReads++; throw new Error("unexpected clipboard read"); }, readText: async () => undefined,
 } as any);
 await controller.handleImagePathPaste("screenshot://remote/screen.png");
 expect(delivered).toEqual(["screenshot://remote/screen.png"]);
 expect(statuses).toEqual([]);
 expect(clipboardReads).toBe(0);
});

test("image paste into a plain prompt is refused", async () => {
 const delivered: string[] = [];
 const statuses: string[] = [];
 const prompt = { pasteText: (text: string) => delivered.push(text) };
 const controller = new InputController({ ui: { getFocused: () => prompt }, editor: {}, showStatus: (text: string) => statuses.push(text) } as any);
 await controller.handleImagePathPaste("screenshot://remote/screen.png");
 expect(delivered).toEqual([]);
 expect(statuses).toEqual(["Image paste is not supported in this prompt"]);
});
