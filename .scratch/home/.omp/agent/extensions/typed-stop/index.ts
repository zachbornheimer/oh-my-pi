// Enter on a bare "stop" during a run is Escape: omp aborts the run and returns queued messages to the editor.
// Without this omp queues the word as steering, which waits behind whatever tool is running.
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const STOP = /^\s*stop[.!]*\s*$/i;
// Enter as legacy, keypad and kitty-protocol terminals send it, with or without Caps/Num Lock.
const ENTER = /^(?:\r|\n|\x1bOM|\x1b\[(?:13|57414)(?:;(?:1|65|129|193)(?::1)?)?u)$/;
const ESCAPE = "\x1b";

export default function typedStop(pi: ExtensionAPI): void {
  let unsubscribe: (() => void) | undefined;
  const listen = (_event: unknown, ctx: ExtensionContext): void => {
    // A new session clears terminal listeners, so each one registers again.
    unsubscribe?.();
    unsubscribe = ctx.ui.onTerminalInput?.((data) => {
      if (!ENTER.test(data) || ctx.isIdle() || !STOP.test(ctx.ui.getEditorText())) return undefined;
      ctx.ui.setEditorText("");
      return { data: ESCAPE };
    });
  };
  pi.on("session_start", listen);
  pi.on("session_switch", listen);
}
