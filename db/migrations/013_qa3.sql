-- 013_qa3.sql (QA Round 3 fix round, 13 Nov 2026)
-- A10: support->CRM ticket sync visibility. syncSupportTicketToCrm was
-- best-effort with only a console.error, so a failed sync looked
-- identical to success from the website's side (the SUP-32C021 gap).
-- The web-request row now carries its sync state, set on success /
-- failure, and the admin list/detail shape exposes it (see
-- src/routes/webrequests.ts). Non-support kinds are 'not_applicable':
-- nothing is ever synced for them. The CRM backfill stays the retry
-- path. A half-applied re-run is tolerated: migrate() treats
-- duplicate-column errors as already-applied.
-- A14: handoff-guard signal. The anti-loop guard keyed itself to
-- user-visible wording ("...wapas le li hai", "Passed to staff: AI
-- was not sure"), so a copy change silently disabled it. tx_messages
-- now carries a structured `kind` (handToStaff writes
-- 'handoff:<reason>', takeBackFromStaff writes 'takeback'); the guard
-- reads the kind and only falls back to the old text match for rows
-- written before this migration (kind IS NULL). Pre-migration DBs keep
-- working: addMessage retries the insert without `kind` on
-- ER_BAD_FIELD_ERROR (see src/lib/chat.ts).
ALTER TABLE tx_messages ADD COLUMN kind VARCHAR(40) NULL;
ALTER TABLE tx_web_requests ADD COLUMN crm_sync_status VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE tx_web_requests ADD COLUMN crm_synced_at TIMESTAMP NULL;
ALTER TABLE tx_web_requests ADD COLUMN crm_sync_error VARCHAR(500) NULL;
