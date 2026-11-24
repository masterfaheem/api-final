-- 012_advisor.sql (Brief build round 1, 13 Nov 2026 — B7)
-- Structured advisor data: the website/app advisor sends workload +
-- budget as message TEXT today, so staff cannot filter by budget.
-- POST /chat/conversations/:id/messages now accepts an optional
-- `advisor: { workload, budget }` field and stores it on the
-- conversation; the public thread and the admin inbox return it.
-- Applied automatically by migrateSafe() on the next deploy boot;
-- recorded in tx_schema_migrations. A half-applied re-run is
-- tolerated: migrate() treats duplicate-column errors as
-- already-applied.
ALTER TABLE tx_conversations ADD COLUMN advisor_workload VARCHAR(120) NULL AFTER topic;
ALTER TABLE tx_conversations ADD COLUMN advisor_budget INT UNSIGNED NULL AFTER advisor_workload;
