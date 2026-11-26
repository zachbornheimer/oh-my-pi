# Improvement: binary-hot-reload review history and final state

## Applied (three commits on `fix/hot-reload-prefers-mise-latest`)

- `d67edc551f` — trim derived reload state: removed `BinaryReloadFacts.launchExecutable`
  (pure derived state; `resolveLiveOmpExecutable` never names a non-executable), named `isMiseShim`,
  removed dead `BINARY_HOT_RELOAD_POLL_MS` (zero callers at HEAD), fixed duplicated doc lines.
- `45978672f1` — the real fix: reload an in-place-replaced running binary. A path-only comparison
  misses the Linux inode replace (same path, different image); `BinaryReloadFacts.runningImageReplaced`
  gates the decision, local only (remote installs are new stamped paths by construction).
  Decision-table row added; suite 17/0.
- `92d231303b` — the dedup the reviewer named: `runningImageReplaced` now has exactly one
  definition, in `packages/utils/src/env.ts` (which already owned `isCompiledBinary`), imported by
  both `binary-hot-reload.ts` and `worker-client.ts`.

## Reviewer history on this file

Six reviews, four verdicts: 0.661 (`6234b6c9`) → 0.652 (`ce670add`) → 0.662 (`a304276c`) →
0.648 (`f468aad0`), plus two measurements that died on the reviewer's own schema errors
(`platform.N.availability` enum). Each round accepted the previous round's changes and proposed a
new architecture. Two real findings came out of all six: the inode gate and the dedup. Both landed.

## Declined, with reasons

- `HotReloadUnit`/`IdleHotReloadExecutor` rewrite of `hot-reload.ts`, `OmpInstallResolver`,
  `omp-remote-config.ts`/`omp-remote-ssh.ts` split: the multi-module restructuring declined in every
  round; two consumers do not justify the platform, and the coordinator's contract
  (`signature`/`shouldReload`/`reload`/`deferredMessage`) is consumed by `tools-hot-reload.ts` and
  others, so reshaping it cascades beyond this worktree's branch.
- `#serialized`'s `catch(() => {})`: **not** a swallowed error — `#executeSlot` routes every reload
  failure to `notify("error", …)`; the catch exists so the serialization tail never becomes an
  unhandled rejection. Removing it would crash or double-report.
- Bun default parameters (`env: NodeJS.ProcessEnv = Bun.env`): these are the test seams the
  decision-table and discovery tests inject explicit env through; removing them removes the tests'
  injection point.
- Renames (`decideBinaryReload` → `shouldRestartForNewBinary`, `readBinaryReloadFacts` →
  `observeBinaryRestartInputs`, `HotReloadSubsystem` → `HotReloadUnit`): the same rename loop
  recorded in `git-landing/IMPROVEMENT.md` — each round proposes new names for symbols the last
  round accepted.

## Blocker on this worktree (pre-existing)

`test/interactive-mode-restart.test.ts` cannot run on `fix/hot-reload-prefers-mise-latest`:
`interactive-mode.ts:515` imports `../session/host-events`, which exists only on
`feat/session-info-meta`, never in this branch's history. Reproduces on a clean HEAD checkout.

## Regression proof

`cd .worktrees/oh-my-pi-fix-hot-reload-prefers-mise-latest && bun test packages/coding-agent/test/session/binary-hot-reload.test.ts`
— 17 pass, 0 fail, 45 expect(). `bun x tsc --noEmit -p packages/coding-agent` clean.
