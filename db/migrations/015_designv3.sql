-- 015_designv3.sql (Design v3.0 API build, 14 Nov 2026)
-- Valuation rules change history (§11), v3 trade-in estimate +
-- expected price + inspection visit (§10/§11), chat CRM labels
-- (§9), reseller quote requests (§12), customer reviews (§12).
-- ALTERs only touch tx_* tables (same pattern as 014); a
-- half-applied re-run is tolerated (migrate() treats
-- duplicate-column errors as already-applied).
CREATE TABLE IF NOT EXISTS tx_settings_history (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, skey VARCHAR(60) NOT NULL,
  old_value JSON NULL, new_value JSON NULL,
  changed_by INT UNSIGNED NULL,
  changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_key (company_id, skey, changed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE tx_tradeins ADD COLUMN expected_price DECIMAL(14,2) NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_point INT UNSIGNED NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_low INT UNSIGNED NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_high INT UNSIGNED NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_valid_until DATETIME NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_breakdown JSON NULL;
ALTER TABLE tx_tradeins ADD COLUMN v3_approval VARCHAR(12) NULL;
ALTER TABLE tx_tradeins ADD COLUMN visit_slot VARCHAR(40) NULL;
ALTER TABLE tx_tradeins ADD COLUMN visit_booked_at DATETIME NULL;

ALTER TABLE tx_conversations ADD COLUMN lead_type VARCHAR(12) NULL;
ALTER TABLE tx_conversations ADD COLUMN lead_stage VARCHAR(16) NULL;

CREATE TABLE IF NOT EXISTS tx_reseller_quotes (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NULL, qty INT UNSIGNED NOT NULL DEFAULT 1,
  message TEXT NULL, status VARCHAR(12) NOT NULL DEFAULT 'pending',
  quote_price DECIMAL(14,2) NULL, decided_by INT UNSIGNED NULL, decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_acc (company_id, account_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_reviews (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NULL, rating TINYINT UNSIGNED NOT NULL,
  text TEXT NOT NULL, status VARCHAR(12) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_acc (account_id, created_at), KEY idx_status (company_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
