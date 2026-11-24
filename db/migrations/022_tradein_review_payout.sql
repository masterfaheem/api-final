-- 022_tradein_review_payout.sql (PDF re-audit, 14 Nov 2026)
-- Trade-in review SLA (PDF §10: review within 2h, 10am–8pm) +
-- trade-in payout (PDF §10: "payout ~24h or trade-in credit
-- (+3,000 bonus)").
-- review_due_at is written by POST /trade-ins (submitted + the
-- tradein.reviewSlaHours setting, default 2h) and shown staff-side
-- in the admin trade-in shape. No enforcement sweep: staff display
-- only, per the fix brief.
-- payout_* is written by POST /admin/trade-ins/:id/final (or the
-- later POST /admin/trade-ins/:id/payout): payout_method is one of
-- cash / bank / jazzcash / easypaisa / trade_in_credit;
-- payout_amount is the final price, plus the +Rs 3,000 trade-in
-- bonus (valuation.tradeInBonus) when the method is trade-in
-- credit; payout_paid_at is set when the method is recorded.
-- A half-applied re-run is tolerated (migrate() treats
-- duplicate-column errors as already-applied).
ALTER TABLE tx_tradeins ADD COLUMN review_due_at DATETIME NULL;
ALTER TABLE tx_tradeins ADD COLUMN payout_method VARCHAR(20) NULL;
ALTER TABLE tx_tradeins ADD COLUMN payout_amount INT NULL;
ALTER TABLE tx_tradeins ADD COLUMN payout_bonus INT NOT NULL DEFAULT 0;
ALTER TABLE tx_tradeins ADD COLUMN payout_reference VARCHAR(100) NULL;
ALTER TABLE tx_tradeins ADD COLUMN payout_paid_at DATETIME NULL;
ALTER TABLE tx_tradeins ADD COLUMN payout_by INT UNSIGNED NULL;
