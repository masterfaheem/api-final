import type { RouteOptions } from "fastify";
import type { FastifyRateLimitStore } from "@fastify/rate-limit";
import { q } from "../db.js";
import { HttpError } from "./errors.js";

/* MySQL-backed store for @fastify/rate-limit (FINAL QA F1, 13 Nov 2026).
   Root cause of F1: the plugin's DEFAULT store is LocalStore — an
   in-process LRU. Every Node process counts on its own, so a declared
   "5/min" limit is really 5/min PER PROCESS. The wiring in
   src/server.ts was correct all along (plugin registered `global:
   false` BEFORE every route; per-route `config.rateLimit` present on
   chat + account + orders + auth routes) and vitest proves it bites
   in-process — but the live API runs under the LiteSpeed lsnode
   runner, which may serve requests from more than one process, and
   the QA probes (7 creates, 15 ask-ai, 25 /open, all under their
   declared caps) are exactly what per-process counting looks like.
   Counters therefore live in MySQL (migration 011, table
   tx_rate_limits), keyed by route + client IP, so every process
   shares ONE count. The same class of bug already bit presence
   (in-memory staff online state — "wrong the moment the API runs
   multi-process", QA senior-3) — this store fixes it for limits.
   Cost: one upsert + one select per request on a rate-limited route
   (tiny indexed PK ops; these routes already hit MySQL). If the
   table/query fails, the plugin is registered with skipOnError: true
   (src/server.ts), so the request proceeds and the failure is logged
   here instead of 500ing public chat. A failed incr never blocks a
   legitimate visitor; it only means that request was not counted. */
type RateLimitResult = { current: number; ttl: number };
type Callback = (err: Error | null, result?: RateLimitResult) => void;

/* P2-A6 (QA-3): the increment is ONE atomic statement. The old incr
   was UPSERT then a separate SELECT, so two simultaneous requests
   could both read the same `current` and both pass. The trick is
   LAST_INSERT_ID(expr): it sets the connection's LAST_INSERT_ID
   value AND returns it, so the upsert reports the new count in the
   same statement that writes it — no second read can interleave.
   The VALUES branch sets it too (LAST_INSERT_ID(1)): on a plain
   INSERT the UPDATE clause never runs, so without that the session
   value would be stale from an earlier statement on the same pooled
   connection. The follow-up SELECT LAST_INSERT_ID() then returns
   the count this statement produced, in both branches. */
const UPSERT_ATOMIC = `INSERT INTO tx_rate_limits (k, current, window_start_ms) VALUES (?, LAST_INSERT_ID(1), ?)
  ON DUPLICATE KEY UPDATE
    current = LAST_INSERT_ID(IF(window_start_ms + ? <= ?, 1, current + 1)),
    window_start_ms = IF(window_start_ms + ? <= ?, ?, window_start_ms)`;
const SELECT_ROW = `SELECT current, window_start_ms FROM tx_rate_limits WHERE k = ?`;

/* Atomically increment a windowed counter and return the new count.
   Shared by the rate-limit store (incr below) and by the
   hand-rolled checks that cannot use the plugin (P2-A7: the
   conversation-create check must run AFTER validation; P2-A16: the
   creation-spike watch). The window is per key: an expired window
   resets to 1 in the same statement, so a key's row is reused
   forever. Throws on DB failure — callers that must fail open catch
   it (the store) or decide themselves. */
export async function countWindowedEvent(key: string, timeWindow: number): Promise<number> {
  const now = Date.now();
  await q(UPSERT_ATOMIC, [key, now, timeWindow, now, timeWindow, now, now]);
  const rows = await q<any[]>(`SELECT LAST_INSERT_ID() AS n`);
  return Number(rows[0]?.n ?? 1);
}

/* Hand-rolled limit check for routes where the plugin counts too
   early (P2-A7): increments the shared counter and throws 429 when
   the caller is over the cap. The key must match the plugin's shape
   (`<METHOD>:<url>:<ip>`) so the counter is the same one the plugin
   would have used. */
export async function checkRateLimit(key: string, max: number, timeWindow: number): Promise<void> {
  const current = await countWindowedEvent(key, timeWindow);
  if (current > max) throw new HttpError(429, "Too many tries, please wait a minute", "rate_limited");
}

/* P2-A6: a store failure is no longer a quiet log line. skipOnError
   means a MySQL hiccup silently disables ALL limits (fail-open by
   design), so the failure must be loud enough to find in the logs
   and alert on — "ALERT" + what is disabled + the error. */
function alertStoreFailure(op: string, err: unknown) {
  console.error(`[rate-limit] ALERT: MySQL store ${op} failed — rate limits are DISABLED (failing open, requests are not counted) until the DB recovers:`, err);
}

export class MysqlRateLimitStore implements FastifyRateLimitStore {
  readonly #namespace: string;

  constructor(_options?: unknown, namespace = "") {
    this.#namespace = namespace;
  }

  /* One child store per rate-limited route (the plugin calls this with
     the merged route params, which carry routeInfo: the route's method
     + url). Each child namespaces its keys by route, so the 5/min
     conversation-create counter and the 10/min ask-ai counter never
     share a row — exactly like LocalStore.child returning a fresh
     LRU per route. The global store (no routeInfo) uses no prefix. */
  child(routeOptions: RouteOptions & { path: string; prefix: string }): FastifyRateLimitStore {
    const info = (routeOptions as unknown as { routeInfo?: { method?: unknown; url?: unknown } }).routeInfo;
    const ns = typeof info?.url === "string" && info.url
      ? `${typeof info.method === "string" ? info.method : ""}:${info.url}`
      : "";
    return new MysqlRateLimitStore(undefined, ns);
  }

  incr(key: string, cb: Callback, timeWindow: number, _max: number): void {
    const k = this.#namespace ? `${this.#namespace}:${key}` : key;
    countWindowedEvent(k, timeWindow)
      .then(async (current) => {
        /* ttl is advisory only (the plugin uses it for headers), so a
           separate read is fine here — the COUNT above is the atomic
           part, and a slightly stale ttl harms nothing. */
        try {
          const rows = await q<any[]>(SELECT_ROW, [k]);
          const row = rows[0];
          const ttl = row ? Math.max(0, Number(row.window_start_ms) + timeWindow - Date.now()) : timeWindow;
          cb(null, { current, ttl });
        } catch {
          cb(null, { current, ttl: timeWindow });
        }
      })
      .catch((err) => {
        alertStoreFailure("incr", err);
        cb(err as Error);
      });
  }

  /* Non-mutating peek (only used by the plugin for `{ increment:
     false }` lookups, which no route uses today — implemented so the
     store honours the full store contract). */
  read(key: string, cb: Callback, timeWindow: number): void {
    const k = this.#namespace ? `${this.#namespace}:${key}` : key;
    q<any[]>(SELECT_ROW, [k])
      .then((rows) => {
        const row = rows[0];
        const now = Date.now();
        if (!row || Number(row.window_start_ms) + timeWindow <= now) return cb(null, { current: 0, ttl: 0 });
        cb(null, { current: Number(row.current), ttl: Math.max(0, Number(row.window_start_ms) + timeWindow - now) });
      })
      .catch((err) => {
        alertStoreFailure("read", err);
        cb(err as Error);
      });
  }
}
