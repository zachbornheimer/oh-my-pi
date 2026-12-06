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
