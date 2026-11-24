-- 028_audit_logs.sql (fix round 2, 15 Nov 2026)
-- Business-action audit trail. The table already exists on live
-- (created by the CRM — its /api/audit-logs route reads it), but
-- it never lived in the API's own migrations, so a fresh API-only
-- database had no table for lib/audit.ts to write to. Same columns
-- as the CRM's db/crm-dev-schema.sql definition, CREATE TABLE IF
-- NOT EXISTS so a re-run on live is a no-op.
CREATE TABLE IF NOT EXISTS audit_logs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NULL, user_id INT UNSIGNED NULL, action VARCHAR(40) NOT NULL,
  entity_type VARCHAR(60) NULL, entity_id INT UNSIGNED NULL, old_values JSON NULL, new_values JSON NULL,
  ip_address VARCHAR(64) NULL, user_agent VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
