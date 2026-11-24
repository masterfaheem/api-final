-- 030_sellflow_r15.sql (sell-flow follow-up, round 15, 15 Nov 2026)
-- Bug 6: POST /trade-ins stripped the sell form's city, series,
--   issues and condition grade — the website review step showed them
--   (city Lahore, live SR-19) but the CRM detail page had no city
--   anywhere, because the API schema had no such fields and
--   tx_tradeins had no columns for them. These four columns persist
--   them; tradeinShape returns them (admin + customer — the customer
--   submitted them). issues is JSON like v3_breakdown (015) and
--   pictures; condition is the PDF §11 grade enum string
--   (mint/excellent/good/fair/rough), NOT the 1–10 condition_score.
--   "speaker_mic" is one of the issue keys stored here — it has an
--   explicit 0 deduction in valuation.ts (not in the PDF §11 issues
--   list; staff info only).
-- ALTERs only touch tx_tradeins; a half-applied re-run is tolerated
-- (migrate() treats duplicate-column errors as already-applied).
ALTER TABLE tx_tradeins ADD COLUMN city VARCHAR(60) NULL;
ALTER TABLE tx_tradeins ADD COLUMN series VARCHAR(80) NULL;
ALTER TABLE tx_tradeins ADD COLUMN issues JSON NULL;
ALTER TABLE tx_tradeins ADD COLUMN `condition` VARCHAR(20) NULL;
