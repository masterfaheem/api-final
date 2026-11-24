-- 021_reservation_expiry.sql (PDF re-audit, 14 Nov 2026)
-- 24-hour reservation on every online order: a never-paid order must
-- not hold stock indefinitely. reservation_expires_at is placedAt +
-- 24h, written by placeOrder (orders.ts) and returned by /track and
-- /account/orders. The release sweep (sweepExpiredOrderReservations,
-- orders.ts, wired in server.ts) cancels awaiting orders past expiry,
-- which frees the stock hold: RESERVED_SQL (lib/stock.ts) only counts
-- units whose dispatch handover is still 'pending'.
-- Backfill: orders already awaiting payment get created_at + 24h, so
-- the sweep also releases stale pre-migration holds instead of
-- cancelling them the moment it first runs on a live DB.
-- A half-applied re-run is tolerated (migrate() treats
-- duplicate-column errors as already-applied).
ALTER TABLE tx_online_orders ADD COLUMN reservation_expires_at DATETIME NULL;
ALTER TABLE tx_online_orders ADD KEY ix_reservation_expiry (payment_status, reservation_expires_at);
UPDATE tx_online_orders SET reservation_expires_at = created_at + INTERVAL 24 HOUR
 WHERE payment_status = 'awaiting' AND reservation_expires_at IS NULL;
