-- 023_lead_reservations.sql (PDF re-audit, 14 Nov 2026)
-- "Reserve unit" for the CRM inbox (PDF §9 inbox action): staff
-- reserve one unit of a product for a lead/conversation. The hold
-- follows the stock-hold pattern (lib/stock.ts): RESERVED_SQL counts
-- units promised while a record is still pending — an ACTIVE lead
-- reservation (status 'active' AND expires_at in the future) counts
-- there, so the website cannot sell the reserved unit. Releasing
-- flips status to 'released'; the sweep flips lapsed rows to
-- 'expired'. 24h expiry, matching the order-reservation rule
-- (migration 021). The reservation references the lead
-- (crm_leads id, when the conversation has one) as well as the
-- conversation, so staff find it from either side. The API never
-- writes into CRM tables — the reservation lives in this tx_* table.
CREATE TABLE IF NOT EXISTS tx_lead_reservations (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  conversation_id INT UNSIGNED NULL,
  lead_id INT UNSIGNED NULL,
  product_id INT UNSIGNED NOT NULL,
  reserved_by INT UNSIGNED NULL,
  reserved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  released_at DATETIME NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  KEY idx_lead_res_product (company_id, product_id, status, expires_at),
  KEY idx_lead_res_conv (company_id, conversation_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
