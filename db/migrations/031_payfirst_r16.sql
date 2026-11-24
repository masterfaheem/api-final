-- 031_payfirst_r16.sql (pay-first checkout, round 16, 15 Nov 2026)
-- Faheem (video 2): pay first — the payment proof (screenshot/receipt
-- + reference / transaction ID) is captured BEFORE the order is placed,
-- so POST /orders can create the order with the proof already attached
-- (payment_status "submitted", the existing "screenshot received, under
-- review" state — NO new status). These four nullable columns persist
-- the proof on tx_online_orders; proof-less orders stay "awaiting" and
-- collect the screenshot via the existing chat path, so the columns
-- must stay nullable.
-- Column names checked against the MariaDB reserved-words list:
-- `payment_proof_url`, `payment_proof_type`, `payment_reference` and
-- `transaction_id` are none of them a reserved word (`transaction`
-- alone IS reserved, so the column is `transaction_id`, never
-- `transaction`). Every identifier is backticked anyway — round 15
-- proved an unquoted reserved word (`condition`, migration 030)
-- 500s the migration and every submit.
-- ALTERs only touch tx_online_orders; a half-applied re-run is
-- tolerated (migrate() treats duplicate-column errors as
-- already-applied).
ALTER TABLE `tx_online_orders` ADD COLUMN `payment_proof_url` VARCHAR(500) NULL;
ALTER TABLE `tx_online_orders` ADD COLUMN `payment_proof_type` VARCHAR(20) NULL;
ALTER TABLE `tx_online_orders` ADD COLUMN `payment_reference` VARCHAR(100) NULL;
ALTER TABLE `tx_online_orders` ADD COLUMN `transaction_id` VARCHAR(100) NULL;
