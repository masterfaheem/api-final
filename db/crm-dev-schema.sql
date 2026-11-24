-- ============================================================
-- CRM-COMPATIBLE DEV SCHEMA  (local development and tests ONLY)
--
-- The real tables belong to the TechnoX CRM (masterfaheem/crm-erp),
-- which we never modify. Its core tables are not created in code, so
-- this file rebuilds the columns the CRM reads and writes, taken from
-- the CRM's own INSERT/SELECT statements. Never run it on production.
--
-- Replace with the real structure when available:
--   mysqldump --no-data <crm_db> > db/crm-schema-real.sql
-- ============================================================

CREATE TABLE IF NOT EXISTS companies (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL, email VARCHAR(190) NULL, phone VARCHAR(40) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS branches (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, name VARCHAR(150) NOT NULL, code VARCHAR(30) NULL,
  email VARCHAR(190) NULL, phone VARCHAR(40) NULL, address TEXT NULL, city VARCHAR(100) NULL,
  state VARCHAR(100) NULL, country VARCHAR(100) NULL, is_head_office TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL,
  name VARCHAR(150) NOT NULL, email VARCHAR(190) NULL, phone VARCHAR(30) NULL, username VARCHAR(60) NULL,
  password_hash VARCHAR(255) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'active', last_login_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS roles (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, name VARCHAR(100) NOT NULL, description VARCHAR(255) NULL,
  is_system_role TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permissions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  module VARCHAR(60) NOT NULL, action VARCHAR(60) NOT NULL,
  permission_key VARCHAR(100) NOT NULL, description VARCHAR(255) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INT UNSIGNED NOT NULL, permission_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, permission_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id INT UNSIGNED NOT NULL, role_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, role_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL, token VARCHAR(512) NOT NULL,
  ip_address VARCHAR(64) NULL, user_agent VARCHAR(500) NULL, expires_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- CRM-created on first use (crm_user_access / crm_user_permissions), copied from src/lib/access.ts
CREATE TABLE IF NOT EXISTS crm_user_access (
  user_id INT UNSIGNED NOT NULL PRIMARY KEY, custom TINYINT(1) NOT NULL DEFAULT 0,
  updated_by INT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS crm_user_permissions (
  user_id INT UNSIGNED NOT NULL, permission_key VARCHAR(100) NOT NULL,
  PRIMARY KEY (user_id, permission_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS product_categories (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, name VARCHAR(150) NOT NULL, description TEXT NULL,
  color VARCHAR(20) NULL, parent_id INT UNSIGNED NULL, status VARCHAR(20) NOT NULL DEFAULT 'active'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS units (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, name VARCHAR(60) NOT NULL, short_name VARCHAR(20) NULL,
  description VARCHAR(255) NULL, status VARCHAR(20) NOT NULL DEFAULT 'active'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS products (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, sku VARCHAR(80) NULL, barcode VARCHAR(80) NULL,
  name VARCHAR(255) NOT NULL, description TEXT NULL, product_type VARCHAR(30) NULL,
  category_id INT UNSIGNED NULL, unit_id INT UNSIGNED NULL,
  purchase_price DECIMAL(14,2) NOT NULL DEFAULT 0, sale_price DECIMAL(14,2) NOT NULL DEFAULT 0,
  wholesale_price DECIMAL(14,2) NULL, tax_rate DECIMAL(6,2) NOT NULL DEFAULT 0,
  discount_percent DECIMAL(6,2) NOT NULL DEFAULT 0, track_inventory TINYINT(1) NOT NULL DEFAULT 1,
  opening_stock DECIMAL(14,3) NOT NULL DEFAULT 0, min_stock DECIMAL(14,3) NULL, max_stock DECIMAL(14,3) NULL,
  reorder_level DECIMAL(14,3) NULL, notes TEXT NULL, image_path VARCHAR(500) NULL, status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_company (company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- from src/lib/ledger.ts and src/lib/stockStatus.ts
CREATE TABLE IF NOT EXISTS crm_stock_moves (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NOT NULL,
  qty DECIMAL(14,3) NOT NULL, unit_cost DECIMAL(14,2) NULL, move_type VARCHAR(20) NOT NULL,
  ref_type VARCHAR(20) NULL, ref_id INT UNSIGNED NULL, ref_number VARCHAR(40) NULL,
  note VARCHAR(255) NULL, created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_product (company_id, product_id), KEY idx_ref (ref_type, ref_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_stock_status_moves (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NOT NULL,
  qty DECIMAL(14,3) NOT NULL, from_status VARCHAR(20) NOT NULL, to_status VARCHAR(20) NOT NULL,
  party VARCHAR(150) NULL, expected_back DATE NULL, note VARCHAR(255) NULL,
  ref_type VARCHAR(20) NULL, ref_id INT UNSIGNED NULL, ref_number VARCHAR(40) NULL,
  stock_move_id INT UNSIGNED NULL, created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_to (company_id, to_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, customer_code VARCHAR(40) NULL,
  customer_type VARCHAR(30) NULL, name VARCHAR(200) NOT NULL, company_name VARCHAR(200) NULL,
  designation VARCHAR(120) NULL, email VARCHAR(190) NULL, phone VARCHAR(40) NULL,
  alternate_phone VARCHAR(40) NULL, whatsapp VARCHAR(40) NULL, website VARCHAR(190) NULL,
  billing_address TEXT NULL, shipping_address TEXT NULL, city VARCHAR(100) NULL, state VARCHAR(100) NULL, postal_code VARCHAR(20) NULL,
  tax_number VARCHAR(60) NULL, registration_number VARCHAR(60) NULL, profession_id INT UNSIGNED NULL, source_id INT UNSIGNED NULL,
  assigned_to INT UNSIGNED NULL, source_other VARCHAR(120) NULL,
  country VARCHAR(100) NULL, credit_limit DECIMAL(14,2) NOT NULL DEFAULT 0, credit_days INT NOT NULL DEFAULT 0,
  opening_balance DECIMAL(14,2) NOT NULL DEFAULT 0, balance_type VARCHAR(10) NOT NULL DEFAULT 'debit',
  current_balance DECIMAL(14,2) NOT NULL DEFAULT 0, currency_code VARCHAR(5) NOT NULL DEFAULT 'PKR',
  tax_exempt TINYINT(1) NOT NULL DEFAULT 0, default_tax_rate DECIMAL(6,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'active', notes TEXT NULL, source VARCHAR(60) NULL,
  source_ad_platform VARCHAR(30) NULL, profession VARCHAR(30) NULL, profession_other VARCHAR(100) NULL,
  created_by INT UNSIGNED NULL, updated_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_phone (company_id, phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales_orders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, order_number VARCHAR(40) NOT NULL,
  customer_id INT UNSIGNED NOT NULL, quotation_id INT UNSIGNED NULL, order_date DATE NOT NULL,
  delivery_date DATE NULL, status VARCHAR(30) NOT NULL DEFAULT 'pending',
  subtotal DECIMAL(14,2) NOT NULL DEFAULT 0, tax_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  discount_total DECIMAL(14,2) NOT NULL DEFAULT 0, shipping_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  grand_total DECIMAL(14,2) NOT NULL DEFAULT 0, notes TEXT NULL, terms TEXT NULL,
  created_by INT UNSIGNED NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales_order_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sales_order_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NULL, description VARCHAR(500) NULL,
  quantity DECIMAL(14,3) NOT NULL, unit_price DECIMAL(14,2) NOT NULL, tax_rate DECIMAL(6,2) NOT NULL DEFAULT 0,
  discount_percent DECIMAL(6,2) NOT NULL DEFAULT 0, line_subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
  line_tax DECIMAL(14,2) NOT NULL DEFAULT 0, line_discount DECIMAL(14,2) NOT NULL DEFAULT 0,
  line_total DECIMAL(14,2) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS suppliers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, name VARCHAR(200) NOT NULL, phone VARCHAR(40) NULL,
  city VARCHAR(100) NULL, status VARCHAR(20) NOT NULL DEFAULT 'active'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, po_number VARCHAR(40) NOT NULL,
  supplier_id INT UNSIGNED NULL, order_date DATE NOT NULL, expected_date DATE NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'draft', subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
  tax_total DECIMAL(14,2) NOT NULL DEFAULT 0, discount_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  shipping_total DECIMAL(14,2) NOT NULL DEFAULT 0, grand_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  notes TEXT NULL, created_by INT UNSIGNED NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  purchase_order_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NULL, description VARCHAR(500) NULL,
  quantity DECIMAL(14,3) NOT NULL, unit_price DECIMAL(14,2) NOT NULL DEFAULT 0,
  tax_rate DECIMAL(6,2) NOT NULL DEFAULT 0, discount_percent DECIMAL(6,2) NOT NULL DEFAULT 0,
  line_subtotal DECIMAL(14,2) NOT NULL DEFAULT 0, line_tax DECIMAL(14,2) NOT NULL DEFAULT 0,
  line_discount DECIMAL(14,2) NOT NULL DEFAULT 0, line_total DECIMAL(14,2) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- from src/lib/leadsTable.ts (base columns)
CREATE TABLE IF NOT EXISTS crm_leads (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, lead_number VARCHAR(30) NOT NULL,
  first_name VARCHAR(120) NOT NULL, last_name VARCHAR(120) NULL, company_name VARCHAR(200) NULL,
  designation VARCHAR(120) NULL, email VARCHAR(190) NULL, phone VARCHAR(40) NULL,
  alternate_phone VARCHAR(40) NULL, whatsapp VARCHAR(40) NULL, source VARCHAR(50) NULL,
  city VARCHAR(100) NULL, assigned_to INT UNSIGNED NULL, status VARCHAR(20) NOT NULL DEFAULT 'new',
  priority VARCHAR(20) NOT NULL DEFAULT 'medium', estimated_value DECIMAL(14,2) NOT NULL DEFAULT 0,
  expected_close_date DATE NULL, address TEXT NULL, description TEXT NULL, created_by INT UNSIGNED NULL,
  -- columns the CRM adds on first use (leadsTable.ts EXTRA_COLUMNS, subset we use)
  requirement_note VARCHAR(500) NULL, lost_reason VARCHAR(30) NULL, lost_reason_other VARCHAR(200) NULL,
  delivery_name VARCHAR(120) NULL, delivery_phone VARCHAR(40) NULL, delivery_phone2 VARCHAR(40) NULL,
  delivery_house VARCHAR(100) NULL, delivery_street VARCHAR(150) NULL, delivery_area VARCHAR(150) NULL,
  delivery_landmark VARCHAR(200) NULL, delivery_city VARCHAR(100) NULL, sales_channel VARCHAR(20) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_lead_number (company_id, lead_number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- from src/lib/orderHandover.ts (dispatch board)
CREATE TABLE IF NOT EXISTS crm_order_handovers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, lead_id INT UNSIGNED NOT NULL, customer_id INT UNSIGNED NOT NULL,
  sales_order_id INT UNSIGNED NOT NULL, invoice_id INT UNSIGNED NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending', total_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
  advance_amount DECIMAL(14,2) NOT NULL DEFAULT 0, advance_method VARCHAR(30) NULL,
  advance_reference VARCHAR(100) NULL, cod_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
  specs_note VARCHAR(1000) NULL, delivery_name VARCHAR(120) NULL, delivery_phone VARCHAR(40) NULL,
  delivery_phone2 VARCHAR(40) NULL, delivery_house VARCHAR(100) NULL, delivery_street VARCHAR(150) NULL,
  delivery_area VARCHAR(150) NULL, delivery_landmark VARCHAR(200) NULL, delivery_city VARCHAR(100) NULL,
  dispatch_date DATE NULL, dispatch_notes VARCHAR(1000) NULL, courier VARCHAR(60) NULL,
  tracking_no VARCHAR(100) NULL, shipped_at DATETIME NULL, delivered_at DATETIME NULL,
  review_rating TINYINT NULL, review_comment VARCHAR(1000) NULL, review_at DATETIME NULL,
  payment_id INT UNSIGNED NULL, created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_lead (lead_id), UNIQUE KEY uq_sales_order (sales_order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NULL, user_id INT UNSIGNED NULL, action VARCHAR(40) NOT NULL,
  entity_type VARCHAR(60) NULL, entity_id INT UNSIGNED NULL, old_values JSON NULL, new_values JSON NULL,
  ip_address VARCHAR(64) NULL, user_agent VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS invoices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, invoice_number VARCHAR(40) NOT NULL,
  customer_id INT UNSIGNED NULL, sales_order_id INT UNSIGNED NULL, invoice_date DATE NOT NULL, due_date DATE NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'unpaid', subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
  tax_total DECIMAL(14,2) NOT NULL DEFAULT 0, discount_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  shipping_total DECIMAL(14,2) NOT NULL DEFAULT 0, grand_total DECIMAL(14,2) NOT NULL DEFAULT 0,
  paid_amount DECIMAL(14,2) NOT NULL DEFAULT 0, balance DECIMAL(14,2) NOT NULL DEFAULT 0,
  notes TEXT NULL, terms TEXT NULL, created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_date (company_id, invoice_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS invoice_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  invoice_id INT UNSIGNED NOT NULL, product_id INT UNSIGNED NULL, description VARCHAR(500) NULL,
  quantity DECIMAL(14,3) NOT NULL, unit_price DECIMAL(14,2) NOT NULL, tax_rate DECIMAL(6,2) NOT NULL DEFAULT 0,
  discount_percent DECIMAL(6,2) NOT NULL DEFAULT 0, line_subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
  line_tax DECIMAL(14,2) NOT NULL DEFAULT 0, line_discount DECIMAL(14,2) NOT NULL DEFAULT 0,
  line_total DECIMAL(14,2) NOT NULL DEFAULT 0, unit_cost DECIMAL(14,2) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- CRM WhatsApp connection (src/app/api/whatsapp-settings); our backend reads it
CREATE TABLE IF NOT EXISTS whatsapp_settings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  whatsapp_business_account_id VARCHAR(80) NULL, phone_number_id VARCHAR(80) NULL,
  access_token TEXT NULL, business_name VARCHAR(150) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS customer_contacts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, customer_id INT UNSIGNED NOT NULL, name VARCHAR(150) NOT NULL,
  designation VARCHAR(120) NULL, department VARCHAR(120) NULL, email VARCHAR(190) NULL, phone VARCHAR(40) NULL,
  alternate_phone VARCHAR(40) NULL, whatsapp VARCHAR(40) NULL, address TEXT NULL, city VARCHAR(100) NULL,
  state VARCHAR(100) NULL, country VARCHAR(100) NULL, postal_code VARCHAR(20) NULL, is_primary TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'active', notes TEXT NULL, created_by INT UNSIGNED NULL, updated_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_payments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL, branch_id INT UNSIGNED NULL, payment_number VARCHAR(40) NOT NULL,
  customer_id INT UNSIGNED NOT NULL, invoice_id INT UNSIGNED NULL, payment_date DATE NOT NULL, amount DECIMAL(14,2) NOT NULL,
  method VARCHAR(30) NOT NULL DEFAULT 'cash', reference VARCHAR(100) NULL, bank_name VARCHAR(100) NULL, cheque_number VARCHAR(60) NULL,
  cheque_date DATE NULL, status VARCHAR(20) NOT NULL DEFAULT 'completed', notes TEXT NULL, created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
