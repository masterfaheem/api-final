# TechnoX API — Design v3 deploy checklist + P1-1 investigation
Branch: `fix/designv3-api` · 14 Nov 2026 · NO deploy yet — fix + test + zip only.

## 1. P0-1 — POST /trade-ins/estimate: verified present in this branch
- Route: `POST /trade-ins/estimate` in `api/src/routes/phase2.ts` (rate-limited 10/min).
  Live 404 is a DEPLOY gap, not a code gap: the live API runs pre-designv3 code.
- Valuation engine: `api/src/lib/valuation.ts` (`valueTradeIn`, `resolveValuationRules`).
  Doc worked example reproduced by test: resale 85,000 → point 64,500, range 59,000–69,000.
- Tests: `test/designv3-routes.test.ts` (§11, worked example + auto-approve + stale price +
  attach-to-submission) — pass in this branch.

## 2. Migrations to apply on live (in order)
`npm run migrate` (or boot auto-migrate via `migrateSafe()` in `src/server.ts`) applies
pending files from `api/db/migrations/` in filename order, skipping files already recorded
in `tx_schema_migrations`. It tolerates already-applied statements (duplicate column/table).

Main (`98befc2`) only carries migrations **001–009**. So on a live DB deployed from main,
these are pending (verify first — see step 3):

| # | File | What it adds |
|---|---|---|
| 010 | `010_media_conversation.sql` | `tx_media.conversation_id` (media bound to a thread) |
| 011 | `011_rate_limits.sql` | `tx_rate_limits` (shared per-process rate-limit counters) |
| 012 | `012_advisor.sql` | `tx_conversations.advisor_workload / advisor_budget` |
| 013 | `013_qa3.sql` | `tx_web_requests` CRM-sync columns, `tx_messages.kind`, chat labels support |
| 014 | `014_tradein_upgrade_to.sql` | `tx_tradeins.upgrade_to` |
| 015 | `015_designv3.sql` | `tx_settings_history`; `tx_tradeins` v3 estimate columns (`v3_point/low/high/valid_until/breakdown/approval`, `expected_price`, `visit_slot/booked_at`); `tx_conversations.lead_type/stage`; `tx_reseller_quotes`; `tx_reviews` |
| 016 | `016_finder_answers.sql` | `tx_finder_answers` (POST/GET `/account/finder-answers`) |
| 017 | `017_inspection_report.sql` | `tx_product_web.inspection_date` (DATE) + `inspection_checks` (JSON) — Inspection Report |

`015`/`016`/`017` are definitely new in this branch. `010`–`014` may already be applied
if live was ever deployed from a QA branch — DO NOT assume; check the table first.

## 3. Deploy steps (Hostinger, zip deploy)
1. **Pre-check (read-only, live DB):** `SELECT name FROM tx_schema_migrations ORDER BY name;`
   Note which of 010–017 are missing. Also confirm `SELECT COUNT(*) FROM tx_tradeins` etc.
   still work — no destructive queries.
2. **Backup:** export the live DB (mysqldump) before the deploy; keep the previous API zip
   (the currently-live build) for rollback.
3. **Env vars (hPanel → Web App → env):** keep existing values. Changes needed:
   - `CORS_ORIGINS` — keep `https://technox.atechsole.com` (unchanged).
   - `CORS_EXTRA_ORIGINS` — LEAVE UNSET in production (default empty = no extra origins).
     Set it ONLY on a QA/preview host, e.g.
     `CORS_EXTRA_ORIGINS=http://localhost:3000,http://localhost:3001,http://localhost:3003,http://127.0.0.1:3001`.
   - No new secrets. `JWT_SECRET` must stay the CRM's secret (16+ chars) — pending tokens
     and open tokens are HMAC-signed with it.
   - `DB_PASSWORD` required at boot (no default).
4. **Upload zip** `technox-api-deploy-designv3.zip` (source + migrations + package files;
   NO `.env` / `node_modules` / `.next` / `tsconfig.tsbuildinfo`; GeoIP `.mmdb` files are
   NOT in this zip — reuse the host's existing `data/geoip/` or run `npm run geoip`).
5. `npm install --omit=dev` (or per host's existing install step), then `npm run migrate`
   (safe to re-run; already-applied files are skipped). Verify:
   `SELECT name FROM tx_schema_migrations ORDER BY name;` now lists 010–017.
6. **Start / restart** the app. Boot runs `migrateSafe()` and BLOCKS listen until migrations
   finish; a migration failure exits loudly instead of serving broken.
7. **Smoke tests (live, read-mostly):**
   - `GET /health` → 200.
   - `POST /trade-ins/estimate` `{ resalePrice: 85000, category: "business", condition: "good", batteryPercent: 78, stockCount: 2, daysToSell: 30, accessories: ["charger"] }` → 200, point 64500.
   - `POST /web/requests` `{ kind: "suggestion", name: "QA", details: { message: "smoke" } }` → 201 `SUG-…`.
   - `OPTIONS /health` with `Origin: http://localhost:3001` → NO `Access-Control-Allow-Origin`
     (production must not allow localhost).
   - `GET /catalog/products` → list renders; a product WITH inspection data shows
     `inspection: { date, checks }`, one WITHOUT shows `inspection: null`.
8. **Rollback:** restore the previous API zip + restart. Migrations 010–017 are
   additive (new tables/columns only, no column drops/renames) EXCEPT none — so the old
   code keeps running against the migrated DB: new columns are ignored by old code,
   and the code paths that write them degrade gracefully (`ER_BAD_FIELD_ERROR` fallbacks
   exist for the estimate attach, media, and inspection writes). No data migration to undo.
   If the deploy itself fails to boot, `migrateSafe()` exits before serving — restore the
   old zip and restart; do NOT hand-edit `tx_schema_migrations`.

## 4. P1-6 — OTP delivery (VERIFY ONLY, no code change for delivery)
- Confirmed in code: `requestOtp` (`src/lib/accounts.ts`) stores the code, then calls the
  sender ONLY if one was registered (`setOtpSender`, wired in `src/routes/webhooks.ts`
  to `sendWhatsAppOtp`). With no Meta WhatsApp Business credentials configured,
  `sendWhatsAppOtp` returns `false` (no credentials → no fetch) and `requestOtp`
  returns `sent: false`.
- `POST /account/otp` now answers honestly: `ok: false, sentBy: "pending"` + a clear
  error, and NEVER leaks the code (`devCode` is always `undefined` in the response).
- PENDING (owner ka kaam, invent mat karo): Meta WhatsApp Business credentials
  (`WA_PHONE_NUMBER_ID` + `WA_ACCESS_TOKEN` + `WA_OTP_TEMPLATE`) + OTP template approval.
  Until then every OTP stays `sentBy: "pending"` and no code is delivered.

## 5. P1-1 — INVESTIGATION (no fix, report only)
### (a) Order void/cancel — koi API endpoint nahi hai
- Searched all routes (`orders.ts`, `phase2.ts`, `chat.ts`, `catalog.ts`): there is NO
  `POST /admin/orders/:code/cancel`, `/void`, or customer cancel endpoint.
- The only order-mutating admin endpoint is `POST /admin/orders/:code/confirm-payment`
  (staff auth, `orders.*` perm). Cancellation is a CRM-side status change:
  `sales_orders.status = 'Cancelled'` (the API reads it — `/orders/track` and
  `/account/orders` treat `so.status = 'cancelled'` (case-insensitive) as canonical
  `cancelled`, stage 0).
- So test order **SO-2026-0012 / TXD7AZ4XLA** can only be voided from the **CRM**
  (cancel the sales order there) or by a direct DB update — NOT via this API, and
  NOT with any credential this agent holds (none). Staff action required.
- Stock note (from code): an online order's units are RESERVED at order time —
  `RESERVED_SQL` counts `sales_order_items` joined to `crm_order_handovers` with
  `status = 'pending'` — so voiding/cancelling the order in the CRM (handover leaves
  `pending` / order cancelled) should release the reserved unit and the Latitude 7300
  should reappear in the list. This is a code reading, NOT a live-DB verification.
- Suggested follow-up (needs a decision, not done here): add a staff-authenticated
  `POST /admin/orders/:code/cancel` that flips the CRM status + releases the
  reservation, so QA/staff never need direct DB access again.

### (b) Catalog 18 → 16 (12:02 → 15:06, test order se PEHLE)
- What the CODE can say: the list endpoint `GET /catalog/products` returns only rows
  with `p.status = 'active'` AND `w.published = 1` AND `available > 0`, where
  `available = ready − reserved` (`src/lib/stock.ts`: ready = opening_stock +
  `crm_stock_moves` − non-ready buckets; reserved = units in online orders whose
  CRM handover is still `pending`). The detail endpoint `GET /catalog/products/:slug`
  uses the SAME `PUBLIC_SELECT` + same `AVAILABLE_SQL` formula — it does NOT filter
  on `available > 0`, it returns `soldOut: available <= 0` instead.
- So a product CAN show `inStock: 0` on detail while being absent from the list:
  same number, different filter. That fully explains the QA "list vs detail ikhtilaf"
  for product 16 (Latitude 7300, Rs 47,999) — it is not two different stock
  computations, it is one computation with the list hiding zero-stock rows.
- The 18 → 16 drop BEFORE the test order cannot be explained from code: the two
  missing laptops were either unpublished (`w.published = 0`), deactivated
  (`p.status <> 'active'`), or hit zero available stock (sold / moved to a
  non-ready bucket / reserved by another pending order) between 12:02 and 15:06.
  Which one needs the live DB: `SELECT p.id, p.name, p.status, w.published,
  <available formula> FROM products p JOIN tx_product_web w ...` — no DB access
  from this agent, so this stays OPEN for the data team. No number was invented.
- The 16 → 15 drop IS explained by the test order (QA's own order consumed the last
  Latitude 7300 unit via the reservation above) — voiding SO-2026-0012 should
  restore it to 16, subject to the (b) question above.

## 6. Contracts for the other agents (website / CRM)
- **OTP:** `POST /account/otp` → 200 `{ ok: boolean, phone, sentBy: "whatsapp" | "pending",
  devCode?: never, error?: string }`. `ok` is true ONLY when a code was actually sent.
  Website SignIn already keys off `sentBy` (pending → honest message, stays on phone
  step) and ignores `ok`, so the flow is unchanged. No client should advance to the
  code step on `ok: false`.
- **Web requests:** `POST /web/requests` accepts `kind: "alert" | "support" | "tradein" |
  "b2b" | "suggestion" | "complaint"`; body `{ kind, name, phone?, productId?, details? }`
  → 201 `{ code, kind, status: "new" }`. Codes: `SUG-XXXXXX`, `CMP-XXXXXX`. DB column is
  VARCHAR(20) — no migration was needed. Admin list: `GET /admin/requests?kind=suggestion`.
- **Lazy chat:** `POST /chat/conversations { ..., defer: true }` → 200
  `{ deferred: true, conversationId: null, token: null, pendingToken, context }` (no row
  created; if the visitor already has an open conversation it returns that one, 201,
  as before). First message: `POST /chat/conversations/pending/messages`
  `{ pendingToken, body?, mediaUrl?, mediaType?, label?, advisor? }` → 201
  `{ conversationId, token, message, replies, advisor }`. Pending tokens are HMAC-signed,
  24 h TTL. Media upload still needs a real conversation token (first message must be text).
  Website widget change needed: call `defer: true` on open, redeem on first send.
- **Inspection report:** see `INSPECTION-CONTRACT.md` in this folder (exact endpoint contract
  for the CRM form agent).
