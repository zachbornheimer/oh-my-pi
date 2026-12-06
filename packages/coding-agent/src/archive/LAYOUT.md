archive.ts: local history views and presentation contracts
activity.ts: native transcript scanning and result presentation
transcript.ts: bounded readable transcript view
neon-archive.ts: archive-domain views over complete durable conversations
neon-archive-queries.ts: validated durable catalog identities and complete indexed conversations
neon-transcript-source.ts: stored JSONL adaptation to existing transcript readers
archive-database.ts: scoped database connection and archive read composition
archive-index.ts: explicit schema migration and atomic path projection
archive-index.sql: transactional JSONL projection definitions
archive-index-command.ts: maintenance command lifecycle and bounded backfill execution
prelude-definition.ts: validation, composition, and selecting the configured archive store
