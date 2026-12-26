# Improvement: Keep native atask carry within upstream quarantine

## Intent

Rebase the two native atask commits onto the fork's published quarantine-eligible upstream base without changing the quarantine policy.

## Evidence and compatibility

- Previous base: `26702495a57ba8f0161a99ec34a370cba014dedc`; release run `45460599717` rejected its young ancestry.
- Eligible base: `b3142bf7e7e459560919abec0658b5f3851bcbcc`, recorded by successful run `45459937259` and release `build-20261124183143-b3142bf-4556921` in `fork-plan.json`.
- Preserve native dispatch, parent-memory checks, durable atask verification, and restore routing. Apply task contract additions to this base's existing `packages/tui/src/tools/task.ts` owner; do not recreate the later coding-agent task-details module or import later renderer APIs.
- Preserve this base's extension rendering contracts and batch-input behavior rather than importing unrelated newer upstream changes.

## Verification

The three requested native atask test files passed: 30 tests, 138 assertions, zero failures, using Bun 1.4.5. The native loader warned that the existing binary is 19.1.1 while this eligible checkout is 19.1.0; assembled-release checks and installed-binary proof remain the release owner's responsibility.

## Outcome

The carry no longer needs young upstream ancestry. The separate fork-tool defect—creating topics from the mirror tip rather than the quarantine-selected base—is outside this native carry's scope and must be fixed by its owner.

# Improvement: Discover durable cross-host conversations

## Intent

Repair archive reads that treated a host's local files and FTS index as the session authority while Neon append rows held the actual transcript.

## Ownership and contract

- Native eval owns archive dispatch. `get_transcript` already reconstructs append rows plus the catalog trailing fragment; its implementation was not the failing archive owner.
- Durable archive discovery uses the catalog, then the normalized projection keyed by storage path. A stored path is an identity, not a reader-host filename.
- A configured database failure or missing projection coverage is an error, never an empty search result or a hidden local fallback.
- Explicit index installation owns schema. Database triggers own append, rewrite and deletion projection. Explicit, bounded backfill owns old records; reads never create schema or backfill.
- Single-session transcript/messages hydrate a private temporary native-scanner input and remove it in `finally`; returned identity remains the Neon storage path.

## Evidence

- Original missing-session regression: three failures (`/tmp/archive-red.log`): empty search, unresolved cross-host id, empty prompt query.
- Targeted `mise run test:archive`: 25 passing tests / 130 assertions. Covers native prelude callers, cross-host empty catalog bodies, message counts, missing coverage, database outage, and real PostgreSQL-compatible trigger append/rewrite/delete effects.
- Live stored session 01a24325-5942-7634-b939-df5e79bd0234 returned 1,132 messages in known-hit search; it is a code-review session, not the user's requested earlier response-rewriting research.
- Query-time hydration was rejected after a single-session 17.9-second measurement. Indexed small-slice prompt lookup completed in 674ms.
- Durable triggers installed and observed in Neon. Historical coverage is explicitly incomplete; no full-corpus scan was run.

## Deployment

Source topic requires the coordinated fork release/install. Installed native eval has not yet been proven to load this topic. Exact historical response-rewriting research remains unverified; neither the code-review session nor the November clarity session is a substitute.
