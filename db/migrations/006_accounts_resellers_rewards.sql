-- Module 6-7: customer accounts (phone + OTP), resellers (Markaz style), rewards.
CREATE TABLE IF NOT EXISTS tx_settings (
  company_id INT UNSIGNED NOT NULL, skey VARCHAR(60) NOT NULL, value JSON NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, skey)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_otps (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(20) NOT NULL, code_hash CHAR(64) NOT NULL, tries TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL, used TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_phone (phone, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_accounts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  phone VARCHAR(20) NOT NULL, name VARCHAR(120) NULL, city VARCHAR(100) NULL,
  customer_id INT UNSIGNED NULL,               -- CRM customer, linked on first order
  referral_code VARCHAR(16) NOT NULL, referred_by INT UNSIGNED NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_phone (company_id, phone), UNIQUE KEY uq_ref (referral_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_resellers (
  account_id INT UNSIGNED NOT NULL PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  code VARCHAR(16) NOT NULL,                  -- shared in links: technox.pk/r/CODE/...
  shop_name VARCHAR(120) NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending', -- pending | active | suspended
  payout_method VARCHAR(12) NULL, payout_account VARCHAR(60) NULL,
  approved_by INT UNSIGNED NULL, approved_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_code (company_id, code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_reseller_prices (
  account_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NOT NULL, sell_price DECIMAL(14,2) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_reseller_earnings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL, online_order_id INT UNSIGNED NOT NULL,
  margin DECIMAL(14,2) NOT NULL, bonus DECIMAL(14,2) NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'pending', -- pending | available | paid | cancelled
  available_at DATETIME NULL, payout_id INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_order (online_order_id), KEY idx_acc (account_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_payouts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL, amount DECIMAL(14,2) NOT NULL,
  method VARCHAR(12) NOT NULL, account_no VARCHAR(60) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'requested', -- requested | paid | rejected
  reference VARCHAR(80) NULL, decided_by INT UNSIGNED NULL, decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_status (company_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_points (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
  points INT NOT NULL, reason VARCHAR(30) NOT NULL, ref VARCHAR(40) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_once (account_id, reason, ref), KEY idx_acc (account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE tx_online_orders
  ADD COLUMN account_id INT UNSIGNED NULL AFTER customer_id,
  ADD COLUMN reseller_id INT UNSIGNED NULL AFTER account_id,
  ADD COLUMN discount DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER total,
  ADD COLUMN points_used INT NOT NULL DEFAULT 0 AFTER discount;
