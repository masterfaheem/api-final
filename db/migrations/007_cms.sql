-- Module 10: website/app pages edited by the website admin (no code changes needed).
CREATE TABLE IF NOT EXISTS tx_pages (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  slug VARCHAR(120) NOT NULL,
  title VARCHAR(200) NOT NULL,
  blocks JSON NOT NULL,
  seo_title VARCHAR(190) NULL, seo_description VARCHAR(300) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',  -- draft | live
  updated_by INT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_slug (company_id, slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
