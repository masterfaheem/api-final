-- 038_addons_coupons_tables.sql (25 Nov 2026, VPS move)
-- Three tables the API reads and writes were created by hand on the old
-- Hostinger database and never shipped as a migration, so a fresh
-- database (the new VPS) was missing them:
--   tx_product_addons : per-laptop upgrades switch + extended warranty
--                       (GET /catalog/products/:slug -> 500 without it,
--                       so every laptop page showed "Not found")
--   tx_coupons        : coupon codes (validate / checkout -> 500)
--   tx_coupon_uses    : one row per order that used a coupon
-- Columns match exactly what src/routes/catalog.ts, orders.ts, phase2.ts
-- and src/lib/coupons.ts use. CREATE TABLE IF NOT EXISTS: on a database
-- that already has these tables (the old live one) this file is a no-op.
CREATE TABLE IF NOT EXISTS tx_product_addons (
  product_id INT UNSIGNED NOT NULL,
  company_id INT UNSIGNED NOT NULL,
  upgrades_enabled TINYINT(1) NOT NULL DEFAULT 1,
  warranty_enabled TINYINT(1) NOT NULL DEFAULT 0,
  warranty_6m_price DECIMAL(14,2) NULL,
  warranty_12m_price DECIMAL(14,2) NULL,
  warranty_6m_percent DECIMAL(6,2) NULL,
  warranty_12m_percent DECIMAL(6,2) NULL,
  updated_by INT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id),
  KEY idx_company (company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_coupons (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id INT UNSIGNED NOT NULL,
  code VARCHAR(40) NOT NULL,
  owner_account_id INT UNSIGNED NULL,
  discount_type VARCHAR(10) NOT NULL DEFAULT 'percent',
  discount_value DECIMAL(14,2) NOT NULL DEFAULT 0,
  max_discount DECIMAL(14,2) NULL,
  min_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  owner_points INT NOT NULL DEFAULT 100,
  expires_at DATETIME NULL,
  max_uses INT UNSIGNED NULL,
  used_count INT UNSIGNED NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_code (company_id, code),
  KEY idx_owner (owner_account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_coupon_uses (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  company_id INT UNSIGNED NOT NULL,
  coupon_id INT UNSIGNED NOT NULL,
  online_order_id INT UNSIGNED NOT NULL,
  account_id INT UNSIGNED NULL,
  discount DECIMAL(14,2) NOT NULL DEFAULT 0,
  points_awarded INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_order (online_order_id),
  KEY idx_coupon (coupon_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
