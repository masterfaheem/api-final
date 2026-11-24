-- Module 3: website/app orders. The order itself lives in the CRM
-- (customer, lead, sales order, dispatch handover); this table only
-- links it to the channel and gives the customer a tracking code.
CREATE TABLE IF NOT EXISTS tx_online_orders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  tracking_code VARCHAR(12) NOT NULL,
  channel VARCHAR(12) NOT NULL,            -- website | app | reseller
  sales_order_id INT UNSIGNED NOT NULL,
  handover_id INT UNSIGNED NOT NULL,
  lead_id INT UNSIGNED NOT NULL,
  customer_id INT UNSIGNED NOT NULL,
  phone VARCHAR(20) NOT NULL,
  city VARCHAR(100) NULL,
  total DECIMAL(14,2) NOT NULL,
  payment_method VARCHAR(20) NOT NULL DEFAULT 'cod',
  visitor_id VARCHAR(40) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_tracking (tracking_code),
  UNIQUE KEY uq_so (sales_order_id),
  KEY idx_phone (company_id, phone),
  KEY idx_created (company_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
