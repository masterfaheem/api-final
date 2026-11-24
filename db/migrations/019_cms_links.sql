-- 019_cms_links.sql (Design v3.0 §1 + video V3-11, 14 Nov 2026)
-- CMS-managed footer / More links: GET /cms/links + admin CRUD
-- (routes/cms.ts). Groups mirror the website exactly:
--   shop / help / earn  — the footer columns (Footer.tsx)
--   more               — the /more page (more/page.tsx), whose four
--                        subsections (Shop, Sell & earn, Help & visit,
--                        Account) are preserved as sort_order blocks.
--   family / technox-family — app-only: the app More screen's
--                        TECHNOX FAMILY section (More.tsx cmsGroupOf
--                        maps any group containing "family" there).
--                        The website never reads these groups, so they
--                        never appear in the footer or /more page.
--                        TWO groups, not one: uq_link is (company_id,
--                        `group`, href) and two family rows share the
--                        href https://atechskills.com — in one group
--                        INSERT IGNORE would silently drop the second.
-- Seed = the CURRENT hardcoded footer + More links, so nothing
-- disappears when the website switches to the endpoint, PLUS the
-- app More screen's three TECHNOX FAMILY rows (the fallback in
-- More.tsx) — "Learn Free Skills", "Techno X Accelerator",
-- "Techno X Business School" — pointing at the real ATechSkills /
-- ATechSole homepages. No dedicated "Learn Free Skills" page exists
-- anywhere, so no link to one is invented.
-- NOT seeded: the footer's per-brand links ("Dell laptops", "HP
-- laptops") — those follow the live in-stock brand list and stay
-- dynamic.
-- The footer's "Visit or call" column (address, phone, WhatsApp,
-- Maps) is contact info from /cms/site, not a nav link — not seeded.
-- company_id 1 = TechnoX (the API's COMPANY_ID default; every other
-- tx_* row the API writes uses it). INSERT IGNORE + uq_link keep a
-- half-applied re-run from duplicating rows or clobbering a staff edit.
CREATE TABLE IF NOT EXISTS tx_cms_links (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  company_id INT UNSIGNED NOT NULL,
  label VARCHAR(100) NOT NULL,
  href VARCHAR(255) NOT NULL,
  `group` VARCHAR(50) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_link (company_id, `group`, href),
  KEY idx_group (company_id, `group`, sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO tx_cms_links (company_id, label, href, `group`, sort_order) VALUES
  -- footer: Shop
  (1, 'Laptops by budget', '/shop', 'shop', 1),
  (1, 'Deals', '/deals', 'shop', 2),
  (1, 'Laptops by brand', '/laptops', 'shop', 3),
  (1, 'Workstations', '/shop?w=heavy', 'shop', 4),
  (1, 'Arriving soon', '/arriving', 'shop', 5),
  (1, 'Compare laptops', '/compare', 'shop', 6),
  (1, 'Wishlist', '/wishlist', 'shop', 7),
  -- footer: Help
  (1, 'Track your order', '/track', 'help', 1),
  (1, 'Warranty terms', '/p/warranty', 'help', 2),
  (1, 'Privacy policy', '/p/privacy', 'help', 3),
  (1, 'Delete account', '/p/delete-account', 'help', 4),
  (1, 'Buying guide', '/guides', 'help', 5),
  (1, 'Laptop advisor', '/advisor', 'help', 6),
  (1, 'Get support', '/support', 'help', 7),
  (1, 'About TechnoX', '/about', 'help', 8),
  (1, 'More', '/more', 'help', 9),
  (1, 'Warranty & returns', '/warranty', 'help', 10),
  (1, 'Visit our shop', '/visit', 'help', 11),
  -- footer: Earn
  (1, 'Become a reseller', '/resellers', 'earn', 1),
  (1, 'Trade-in and upgrade', '/trade-in', 'earn', 2),
  (1, 'Corporate deals', '/corporate', 'earn', 3),
  (1, 'Rewards', '/rewards', 'earn', 4),
  -- /more page: Shop (sort 1-6)
  (1, 'AI Laptop Advisor', '/advisor', 'more', 1),
  (1, 'Track your order', '/track', 'more', 2),
  (1, 'Wishlist', '/wishlist', 'more', 3),
  (1, 'Compare laptops', '/compare', 'more', 4),
  (1, 'Deals', '/deals', 'more', 5),
  (1, 'Arriving soon', '/arriving', 'more', 6),
  -- /more page: Sell & earn (sort 7-10)
  (1, 'Sell / exchange your laptop', '/trade-in', 'more', 7),
  (1, 'Become a reseller', '/resellers', 'more', 8),
  (1, 'Corporate / B2B deals', '/corporate', 'more', 9),
  (1, 'Rewards', '/rewards', 'more', 10),
  -- /more page: Help & visit (sort 11-16)
  (1, 'Get support', '/support', 'more', 11),
  (1, 'Suggestions & complaints', '/support#suggestions', 'more', 12),
  (1, 'Buying guide', '/guides', 'more', 13),
  (1, 'Warranty terms', '/p/warranty', 'more', 14),
  (1, 'Visit our shop — open in Maps', 'https://www.google.com/maps/search/?api=1&query=TechnoX+Laptops+Lahore', 'more', 15),
  (1, 'Call 0322-4350505', 'tel:03224350505', 'more', 16),
  -- /more page: Account (sort 17-18)
  (1, 'My account', '/account', 'more', 17),
  (1, 'Delete account', '/p/delete-account', 'more', 18),
  -- app More screen: TECHNOX FAMILY (More.tsx fallback rows; the
  -- app's cmsGroupOf maps both groups here, the website reads
  -- neither). 'family' sort 1-2, 'technox-family' sort 1 — GET
  -- /cms/links orders by group, so the app shows them in fallback
  -- order: Learn Free Skills, Accelerator, Business School.
  (1, 'Learn Free Skills', 'https://atechskills.com', 'family', 1),
  (1, 'Techno X Accelerator', 'https://atechsole.com', 'family', 2),
  (1, 'Techno X Business School', 'https://atechskills.com', 'technox-family', 1);
