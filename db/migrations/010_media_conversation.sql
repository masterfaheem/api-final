-- 010_media_conversation.sql (QA fix round, 12 Nov 2026 — F-20)
-- Bind every uploaded media file to the conversation it was sent in,
-- so orphaned uploads can be found and cleaned up
-- (scripts/cleanup-media.ts). Runs once, recorded in
-- tx_schema_migrations; a half-applied re-run is tolerated because
-- migrate() treats duplicate-column errors as already-applied.
ALTER TABLE tx_media ADD COLUMN conversation_id INT UNSIGNED NULL AFTER company_id;
ALTER TABLE tx_media ADD KEY ix_media_conversation (conversation_id);
