import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { MysqlRateLimitStore } from "./lib/rateLimitStore.js";
import multipart from "@fastify/multipart";
import { attachRealtime } from "./lib/realtime.js";
import { ZodError } from "zod";
import { config, corsOrigins } from "./config.js";
import { HttpError } from "./lib/errors.js";
import { systemRoutes } from "./routes/system.js";
import { catalogRoutes } from "./routes/catalog.js";
import { orderRoutes } from "./routes/orders.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { chatRoutes } from "./routes/chat.js";
import { accountRoutes } from "./routes/account.js";
import { resellerRoutes } from "./routes/resellers.js";
import { gptRoutes } from "./routes/gpt.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { cmsRoutes } from "./routes/cms.js";
import { phase2Routes } from "./routes/phase2.js";
import { webRequestRoutes } from "./routes/webrequests.js";
import { settle } from "./lib/settle.js";
import { sweepExpiredHandoffs, HANDOFF_SWEEP_MS } from "./lib/chat.js";
import { sweepExpiredOrderReservations, ORDER_RESERVATION_SWEEP_MS } from "./routes/orders.js";
import { sweepExpiredLeadReservations } from "./lib/reservations.js";
import { migrateSafe } from "../scripts/migrate.js";

export async function buildServer(): Promise<FastifyInstance> {
  /* Auto-migrate on boot (v5, 12 Nov 2026; F-10 hardened 12 Nov 2026):
     pending db/migrations/*.sql apply BEFORE the first request can
     arrive, and migrateSafe() BLOCKS listen until they finish — a
     deploy never serves against a half-migrated database. If
     migrations fail or the 2.5 s watchdog fires, boot exits loudly
     (process.exit(1)) instead of serving broken. Skipped under test;
     manual `npm run migrate` still works exactly as before. */
  if (config.APP_ENV !== "test") await migrateSafe();
  const app = Fastify({
    /* Tester #51 (22 Nov 2026): hPanel hit its "maximum logs limit" —
       at "info" Fastify writes two JSON lines for EVERY request. Live
       logs at "warn" now (LOG_LEVEL=info brings the full log back for a
       debugging session); the hook below still prints one short line
       per error or slow request. */
    logger: config.APP_ENV === "test" ? false : { level: (process.env.LOG_LEVEL || "warn").toLowerCase() },
    trustProxy: true, // behind Caddy / Cloudflare: req.ip is the visitor's IP
    bodyLimit: 1_000_000,
  });
  if (config.APP_ENV !== "test") {
    app.addHook("onResponse", async (req, reply) => {
      const ms = reply.elapsedTime;
      if (reply.statusCode >= 500 || ms > 3000) {
        const path = req.url.split("?")[0];
        console.warn(`[req] ${req.method} ${path} -> ${reply.statusCode} in ${Math.round(ms)}ms`);
      }
    });
  }
  await app.register(cookie);
  await app.register(cors, { origin: corsOrigins(), credentials: true, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], allowedHeaders: ["content-type", "authorization", "x-chat-token", "x-account-token"] });

  /* F-18 + F-19 (QA-3): security headers on every response, set at the
     Fastify level so no route can forget them. HSTS is sent ALWAYS now
     (P2-A3, QA-3): it used to be gated on APP_ENV === "production",
     but live runs with APP_ENV=development, so the live API sent no
     HSTS at all. A local http dev server sending HSTS is harmless —
     the header only takes effect over HTTPS. */
  app.addHook("onSend", async (_req, reply) => {
    reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "Please check the details", code: "invalid", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    const sc = (err as { statusCode?: number }).statusCode;
    if (sc && sc >= 400 && sc < 500) return reply.status(sc).send({ error: sc === 429 ? "Too many tries, please wait a minute" : (err as Error).message, code: sc === 429 ? "rate_limited" : "bad_request" });
    app.log.error(err);
    return reply.status(500).send({ error: "Something went wrong", code: "server_error" });
  });

  /* Per-route limits on public write endpoints (FINAL QA F1, 13 Nov
     2026): the plugin's DEFAULT store is in-process memory, so each
     Node process counted on its own and the live limits never bit
     (7 creates / 15 ask-ai / 25 /open all under their declared caps).
     Counters now live in MySQL via MysqlRateLimitStore
     (src/lib/rateLimitStore.ts, table tx_rate_limits, migration 011),
     so every process shares one count. skipOnError: true — a DB
     hiccup must fail OPEN (request proceeds, uncounted) instead of
     500ing public chat; store errors are logged in the store. */
  await app.register(rateLimit, { global: false, store: MysqlRateLimitStore, skipOnError: true });
  /* Multipart must register BEFORE the route modules: its content-type
     parsers only apply to routes registered after it, and the catalog
     product-photo upload (catalog.ts) needs them. */
  await app.register(multipart);
  await app.register(systemRoutes);
  await app.register(catalogRoutes);
  await app.register(orderRoutes);
  await app.register(analyticsRoutes);
  await app.register(chatRoutes);
  await app.register(accountRoutes);
  await app.register(resellerRoutes);
  await app.register(gptRoutes);
  await app.register(webhookRoutes);
  await app.register(cmsRoutes);
  await app.register(phase2Routes);
  await app.register(webRequestRoutes);
  if (config.APP_ENV !== "test") {
    /* F-23 (QA-3) + (24, live test 15 Nov 2026): settlement runs
       HOURLY here and on demand via `npm run settle`
       (scripts/settle.ts) — and, since the live test showed a
       delivered order still at 0 Coins, ALSO lazily on the two
       account reads that render Coins (GET /account/me and
       /account/rewards in routes/account.ts). The hourly run alone
       lagged up to an hour behind a delivery, and a process restart
       resets its timer, so it could lag indefinitely on the live
       host. settle() stays idempotent (INSERT IGNORE / uq_once), so
       the lazy run and the hourly run can overlap safely. */
    const t = setInterval(() => settle().catch((e) => app.log.error(e)), 60 * 60 * 1000); // hourly: earnings and points follow CRM dispatch
    app.addHook("onClose", async () => clearInterval(t));
    /* Handoff-expiry sweep (fix/handoff-expiry-sweep, 13 Nov 2026):
       the 2-minute staff-handoff expiry used to be lazy-only (a new
       customer message or a thread load) — a waiting customer who sent
       no further message waited forever despite the banner's promise.
       Every HANDOFF_SWEEP_MS the sweep takes back expired handoffs on
       its own, through the same guarded take-back as the lazy path.
       Like settle() it is idempotent and safe under multi-process
       operation: the take-back's conditional status flip lets exactly
       one process win per conversation. */
    const sweep = setInterval(() => sweepExpiredHandoffs().catch((e) => app.log.error(e)), HANDOFF_SWEEP_MS);
    app.addHook("onClose", async () => clearInterval(sweep));
    /* PDF re-audit: 24h reservation sweeps (migrations 021 + 023).
       Unpaid orders past their reservation release their stock hold;
       lapsed lead reservations stop holding their unit. Both sweeps
       are idempotent and safe under multi-process operation (the
       conditional status flips let exactly one process win per row),
       and both no-op on pre-migration DBs instead of failing boot. */
    const reservationSweep = setInterval(() => {
      sweepExpiredOrderReservations().catch((e) => app.log.error(e));
      sweepExpiredLeadReservations().catch((e) => app.log.error(e));
    }, ORDER_RESERVATION_SWEEP_MS);
    app.addHook("onClose", async () => clearInterval(reservationSweep));
    /* 24 Nov 2026: keep the CRM and website awake. Hostinger lets a quiet
       Node app sleep, and the next person then gets "Request Timeout /
       500" while it boots. While the API is up it calls their /api/ping
       every 4 minutes. KEEP_WARM_URLS (comma list) overrides; by default
       the sibling sites of PUBLIC_BASE_URL (https://api-X → https://crm-X
       and https://X). An outside uptime monitor covers the API itself. */
    const warm = keepWarmUrls();
    if (warm.length) {
      const ping = () => { for (const u of warm) void fetch(u, { signal: AbortSignal.timeout(60_000) }).catch(() => {}); };
      const t = setInterval(ping, 4 * 60_000);
      (t as { unref?: () => void }).unref?.();
      setTimeout(ping, 30_000).unref?.();
      app.addHook("onClose", async () => clearInterval(t));
    }
  }
  // NOTE: devRoutes (public test console + /dev/dispatch) was removed 12 Nov 2026 —
  // it served the test console with sample logins on GET / whenever APP_ENV != "production".
  // Do NOT re-register it: the console page (public/index.html) has been deleted.
  attachRealtime(app);
  return app;
}

export function keepWarmUrls(env: NodeJS.ProcessEnv = process.env, base: string = config.PUBLIC_BASE_URL): string[] {
  const list = (env.KEEP_WARM_URLS ?? "").split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));
  if (env.KEEP_WARM_URLS !== undefined) return list;
  const m = /^https:\/\/api-([^/]+)/.exec(base.trim());
  return m ? [`https://crm-${m[1]}/api/ping`, `https://${m[1]}/api/ping`] : [];
}
