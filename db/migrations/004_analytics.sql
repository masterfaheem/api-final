-- Module 4: visitor analytics (own server, no paid service).
-- tx_events grows fast; reports read by date range on indexed columns.
-- At large volume, old months are summarised and archived (see README).
CREATE TABLE IF NOT EXISTS tx_visitors (
  visitor_id VARCHAR(40) NOT NULL PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  channel VARCHAR(10) NOT NULL,
  first_ip VARCHAR(45) NULL,
  last_ip VARCHAR(45) NULL,
  city VARCHAR(100) NULL,
  region VARCHAR(100) NULL,
  country CHAR(2) NULL,
  phone VARCHAR(20) NULL,              -- filled when the visitor orders or chats
  visits INT UNSIGNED NOT NULL DEFAULT 1,
  first_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_path VARCHAR(300) NULL,
  KEY idx_city (company_id, city),
  KEY idx_last_seen (company_id, last_seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  visitor_id VARCHAR(40) NOT NULL,
  session_id VARCHAR(40) NULL,
  channel VARCHAR(10) NOT NULL,
  type VARCHAR(20) NOT NULL,
  product_id INT UNSIGNED NULL,
  listing_id INT UNSIGNED NULL,
  path VARCHAR(300) NULL,
  search VARCHAR(120) NULL,
  city VARCHAR(100) NULL,
  country CHAR(2) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_time (company_id, created_at),
  KEY idx_product (company_id, product_id, type, created_at),
  KEY idx_visitor (visitor_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
