-- 018_same_day_delivery.sql (Design v3.0 §7, 14 Nov 2026)
-- Same-day delivery in Lahore, Rs 500 (order before 2pm per the PDF —
-- the 2pm cutoff IS enforced by the API since d844b47: placeOrder
-- rejects 'same_day' at/after 2:00 PM Asia/Karachi, and the website
-- disables the option after 2pm). Standard delivery stays free (fee 0).
-- delivery_option is validated in placeOrder (orders.ts):
-- 'same_day' is rejected unless the order city is Lahore.
-- A half-applied re-run is tolerated (migrate() treats
-- duplicate-column errors as already-applied).
ALTER TABLE tx_online_orders ADD COLUMN delivery_option VARCHAR(20) NOT NULL DEFAULT 'standard';
ALTER TABLE tx_online_orders ADD COLUMN delivery_fee INT NOT NULL DEFAULT 0;
