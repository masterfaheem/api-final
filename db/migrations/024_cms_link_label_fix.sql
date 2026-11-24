-- 024_cms_link_label_fix.sql (PDF re-audit, 14 Nov 2026)
-- Migration 019 seeded the /more-page link as "Call 0322-4350505"
-- (group `more`, sort 16). The website /more page and the app More
-- screen both render CMS link labels, so the phone number printed
-- outside the only two allowed places (footer + /visit). Relabel the
-- seed row to "Call" — the tel: href is unchanged, so tapping it
-- still dials. This fixes the app More leak at the source.
-- INSERT IGNORE in 019 means a staff-edited label is NOT clobbered:
-- the update below only touches rows that still carry the exact
-- seeded label, so a team edit survives. A half-applied re-run is a
-- no-op (no row matches the old label the second time).
UPDATE tx_cms_links SET label = 'Call'
 WHERE label = 'Call 0322-4350505' AND href = 'tel:03224350505';
