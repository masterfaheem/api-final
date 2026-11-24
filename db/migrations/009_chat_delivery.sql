-- Delivery state + starring (WhatsApp parity, 12 Nov 2026): three-stage ticks
-- sent (one grey tick) -> delivered (two grey ticks) -> read (two blue ticks).
-- delivered_at / read_at: when the message reached the other side / was read.
-- starred: customer-starred messages (message info / long-press menu parity).
-- Applied once by `npm run migrate` (scripts/migrate.ts). All new columns
-- are nullable or defaulted, so this is safe on a live tx_messages table
-- with existing rows. Until it is applied, the delivery code fails safe
-- (delivery stays 'sent'/NULL and ticks do not advance past sent).
ALTER TABLE tx_messages
  ADD COLUMN delivered_at TIMESTAMP(3) NULL,
  ADD COLUMN read_at TIMESTAMP(3) NULL,
  ADD COLUMN starred TINYINT(1) NOT NULL DEFAULT 0;
