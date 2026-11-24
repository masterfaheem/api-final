-- QA 21 Nov 2026 (BUG-03 / BUG-04): real customer sign-out and account deletion.
-- The API also adds this column itself on first use (lib/accounts.ts), so
-- running this file is optional; it is idempotent where the server allows.
ALTER TABLE tx_accounts ADD COLUMN tokens_valid_after BIGINT UNSIGNED NULL;
