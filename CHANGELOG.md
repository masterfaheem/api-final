# api-technox — Change log (live merge, deploy v2)

## Design v3.0 API build (14 Nov 2026)

**Date:** 14 Nov 2026 (PKT) · **Branch:** `fix/designv3-api` · **Deploy zip:** `~/workspace/technox-api-deploy-designv3.zip` · **Base:** `fix/cod-removal-api` @ aff8f72

Faheem's TechnoX UI/UX Design v3.0 (16 pages) — API side. Code only, NOT deployed. Migration `015_designv3.sql` auto-applies on deploy boot like 011–014. Full suite 256/256 pass (212 baseline + 44 new); `tsc --noEmit` clean. No payment method changed: POST /orders is still `bank_transfer` only (`cod` → 400, existing B2 test still green), no auto-approval of payments, `cod_amount` stays 0, the bot's "Cash on delivery nahi hai" answer is untouched.

- **Valuation engine (§11, replaces the old tradein.ts 15%/30% defaults):** new pure `src/lib/valuation.ts` — Offer = Resale × (1−margin) × condition × battery × stock × demand + accessories − issues → nearest Rs 500 → range ±8%. Margins: default/business 18%, MacBook 14%, gaming/workstation 22%, older than 8th gen 25% (age wins over category); condition Mint 1.00 / Excellent 0.98 / Good 0.95 / Fair 0.88 / Rough 0.78; battery 90%+ ×1.00, 80–89% ×0.98, 70–79% ×0.97, below 70% −Rs 6,000; stock 0–2 ×1.00, 3–5 ×0.97, 6–10 ×0.93, 11+ ×0.88; demand <7d ×1.03, 21–44d ×0.98, 45+d ×0.90 (the 7–20d gap is not in the doc — neutral ×1.00); issues screen spots −8,000 / keys −3,000 / hinge −2,500 / battery not charging −6,000; accessories charger +1,500 / box +1,000; trade-in bonus +3,000. Range valid 7 days; auto-approve if photos complete and point < 60,000, manager approval above 150,000. Market prices flagged stale after 30 days. Rules are team-editable in the `valuation` settings key with change history (`tx_settings_history`, `GET /admin/settings/valuation/history`). The doc's worked example is a pinned test: 85,000 → 64,500 → 59,000–69,000. One documented deviation: range bounds are floored to the nearest Rs 1,000 (nearest-500 would give 59,500–69,500, not the doc's 59,000–69,000). New `POST /trade-ins/estimate` returns `{point, low, high, validUntil, approval, priceStale, breakdown}` — the breakdown is for the CRM; the website/app must show the customer only the range + "final price after a quick check". With `tradeInId` (+ account/phone proof of ownership) the estimate is stored on the submission (v3_* columns). The OLD purchase-price flow (POST /trade-ins, admin match/final, tradein.ts) is untouched.
- **Rewards (§12):** old values vs doc — pointsPer100 1, rupeesPerPoint 1, referralPoints 1,000 ALREADY matched the doc; NEW: sellPoints 500 (awarded by settle() when a trade-in goes final), reviewPoints 100 (awarded when staff approve a review), referralFriendDiscount 1,000 (a referred friend's first laptop gets Rs 1,000 off INSTEAD of the generic Rs 1,500 first-order discount — behaviour change for referred first orders only, flagged for user confirmation), tiers Silver/Gold (thresholds 1,000 / 5,000 lifetime Coins are placeholders — the doc names the tiers but sets NO thresholds). `GET /account/rewards` now returns tier, lifetimeEarned, nextTier and the new rule values; "Coins" label unchanged (D12). New reviews: `POST /account/reviews` (pending), `GET /account/reviews`, `GET /admin/reviews`, `POST /admin/reviews/:id` (approve awards the 100 Coins once, `review-<id>`; reject pays nothing).
- **Resellers (§12):** bulk per-unit pricing `PUT /reseller/prices` (all lines validated first — a bad line saves nothing); wallet now also returns `creditBalance` (= available); quote requests `POST /reseller/quotes`, `GET /reseller/quotes`, `GET /admin/reseller-quotes`, `POST /admin/reseller-quotes/:id` (quoted/declined + quotePrice). No reseller data invented — quotes are only rows a reseller submitted.
- **Finder match % (§4):** new `POST /advisor/matches` (workload + budget + priorities) returns in-stock matches sorted by match % with a plain-language reason each, from `scoreMatch` in `lib/agent.ts` (CPU/RAM/storage/name/price only — battery/weight/screen are never claimed). Budget is a HARD filter in the SQL (`sale_price <= ?`), so no over-budget pick can be returned.
- **Chat labels (§9):** `tx_conversations.lead_type` / `lead_stage` (migration 015); `GET /admin/inbox` and `GET /admin/inbox/:id` return `labels: {type, stage, auto}` (staff-set wins, otherwise auto-derived from topic/context/advisor/last message; Won/Lost are never auto-derived); inbox filters `?type=` / `?stage=`; staff set labels via `POST /admin/inbox/:id/labels`. The CRM lead itself is not touched (CRM owns crm_leads status).
- **Order status (§7):** `orderStage()` maps (handover status, payment_status) to the doc's 6 stages — Placed → Payment under review → Payment verified → Quality check → Dispatched → Delivered. ADDITIVE only: `GET /orders/track/:code`, `GET /admin/orders` and `GET /account/orders` gain `stage` + `stageText`; `step`, `statusText` and `paymentStatus` keep their exact old values (the website TrackView contract reads step + paymentStatus).
- **Sell / trade-in backend (§10):** POST /trade-ins accepts `expectedPrice` (stored, shown in the CRM review); trade-in shape carries the v3 valuation (customers see only low/high/validUntil, staff see point + breakdown) and the visit booking; inspection slots `GET /trade-ins/slots` + `POST /trade-ins/:id/visit` (account/phone proof; day/time validated against the `inspection` settings key). The slot defaults (Sun/Mon/Tue 2:00/3:30/6:30/8:00pm) are the DOC'S EXAMPLE, not confirmed shop hours — the team must confirm real hours in admin settings.
- **Migration 015:** `tx_settings_history`, `tx_tradeins` (+ expected_price, v3_point/low/high/valid_until/breakdown/approval, visit_slot/booked_at), `tx_conversations` (+ lead_type/lead_stage), `tx_reseller_quotes`, `tx_reviews`. Admin settings GET/PUT gain `valuation` + `inspection` keys (valuation patches deep-merge over current rules; every valuation change is logged with the staff user id).

## Video 2 follow-up (14 Nov 2026, same branch — no new migration)

- **Warranty — FLAT Rs 2,999 / Rs 5,999, confirmed (decided):** the API already returns exactly that — `addons` settings defaults `warranty6m: 2999` / `warranty12m: 5999`, `warrantyPrice()` in `lib/settings.ts`, per-product price/percent columns ignored (only `warranty_enabled` gates the offer). The doc's +3,500/+6,000 appear nowhere in the API (verified by grep; the only 3,500/6,000 figures are valuation ones). Pinned by the existing brief-r1 test (`addons.warranty` = `{sixMonths: 2999, twelveMonths: 5999}`).
- **Valuation — nnlaptops extras (doc wins wherever it speaks):** battery health already arrives as `batteryPercent` (slider input) and maps to the doc's bands; grades stay the DOC's Mint/Excellent/Good/Fair/Rough (nnlaptops' "Lush" NOT used — `gradeFromScore` maps 9/10 to Excellent). Accessories: doc values primary (charger +1,500, box +1,000 — nnlaptops' box +1,300 NOT used); ADDED extra battery +3,500 and carrying case +800, plus the Rs 8,000 total accessory-bonus cap (capped totals warn in the response). nnlaptops' receipt/proof-of-purchase +2,000 was NOT added (task scoped the additions to extra battery + case). The estimate now also returns `explanation[]` — one plain-language "Why this price?" line per step (margin, condition, battery, stock, demand, each accessory/issue, offer + range + validity) for the website to render verbatim.
- **Order → chat (§7 mockup):** there was NO order-placed message before — the B12 auto-post only fires on the payment screenshot. NEW `linkOrderToChat()` (`lib/chat.ts`): POST /orders now posts an automatic order-linked chat message after the order commits (best-effort — a chat failure can never fail a placed order). It reuses the visitor's open website/app conversation or opens one with the order as its context (topic `order`, so the thread auto-labels as Order), posts the confirmation note (order number, items, payable, tracking code, "send the payment screenshot"), and refreshes the thread preview (a system message alone does not update `last_message`). No conversation is created when there is no `visitorId`, and non website/app channels are skipped. Full suite 256/256 pass (251 + 5 new); `tsc --noEmit` clean.

## Finder answers saved to profile (14 Nov 2026, same branch — migration 016)

- **Finder answers (§4, was a BLOCKER — no endpoint existed):** NEW `POST /account/finder-answers` + `GET /account/finder-answers` (`src/routes/account.ts`, x-account-token via `requireAccount`, same as the other `/account/*` routes). Body: `workloads` (array, 1–10; a single string is also accepted and coerced to one item), `budget` (a plain max number, or a `{ min, max }` range object with min ≤ max), `priorities` (optional, max 6), `matchedProductIds` (optional, max 50). One saved set per account in the new `tx_finder_answers` table (migration `016_finder_answers.sql`, UNIQUE KEY on `account_id` + `ON DUPLICATE KEY UPDATE`, same pattern as `tx_reseller_prices`) — re-saving overwrites. GET returns the saved answers (`{ workloads, budget, priorities, matchedProductIds, updatedAt }`) or `null` when nothing is saved. Unauthenticated → 401; invalid body → 400 via the shared Zod error handler. Valuation engine, trade-in estimate, rewards, order stages and payment logic untouched. Full suite 262/262 pass (256 baseline + 6 new); `tsc --noEmit` clean.

## COD removal, decision D4 (API): POST /orders no longer accepts `cod` (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/cod-removal-api` · **Deploy zip:** `~/workspace/technox-api-deploy-cod-removal.zip` · **Base:** `fix/qa3-fix2-api` @ 10c7b7d

User decision D4 (13 Nov 2026 ~23:02 PKT): no COD at all. Verified on this branch line that no `cod` payment-method handling remains anywhere in the API: the POST /orders enum is `z.enum(["bank_transfer"])` (the `cod` value was already removed by brief round 1, commit b7a121c, "Brief round 1 (API): remove COD…", and is covered by test B2 in `test/brief-r1.test.ts` asserting `cod` → 400); no other route, setting, or reseller flow accepts or writes a `cod` payment method. Deliberately kept, not removed: the ask-AI agent's "Cash on delivery nahi hai" answer (it tells customers there is NO COD), the comments documenting the removal, the `cod_amount` handover column (balance due, always 0 for new online orders), and migration `003_orders.sql`'s historic `DEFAULT 'cod'` (applied history — historic rows untouched, no live SQL). Full suite 212/212 pass; `tsc --noEmit` clean.

## QA Round 3 fix2 + follow-up MERGED (API): trade-in matching generations + staff media + courier + upgradeTo (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branches merged:** `fix/qa3-fix2-api` @ acbef58 + `fix/qa3-api-followup` @ c4402f2 (both from `fix/qa3-api` @ 47aed8a) · **Deploy zip:** `~/workspace/technox-api-deploy-qa-round3-combined.zip`

Combined patch deploy — contains the fix2 trade-in matching fix AND all three follow-up fixes. Migration `014_tradein_upgrade_to.sql` auto-applies on deploy boot like 011–013. Full suite expected 212/212 (201 fix2 + 11 follow-up); `tsc --noEmit` clean.

## QA Round 3 fix2 (API): trade-in matching tells generations apart (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/qa3-fix2-api` · **Deploy zip:** `~/workspace/technox-api-deploy-qa-round3-fix2.zip` · **Base:** `fix/qa3-api` @ 47aed8a

Code only — NOT deployed, no live changes, no live SQL, no migration. Full suite 201/201 pass (7 new); `tsc --noEmit` clean. No other endpoint, eligibility rule, or pricing touched — `matchProduct` in `api/src/routes/phase2.ts` only.

- **Trade-in generation discrimination (live QA Round 3 bug):** a "HP EliteBook 840 G5" trade-in was matched to the "HP EliteBook 840 G9 Core i7 12th Gen" product even though a G5 product exists. Root cause: the P2-A9 scorer dropped every 2-character token (`t.length > 2`), so "G5"/"G9" never entered the tokens, the LIKE query, or the score — G5 and G9 candidates tied on the shared tokens ("elitebook", "840") and the tie went to the lowest id; the full-string bonus only saves the match when the input is an exact prefix of the product name (any extra word after the generation, e.g. "840 G5 i5", breaks it). Generation is now a first-class signal: "G5"–"G9" tokens survive the filter, and the G-series token plus the CPU generation ("8th Gen"/"12th Gen"/"Gen 9") are extracted from the input and each candidate name. A candidate whose G-series token conflicts with the input's is a different laptop and is skipped outright — a G5 input can never land on a G9 while a G5 (or generation-less) candidate exists, and returns NO match (`needs_review`, staff match it) when every candidate conflicts. Matching G-series scores +12, matching CPU generation +8, conflicting CPU generation −12; a candidate with no generation token stays neutral, so vague inputs with no generation are unaffected.
- New tests `test/qa3-api.test.ts` (7, "QA-3 fix2"): (a) "HP EliteBook 840 G5" picks the G5 not the lower-id G9; (a2) "EliteBook 840 G5 i5" picks the G5; (b) "EliteBook 840 G7 i5" picks the G7 not the lower-id G8/G9; (b2) "Dell Latitude 5490" picks the 5490 not the lower-id 5420; (b3) "EliteBook 840 12th Gen" (no G-token) picks the 12th-Gen G9; (c) vague "EliteBook 840" still matches something (lowest id on a tie); (d) "EliteBook 840 G6" with no G6 product matches nothing instead of a wrong generation. Old-code check done: with the fix stashed, (a2), (b) and (d) fail on the old scoring — all three pick the lower-id G9 (id 10), reproducing the live bug; (a) already passed on old code via the full-string bonus.
- **Merge note for the parent:** this branch is from `fix/qa3-api` @ 47aed8a and does NOT contain the sibling `fix/qa3-api-followup` fixes (admin inbox media endpoint, GET /admin/orders courier+tracking_no, trade-in upgradeTo + migration 014). A read-only `merge-tree` check against `fix/qa3-api-followup` was run before finishing — see the handoff report for the result; deploying this zip alone would overwrite those three followup fixes, so the two branches must be merged into one combined API patch deploy.
- **MERGED 13 Nov 2026:** the follow-up branch IS now merged in (see the merged heading above) — this section is kept as the fix2 record.

## QA Round 3 follow-up (API): staff media upload, admin orders courier, trade-in upgradeTo (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/qa3-api-followup` · **Deploy zip:** `~/workspace/technox-api-deploy-qa-round3-followup.zip` · **Base:** `fix/qa3-api` @ 47aed8a

Code only — NOT deployed, no live changes, no live SQL. Migration `014_tradein_upgrade_to.sql` auto-applies on deploy boot like 011–013 (`tx_tradeins.upgrade_to`). Full suite 205/205 pass (194 on fix/qa3-api + 11 new in `test/qa3-followup.test.ts`); `tsc --noEmit` clean. CRM trade-in detail page shows the new field (CRM `tsc` clean, `npm run build` OK — CRM code is in the follow-up zip's note only; the CRM itself is NOT in this API-only zip, its change ships with the next CRM deploy).

- **P1-15 — staff can send media from the admin inbox:** new `POST /admin/inbox/:id/media` (`src/routes/chat.ts`). Same Bearer auth + `inbox.reply` permission as the inbox reply route; multipart `file`, image/* only (JPEG/PNG/WebP), max 16 MB, rate-limited 30/min. Stores a `tx_media` row with `conversation_id = :id` (same storage + `GET /media/:name` serving as the customer `/media` route, same pre-010 fallback) and returns 201 `{ url: "/media/<24hex>.<ext>", type: "image", bytes }` — exactly the contract the admin panel's attach button already expects (verified against the live QA3 admin bundle: it uploads first, then sends the message itself via `/admin/inbox/:id/messages` with `mediaUrl`/`mediaType`, so this endpoint posts NO message). 401 without a token, 403 without `inbox.reply`, 404 for an unknown conversation, 400 for a non-image or missing file — all before any file is stored.
- **P1-14 — GET /admin/orders returns the courier:** the SELECT now includes `h.courier, h.tracking_no` (same handover columns `/track` already selected), so the admin Orders Courier column renders the courier instead of "—". No shape change beyond the two added fields.
- **P2-W6 — trade-in `upgradeTo` is no longer dropped:** `POST /trade-ins` accepts optional `upgradeTo` (string, max 200 chars; the website form already sends it — `RequestForm` `tradeInBody`), stored in `upgrade_to` (migration 014) and returned as `upgradeTo` by `tradeinShape` on every trade-in read (public, account, and admin). CRM `src/lib/tradein.ts` shape carries it through (`SELECT t.*` needs no query change; `ensureTradeinsTable` safety-net CREATE now includes the column) and the CRM detail page (`src/app/trade-ins/[id]/page.tsx`) shows an "Upgrade to" field next to GPU ("—" on older submissions). Old rows return `upgradeTo: null`.


## QA Round 3 fix round (API): agent honesty, delivery hijack, atomic counters, trade-in hardening, sync visibility (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/qa3-api` · **Deploy zip:** `~/workspace/technox-api-deploy-qa-round3.zip` · **Base:** `fix/brief-r2-api` @ 72df10c

Code only — NOT deployed, no live changes, no live SQL. Migration `013_qa3.sql` auto-applies on deploy boot like 011/012 (`tx_messages.kind`, `tx_web_requests.crm_sync_status/crm_synced_at/crm_sync_error`). Full suite 194/194 pass (42 new); `tsc --noEmit` clean.

- **P1-4 — bot no longer invents "grade A":** `agent.ts` product-price branch and `takebackReply` product fallback rendered `` grade ${p.grade ?? "A"} `` while all 18 live products have grade null. Grade is now omitted entirely when null/empty (shown only when actually listed).
- **P1-5 — delivery keywords no longer hijack laptop questions:** `agentReply`'s delivery branch ran before recommendations, so "Dell i5 under 60k, Karachi delivery kitne din?" got only the COD/payment reply. A message that also carries laptop signals (brand/model/price/budget/student/gaming — shared `LAPTOP_SIGNALS`) now answers BOTH: recommendations first, then a short delivery note. Delivery-only questions ("Karachi mein delivery hai?", "COD hai?") still get just the delivery reply.
- **P2-A1 — battery hours never asserted from unknown health:** the product-battery branch fell through null `battery_health` to "2 se 3 ghante" while saying "battery health ?%". Null health now says health is not listed and asserts no hours; a known % still gives its band.
- **P2-A2 — workload-aware advisor recommendations:** `advisorReply` called `searchLaptops("laptop", budget)` — workload only in wording. It now passes the workload; `searchLaptops` fetches up to 8 candidates and `rankLaptopsByWorkload` ranks by RAM + CPU tier/generation + storage (+ name-text GPU signals like GTX/RTX for gaming). No GPU field exists, so nothing invents GPU data and replies never claim dedicated graphics. Office/student/light keep cheapest-first.
- **P2-A3 — HSTS always sent:** `src/server.ts` gated `strict-transport-security` on `APP_ENV === "production"`, but live runs `APP_ENV=development`, so live sent no HSTS. The env gate is dropped; no live env change needed.
- **P2-A4 — dead `api/server.ts` deleted:** stale root copy drifting from `api/src/server.ts` (missing rate-limit store, handoff sweep, `migrateSafe()`, security headers; imports `./lib/realtime.js` etc. that don't exist at root). Verified nothing imports it (`src/index.ts` → `src/server.ts`, `server.js` stages `./src/server.ts`).
- **P2-A5 — order-number race:** `nextDocNumber` was MAX+1 with `SELECT … FOR UPDATE` on an aggregate (no gap lock in InnoDB). It now uses the CRM's own locked counter (`crm_doc_counters`, key `sales_orders:SO:<year>`, same table/key format as CRM `ledger.ts nextLockedDocNumber`, so API and CRM orders share one sequence), seeded from the live MAX, with the old MAX+1 as fallback if the counter table is missing. `placeOrder` retries the sales-order insert with a fresh number on `ER_DUP_ENTRY` (up to 5). VERIFIED: `sales_orders.order_number` has NO unique key in the CRM source (only `customer_payments` got `uq_payment_number`) — the CRM owns that table, so the API cannot add it (migrate only touches `tx_*` tables); the locked counter is the duplicate prevention, the retry is belt-and-braces for the day the CRM adds the key. `nextLeadNumber` has the same MAX+1 shape and is NOT hardened here — follow-up.
- **P2-A6 — atomic rate-limit increment:** `MysqlRateLimitStore.incr` was UPSERT then a separate SELECT; concurrent requests could read the same count and both pass. The upsert now reports the new count in the same statement via `LAST_INSERT_ID(...)` (including the `VALUES (…, LAST_INSERT_ID(1), …)` branch, so a plain insert on a pooled connection can't return a stale session value); the follow-up SELECT is ttl-only. Store failures now log a loud `[rate-limit] ALERT … limits are DISABLED (failing open)` instead of a quiet line. Shared helpers `countWindowedEvent` / `checkRateLimit` in the same module.
- **P2-A7 — validation failures no longer consume the 5/min create budget:** the plugin counts in `onRequest`, before the handler's Zod validation. `POST /chat/conversations` no longer uses the plugin limiter; the handler validates first, then calls `checkRateLimit` (same MySQL counter, same key shape and 5/min). Fail-open preserved: a DB error logs a warning and creation continues; only a real 429 is thrown.
- **P2-A8 — trade-in photo upload streams with auth first:** `POST /trade-ins/:id/photos` read all parts (up to 12×8 MB) into memory BEFORE checking ownership. Account auth (header) is now checked before reading the body; the `phone` field is validated the moment it arrives (the website sends phone before file parts, so a wrong phone aborts before any file part is read); file parts stream to temp files on disk (never memory, 8 MB cap, early abort) and are only moved into the upload dir AFTER auth passes, deleted on any failure.
- **P2-A9 — safer trade-in matching + `/media/`-only pictures:** `matchProduct` took the first `LIKE %token%` hit. Candidates are now scored (full "company model" string wins, else ≥2 distinct tokens must appear in the name; ties → lowest id) and a weak match returns no match (`needs_review`) instead of a wrong product. `POST /trade-ins` now stores only `/media/…` picture paths — arbitrary/external URLs are dropped, never stored verbatim.
- **P2-A10 — sync-status flag on web-request rows:** `syncSupportTicketToCrm` was best-effort with only `console.error`. Migration 013 adds `crm_sync_status` (`pending` → `synced` / `failed`, `not_applicable` for non-support kinds), `crm_synced_at`, `crm_sync_error` (truncated); the admin list/patch shape exposes all three. The CRM backfill stays the retry path. Pre-migration DBs degrade gracefully (flag writes skipped/logged, ticket still syncs).
- **P2-A11 — case-insensitive invoice match:** `validateInvoiceReference` matched exactly; `so-2026-0009` lowercase 400d. Reference is now trimmed + upper-cased and compared with `UPPER(order_number)` / `UPPER(invoice_number)`.
- **P2-A12 — phone normalised on payment-screenshot matching:** `addMessage` matched `o.phone = conv.phone` exactly. Both sides now use the last-10-digits key (`phoneKey` in `lib/text.ts`, same rule as `orders.ts findCustomerByPhone`).
- **P2-A13 — consistent JSON error shapes incl. webhooks:** `POST /webhooks/meta` 401 was `{error:"bad signature"}` with no code → now `{error:"bad signature", code:"bad_signature"}`; `GET /webhooks/meta` 403 was plain-text `forbidden` → now `{error:"forbidden", code:"forbidden"}`. Meta verification semantics unchanged (still 403; success still returns the plain-text challenge).
- **P2-A14 — handoff guard keyed to `kind`, not message text:** `getLastTakebackAt` / `countConsecutiveUnclearHandoffs` / `getHandoffAt` matched user-visible wording (`'%wapas le li hai%'`, `"Passed to staff: AI was not sure"`). `tx_messages` now carries `kind` (migration 013): `handToStaff` writes `handoff:<reason>`, `takeBackFromStaff` writes `takeback`; the guard reads `kind`, with the old text match only as a fallback for pre-migration rows (`kind IS NULL`). `addMessage` retries without `kind` on pre-migration DBs.
- **P2-A15 — brand regex trailing boundary:** `searchLaptops` used `` new RegExp(`\b${k}`) ``, so "mac" matched "machine" and filtered a machine-learning question to Apple. Now `` \b${k}(?:\b|book\b) `` — "machine" no longer matches, "macbook" still maps to Apple.
- **P2-A16 — creation-spike watch in the DB:** the `creationSpike` in-process Map never fired under multi-process serving. The watch now uses one `tx_rate_limits` row per IP (`spike:chat-create:<ip>`, 10-min window, same atomic upsert), warning at 11 threads in 10 min; fail-open on DB error.
- New tests `test/qa3-api.test.ts` (41 tests): grade omitted/listed, laptop+delivery both answers, delivery-only + COD-only, battery unknown/known, gaming-vs-office ranking + GPU-signal ranking, `mac` vs `macbook` vs `machine`, locked-counter numbering (incl. two concurrent calls → distinct numbers, missing-table fallback, unknown-table rejection), atomic incr + window reset + ALERT log, scored matching (exact wins, vague/single-token → null) + picture filter, invoice case-insensitivity, phone key, kind-keyed guard (+ pre-migration fallback), webhook 401/403 JSON codes, trade-in photo upload success + wrong-phone/no-phone 404 with no file stored. Plus 1 new test in `test/chat-rate-limit-media-auth.test.ts` (A7: five 400s, then five 201s, then 429). Updated `test/migrate.test.ts` (ALL now includes `013_qa3.sql`) and `test/chat-handoff-expiry.test.ts` (fake DB stores/returns `kind`).

## Brief build round 2 (API): support → CRM ticket sync, invoice validation, account invoiceNumber, payment-note wording (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/brief-r2-api` · **Deploy zip:** `~/workspace/technox-api-deploy-brief-r2.zip`

- **B29 — support → CRM sync (forward side):** `POST /web/requests` with `kind: "support"` now also writes one row into the CRM `tickets` table (same shared MySQL DB) after the `tx_web_requests` insert succeeds (`api/src/routes/webrequests.ts`, `syncSupportTicketToCrm`). Ticket row: `company_id` = this company, `ticket_code` = the SUP reference itself (e.g. `SUP-32C021`, so staff find it by the code the customer received), `ticket_type 'general'`, `subject "Support request — {details.model, or 'Laptop support'}"`, `description` = the problem (`details.issue`) plus labelled lines (Laptop, Invoice/order, Purchase date if given, Phone, Reference code), `customer_name`/`customer_phone` from the request, `category 'support'`, `source 'website'`, `status 'open'`, `priority 'medium'`. Best-effort by design: wrapped in try/catch, logged on failure, NEVER fails the 201 (the request is already saved; a backfill covers any missed row). Only `kind='support'` — tradein/b2b/alert create no ticket. Live gap it closes (verified 13 Nov 2026 02:01–02:03 PKT): test request SUP-32C021 was stored on the website but CRM Tickets showed 0 tickets. No migration — the CRM owns/ensures the `tickets` table.
- **B29 — invoice validation at submission:** in `POST /web/requests`, a non-empty `details.invoice` must match a real `sales_orders.order_number` OR `invoices.invoice_number` in this company (single `UNION ALL` lookup); no match → 400 with code `invoice_not_found` and "We could not find that invoice or order number. Please check it, or leave it blank." Empty/blank invoice stays allowed. Validated before the insert, so a bad reference saves nothing.
- **GET /account/orders — invoiceNumber:** the route (`api/src/routes/account.ts:43`) now `LEFT JOIN`s `invoices` on `sales_order_id` (+ same company) and returns `invoiceNumber` per row (`null` when the order has no invoice yet). The website support picker needs it to offer the customer's real invoice numbers.
- **Payment-note wording:** in `addMessage()` (`api/src/lib/chat.ts`, `payment_confirmation` branch) only a matched order hands off to staff (and gets the "Passed to staff: payment confirmation to verify" note). An unmatched screenshot (no order for the phone, or no phone on the thread) now gets an honest "Payment screenshot received — awaiting order match…" note and the conversation stays `open` with the AI answering — verified live 13 Nov 2026 02:05 PKT (Visitor 139): the old code wrote "Passed to staff" while the header still correctly read "AI is answering". Staff still see the thread: the customer message already bumped `unread_staff`. The two old F-15 tests in `test/qa-merged.test.ts` asserted the superseded handoff-on-no-match behaviour and were updated to the new behaviour.
- New tests `test/brief-r2.test.ts` (13 tests): support creates a ticket row with the SUP code (+ subject fallback, labelled description lines), ticket failure still 201, non-support kinds create no ticket, known invoice 201 / unknown invoice 400 `invoice_not_found` with nothing saved / blank invoice 201, `invoiceNumber` present and null, payment no-match + no-phone → awaiting-match note with no handoff, matched order → handoff + "Passed to staff" as before. Full suite 139/139 pass; `tsc --noEmit` clean.

## Brief build round 1 (API): COD removal, advisor data, payment auto-post, trade-in photos, flat warranty (13 Nov 2026)

**Date:** 13 Nov 2026 (PKT) · **Branch:** `fix/brief-r1-api` · **Deploy zip:** `~/workspace/technox-api-deploy-brief-r1.zip`

- **B2 — COD removed:** `POST /orders` payment enum is now `["bank_transfer"]` only (`api/src/routes/orders.ts:97`); a `"cod"` order fails validation (400) before any DB work. `placeOrder` always writes `cod_amount = 0` on the handover, `payment_status = "awaiting"`, and always returns bank payment details. Historic `cod` rows untouched (no live SQL). The bot's "Cash on delivery nahi hai" answer (`api/src/lib/agent.ts`) is informational only and stays.
- **B7 — advisor structured data:** `POST /chat/conversations/:id/messages` accepts optional `advisor: { workload, budget }` (budget = max budget in Rs, integer); stored on `tx_conversations` via new migration `012_advisor.sql` (`advisor_workload VARCHAR(120)`, `advisor_budget INT UNSIGNED`, auto-applied by `migrateSafe` on boot). Returned as `advisor: { workload, budget } | null` in the public thread, the public list, the admin inbox list/detail, and the message-send response; admin inbox also filters with `?minBudget=&maxBudget=`. Message text unchanged.
- **B12 — payment-screenshot auto-post:** `POST /media` accepts an optional multipart `label` field; when `label === "payment_confirmation"` and a valid `x-chat-token` is present, the server creates the chat message itself via the existing `addMessage()` path (so `payment_status='submitted'` + system note + `handToStaff` still fire) and returns it as `message` alongside `{ url, type, bytes }`. Clients must NOT send a second message for that upload. No label (or any other label) → plain upload, `message: null`.
- **B32 — trade-in photo upload:** new `POST /trade-ins/:id/photos` (multipart, max 10 photos total incl. existing, JPEG/PNG/WebP, 8 MB each), stored in the chat upload dir and served by `GET /media/:name`, URLs appended to the trade-in's `pictures`. Auth: the trade-in id + `phone` field matching the submission phone (normalised), or the owning signed-in account; missing trade-in and wrong phone both 404 identically.
- **B39 — bot reply delay:** verified on EVERY reply path — all agent replies go through `runAgentReply` (`api/src/lib/chat.ts:348`), which awaits `min(delayMs, 10000)` (default 1000 ms from settings); `takeBackFromStaff`, the handoff sweep, and Meta webhooks all reach it via `addMessage`/`takeBackFromStaff`. No path was missing the delay, so no code changed. Longest canned replies (for a later content decision): `helpMenu()` 75 words; COD/delivery answer 43; repair answer 42; tracking-not-found 29; order-status-needs-phone 28; no-stock-budget 28.
- **B15 — flat Extensive Warranty:** `addons` setting gains `warranty6m: 2999, warranty12m: 5999` (team-editable via `PUT /admin/settings/addons`); `GET /catalog/products/:slug` and order placement now return/charge those flat prices via `warrantyPrice()` (`api/src/lib/settings.ts`), ignoring stored per-product price/percent columns. `warranty_enabled` off still returns `warranty: null`. No live SQL — stored percent rows stay.
- New tests `test/brief-r1.test.ts` (13 tests): cod rejected (400, zero DB calls), advisor stored + returned in thread, media auto-post (label after file part) + plain-upload `message: null` + 401 without token, catalog flat prices incl. warranty-off null, trade-in photo upload + wrong-phone 404 + non-photo 400. Full suite 126/126 pass; `tsc --noEmit` clean.


## Chat v8: QA fixes — token recovery, unconditional load, persistent New chat, hero picks open chat, header searches chats (deploy v8, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zips:** `~/workspace/technox-web-deploy-v8.zip`, `~/workspace/technox-api-deploy-v8.zip`

**Live QA failures fixed (12 Nov 2026 19:23–19:28 PKT, v7):** pre-v7 visitors' older conversations 404d — the widget passed an empty token (only the latest conversation's token was saved locally) and the list returned no tokens, so there was no way to recover one; threads opened empty with "Chat not found" and sends failed as "Not sent"; `onOpen` skipped `load()` whenever a conversation was already in memory, so the panel opened on an empty thread with no error; the "New chat" starter vanished after a failed send; clicking a hero pick navigated to the PDP instead of opening the chat; header search sent chat-like queries to /shop ("No laptops found").

- `src/routes/chat.ts`: **token recovery** — `GET /chat/conversations` now returns `token: c.customer_token ?? null` per row (added to the SELECT in BOTH the primary and the `ER_BAD_FIELD_ERROR` fallback query). Same trust boundary as the list itself: the query is scoped to `company_id + visitor_id`, so a token from another visitor's list is never returned. **No migration needed** — `tx_conversations.customer_token` already exists.
- New tests `test/chat-v8.test.ts` (6 tests): list returns the token per conversation (primary + fallback queries); the list token authorizes GET on that conversation and a wrong token 404s; a token from another conversation of the same visitor does NOT open this one (cross-visitor/thread isolation); POST in a `waiting_staff` conversation with the list token sends (201) and re-emits `needs_staff` (`reason: customer_reply`) with the AI silent; dedupe still holds (create twice reuses the thread and token). Full suite 31/31 pass.
- Website (see commit message): widget saves every list row's token (`loadList`), `openConversation` resolves `tokenFor(row.id) ?? row.token ??` saved `tx_chat` token and re-fetches the list once when none is found — it NEVER sends an empty token (stays on the list and shows the error there instead of opening a dead thread); `loadedId` ref so the load-skip only fires when the exact thread is already loaded; `onOpen` loads the saved conversation unconditionally, recovering the token from the list and retrying once before falling back to `start(null)`; `send()` guards `!target || !target.token` before creating the optimistic bubble; persistent "＋ New chat" button (always rendered, `chat-new` class); hero picks are `<button>`s calling `openChat({kind:"product",...})` with `stopPropagation` (the card itself still opens Ask); new `HeaderSearch.tsx` (chat hit → `tx:chat-open` → thread opens; anything else → `/shop?q=…`; falls back to /shop if the list fetch fails) + `tx:chat-open` listener in the widget; waiting_staff banner needs no new code — it renders once `load()` works.
- **Harness (pre-deploy, local v8 website vs live v7 API):** `repro.js all` 30/33 pass — fresh flow 17/17 (incl. typing, AI reply, blue ticks with agreeing Sent/Delivered/Read, dedupe 1 row, New chat, hero preview) and waiting_staff 6/6 (banner renders, no fake typing). The 3 remaining failures are the old-thread scenario, which CANNOT pass until the v8 API is deployed: the live v7 list returns no tokens, so the widget correctly fails safe (stays on the list, shows "That chat could not be opened"). After the v8 API deploy, re-run the harness — old-thread must open with full history and send.
- **Merge flag:** `Header.tsx` is modified on BOTH `fix/qa-round2-p0` (v8: search form → `<HeaderSearch />`) and `fix/fulltest-website` (fce8238: "Warranty check" href `/account` → `/warranty-check`, Maps link "Techno X" → "TechnoX"). The combined deploy must carry both: the v8 HeaderSearch swap PLUS those two fce8238 changes.
- **Harness note:** the local build must be built/started with `NEXT_PUBLIC_API_URL=https://api-technox.atechsole.com` (+ `API_URL` same) — without it the widget calls `https://technox.atechsole.com:4000` (the `sameHost` fallback) and the list never loads. The harness must run with `BASE=https://technox.atechsole.com` (relay 18080 TLS-terminates it to local :3100); `BASE=http://127.0.0.1:3100` is blocked by Chrome's Local Network Access checks.

## Chat v7: QA fixes — waiting_staff UX, presence truth, one conversation per visitor, UTC times, unread excludes system (deploy v7, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zips:** `~/workspace/technox-web-deploy-v7.zip`, `~/workspace/technox-api-deploy-v7.zip`

**Live QA failures fixed (12 Nov 2026 18:57–19:05 PKT, v6):** AI silent on a handed-off conversation with no UI state; header presence inconsistent by entry path (FAB "online" vs product path "offline" with no staff connected); product "Message us" created a second conversation, hero preview vanished, list tap showed the wrong thread's history; message Sent 5h behind Delivered/Read; unread badge "1" on an empty product conversation.

- `src/lib/chat.ts`: **waiting_staff re-notify** — a customer message in a `waiting_staff` conversation re-emits `needs_staff` (`reason: customer_reply`) so staff see it again; the AI stays silent by design and `replies` stays empty. A staff reply still un-blocks via `staffTakeOver` (status open, handled_by staff). **Dedupe** — `createConversation` reuses the visitor's most recent open website/app conversation (same channel + visitorId, status <> 'closed') instead of creating a new thread per product tap; a different laptop retargets the context columns + adds a "Customer is asking about: …" system note; same context / no context reuses silently; a missing/short token is regenerated. **Timezone** — `publicMessage` now normalises `at` to UTC ISO like `deliveredAt`/`readAt` (it was returned raw).
- `src/lib/db.ts`: **timezone `"+05:00"` → `"Z"`** — mysql2's `timezone` option is client-side only (the driver never issues `SET time_zone`; verified in the installed mysql2), so it must match the server's session time_zone, which on Hostinger is UTC. The +05:00 setting made the driver read UTC wall-clock strings as PKT, shifting every TIMESTAMP read 5h behind true UTC — that is why Message info showed Sent 13:57 vs Delivered 18:57 for the same message. This also fixes every other raw `created_at` the API returns (orders `placedAt`, points history, …).
- `src/routes/chat.ts`: list unread counts only `sender IN ('ai', 'staff')` — the system "ASKING ABOUT" message no longer counts (primary + migration-free fallback queries); list rows now carry `lastSender` (latest non-system sender, aligned with `last_message`).
- New tests `test/chat-v7.test.ts` (11 tests): `at`/deliveredAt/readAt agree as UTC ISO; presence starts offline and is online only while a staff socket is connected; dedupe reuse (retarget / same-context / plain / fresh / POST route); waiting_staff re-notify + AI silence; list unread excludes system + `lastSender` in both queries. Full suite 25/25 pass. **No new migration needed** — v7 uses only the 008/009 columns (already applied on live by the v5 auto-migrate).
- Website (see commit message): header presence starts offline and is refreshed on every open (the FAB path used to skip `load()` and keep the initial `online: true`; `staffOnline ?? 1` is now `?? 0`); "team ko bhej diya gaya hai" banner on waiting_staff conversations + no fake typing bubble there + "Team ke paas" chip in the list; one token per conversation in localStorage (`tx_chat_tokens`) and stale messages cleared before a list-row load, so a tap can never show another thread's history; hero preview comes from the list (latest message across ALL conversations) with a saved-thread fallback; list rows prefix "You: " for the customer's own last message.

## Chat v6: QA fixes — live hero, list-first open, presence header, blue ticks (deploy v6, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zips:** `~/workspace/technox-web-deploy-v6.zip`, `~/workspace/technox-api-deploy-v6.zip`

**Live QA failures fixed (12 Nov 2026 17:44 PKT):** hero still canned; FAB opened straight into the conversation; header showed static "Assistant replies instantly"; ticks never turned blue after a reply; Message info showed "Delivered —" (no time); Ask card reappeared on reopen.

- `src/lib/chat.ts`: **reply implies read** — when an AI agentReply or staff inbox reply is added, `markStaffSeenUpToLatestCustomer()` now runs (idempotent with the inbox proxy), so the customer's earlier messages flip to `delivery='read'` + `read_at` and the "seen" event turns their ticks blue live. The AI path never did this before. "delivered" socket events now carry `deliveredAt` (and `readAt` for read transitions) so the widget's Message info shows real times instead of "—".
- `src/lib/realtime.ts`: `shop_presence` is now actually broadcast when staff join/leave the staff room — the widget listened for it all along but nothing ever emitted it, so the header never moved.
- `src/routes/chat.ts`: new public `GET /chat/presence` (rate-limited 60/min, no auth — same "online / last seen" WhatsApp shows for a business) so the hero badge is real even with no conversation yet.
- New tests `test/chat-read-receipts.test.ts` (4 tests, sql-sniffing mock of `q`): AI reply marks read, staff reply marks read, system message marks nothing, customer message flips to delivered with `delivered_at`. **No new migration needed** — v6 uses only the 008/009 columns (already applied on live by the v5 auto-migrate).
- Website (see commit message): FAB is a plain open (list first); Ask card only on explicit openAsk() or a fresh conversation; hero re-fetches on `tx:chat-updated` + open + focus (was mount-only); header/hero badges show real presence ("offline" when nobody is around, never the static string); Message info is an overlay sheet above the composer; hero makes room for the open panel (body.chat-open).

## API: auto-migrate on boot + tolerant chat list (deploy v5, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zip:** `~/workspace/technox-api-deploy-v5.zip` (API only — website untouched, v4 deploy still running from its own zip)

**Live bug fixed:** after the v4 deploy, `GET /chat/conversations?visitorId=…` returned 500 against the live DB — the list SQL selects `c.staff_seen_id` + `COALESCE(c.customer_seen_id, 0)` (migration 008 columns) and 008 had never run on live (no in-browser terminal in hPanel, SSH inactive).

- `src/server.ts`: `buildServer()` now calls `migrateSafe()` (from `scripts/migrate.ts`) before the Fastify app listens — under the lsnode runner (`server.js` → `buildServer()` → `app.listen()`) and under `npm start` alike. Skipped when `APP_ENV=test`. It never throws and never holds up listen: a 2.5 s timeout race caps it, an unreachable/slow DB just logs, and the endpoints keep their fail-safe behaviour.
- `scripts/migrate.ts`: `migrate()` now returns the applied filenames; the migrations directory is resolved by searching upward for `db/migrations` (the old `"../../../db/migrations"` pointed one level too high, so `npm run migrate` could never find the files — fixed). Per-file resilience: a file that fails is logged loudly, NOT recorded, and does NOT block later files; a statement that fails with "already exists" (`ER_DUP_FIELDNAME` / `ER_TABLE_EXISTS_ERROR` / `ER_DUP_KEYNAME`) is treated as satisfied. This matters on live: 006's `ALTER TABLE tx_online_orders` columns were hand-applied (every order inserts into them) but never recorded — a naive re-run would die on "Duplicate column" and block 008/009 forever. New `migrateSafe()` export: timeout race + never throws + clear logs ("migrations applied: 008, 009" / "migrations up to date" / "auto-migrate skipped").
- `src/routes/chat.ts`: `GET /chat/conversations` falls back to a migration-free query when the primary query fails with `ER_BAD_FIELD_ERROR` (staffSeenId 0, unread counts every non-customer message until 008 runs). The list never 500s on missing columns again. Any other error (DB down, …) still 500s, as it should. `GET /chat/conversations/:id` needed no change — it uses `SELECT *` + `??` fallbacks and its delivery marking is already best-effort.
- New tests `test/migrate.test.ts` (7 tests, fake in-memory pool) and `test/chat-list-fallback.test.ts` (3 tests, Fastify inject + mocked `q`): 10/10 pass. **Live-DB boot verification still pending** — no local MySQL exists in this environment, so the end-to-end boot-against-a-real-DB check (fresh DB without 008/009 → boot applies them → list 200 → second boot no-op) must be confirmed from the live deploy logs after v5 ships.
- **Deploy-time expectation:** after deploying v5, the first boot applies 008 + 009 automatically — no manual step, no SSH, no terminal. Watch the first boot log for `[migrate] migrations applied: 008_chat_seen.sql, 009_chat_delivery.sql`, then `GET /chat/conversations?visitorId=…` must return 200.

## Chat: full WhatsApp parity — list, dates, voice, delivery, fullscreen (deploy v4, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zips:** `~/workspace/technox-web-deploy-v4.zip`, `~/workspace/technox-api-deploy-v4.zip`

- Website `components/ChatWidget.tsx`: "Chats" list view first on plain opens (search, unread badge, tap to open, back arrow); date separators (Today / Yesterday / date chips); WhatsApp-style voice bubbles (`components/VoiceBubble.tsx` — decoded waveform, play/pause, seek, duration) + recording bar with cancel; header shows real "online / last seen …" presence; bubble menu gains "Message info" (Sent / Delivered / Read times) and Star/Unstar; swipe-right to reply; emoji palette in the composer; three-stage ticks (sent ✓ grey → delivered ✓✓ grey → read ✓✓ blue #53bdeb) driven by the new delivery state.
- Website `components/HeroAssistant.tsx`: the canned "Example conversation" is gone — the hero now shows the visitor's real last message (or a neutral invite when there is no conversation yet). The whole card opens the real chat; product picks are labelled "SUGGESTED LAPTOPS".
- Website `app/globals.css`: WhatsApp visual language — outgoing bubbles #d9fdd3, incoming white, chat background #efeae2 with a subtle doodle pattern; on mobile (≤640px) the chat panel is full-screen like WhatsApp. Desktop floating panel unchanged.
- API: new `GET /chat/conversations?visitorId=…` (list a visitor's conversations, newest first, with unread counts); `publicMessage` now returns `delivery`, `deliveredAt`, `readAt`, `starred`; `addMessage` sets `delivery='sent'` for website/app messages and flips to `delivered` when the other side demonstrably has it (staff socket online / AI handling / customer socket in room / staff joins / conversation loaded); `markSeen` now also sets `delivery='read'` + `read_at` up to the high-water mark; new `POST /chat/conversations/:id/messages/:mid/star`. All delivery helpers are best-effort and never throw.
- New migration `db/migrations/009_chat_delivery.sql` adds `delivered_at`, `read_at`, `starred` to `tx_messages`. **Run `npm run migrate` once after deploying the API zip — it applies BOTH 008 and 009** (008 is still pending on live as of 12 Nov 2026 ~17:22 PKT). Until 009 runs, delivery stays 'sent'/null and the star endpoint errors; the chat itself keeps working.
- Deliberately left out: Forward (no second conversation to forward to); location messages still lose their coordinates in `msgBody` (pre-existing, out of scope); opening a different conversation from the list reuses the saved `tx_chat` token and shows an error if the server rejects it (visitors normally have exactly one conversation).

## Chat P0: WhatsApp parity — Ask card, optimistic send, read receipts (deploy v3, 12 Nov 2026)

**Date:** 12 Nov 2026 (PKT) · **Branch:** `fix/qa-round2-p0` · **Deploy zips:** `~/workspace/technox-web-deploy-v3.zip`, `~/workspace/technox-api-deploy-v3.zip`

- Website `components/ChatWidget.tsx`: `send()` now hides the Ask filter card the moment any message is sent, and the card has an ✕ (like the Expo app). Messages are appended optimistically with a "Sending…" clock, confirmed when the POST returns, kept with a Retry button on failure. "TechnoX Assistant is typing…" shows while the POST/AI reply runs.
- API: new `socket.on("seen")` handler (`lib/realtime.ts`) persists the seen high-water mark and broadcasts it; `GET /chat/conversations/:id` now returns `staffSeenId`, `staffOnline`, `staffLastSeen`; staff opening/replying in `GET|POST /admin/inbox/:id` marks the customer's messages seen (server-side proxy — the admin inbox site is not in this repo and no staff client emits "seen" yet). AI thinking emits a `typing { who: "ai" }` event while the bot pause runs.
- New migration `db/migrations/008_chat_seen.sql` adds `staff_seen_id`, `customer_seen_id`, `staff_last_seen_at` to `tx_conversations`. **Run `npm run migrate` once after deploying the API zip** — until then the seen handlers fail safe (socket broadcast works, ticks don't survive reload).
- New `src/lib/presence.ts`: in-memory staff presence (online / last seen) from staff socket connections. Per-process state; the live API is a single process.

**Date:** 12 Nov 2026 (PKT)
**Work tree:** `~/workspace/api-technox-live/` (LIVE code downloaded from Hostinger)
**Reference only:** `~/workspace/api-technox-source/` (old patched source — do NOT deploy from it)
**Deploy zip:** `~/workspace/technox-api-deploy-v2.zip` (built, NOT deployed)
Nothing here has been deployed, and no live database was touched.

## What was wrong (found 12 Nov 2026)

1. `GET /` served a public "TechnoX API Test Console" (`public/index.html`) with
   sample CRM logins and a shared published password, because `src/server.ts`
   registered `devRoutes` whenever `APP_ENV !== "production"` and `APP_ENV`
   defaults to `"development"`.
2. `POST /account/otp` returned the live OTP code (`devCode`) in the API
   response whenever `APP_ENV !== "production"` — anyone could take over any
   customer account without WhatsApp.
3. `POST /auth/login` had no rate limit (global rate-limit is `global: false`).
4. `POST /dev/dispatch/:code` was unauthenticated and could move any order
   to invoiced/shipped/delivered and fabricate TCS tracking.
5. (From the old source only — NOT present in live:) website checkout sends
   `payment: "bank_transfer"` but the old API only accepted `"cod"`. The
   LIVE build already accepts `bank_transfer` (see below) — no change needed.

## Changes applied (onto the LIVE files)

### 1. Test console offline — `src/server.ts`, `server.ts` (root), `server.js`, `src/routes/dev.ts`
- `src/server.ts` and root `server.ts` (byte-identical before and after):
  removed `import { devRoutes } from "./routes/dev.js"` and the
  `if (config.APP_ENV !== "production") await app.register(devRoutes);`
  line; a comment at the removal site explains why it must not be
  re-registered. `phase2Routes` and `webRequestRoutes` registrations kept.
- `server.js`: removed `"./src/routes/dev.ts"` from the STAGES array —
  otherwise boot would fail after `dev.ts` was deleted. Nothing else
  changed in the live lsnode entry file.
- Deleted `src/routes/dev.ts` entirely (console page + unauthenticated
  `/dev/dispatch/:code`). No `public/` folder is included in the deploy zip,
  so the console page is gone from the deployment too.
- Verified: `GET /` now returns Fastify 404 JSON
  `{"message":"Route GET:/ not found","error":"Not Found","statusCode":404}`.

### 2. OTP leak closed — `src/lib/accounts.ts`
- `requestOtp()` now always returns `devCode: undefined`, regardless of
  `APP_ENV`. The OTP itself is still generated, stored (hashed) and sent
  exactly as before — only the leak in the API reply is removed.

### 3. Payment — NO CHANGE (live already correct)
- Live `src/routes/orders.ts` already has payment enum
  `["bank_transfer", "cod"]` (default `"bank_transfer"`), returns
  `payment: input.payment`, has per-method notes, plus coupons, add-ons
  (RAM/SSD/warranty), `payment_status`, and a staff
  `POST /admin/orders/:code/confirm-payment` endpoint — none of which exist
  in the old source. The old patched `orders.ts` was deliberately NOT
  back-ported; doing so would have deleted live features.

### 4. Login rate limit — `src/routes/system.ts`
- `POST /auth/login` now has `{ config: { rateLimit: { max: 5,
  timeWindow: "1 minute" } } }`, matching the existing `/account/otp`
  pattern. Verified in the local boot test: 5 attempts → 500 (no DB here,
  expected), 6th attempt → **429**.

### 5. Packaging — live files kept
- Live `server.js`, `hooks.mjs`, `src/lib/errors.ts`, `package.json` and
  `package-lock.json` (112,341 B) kept as-is and included in the deploy zip,
  so a redeploy does not wipe them. `tsx` stays in `devDependencies` — the
  live runner loads TypeScript via `hooks.mjs` and does not need tsx.
- `scripts/` and `db/` (migrations 001–007 + `crm-dev-schema.sql`),
  `tsconfig.json`, `.env.example` copied from the old source (unmodified)
  to complete the zip layout. The live `migrations.zip` backup was NOT
  included.
- No `.env` file exists in this tree (only `.env.example`); all real values
  must come from Hostinger env vars.

## Verification evidence (local, no live DB)

- `npx tsc --noEmit` → **exit 0, clean**.
- `npm ci` from the live lockfile (scratch copy) → **153 packages, no errors**.
- Boot test with the LIVE `server.js`
  (`JWT_SECRET=<dummy 16+ chars> API_PORT=4123 node server.js`, DB
  unreachable): `GET /` → **404** (console gone); `GET /health` →
  500 DB-refused (expected); `GET /catalog/products` → 500 DB-refused
  (expected); `POST /auth/login` ×6 → 5× 500, 6th → **429** (rate limit
  works). Test server killed afterwards; port 4123 confirmed closed.

## Deploy-zip layout (`~/workspace/technox-api-deploy-v2.zip`, NOT deployed)

- `server.js`, `hooks.mjs`, `server.ts` (root, patched), `package.json`,
  `package-lock.json`, `tsconfig.json`, `.env.example`
- `src/` (all routes/lib, incl. patched files and live-only
  `phase2.ts`, `webrequests.ts`, `coupons.ts`, `tradein.ts`),
  `scripts/`, `db/`
- EXCLUDED: `node_modules/`, `.env` (must never be zipped), `public/`
  (console page gone), `CHANGELOG.md`, `MERGE-REPORT.md`, `test/`, `tmp/`,
  logs.
- Hostinger env vars to verify BEFORE deploying (values from the panel, not
  this folder): `APP_ENV`, `JWT_SECRET` (must equal the CRM secret),
  `DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME`, `CORS_ORIGINS`
  (must include `https://technox.atechsole.com`), `API_PORT`.
  Do NOT set `APP_ENV=production` without also setting `META_APP_SECRET`
  (see below), or Meta webhooks start returning 401.

## APP_ENV decision (confirmed from source)

Leave `APP_ENV` as it is in Hostinger for this deploy. Reasoning, verified
in `src/lib/meta.ts:26` and `src/routes/webhooks.ts:102`:
`verifySignature()` returns `config.APP_ENV !== "production"` when
`META_APP_SECRET` is unset — so with `APP_ENV=production` and no secret,
every Meta webhook (WhatsApp/Instagram/Messenger inbound) returns 401
"bad signature". The code patches above close the console and the OTP leak
without any env change, so no env change is required for the security fixes.
Recommended hardening afterwards (separate step): set `APP_ENV=production`
**and** `META_APP_SECRET` together.

## Remaining risks (code cannot fix these)

1. **Live credential rotation + audit (required):** the four sample accounts
   are real CRM `users` rows (seeded by `scripts/dev-db.ts`, which
   bcrypt-hashes the shared published password). Removing the console does
   NOT change their passwords. Audit the live `users` table and rotate the
   credentials; check sign-in/session logs for misuse.
2. **Deployed build may differ from this tree:** the live console log once
   showed `GET /labels → 304`, but no `/labels` route exists in this tree
   either. After deploy, verify live: `GET /` → 404, `/catalog/products` →
   200 with 18 products, console page gone.
3. **No end-to-end order proof yet:** a supervised test order
   (bank_transfer, no real payment) is still needed to prove `POST /orders`
   returns 201 with a tracking code and `/orders/track/:code` resolves it.
4. **`scripts/dev-db.ts` drops and recreates the whole database** — it
   refuses when `APP_ENV=production`, but must never be run against
   production under any circumstances.
5. **`/auth/login` rate limit is per-process memory** (Fastify rate-limit
   default store); with multiple Node processes the effective limit is
   higher. Acceptable for now; a shared store would be needed for strict
   limiting.
6. **Redeploy wipes the live folder** — this zip includes the live
   `server.js`, `hooks.mjs`, `server.ts`, `errors.ts` fix and live lockfile
   precisely so they survive. Verify the zip's top level in the panel
   before deploying (no extra wrapper folder, `server.js` at root).
