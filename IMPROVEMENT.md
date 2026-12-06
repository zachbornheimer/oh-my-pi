# Improvement: Separate assistant rewrite validation from dispatch

## Intent
Keep automatic clarity corrections in the original response, with required review failing closed. This correction covers the newly added assistant-message contract, not unrelated legacy event, provider, todo, UI, or type organization.

## Contract and ownership
`ExtensionRunner.emitAssistantMessage(message, signal?)` retains its existing invocation and return shape: accepted text-only content, or `undefined` for unchanged content. Required-handler failures still reject with `AssistantMessageRejectedError`; optional failures retain existing reporting. The runner owns handler dispatch and failure attribution. `AssistantMessageRewrite` owns detached snapshots, block-position validation, original block identity, and stale text-signature removal.

## Inventory and evidence
One validation/state owner previously lived inside `runner.ts:emitAssistantMessage`: snapshot construction, text metadata comparison, positional validation, accepted text accumulation, signature normalization, and final content construction. All now belong to `assistant-message-rewrite.ts`; the runner delegates instead of maintaining another implementation. The SDK consumer at `sdk.ts` retains its unchanged public call. Existing `assistant_message` integration cases cover required registration, failure, timeout, cancellation, sparse replacements, chaining, provider symbols, and signatures.

## Hypothesis and proof
Moving validation without changing dispatch preserves visible behavior while removing assistant-text policy from the runner. The existing `test:required-assistant-rewrite` task is the focused acceptance proof. Checks are delegated to the parent agent; this correction does not claim an executed test result or installed release.

## Scope decision
The deferred review's proposed whole-file replacements contain unresolved APIs and placeholders. They are not adopted. Existing unrelated dispatch, todo, keybinding, provider, and public type contracts remain intact. No generic workflow framework or stop-hook continuation is introduced.
