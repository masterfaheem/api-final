-- Module 5: one inbox for every channel (website, app, WhatsApp, Instagram, Messenger).
CREATE TABLE IF NOT EXISTS tx_conversations (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  channel VARCHAR(12) NOT NULL,               -- website | app | whatsapp | instagram | messenger
  external_id VARCHAR(80) NULL,               -- WhatsApp number / Instagram or Messenger user id
  customer_token CHAR(32) NULL,               -- lets a website/app guest read their own chat
  visitor_id VARCHAR(40) NULL,
  customer_name VARCHAR(120) NULL,
  phone VARCHAR(20) NULL,
  context_kind VARCHAR(10) NULL,              -- product | listing | order
  context_id INT UNSIGNED NULL,
  context_title VARCHAR(255) NULL,
  context_price DECIMAL(14,2) NULL,
  topic VARCHAR(20) NULL,                     -- buying | negotiation | order | repair | general
  status VARCHAR(16) NOT NULL DEFAULT 'open', -- open | waiting_staff | closed
  handled_by VARCHAR(8) NOT NULL DEFAULT 'ai',-- ai | staff
  assigned_to INT UNSIGNED NULL,
  lead_id INT UNSIGNED NULL,
  unread_staff INT UNSIGNED NOT NULL DEFAULT 0,
  last_message VARCHAR(300) NULL,
  last_message_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_external (company_id, channel, external_id),
  KEY idx_inbox (company_id, status, last_message_at),
  KEY idx_phone (company_id, phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  sender VARCHAR(10) NOT NULL,                -- customer | ai | staff | system
  staff_user_id INT UNSIGNED NULL,
  body TEXT NULL,
  media_type VARCHAR(10) NULL,                -- image | voice | video | file
  media_url VARCHAR(500) NULL,
  external_id VARCHAR(120) NULL,              -- WhatsApp/Meta message id (dedupe)
  delivery VARCHAR(12) NULL,                  -- sent | delivered | read | failed (outbound to Meta)
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_conv (conversation_id, id),
  UNIQUE KEY uq_ext (external_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tx_media (
  id CHAR(24) NOT NULL PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  kind VARCHAR(10) NOT NULL,
  mime VARCHAR(80) NOT NULL,
  bytes INT UNSIGNED NOT NULL,
  path VARCHAR(300) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
