-- 037_order_chat_receipt.sql (24 Nov 2026)
-- Every website / app order belongs to ONE chat: the customer's own Buy
-- chat (or a new one opened for the order). The payment screenshot, the
-- team's confirmation and the final receipt all go to that chat, so a
-- message can never land in another customer's thread or in a support
-- chat by mistake.
--   conversation_id : the chat this order belongs to
--   receipt_sent_at : when the team sent the final receipt (CRM shows it)
-- Additive and nullable. Until it runs, orders keep the old behaviour.
ALTER TABLE tx_online_orders ADD COLUMN conversation_id BIGINT UNSIGNED NULL;
ALTER TABLE tx_online_orders ADD COLUMN receipt_sent_at TIMESTAMP NULL;
CREATE INDEX idx_online_orders_conv ON tx_online_orders (conversation_id);
