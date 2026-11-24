# Improvement: repair exhausted model fallback routing

## Intent

“Models are supposed to be falling back”: preserve model preferences, advance configured chains after exhausted routes, retain user context, and keep cancellation terminal.

## Root evidence

- The original at-0hgvsm worker did fall back from Grok to Codex. Supported transcript `omp:01a20e81-88da-7285-965d-0fb3ca77fc99` records 38 successful Codex turns after launch with `@task`. Quiet print output was not evidence of a stalled route.
- An independent installed CLI regression changed only `task: loopback/primary` into `task: @memory`, `memory: loopback/primary`. The same distinct fallback chain then terminated on HTTP 403 spending-limit, exit 1, empty stdout. Runtime chain construction parsed the raw alias as a concrete selector and returned no candidates.
- Live design had only its primary; judge's `@tiny` and `@smol` entries both resolved to the same Grok. Their explicit chains prevented default inheritance.

## Corrections and owners

The source fallback constructor expands role primaries and entries through existing `resolveConfiguredModelPatterns`. Shared `parseModelString` consumes layered effort selectors with outermost precedence, preserving literal `:max`/`:auto` lookup guards. No independent alias policy, classifier change, advisor override, or retry budget policy was added.

The live YAML now has distinct design/judge chains using existing default/tiny order. Six alias-backed roles were concretized to their identical effective primaries: commit/memory/tiny/toolVerify/widget remain Grok low; plan remains Sonnet auto. This reversible configuration correction makes the existing installed engine usable without changing user model preferences. All other role-specific chains and advisor separation remain unchanged.

## Verification

Source alias/concrete CLI recovery and fallback selector suite: 33 passed, 108 assertions. Full model-resolver test file: 239 passed, 663 assertions. Coding-agent typecheck: 5,822 files clean. The fixture's scanner reports zero findings.

```sh
OMP_FALLBACK_CONFIG="$HOME/.omp/agent/config.yml" \
bun test packages/coding-agent/test/retry-fallback.test.ts \
  packages/coding-agent/test/cli-credit-fallback.test.ts
```

Installed live-role proof (all actual concrete primary selectors; loopback provider transport):

```sh
OMP_TEST_BINARY="$(mise where github:zachbornheimer/oh-my-pi)/omp" \
OMP_LIVE_FALLBACK_CONFIG="$HOME/.omp/agent/config.yml" \
OMP_FALLBACK_CONFIG="$HOME/.omp/agent/config.yml" \
bun test packages/coding-agent/test/cli-credit-fallback.test.ts \
  -t 'live role|concrete primary|configured roles'
```

The probe asserts actual model request sequence, exact user/history conversation preservation, completion marker, and process exit. Provider-specific system instructions may legitimately change on switch. This proves CLI routing and context recovery, not external provider credentials. Separate source cases prove actual RPC user cancellation requests only primary and exits 0, and all exhausted routes terminate after primary/fallback with exit 1.

## Deployment boundary

Signed source fix `4cd1b330c6127461abc9eb0d1c8aeef36a6590d6`, carried topic `fix/exhausted-fallback-chains`, was published and registered through `fork land`. Workflow 45454644160 failed upstream's 72-hour quarantine; installed nothing. Seven pre-existing carried topics also contain ineligible upstream ancestry. Dropping those would discard existing customizations; weakening quarantine or manual installation is not authorized.

**The root alias code fix is NOT INSTALLED.** The installed binary remains `build-20261124171500-8829553-resumefix/omp`; concrete live configuration is the deployed correction. Installed alias regression intentionally remains red until a compliant release is promoted. The authoritative objective remains incomplete for that deployment requirement.
