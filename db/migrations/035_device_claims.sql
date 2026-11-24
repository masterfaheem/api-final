-- Client 22 Nov 2026: a customer who bought in the shop (or before the
-- account existed) adds the laptop to My Devices by entering the invoice
-- number from the last 100 days. The team checks and approves it in the
-- CRM; only approved claims show as devices.
CREATE TABLE IF NOT EXISTS tx_device_claims (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  account_id INT UNSIGNED NOT NULL,
  phone VARCHAR(20) NULL,
  invoice_number VARCHAR(60) NOT NULL,
  invoice_id INT UNSIGNED NULL,
  note VARCHAR(300) NULL,
  status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  reject_reason VARCHAR(200) NULL,
  reviewed_by INT UNSIGNED NULL,
  reviewed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_account (account_id, status),
  KEY idx_status (company_id, status),
  KEY idx_invoice (company_id, invoice_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
