-- 029_fixround14.sql (PDF pages 10 + 13, fix round 14, 15 Nov 2026)
-- G13-1: market resale-prices table (Design v3.0 §10 settings page:
--   Model · config / Resale price / Source / Stock; "prices older
--   than 30 days are flagged" — the flag is computed at read time
--   from as_of_date against valuation.priceStaleDays, default 30).
--   Starts EMPTY on purpose: no prices are invented here — the team
--   supplies real values (own last sales + market checks) via
--   POST /admin/market-prices.
-- G13-2/3: the range + note staff send to the customer on approve
--   (POST /admin/trade-ins/:id/approve {low, high, note}).
-- G12-10: the customer's accept/decline of the final offer
--   (POST /trade-ins/:code/accept {payout} / decline).
-- G10-4: 24h no-reply follow-up reminders (POST /admin/sweeps/followup).
-- ALTERs only touch tx_* tables; a half-applied re-run is tolerated
-- (migrate() treats duplicate-column errors as already-applied).
CREATE TABLE IF NOT EXISTS tx_market_prices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  model VARCHAR(150) NOT NULL,
  config VARCHAR(150) NOT NULL DEFAULT '',
  resale_price INT UNSIGNED NOT NULL,
  source VARCHAR(120) NULL,
  stock INT NULL,
  as_of_date DATE NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_model_config (company_id, model, config),
  KEY idx_model (company_id, model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_followup_reminders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  conversation_id INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  done_at DATETIME NULL,
  KEY idx_conv (company_id, conversation_id, done_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE tx_tradeins ADD COLUMN sent_low INT UNSIGNED NULL;
ALTER TABLE tx_tradeins ADD COLUMN sent_high INT UNSIGNED NULL;
ALTER TABLE tx_tradeins ADD COLUMN sent_note VARCHAR(500) NULL;
ALTER TABLE tx_tradeins ADD COLUMN sent_at DATETIME NULL;
ALTER TABLE tx_tradeins ADD COLUMN accepted_payout VARCHAR(20) NULL;
ALTER TABLE tx_tradeins ADD COLUMN offer_accepted_at DATETIME NULL;
ALTER TABLE tx_tradeins ADD COLUMN offer_declined_at DATETIME NULL;
