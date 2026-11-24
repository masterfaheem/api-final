/* Chat v8 token recovery + waiting_staff send (12 Nov 2026). Live QA of
   v7 found the chat BROKEN at conversation level:
   (1) a pre-v7 visitor's older conversations 404d — the widget passed an
       empty token (only the latest conversation's token was saved
       locally) and there was no way to recover one, so threads opened
       empty with "Chat not found" and sends failed as "Not sent";
   (2) onOpen skipped load() whenever a conversation was already in
       memory, so the panel opened on an empty thread with no error;
   (3) the "New chat" starter vanished after a failed send.
   Fix: GET /chat/conversations now returns each row's customer_token
   (same trust boundary as the list itself — scoped to the visitorId),
   and the widget recovers tokens from the list instead of ever sending
   an empty one. SUPERSEDED 12 Nov 2026 (M-P1-3, QA-3 F-05 = QA-5 S5):
   the list token WAS the credential — anyone who knew the visitorId
   got every thread's token. The list now returns a per-row `openToken`
   (HMAC-signed, 10-min expiry, scoped to conversation + visitorId)
   and POST /:id/open exchanges it for the real token; see the M-P1-3
   describes below. The widget-side fixes (loadedId gate, unconditional
   onOpen load, persistent New chat button, hero picks as chat openers,
   header chat search) are covered by the puppeteer harness after deploy.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake via
   setIO, never a real socket.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-v8.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { ZodError } from "zod";
import { q } from "../src/db.js";
import { setIO } from "../src/lib/chat.js";
import { chatRoutes } from "../src/routes/chat.js";
import { HttpError } from "../src/lib/errors.js";

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);
const TOKEN_W = "c".repeat(32);
const INSTANT = new Date("2026-11-12T14:23:00.000Z"); // 19:23 PKT — v7 live-QA time

const CONV_A = {
  id: 42, company_id: 1, channel: "website", status: "open", handled_by: "ai",
  visitor_id: "wtest123", customer_token: TOKEN_A, phone: null, topic: "general",
  context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", context_price: 47999,
  staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
};
const CONV_B = { ...CONV_A, id: 73, channel: "app", visitor_id: "wtest123", customer_token: TOKEN_B, context_title: "HP EliteBook 840 G7" };
const CONV_W = { ...CONV_A, id: 74, status: "waiting_staff", handled_by: "ai", visitor_id: "wtest123", customer_token: TOKEN_W, context_title: null };

function convById(id: number) {
  if (id === 42) return CONV_A;
  if (id === 73) return CONV_B;
  if (id === 74) return CONV_W;
  return null;
}

/* Same error mapping as the live server (src/server.ts): HttpError carries
   `status`, not Fastify's `statusCode`, so a bare test app would turn
   every 404 into a 500 without this. */
async function makeApp() {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "invalid" });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    return reply.status(500).send({ error: "Something went wrong" });
  });
  await app.register(chatRoutes);
  return app;
}

/* M-P1-3 (QA fix round, 12 Nov 2026): the list NO LONGER returns the
   row's customer_token. Each row carries an `openToken` (opaque,
   HMAC-signed, 10-min expiry, scoped to conversation + visitorId)
   and POST /:id/open exchanges it for the real token. These tests
   assert the new contract: no `token`/`customer_token` anywhere in
   the list response, openTokens that verify + exchange, and 404s for
   tampered/expired/foreign tokens. */
describe("GET /chat/conversations returns an openToken per conversation (M-P1-3)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("primary query never selects customer_token and returns openToken per row", async () => {
    const rows = [
      { id: 42, channel: "website", context_title: "Dell Latitude 7300", last_message: "Salam", last_message_at: INSTANT, status: "open", handled_by: "ai", staff_seen_id: 0, last_sender: "customer", unread: 0 },
      { id: 73, channel: "app", context_title: "HP EliteBook 840 G7", last_message: "Jee", last_message_at: INSTANT, status: "open", handled_by: "ai", staff_seen_id: 0, last_sender: "ai", unread: 1 },
    ];
    vi.mocked(q).mockResolvedValue(rows);
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    const convs = res.json().conversations;
    expect(convs).toHaveLength(2);
    expect("token" in convs[0]).toBe(false);
    expect("customer_token" in convs[0]).toBe(false);
    expect(JSON.stringify(res.json())).not.toContain(TOKEN_A);
    expect(JSON.stringify(res.json())).not.toContain(TOKEN_B);
    expect(typeof convs[0].openToken).toBe("string");
    expect(convs[0].openToken).not.toBe(convs[1].openToken); // scoped per conversation
    const [sql, params] = vi.mocked(q).mock.calls[0];
    expect(sql as string).not.toContain("customer_token");
    expect((params as unknown[])[1]).toBe("wtest123"); // scoped to this visitor, never another's
    await app.close();
  });

  it("the migration-free fallback also returns openToken, never the token", async () => {
    const bad = new Error("Unknown column 'c.staff_seen_id' in 'field list'") as Error & { code?: string };
    bad.code = "ER_BAD_FIELD_ERROR";
    const row = {
      id: 42, channel: "website", context_title: null, last_message: "Jee", last_message_at: INSTANT,
      status: "open", handled_by: "ai", last_sender: "ai", unread: 1,
    };
    vi.mocked(q).mockRejectedValueOnce(bad).mockResolvedValueOnce([row]);
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    expect("token" in res.json().conversations[0]).toBe(false);
    expect(typeof res.json().conversations[0].openToken).toBe("string");
    const calls = vi.mocked(q).mock.calls.map((c) => c[0] as string);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain("customer_token");
    expect(calls[1]).not.toContain("customer_token");
    await app.close();
  });
});

describe("POST /chat/conversations/:id/open exchanges an openToken for the thread token (M-P1-3)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a list-issued openToken opens its own conversation and no other", async () => {
    vi.mocked(q)
      .mockResolvedValueOnce([
        { id: 42, channel: "website", context_title: "Dell Latitude 7300", last_message: "Salam", last_message_at: INSTANT, status: "open", handled_by: "ai", staff_seen_id: 0, last_sender: "customer", unread: 0 },
      ])
      .mockResolvedValueOnce([{ customer_token: TOKEN_A }]);
    const app = await makeApp();
    const list = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    const openToken = list.json().conversations[0].openToken;
    const ok = await app.inject({ method: "POST", url: "/chat/conversations/42/open", payload: { visitorId: "wtest123", openToken } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().token).toBe(TOKEN_A);
    // same token, wrong conversation id -> 404
    const wrongConv = await app.inject({ method: "POST", url: "/chat/conversations/73/open", payload: { visitorId: "wtest123", openToken } });
    expect(wrongConv.statusCode).toBe(404);
    // same token, wrong visitor -> 404
    const wrongVisitor = await app.inject({ method: "POST", url: "/chat/conversations/42/open", payload: { visitorId: "wother99", openToken } });
    expect(wrongVisitor.statusCode).toBe(404);
    // tampered token -> 404
    const tampered = await app.inject({ method: "POST", url: "/chat/conversations/42/open", payload: { visitorId: "wtest123", openToken: openToken.slice(0, -2) + "xx" } });
    expect(tampered.statusCode).toBe(404);
    await app.close();
  });

  it("an openToken for a conversation owned by another visitor 404s", async () => {
    vi.mocked(q).mockResolvedValueOnce([]); // no row for this visitor+id
    const app = await makeApp();
    const { issueOpenToken } = await import("../src/lib/openToken.js");
    const openToken = issueOpenToken(42, "wtest123");
    const res = await app.inject({ method: "POST", url: "/chat/conversations/42/open", payload: { visitorId: "wtest123", openToken } });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("the list token authorizes the conversation — and no other (v8)", () => {
  beforeEach(() => vi.clearAllMocks());

  function installConvMock() {
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
        const conv = convById(Number(params[0]));
        return (conv ? [conv] : []) as never;
      }
      return [] as never;
    });
  }

  it("GET with the list token opens the thread; a wrong token 404s", async () => {
    installConvMock();
    const app = await makeApp();
    const ok = await app.inject({ method: "GET", url: "/chat/conversations/42", headers: { "x-chat-token": TOKEN_A } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().id).toBe(42);
    const wrong = await app.inject({ method: "GET", url: "/chat/conversations/42", headers: { "x-chat-token": TOKEN_B } });
    expect(wrong.statusCode).toBe(404);
    await app.close();
  });

  it("a token from another conversation of the same visitor does NOT open this one", async () => {
    installConvMock();
    const app = await makeApp();
    // TOKEN_A belongs to conversation 42, not 73 — same visitor, wrong thread.
    const res = await app.inject({ method: "GET", url: "/chat/conversations/73", headers: { "x-chat-token": TOKEN_A } });
    expect(res.statusCode).toBe(404);
    const other = await app.inject({ method: "GET", url: "/chat/conversations/42", headers: { "x-chat-token": TOKEN_B } });
    expect(other.statusCode).toBe(404);
    await app.close();
  });
});

/* ---- POST in a waiting_staff conversation: token works, staff re-pinged ---- */
describe("POST with the list token in a waiting_staff conversation (v8)", () => {
  const captured: { room: string; event: string; payload: unknown }[] = [];
  const fakeIO = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => { captured.push({ room, event, payload }); },
    }),
  };

  beforeEach(() => { vi.clearAllMocks(); captured.length = 0; setIO(fakeIO as never); });
  afterEach(() => setIO(null));

  it("sends (201) and re-emits needs_staff — the send that v7 lost", async () => {
    let nextId = 500;
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [CONV_W] as never;
      if (sql.startsWith("INSERT INTO tx_messages")) return { insertId: ++nextId } as never;
      if (sql.startsWith("SELECT m.*, u.name AS staff_name")) {
        return [{ id: nextId, sender: "customer", body: "Hello? koi hai?", media_type: null, media_url: null, staff_name: null, created_at: INSTANT, delivery: "sent", delivered_at: null, read_at: null, starred: 0 }] as never;
      }
      return [] as never;
    });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "Hello? koi hai?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().message.body).toBe("Hello? koi hai?");
    expect(res.json().replies).toEqual([]); // AI stays silent by design in waiting_staff
    const ping = captured.find((c) => c.event === "needs_staff");
    expect(ping).toBeTruthy();
    expect(ping!.room).toBe("staff");
    expect((ping!.payload as { conversationId?: number; reason?: string }).conversationId).toBe(74);
    expect((ping!.payload as { reason?: string }).reason).toBe("customer_reply");
    await app.close();
  });
});

/* ---- dedupe still holds (v7 behaviour, unchanged by v8) ---- */
describe("dedupe still holds — create twice returns the same conversation (v8)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("POST /chat/conversations twice reuses the open thread and its token", async () => {
    const seen: string[] = [];
    vi.mocked(q).mockImplementation(async (sql: string) => {
      seen.push(sql);
      if (sql.includes("visitor_id = ? AND status <> 'closed'")) return [CONV_A] as never;
      return [] as never;
    });
    const app = await makeApp();
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: "POST", url: "/chat/conversations",
        payload: { channel: "website", visitorId: "wtest123" },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().conversationId).toBe(42);
      expect(res.json().token).toBe(TOKEN_A);
    }
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(false);
    await app.close();
  });
});
