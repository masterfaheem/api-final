-- 025_reaudit_fixround2.sql (fix round 2, 14 Nov 2026)
-- Corrects the STORED settings rows that still carry the pre-fix
-- values, so the code-default fixes in this round actually take
-- effect live. Every statement only touches rows that still hold
-- the exact old value — a staff-edited value survives, and a
-- half-applied re-run is a no-op (same guard pattern as 024).
--
-- 1. Site address: the stored `site` row still says "Shop M-19-20"
--    (missing M-18), so the live footer shows it even though the
--    website fallback is already M-18, M-19, M-20.
-- 2. Inspection slots: a stored `inspection` row that is still
--    exactly the OLD doc-example defaults (Sun/Mon/Tue
--    2:00/3:30/6:30/8:00pm) is replaced with the PDF §10 "Book shop
--    visit" example (Sat/Sun/Mon/Tue, 12:00pm/2:00pm/3:30pm/5:00pm/
--    6:30pm/8:00pm). A row the team already edited to real hours
--    does NOT match the old JSON, so it is left alone.
-- 3. Valuation rules: a stored `valuation` row that still carries
--    the video-2 accessory keys (extra_battery, case — not in PDF
--    §10) has those keys removed, so the stored rules agree with
--    the new four-accessory enum in valuation.ts / phase2.ts.
--
-- MariaDB fix, 14 Nov 2026 ~23:00: statement 2 originally used
-- CAST('...' AS JSON) in both SET and WHERE — that is MySQL-only
-- syntax and INVALID on MariaDB (no JSON type, no CAST to JSON).
-- It failed on both live boots (22:58:19 + 22:58:29) so the file
-- was never recorded, while statement 1 had already committed
-- (the runner runs one statement per autocommit query) — the
-- live /cms/site address already shows the fix. The value column
-- is LONGTEXT under the JSON alias, and the only writer is
-- setSetting(), which stores compact JSON.stringify — so a plain
-- string literal is byte-exact for the old defaults (verified:
-- the a183260 inspection default stringifies to exactly the
-- WHERE literal below). Statement 3's JSON_REMOVE /
-- JSON_CONTAINS_PATH are valid MariaDB 10.2.3+ functions; they
-- simply never ran because statement 2 threw first.
UPDATE tx_settings
   SET value = REPLACE(value, 'Shop M-19-20', 'Shop M-18, M-19, M-20')
 WHERE skey = 'site' AND value LIKE '%Shop M-19-20%';

UPDATE tx_settings
   SET value = '{"days":["Sat","Sun","Mon","Tue"],"times":["12:00","14:00","15:30","17:00","18:30","20:00"]}'
 WHERE skey = 'inspection'
   AND value = '{"days":["Sun","Mon","Tue"],"times":["14:00","15:30","18:30","20:00"]}';

UPDATE tx_settings
   SET value = JSON_REMOVE(value, '$.accessories.extra_battery', '$.accessories.case')
 WHERE skey = 'valuation'
   AND (JSON_CONTAINS_PATH(value, 'one', '$.accessories.extra_battery')
     OR JSON_CONTAINS_PATH(value, 'one', '$.accessories.case'));
