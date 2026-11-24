-- Read receipts (WhatsApp parity, 12 Nov 2026): per-conversation seen state.
-- staff_seen_id: highest customer message id staff have read; drives the
-- customer's single/double ticks. customer_seen_id: highest staff/ai message
-- id the customer has read; drives staff-side ticks in the admin inbox.
-- staff_last_seen_at: when staff last read this conversation.
-- Applied once by `npm run migrate` (scripts/migrate.ts). Until it is
-- applied, the seen handlers fail safe (socket broadcast still works, but
-- ticks do not survive a reload).
ALTER TABLE tx_conversations
  ADD COLUMN staff_seen_id BIGINT UNSIGNED NULL,
  ADD COLUMN customer_seen_id BIGINT UNSIGNED NULL,
  ADD COLUMN staff_last_seen_at TIMESTAMP NULL;
