# Improvement: complete cross-host archive queries with explicit storage ownership

## Intent
Return stored conversation search, session, prompt, message and transcript views without assuming that storage paths exist on this host. Preserve incomplete-coverage errors rather than returning false empty results.

## Contract and inventory
- `createArchivePrelude(...).invoke` remains the public entry; action names, scope and output records stay unchanged.
- `neon-archive.ts` currently owns catalog paging (1), identifier resolution (1), indexed coverage validation (1), temporary transcript lifecycle (1), connection lifecycle (1), and archive view assembly (7). Query storage, transcript adaptation and connection composition become separate owners; archive view assembly stays in `NeonArchive`.
- JSON field-order interpretation occurs in SQL projection (2 regex checks) and raw transcript selection (2 statements). SQL projection must parse supported records as JSON, not infer them from a prefix.
- Index setup currently checks two trigger names without their definitions. Explicit installation must replace both definitions under the source-table locks and invalidate coverage when the projection version changes.
- `archive-index.ts` owns two migration operations plus command lifecycle and batch selection. The maintenance command will own the latter; ordinary reads remain read-only.
- Preserve storage identity/prefix ambiguity, append rows before trailing catalog content, exact message counts, source path provenance, non-searchable tool payloads, prompt merging and view shapes. Preserve the deployed maintenance attempt journal and unattempted-first fairness, so canceled work cannot block every timer batch.

## Goals and evidence
- Ownership: the domain view must contain no SQL, connection construction or temporary file lifecycle; the production prelude composes the dedicated owners.
- Projection: JSON field order and fields beyond 1,024 characters must not hide valid user/assistant messages. Real PGlite regressions exercise both cases.
- Installation: rerunning installation repairs incorrect trigger definitions. Projection-version changes invalidate prior coverage; reinstallation of the same version preserves it.
- Focused proof: `mise run test:archive`, including bounded maintenance resumption. Verification is delegated to the parent; no tests, lint, formatter, build or live database changes were run by this worker. These checks remain NOT PROVEN until the parent executes them.

## Hypotheses
- Existing regexes silently omit valid reordered/long JSON records: visible prefix tests establish the unsafe rule; regression execution remains NOT PROVEN.
- Moving persistence mechanics while retaining native transcript readers preserves public view semantics: caller tests exist; execution remains NOT PROVEN.

## Decisions
Database triggers remain the only automatic projection writer. Explicit installation already replaces both trigger registrations; the isolated SQL review's missing-registration finding does not apply to the actual migration. Atomic database backfill remains with the index owner. Bounded batch policy belongs to archive-maintenance.ts, while the command forwards the existing tick operation. Transcript SQL belongs to NeonArchiveQueries, temporary-file compatibility to transcript-file-adapter.ts, and durable composition to archive-storage.ts. Exact physical-message counting remains necessary because readSessionInfo uses bounded windows and native records are not equivalent to message rows. No checks were run; the parent must run mise run test:archive.
