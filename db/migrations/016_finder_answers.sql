-- 016_finder_answers.sql (Design v3.0 API, 14 Nov 2026)
-- Finder answers saved to profile (design doc §4): the website/app
-- AI Finder saves workload(s) + budget + priorities + the matched
-- product ids it showed, so recommendations, follow-ups and
-- price-drop alerts can use them. One saved set per account —
-- re-saving overwrites (UNIQUE KEY on account_id + ON DUPLICATE
-- KEY UPDATE in the route, same pattern as tx_reseller_prices).
CREATE TABLE IF NOT EXISTS tx_finder_answers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, account_id INT UNSIGNED NOT NULL,
  workloads JSON NOT NULL, budget JSON NOT NULL,
  priorities JSON NOT NULL, matched_product_ids JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_account (account_id),
  KEY idx_company (company_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
