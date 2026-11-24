-- 011_rate_limits.sql (FINAL QA F1, 13 Nov 2026 — rate limits must survive multi-process)
-- @fastify/rate-limit's default store is in-process memory (LocalStore):
-- every Node process counts on its own, so a declared "5/min" limit is
-- really 5/min PER PROCESS. The live API runs under the LiteSpeed lsnode
-- runner, which may serve requests from more than one process — the
-- 13 Nov QA probes (7 conversation creates, 15 ask-ai calls, 25 /open
-- calls, all under their declared caps) are exactly what per-process
-- counting looks like. Counters live here instead, keyed by route +
-- client IP (src/lib/rateLimitStore.ts), so every process shares one
-- count. The store upserts one row per key; an expired window resets
-- to 1 in the same statement, so a key's row is reused forever and
-- rows for dead keys just sit until a periodic cleanup deletes rows
-- whose window ended long ago (no cleanup job yet — one row per active
-- IP per limited route is small). Applied automatically by migrateSafe()
-- on the next deploy boot; recorded in tx_schema_migrations.
CREATE TABLE IF NOT EXISTS tx_rate_limits (
  k VARCHAR(255) NOT NULL PRIMARY KEY,
  current INT NOT NULL,
  window_start_ms BIGINT NOT NULL,
  KEY ix_rate_limits_window (window_start_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
