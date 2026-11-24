-- 020_cms_settings.sql (store hours, 14 Nov 2026)
-- Simple key/value CMS settings: GET /cms/settings + admin
-- PUT /admin/cms/settings/:key (routes/cms.ts).
-- shop_hours is PROVISIONAL: the shop's own published listing
-- (technox.pk — address Shop M 19-20 Siddique Trade Center and
-- phone 0322-4350505 both match) lists Mon–Sat 11:00 AM – 11:00 PM,
-- Sunday 2:00 PM – 7:00 PM, but the listing's last-update date is
-- unknown, so the user / Faheem will confirm or correct it later.
-- The website falls back to its hardcoded constant if the key is
-- ever missing, and staff can change the value from the back-end.
-- INSERT IGNORE keeps a half-applied re-run from clobbering a
-- staff-edited value.
CREATE TABLE IF NOT EXISTS tx_cms_settings (
  `key` VARCHAR(50) NOT NULL PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO tx_cms_settings (`key`, value) VALUES
  ('shop_hours', 'Mon–Sat 11:00 AM – 11:00 PM, Sunday 2:00 PM – 7:00 PM');
