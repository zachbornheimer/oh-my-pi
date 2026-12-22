/**
 * Read-only facts about where a conversation ends.
 *
 * Recovery asks three questions of a transcript: where the conversation ends
 * (trailing context rows do not end it), which assistant turn a failure
 * belongs to, and whether a failed tool batch can be replayed without
 * repeating a call that already ran. This module answers them and changes
 * nothing.
 */
import { type AgentMessage, isExcludedFromContext, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import { shouldDropTruncatedThinkingOnlyAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { isEvalStateContext } from "../eval/state";
import { isUserAuthoredMessage } from "./messages";
import { isUserQueuedMessage } from "./queued-messages";

/**
 * End of the conversation in `messages`, before trailing context-only messages:
 * eval runtime snapshots (appended at startup and on display-context rebuilds),
 * deliveries folded in without a turn — e.g. an `async-result` landing while a
 * user interrupt suppresses auto-resume — and rows kept out of context (`!!`
 * runs, excluded extension rows). They trail a failed turn without ending it.
 * A user-authored custom prompt that reaches the model is conversation.
 */
export function conversationEnd(messages: readonly AgentMessage[]): number {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1];
    if (!isExcludedFromContext(message) && (message.role !== "custom" || isUserAuthoredMessage(message))) break;
    end--;
  }
  return end;
}

export function syntheticToolResultTailStart(messages: readonly AgentMessage[]): number {
  let index = conversationEnd(messages);
  while (index > 0 && isSyntheticToolResultMessage(messages[index - 1])) {
    index--;
  }
  return index;
}

/**
 * Index of the assistant turn ending at `tail` (a context index), looking back
 * over the synthetic results the loop paired with its unrun tool calls. A real
 * result means a call ran, so a mixed tail never resolves to the turn.
 */
export function failedTurnStart(messages: readonly AgentMessage[], tail: number): number {
  let index = tail;
  while (index > 0 && isSyntheticToolResultMessage(messages[index])) index--;
  const assistant = messages[index];
  if (index === tail || assistant?.role !== "assistant") return index;
  const callIds = new Set(assistant.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
  for (let i = index + 1; i <= tail; i++) {
    const result = messages[i];
    if (result.role !== "toolResult" || !callIds.has(result.toolCallId)) return tail;
  }
  return index;
}

export function retryableAssistantTurnEnd(messages: readonly AgentMessage[]): number | undefined {
  const turnEnd = syntheticToolResultTailStart(messages);
  const message = messages[turnEnd - 1];
  if (message?.role !== "assistant") return undefined;
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
  return turnEnd;
}

/** An assistant turn cut off before any text or tool call; no provider replays it. */
export function isCutOffAssistant(message: AgentMessage): boolean {
  return message.role === "assistant" && shouldDropTruncatedThinkingOnlyAssistant(message);
}

/**
 * The last prompt in `messages[0, end)` that no replayed assistant turn has
 * answered yet: a user prompt, or the operator's `.`/`c` continue directive.
 */
export function unansweredPrompt(messages: readonly AgentMessage[], end: number): AgentMessage | undefined {
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant") {
      if (!isCutOffAssistant(message)) return undefined;
    } else if (isUserQueuedMessage(message) || (message.role === "developer" && message.userInitiated === true)) {
      return message;
    }
  }
  return undefined;
}

/** A result the loop wrote for a call it skipped rather than ran: a pending soft tool requirement refused it, so nothing failed. */
export function isSkippedToolResult(message: AgentMessage): boolean {
  return isSyntheticToolResultMessage(message) && message.details?.source === "assistant_stop_skipped";
}

/** Whether `messages` ends in a failed/aborted turn whose most recent activity was a tool call. */
export function abortedToolCallTail(messages: readonly AgentMessage[]): boolean {
  const turnEnd = retryableAssistantTurnEnd(messages);
  if (turnEnd === undefined) return false;
  // Synthetic tool results only ever trail a turn that emitted tool calls.
  if (isSyntheticToolResultMessage(messages[turnEnd])) return true;
  const beforeTurn = messages[turnEnd - 2];
  return beforeTurn?.role === "toolResult" && beforeTurn.isError === true && !isSkippedToolResult(beforeTurn);
}

/**
 * Index of the first trailing failed tool result to strip for a tool replay,
 * or undefined when the tail does not qualify.
 *
 * Qualifies when the transcript ends in a fully failed/aborted tool batch
 * whose anchor assistant turn completed with runnable arguments
 * (`toolUse`/`stop`) — optionally followed by an aborted boundary with no tool
 * calls of its own (a live Esc; a restored session has already dropped it).
 * Stripping from the returned index leaves that assistant as the transcript
 * tail, which `Agent.continue()` resumes by re-executing the calls. A
 * partially successful batch never qualifies: re-running a completed call
 * would repeat its side effects. Synthetic placeholder tails never qualify
 * either — their anchor is the aborted turn itself and its arguments may be
 * truncated, so those are re-generated via a fresh model call instead. Nor
 * does a batch the loop skipped rather than ran (a pending soft tool
 * requirement refused it): replaying it would run what the loop refused. Nor
 * does a tail carrying a delivery other than an eval snapshot: the strip
 * would erase it from history, while a fresh model call keeps it in context.
 */
export function toolReplayStart(messages: readonly AgentMessage[]): number | undefined {
  let end = conversationEnd(messages);
  for (let i = end; i < messages.length; i++) {
    if (!isEvalStateContext(messages[i])) return undefined;
  }
  const tail = messages[end - 1];
  if (tail?.role === "assistant") {
    if (tail.stopReason !== "aborted" && tail.stopReason !== "error") return undefined;
    if (tail.content.some(block => block.type === "toolCall")) return undefined;
    end -= 1;
  }
  let start = end;
  while (start > 0 && messages[start - 1].role === "toolResult") start--;
  if (start === end) return undefined;
  const anchor = messages[start - 1];
  if (anchor?.role !== "assistant") return undefined;
  if (anchor.stopReason !== "toolUse" && anchor.stopReason !== "stop") return undefined;
  const callIds = new Set<string>();
  for (const block of anchor.content) {
    if (block.type === "toolCall") callIds.add(block.id);
  }
  if (end - start !== callIds.size) return undefined;
  for (let i = start; i < end; i++) {
    const result = messages[i];
    if (result.role !== "toolResult" || result.isError !== true || !callIds.has(result.toolCallId)) {
      return undefined;
    }
    if (isSkippedToolResult(result)) return undefined;
  }
  return start;
}
