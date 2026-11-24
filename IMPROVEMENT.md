# Improvement: retire stale extension reporters during live refresh

## Intent

Make live extension refresh observe dependency repairs without allowing detached work from a retired extension to report stale failures.

## Evidence and hypotheses

- Real `loadLegacyPiModule` relative dependency probe observed A then B after only the dependency changed: relative import-cache retention is refuted on this source.
- The SDK regression through `createAgentSession`, production `initializeExtensions`, and `session.refreshExtensions({ changedOnly: true })` observed A, B, then a rejected A promise's stale message. Detached message delivery after replacement is confirmed.
- The same immediate dependency edit initially produced no replacement: asynchronous baseline capture could fingerprint repaired bytes before completing startup. Awaiting baseline capture removes this startup race.
- Absolute dependency imports retained old code in a separate probe. They are not the load checker's relative-import path and are not changed in this pass.

## Ownership and contract

- Existing `extensionSignature` owns dependency change detection; no wrapper-level reload policy is added.
- The runner owns message authority: shutdown revokes an instance after its shutdown handlers finish; activation and session-start restore authority for a reused instance, including rollback.
- `ConcreteExtensionAPI.sendMessage` checks that authority before delegating. Live delivery and runtime errors retain their existing behavior. A retired instance's detached send is ignored because it no longer owns the session.
- Resource/subscription disposal also revokes message authority for removed and rejected instances.
- SDK baseline capture completes before the refresher is exposed.
- This host change cannot replace already-created APIs in an older compiled runtime through extension refresh. It becomes active when the fixed host binary starts; a successful extension refresh alone does not prove host activation.

## Proof

The new regression was red on the old owner with `[A, B, stale A failure]` instead of `[A, B]`. Focused SDK and reloader suites then passed 42 tests. Coverage includes dependency-only edits without warmup, a pending rejected A promise after replacement B, unchanged entries, rollback, removal, rejected startup, timers, and bus subscriptions. Final restart-authority coverage is included in the focused gate.

Acceptance owner command:
`/Users/zbornheimer/.local/share/mise/installs/bun/1.4.5/bin/bun test /Users/zbornheimer/Developer/Personal/.worktrees/oh-my-pi-fix-extension-dependency-refresh/packages/coding-agent/test/sdk-extensions-hot-reload.test.ts /Users/zbornheimer/Developer/Personal/.worktrees/oh-my-pi-fix-extension-dependency-refresh/packages/coding-agent/test/session/extensions-hot-reload.test.ts`

The requested wrapper acceptance remains unchanged. Full repository build/gate and deployment are NOT PROVEN here; the parent owns release integration. No entrypoint extraction or new production module is introduced.
