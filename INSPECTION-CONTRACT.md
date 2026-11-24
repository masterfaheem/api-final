# TechnoX Inspection Report — API contract (for the CRM form agent)
Branch: `fix/designv3-api` · Migration `017_inspection_report.sql` · 14 Nov 2026.
Pattern only (PakWheels "Inspection Report"): no fake scores — every value is
staff-recorded per unit; unmeasured = `not_checked` / `null`.

## Staff write endpoint (EXISTS — extended, not new)
- **Method/path:** `PUT /admin/products/:id/web`
- **Auth:** staff login (CRM session cookie `technox_session` or `Authorization: Bearer <staff JWT>`),
  permission `website.catalog`. Without auth → 401/403. This is the SAME endpoint that
  already saves `grade`, `batteryHealth`, `published`, `slug`, specs, images, etc.
- **Request body** (JSON; all fields optional except the existing ones you already send):
  ```json
  {
    "published": true,
    "slug": "dell-latitude-7300",
    "grade": "A",
    "batteryHealth": 85,
    "inspectionDate": "2026-11-13",
    "checks": {
      "displayBody": "pass",
      "performance": "pass",
      "battery": "fair",
      "keyboardTrackpad": "pass",
      "portsConnectivity": "not_checked",
      "softwareOs": "pass"
    }
  }
  ```
- **Field rules:**
  - `grade`: `"A+" | "A" | "B" | "C"` (existing field; `null` clears it).
  - `batteryHealth`: integer 0–100 (existing field; `null` clears it).
  - `inspectionDate`: `"YYYY-MM-DD"` (real calendar date) or `null` to clear. Omitted = untouched.
  - `checks`: object, any subset of the 6 keys; each value MUST be
    `"pass" | "fair" | "fail" | "not_checked"`. Any other value → 400. `null` clears all
    checks. Omitted = untouched. Sending only a date never wipes stored checks (and
    vice versa) — only the fields actually sent are updated.
  - Categories: `displayBody` (display + body/shell), `performance` (CPU/RAM/storage
    behaviour under load), `battery` (battery health/behaviour), `keyboardTrackpad`,
    `portsConnectivity` (USB/HDMI/Wi-Fi/etc.), `softwareOs` (OS install + drivers).
  - There is NO % score anywhere. A category with no real measurement MUST be sent as
    `"not_checked"` — never invent a pass/fail.
- **Response (200):** `{ ok: true, slug, inspection?: { date: "2026-11-13" | null, checks: {...} | null } }`.
  `inspection` is present only when `inspectionDate` or `checks` was sent in the request.
  On a database where migration 017 has not run yet, the rest of the update still
  succeeds and the inspection fields are skipped (logged server-side) — the response
  then has no `inspection` key.
- **Errors:** 400 invalid body (bad date format, bad check value, bad grade);
  401/403 no/invalid staff auth or missing `website.catalog` perm; 404 product not in CRM.

## Public read (website PDP renders from this — no new endpoint)
- `GET /catalog/products` (list) and `GET /catalog/products/:slug` (detail) both return,
  per product: `grade`, `batteryHealth`, and
  ```json
  "inspection": { "date": "2026-11-13", "checks": { "displayBody": "pass", "battery": "fair", "...": "not_checked" } }
  ```
  or `"inspection": null` when nothing was ever recorded for that unit.
- `GET /admin/products` (staff list) also returns `inspection` per product.
- Website rule: `inspection: null` → render "Not inspected yet" (or hide the section);
  a check of `"not_checked"` → render "Not checked" for that category. Never render a
  % score, and never default a missing category to `pass`.

## Storage
- Table `tx_product_web`, columns `inspection_date DATE NULL`, `inspection_checks JSON NULL`
  (migration 017). `grade` / `battery_health` columns already existed (002).
