# TechnoX API (`api/`)

Fastify 5 + TypeScript backend for the TechnoX website and app — the **one
shared backend** for all three frontends. Live at
https://api-technox.atechsole.com. The CRM database is the source of truth
for products, stock, orders and trade-ins.

## Run

```sh
npm install
npm run typecheck   # tsc --noEmit
npm start           # tsx src/index.ts (local dev)
```

## Hostinger entry point — read this before redeploying

The live site runs under the LiteSpeed `lsnode` runner, **not** `tsx`:

- `server.js` is the startup file. It registers `hooks.mjs` (Node type
  stripping + a `.js` → `.ts` resolve hook), stages the modules, builds the
  Fastify app and calls `app.listen()` directly on `API_PORT`.
- Do **not** redeploy a zip without `server.js` and `hooks.mjs` at the root —
  a redeploy re-extracts the zip and wipes them, and the API will not start.
  Deploy zips must mirror the live `nodejs/` layout: `server.js`,
  `hooks.mjs`, `server.ts`, `package.json`, `package-lock.json`,
  `tsconfig.json`, `.env.example`, `src/`, `scripts/`, `db/`.
- No `.env` file lives in this folder. All real values come from Hostinger
  environment variables: `APP_ENV`, `CORS_ORIGINS`, `DB_HOST`, `DB_PORT`,
  `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `JWT_SECRET`, `COMPANY_ID`,
  `API_PORT`, `PUBLIC_BASE_URL`. `META_APP_SECRET` is unset — do **not**
  set `APP_ENV=production` without setting it too, or every Meta webhook
  returns 401.
- **Migrations run automatically on boot (v5, 12 Nov 2026):** `buildServer()`
  applies any pending `db/migrations/*.sql` before the server listens
  (2.5 s cap; an unreachable DB just logs and boot continues). So 008
  (read receipts) and 009 (delivery state + starring) apply themselves on
  the first boot after deploying v5 — no manual step, no SSH, no terminal.
  `npm run migrate` still works manually (`tsx scripts/migrate.ts`).
  A file that fails is logged loudly and skipped without blocking later
  files; "already exists" errors are treated as satisfied.

## Security notes

- There is **no public test console**. `GET /` returns 404. Never
  re-register a dev/test route that serves `public/index.html` or exposes
  sample logins — see `CHANGELOG.md` (12 Nov 2026).
- `POST /account/otp` never returns the OTP code in its response.
- `POST /auth/login` is rate-limited (5/min).
- `scripts/dev-db.ts` **drops and recreates the whole database**. Never run
  it against production. It refuses to run when `APP_ENV=production`.

## Orders

`POST /orders` accepts `payment: "bank_transfer"` (default) or `"cod"` and
returns `{ orderNumber, trackingCode, ... }`. Tracking lookup is
`GET /orders/track/:code?phone=...`. See `src/routes/orders.ts`.
"# api-final" 
