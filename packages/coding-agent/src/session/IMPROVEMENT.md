# Improvement: binary-hot-reload in a worktree whose branch predates its test target

## Applied

- Removed `BinaryReloadFacts.launchExecutable` — pure derived state (`launchPath !== undefined`), per review
  `6234b6c9`/`ce670add` ("should_not_exist: redundant derived state"). `resolveLiveOmpExecutable` never returns a
  non-executable path, so the flag asserted nothing the path could not.
- `decideBinaryReload` guard simplified to `if (!facts.launchPath) return "stay"`.
- Test updated: baseline facts no longer carry the field; the two decision rows that exercised it now use
  `launchPath: undefined`. 16/0, 44 expect().
- Fixed duplicated object keys my own edit introduced in the test's `reloadFacts` (the exact hazard review
  `68b0c5b6` names).

## Declined

- `planBinaryReload`/`BinaryReloadPlan`, `resolveShimLaunchTarget`, `OmpExecutableDiscovery`,
  `BinaryReloadObservation`/`BinaryReloadPolicy` split, moving `miseLatestOmpPaths`/`installStamp` to `pi-utils`,
  `HotReloadEngine`/`HotReloadNotifier` split of `hot-reload.ts`: all rest on restructuring that spans
  `pi-utils`, `omp-remote-target.ts`, `worker-client.ts`, `hot-reload.ts`, and `interactive-mode.ts` — a
  multi-package change outside this worktree's branch and scope, and the reviewer's own verdicts hedge the
  invention ("may be overkill if only binary needs it now").
- Renaming `restartLiveExecutable`: mocked by name in `test/interactive-mode-restart.test.ts:90`; renaming
  cascades into a test file this branch cannot even load (see below).

## Blocker on this worktree (pre-existing, not from these edits)

`test/interactive-mode-restart.test.ts` cannot run on branch `fix/hot-reload-prefers-mise-latest`:
`interactive-mode.ts:515` (present since commit `50034baa52`) imports `../session/host-events`, but no commit in
this branch's history contains `src/session/host-events.ts` — it exists only on `feat/session-info-meta`. The
module-resolution failure reproduces with a clean checkout of HEAD, independent of any local edit.

## Current bytes

- `src/session/binary-hot-reload.ts` sha256 `aa27abc12eea923c2595b6305dcb21be7858be5eeab941e47372885842ea9e97`
- `test/session/binary-hot-reload.test.ts` sha256 `c43987553019f3336c19d985326e24a13f17f87053695dce0ed054fbeb007fa9`
- Suite: `cd .worktrees/oh-my-pi-fix-hot-reload-prefers-mise-latest && bun test packages/coding-agent/test/session/binary-hot-reload.test.ts` — 16 pass, 0 fail.
