-- Voice / video calls between a customer and the shop.
-- The media never touches this server: WebRTC carries the audio and
-- video straight between the two devices. What is stored here is the
-- call itself, so the CRM can show a history and a missed-call list,
-- and so a call cannot be answered twice.

CREATE TABLE IF NOT EXISTS tx_calls (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  conversation_id INT UNSIGNED NOT NULL,
  kind            ENUM('voice','video') NOT NULL DEFAULT 'voice',
  -- who pressed the call button
  started_by      ENUM('customer','staff') NOT NULL DEFAULT 'customer',
  -- ringing -> live -> ended | missed | declined | failed
  status          ENUM('ringing','live','ended','missed','declined','failed') NOT NULL DEFAULT 'ringing',
  -- the CRM user who picked it up (NULL while it is still ringing)
  answered_by     INT UNSIGNED NULL,
  started_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  answered_at     DATETIME NULL,
  ended_at        DATETIME NULL,
  -- seconds of connected talk time, filled in when the call ends
  seconds         INT UNSIGNED NOT NULL DEFAULT 0,
  KEY idx_conv (conversation_id, id),
  KEY idx_status (status, id),
  KEY idx_answered (answered_by, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
