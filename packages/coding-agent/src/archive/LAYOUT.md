archive.ts: local history views and presentation contracts
activity.ts: native transcript scanning and result presentation
transcript.ts: bounded readable transcript view
neon-archive.ts: archive-domain views over complete durable conversations
neon-archive-queries.ts: validated durable catalog identities and complete indexed conversations
neon-transcript-source.ts: coordinates stored transcript lines with native readers
transcript-file-adapter.ts: ordered JSONL materialization, exact physical-message count, and temporary resource lifetime
archive-database.ts: scoped database connection and archive read composition
archive-index.ts: explicit schema migration and atomic path projection
archive-index.sql: transactional JSONL projection definitions
archive-index-command.ts: explicit maintenance CLI dispatch
archive-maintenance.ts: bounded historical batch selection, fairness, and timeout policy
archive-storage.ts: durable reader composition
prelude-definition.ts: validation, composition, and selecting the configured archive store
