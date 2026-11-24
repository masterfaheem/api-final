/* Chat rate limits + media token auth (FINAL QA F1 + F2, 13 Nov 2026).
   F1 (P1): the per-route `config.rateLimit` limits on the chat routes
   (POST /chat/conversations 5/min, ask-ai 10/min, /open 20/min, /media
   30/min) never 429'd live, while POST /account/otp (5/min) did — but
   that 429 comes from requestOtp's OWN per-phone DB-count check
   (src/lib/accounts.ts:43-44), not from the plugin, so the OTP "control"
   never proved the plugin worked. ROOT CAUSE (see src/lib/rateLimitStore.ts):
   the plugin's default store is LocalStore — in-process memory. The
   wiring in src/server.ts was correct (plugin registered `global: false`
   BEFORE every route; per-route configs present) and the deployed code
   is byte-identical to the tested commit, so the live gap is the store:
   every Node process counts on its own and the lsnode runner may serve
   from more than one process. FIX: counters live in MySQL
   (tx_rate_limits, migration 011) via MysqlRateLimitStore, shared by
   every process. These tests build the REAL server (src/server.ts:
   buildServer, plugin + all routes) and prove the limits bite per
   route, per IP, that the OTP route 429s through the PLUGIN (the fake
   DB always reports 0 recent OTPs, so no app-level 429 can fire), that
   TWO server instances sharing one DB share ONE counter (the
   multi-process case), and that a dead rate-limit table fails OPEN
   (request succeeds) instead of 500ing chat.
   F2 (P2): POST /media accepted a bare `x-conversation-id` with no
   token (201). The token is now REQUIRED: bare id -> 401.
   The DB is faked with a tiny in-memory store (conversations + OTP
   counts + rate-limit rows); io is never attached (inject only, no listen). Uploads go
   to a temp dir via UPLOAD_DIR set before the server module loads.
   Run: JWT_SECRET=test-secret-16-chars-long DB_PASSWORD=x APP_ENV=test npx vitest run test/chat-rate-limit-media-auth.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "technox-media-test-"));
const { buildServer } = await import("../src/server.js");
import { q } from "../src/db.js";
import { issueOpenToken } from "../src/lib/openToken.js";
import { MysqlRateLimitStore } from "../src/lib/rateLimitStore.js";
import type { FastifyRateLimitStore } from "@fastify/rate-limit";

const TOKEN_W = "w".repeat(32);
const TOKEN_X = "x".repeat(32);

/* ---- in-memory fake DB ---- */
let convs: Map<number, any>;
let nextConvId: number;
let otps: number;
let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let rateLimitDbDown: boolean;
let lastRateLimitKey: string | null;
let lastInsertId: number;

function installFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("INSERT INTO tx_rate_limits")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      const [k, now, timeWindow] = params as [string, number, number];
      lastRateLimitKey = k;
      const row = rateLimits.get(k);
      if (!row || row.window_start_ms + timeWindow <= now) { rateLimits.set(k, { current: 1, window_start_ms: now }); lastInsertId = 1; }
      else { row.current += 1; lastInsertId = row.current; }
      return [] as never;
    }
    /* P2-A6 (QA-3): incr is one atomic upsert that reports the new
       count via LAST_INSERT_ID, so the store reads it back here. */
    if (sql.startsWith("SELECT LAST_INSERT_ID()")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      return [{ n: lastInsertId }] as never;
    }
    if (sql.startsWith("SELECT current, window_start_ms FROM tx_rate_limits")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      const row = rateLimits.get(params[0] as string);
      return (row ? [{ current: row.current, window_start_ms: row.window_start_ms }] : []) as never;
    }
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) {
      return [] as never; // no reuse: every create is a fresh thread
    }
    if (sql.startsWith("INSERT INTO tx_conversations (company_id, channel,")) {
      const id = ++nextConvId;
      convs.set(id, {
        id, company_id: 1, channel: params[1], status: "open", handled_by: "ai",
        visitor_id: params[4] ?? null, customer_token: params[3] ?? null, phone: null,
        topic: null, context_kind: null, context_id: null, context_title: null, context_price: null,
        staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
        last_message: null, last_message_at: new Date(),
      });
      return { insertId: id } as never;
    }
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
      const c = convs.get(Number(params[0]));
      return (c ? [c] : []) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND customer_token = ?")) {
      const c = [...convs.values()].find((v) => v.customer_token === params[1]);
      return (c ? [{ id: c.id }] : []) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND id = ?")) {
      const c = convs.get(Number(params[1]));
      return (c ? [{ id: c.id }] : []) as never;
    }
    if (sql.startsWith("SELECT customer_token FROM tx_conversations WHERE id = ?")) {
      const c = convs.get(Number(params[0]));
      return (c ? [{ customer_token: c.customer_token }] : []) as never;
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM tx_otps")) {
      return [{ n: otps }] as never; // 0 unless a test raises it: no app-level OTP 429
    }
    if (sql.startsWith("INSERT INTO tx_otps")) {
      otps += 1;
      return [] as never;
    }
    if (sql.startsWith("INSERT INTO tx_media")) return [] as never;
    if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never;
    return [] as never; // every other UPDATE/SELECT: no-op, never throws
  });
}

function seedOpenThread() {
  convs.set(74, {
    id: 74, company_id: 1, channel: "website", status: "open", handled_by: "ai",
    visitor_id: "seedvisitor", customer_token: TOKEN_W, phone: null, topic: "general",
    context_kind: null, context_id: null, context_title: null, context_price: null,
    staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
    last_message: null, last_message_at: new Date(),
  });
}

/* Minimal multipart body: one file field. */
function multipartFile(filename: string, mime: string, bytes: Buffer) {
  const boundary = "----technox-test-boundary";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    "utf8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return { payload: Buffer.concat([head, bytes, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

const PNG_70 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("chat rate limits (FINAL QA F1)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    convs = new Map();
    nextConvId = 100;
    otps = 0;
    rateLimits = new Map();
    rateLimitDbDown = false;
    lastRateLimitKey = null;
    lastInsertId = 0;
    seedOpenThread();
    installFakeDb();
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  it("POST /chat/conversations: 5 creates succeed, the 6th in a minute is 429 rate_limited", async () => {
    for (let i = 1; i <= 5; i++) {
      const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: `ratelimit-${i}` } });
      expect(res.statusCode).toBe(201);
    }
    const sixth = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "ratelimit-6" } });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().code).toBe("rate_limited");
  });

  it("P2-A7 (QA-3): validation failures do NOT consume the 5/min create budget", async () => {
    for (let i = 0; i < 5; i++) {
      const bad = await app.inject({ method: "POST", url: "/chat/conversations", payload: {} });
      expect(bad.statusCode).toBe(400);
    }
    for (let i = 1; i <= 5; i++) {
      const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: `a7-valid-${i}` } });
      expect(res.statusCode).toBe(201);
    }
    const sixth = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "a7-valid-6" } });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().code).toBe("rate_limited");
  });

  it("POST /chat/conversations/:id/ask-ai: 10 calls get 409 (open thread), the 11th is 429", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({ method: "POST", url: "/chat/conversations/74/ask-ai", headers: { "x-chat-token": TOKEN_W }, payload: {} });
      expect(res.statusCode).toBe(409); // open thread: not waiting for staff, no AI work runs
      expect(res.json().code).toBe("not_waiting_staff");
    }
    const over = await app.inject({ method: "POST", url: "/chat/conversations/74/ask-ai", headers: { "x-chat-token": TOKEN_W }, payload: {} });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe("rate_limited");
  });

  it("POST /chat/conversations/:id/open: 20 bad-token calls get 404, the 21st is 429", async () => {
    for (let i = 0; i < 20; i++) {
      const res = await app.inject({ method: "POST", url: "/chat/conversations/74/open", payload: { visitorId: "seedvisitor", openToken: "bad-token" } });
      expect(res.statusCode).toBe(404);
    }
    const over = await app.inject({ method: "POST", url: "/chat/conversations/74/open", payload: { visitorId: "seedvisitor", openToken: "bad-token" } });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe("rate_limited");
  });

  it("POST /chat/conversations/:id/open: a valid open token still exchanges for the real token", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/open",
      payload: { visitorId: "seedvisitor", openToken: issueOpenToken(74, "seedvisitor") },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toBe(TOKEN_W);
  });

  it("POST /account/otp: 5 requests succeed, the 6th is 429 from the PLUGIN (fake DB reports 0 recent OTPs, so no app-level 429 can fire)", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({ method: "POST", url: "/account/otp", payload: { phone: "03346853441" } });
      expect(res.statusCode).not.toBe(429); // 503 here: no WhatsApp sender in tests (tester #36)
    }
    const over = await app.inject({ method: "POST", url: "/account/otp", payload: { phone: "03346853441" } });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).toBe("rate_limited");
    expect(otps).toBe(5); // only the 5 allowed requests reached requestOtp
  });

  it("limits are per route: exhausting conversation creation does not block ask-ai", async () => {
    for (let i = 1; i <= 6; i++) {
      await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: `other-${i}` } });
    }
    const ask = await app.inject({ method: "POST", url: "/chat/conversations/74/ask-ai", headers: { "x-chat-token": TOKEN_W }, payload: {} });
    expect(ask.statusCode).toBe(409); // rate-limited create route, ask-ai route untouched
  });

  it("limits are SHARED across processes: two server instances on one DB share one counter (the live multi-process case)", async () => {
    const app2 = await buildServer();
    try {
      for (let i = 1; i <= 3; i++) {
        const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: `shared-a-${i}` } });
        expect(res.statusCode).toBe(201);
      }
      for (let i = 1; i <= 2; i++) {
        const res = await app2.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: `shared-b-${i}` } });
        expect(res.statusCode).toBe(201);
      }
      // 5 counted across BOTH instances — the 6th, on either one, is 429.
      const over = await app2.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "shared-b-3" } });
      expect(over.statusCode).toBe(429);
      expect(over.json().code).toBe("rate_limited");
    } finally {
      await app2.close();
    }
  });

  it("a dead rate-limit table fails OPEN: conversation creation still succeeds (skipOnError)", async () => {
    rateLimitDbDown = true;
    const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "fail-open-1" } });
    expect(res.statusCode).toBe(201);
  });
});

describe("MysqlRateLimitStore (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rateLimits = new Map();
    rateLimitDbDown = false;
    installFakeDb();
  });

  const incr = (store: FastifyRateLimitStore, key: string, timeWindow = 60_000, max = 5) =>
    new Promise<{ current: number; ttl: number }>((resolve, reject) =>
      store.incr(key, (err, res) => (err ? reject(err) : resolve(res!)), timeWindow, max));

  it("counts up inside a window and resets to 1 once the window expires", async () => {
    const store = new MysqlRateLimitStore();
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 1 });
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 2 });
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 3 });
    // Age the window past expiry: the next hit starts a fresh window.
    const row = [...rateLimits.values()][0];
    row.window_start_ms = Date.now() - 61_000;
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 1 });
  });

  it("child stores namespace by route: same IP, different routes, separate counters", async () => {
    const store = new MysqlRateLimitStore();
    const creates = store.child({ routeInfo: { method: "POST", url: "/chat/conversations" } } as never);
    const askAi = store.child({ routeInfo: { method: "POST", url: "/chat/conversations/:id/ask-ai" } } as never);
    expect(await incr(creates, "127.0.0.1")).toMatchObject({ current: 1 });
    expect(await incr(creates, "127.0.0.1")).toMatchObject({ current: 2 });
    expect(await incr(askAi, "127.0.0.1")).toMatchObject({ current: 1 }); // not 3
    expect(rateLimits.size).toBe(2);
  });

  it("read() peeks without incrementing", async () => {
    const store = new MysqlRateLimitStore();
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 1 });
    const peek = await new Promise<{ current: number; ttl: number }>((resolve, reject) =>
      store.read("127.0.0.1", (err, res) => (err ? reject(err) : resolve(res!)), 60_000));
    expect(peek.current).toBe(1);
    expect(await incr(store, "127.0.0.1")).toMatchObject({ current: 2 });
  });
});

describe("media upload auth (FINAL QA F2)", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    convs = new Map();
    nextConvId = 100;
    otps = 0;
    rateLimits = new Map();
    rateLimitDbDown = false;
    seedOpenThread();
    installFakeDb();
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  async function upload(headers: Record<string, string>, filename = "test.png", mime = "image/png", bytes = PNG_70) {
    const { payload, contentType } = multipartFile(filename, mime, bytes);
    return app.inject({ method: "POST", url: "/media", headers: { ...headers, "content-type": contentType }, payload });
  }

  it("valid x-chat-token -> 201 with a media URL", async () => {
    const res = await upload({ "x-chat-token": TOKEN_W });
    expect(res.statusCode).toBe(201);
    expect(res.json().url).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
    expect(res.json().type).toBe("image");
  });

  it("bare x-conversation-id with NO token -> 401 (F2: no credential, no upload)", async () => {
    const res = await upload({ "x-conversation-id": "74" });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthorized");
  });

  it("no token and no conversation id -> 401", async () => {
    const res = await upload({});
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthorized");
  });

  it("wrong token -> 401", async () => {
    const res = await upload({ "x-chat-token": TOKEN_X });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthorized");
  });

  it("token + mismatched conversation id -> 400", async () => {
    const res = await upload({ "x-chat-token": TOKEN_W, "x-conversation-id": "999" });
    expect(res.statusCode).toBe(400);
  });

  it("valid token + disallowed file type -> 400", async () => {
    const res = await upload({ "x-chat-token": TOKEN_W }, "note.txt", "text/plain", Buffer.from("hello", "utf8"));
    expect(res.statusCode).toBe(400);
  });

  it("valid token + matching conversation id -> 201 (widget path keeps working)", async () => {
    const res = await upload({ "x-chat-token": TOKEN_W, "x-conversation-id": "74" });
    expect(res.statusCode).toBe(201);
  });
});
