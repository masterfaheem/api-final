-- 026_presence_last_seen.sql (fix round 3, 14 Nov 2026)
-- Staff presence "last seen" must survive API restarts. Until now it
-- lived ONLY in memory (lib/presence.ts): a fresh API process answered
-- GET /chat/presence with lastSeen null until a staff socket connected
-- AND disconnected, so the CRM pill showed bare "Team offline" with no
-- time. This table holds the single persisted stamp (one row, id = 1);
-- lib/presence.ts writes it on every last-staff disconnect and reads it
-- back on each GET /chat/presence (in-memory stamp as fallback).
-- One statement, CREATE TABLE IF NOT EXISTS, so a re-run is a no-op.
-- No JSON, no CAST — plain MariaDB DDL.
CREATE TABLE IF NOT EXISTS tx_staff_presence (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  last_seen_at DATETIME NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
