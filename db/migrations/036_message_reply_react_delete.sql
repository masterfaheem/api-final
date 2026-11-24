-- 036_message_reply_react_delete.sql (23 Nov 2026)
-- WhatsApp-style message actions for website / app chats and the CRM inbox:
--   reply_to_id  : the message this one replies to (quoted above the bubble)
--   deleted_at   : "Delete for everyone" — the row and its content stay in
--                  the database for the business record, but every client
--                  shows "This message was deleted" instead of the content
--   deleted_by   : 'customer' | 'staff:<user id>'
--   tx_message_reactions : one emoji per person per message
--                  (actor = 'customer' or 'staff:<user id>')
-- All additive and nullable, so it is safe on a live tx_messages table.
-- Until it is applied the API keeps working: replies send without the
-- quote, and react / delete answer with a clear "not set up yet" error.
-- One column per statement: the migrator treats "column already exists"
-- as done, so a half-applied run can safely be re-run.
ALTER TABLE tx_messages ADD COLUMN reply_to_id BIGINT UNSIGNED NULL;
ALTER TABLE tx_messages ADD COLUMN deleted_at TIMESTAMP(3) NULL;
ALTER TABLE tx_messages ADD COLUMN deleted_by VARCHAR(24) NULL;

CREATE TABLE IF NOT EXISTS tx_message_reactions (
  message_id BIGINT UNSIGNED NOT NULL,
  actor VARCHAR(24) NOT NULL,
  who VARCHAR(10) NOT NULL,
  emoji VARCHAR(16) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (message_id, actor)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
