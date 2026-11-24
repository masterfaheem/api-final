-- 017_inspection_report.sql (TechnoX Inspection Report, 14 Nov 2026)
-- PakWheels-style inspection report, TechnoX data only — NO fake
-- scores. Per-unit inspection data lives on tx_product_web (the
-- same row grade / battery_health already live on, both still NULL
-- until staff record them). inspection_date is the DATE the unit
-- was inspected; inspection_checks is a JSON object with one entry
-- per category, each "pass" | "fair" | "fail" | "not_checked".
-- Categories: displayBody, performance, battery, keyboardTrackpad,
-- portsConnectivity, softwareOs. A category with NO real
-- measurement stays "not_checked" — the website renders it as
-- "Not checked", never as a % score. A half-applied re-run is
-- tolerated (migrate() treats duplicate-column errors as
-- already-applied).
ALTER TABLE tx_product_web ADD COLUMN inspection_date DATE NULL;
ALTER TABLE tx_product_web ADD COLUMN inspection_checks JSON NULL;
