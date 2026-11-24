-- Module 2: online catalog. Extra web details for CRM products, plus
-- listings that are shown online but are NOT in CRM inventory.

CREATE TABLE IF NOT EXISTS tx_product_web (
  product_id INT UNSIGNED NOT NULL PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  slug VARCHAR(190) NOT NULL,
  published TINYINT(1) NOT NULL DEFAULT 0,
  brand VARCHAR(60) NULL,
  cpu VARCHAR(120) NULL, ram VARCHAR(60) NULL, storage VARCHAR(60) NULL, screen VARCHAR(60) NULL,
  grade VARCHAR(10) NULL, battery_health TINYINT UNSIGNED NULL,
  warranty_days SMALLINT UNSIGNED NOT NULL DEFAULT 100,
  images JSON NULL, video_url VARCHAR(500) NULL,
  description TEXT NULL, seo_title VARCHAR(190) NULL, seo_description VARCHAR(300) NULL,
  featured TINYINT(1) NOT NULL DEFAULT 0,
  updated_by INT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_slug (company_id, slug),
  KEY idx_pub (company_id, published, brand)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_listings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  code VARCHAR(20) NOT NULL,
  type VARCHAR(10) NOT NULL,              -- incoming | partner
  slug VARCHAR(190) NOT NULL,
  title VARCHAR(255) NOT NULL,
  brand VARCHAR(60) NULL,
  cpu VARCHAR(120) NULL, ram VARCHAR(60) NULL, storage VARCHAR(60) NULL, screen VARCHAR(60) NULL,
  expected_price DECIMAL(14,2) NULL,
  units INT UNSIGNED NOT NULL DEFAULT 1,
  purchase_order_id INT UNSIGNED NULL,    -- incoming batches: the CRM purchase order
  partner_name VARCHAR(150) NULL,         -- partner stock: who holds the laptops
  partner_phone VARCHAR(40) NULL,
  eta DATE NULL,
  ships_in_days TINYINT UNSIGNED NULL,
  status VARCHAR(20) NOT NULL,            -- ordered | on_the_way | at_customs | received_testing | at_partner | closed
  visible TINYINT(1) NOT NULL DEFAULT 0,
  prebook_enabled TINYINT(1) NOT NULL DEFAULT 0,
  prebook_amount DECIMAL(14,2) NOT NULL DEFAULT 2000,
  buy_enabled TINYINT(1) NOT NULL DEFAULT 0,
  images JSON NULL,
  notes TEXT NULL,
  created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_code (company_id, code),
  UNIQUE KEY uq_slug (company_id, slug),
  KEY idx_visible (company_id, visible, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_listing_requests (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  listing_id INT UNSIGNED NOT NULL,
  kind VARCHAR(10) NOT NULL,              -- prebook | notify
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  city VARCHAR(100) NULL,
  amount DECIMAL(14,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'new', -- new | paid | notified | converted | cancelled
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_once (listing_id, kind, phone),
  KEY idx_listing (listing_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
