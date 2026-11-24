/* Chat staff-handoff expiry (fix/fullflow-partials, 12 Nov 2026).
   Live full-flow re-test found the chat PARTIAL: a customer message in
   a waiting_staff thread got no AI reply at all — the AI was silent BY
   DESIGN (the v7 gate) and the only response was a needs_staff socket
   ping nobody was watching. The 9:58 pm test message sat Delivered
   with no reply under a banner promising "Team jald jawab degi".
   Fix: a handoff expires after HANDOFF_TAKEBACK_MS (2 min) with no
   staff reply. The AI takes the chat back and answers the latest
   unanswered message; inside the window the AI stays silent and staff
   get re-pinged; the customer can pull the AI back early with
   POST /chat/conversations/:id/ask-ai. Expiry is lazy (no background
   worker): it is checked when a customer message arrives and when the
   conversation is (re)loaded.
   The DB is faked with a tiny in-memory store (conversations + messages
   + settings) so the expiry can be tested with real handoff ages; io is
   a capturing fake via setIO, never a real socket.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-handoff-expiry.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { ZodError } from "zod";
import { q } from "../src/db.js";
import { setIO, HANDOFF_TAKEBACK_MS, HANDOFF_SWEEP_MS, sweepExpiredHandoffs } from "../src/lib/chat.js";
import { AGENT_DEFERRAL, mediaAckBody, LEGACY_MEDIA_ACKS } from "../src/lib/agent.js";
import { chatRoutes } from "../src/routes/chat.js";
import { HttpError } from "../src/lib/errors.js";

const TOKEN_W = "c".repeat(32);
const NOW = Date.now();

/* ---- in-memory fake DB ---- */
let convs: Map<number, any>;
let msgs: any[];
let nextMsgId: number;
let botEnabled: boolean;
let botInstructions: string;

function freshConv() {
  return {
    id: 74, company_id: 1, channel: "website", status: "waiting_staff", handled_by: "ai",
    visitor_id: "wtest123", customer_token: TOKEN_W, phone: null, topic: "general",
    context_kind: null, context_id: null, context_title: null, context_price: null,
    staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
    last_message: null, last_message_at: new Date(NOW),
  };
}

function insertMsg(params: unknown[]): any {
  const [conversation_id, sender, staff_user_id, body, media_type, media_url, label, _external_id, kind] = params as any[];
  const row = {
    id: ++nextMsgId, conversation_id, sender, staff_user_id, body: body ?? null,
    media_type: media_type ?? null, media_url: media_url ?? null, label: label ?? null, kind: kind ?? null,
    staff_name: null, created_at: new Date(), delivery: null, delivered_at: null, read_at: null, starred: 0,
  };
  msgs.push(row);
  return row;
}

function installFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
      const c = convs.get(Number(params[0]));
      return (c ? [c] : []) as never;
    }
    if (sql.startsWith("INSERT INTO tx_messages")) {
      return { insertId: insertMsg(params).id } as never;
    }
    if (sql.startsWith("SELECT m.*, u.name AS staff_name")) {
      if (sql.includes("WHERE m.conversation_id = ?")) {
        return msgs.filter((m) => m.conversation_id === Number(params[0]) && m.id > Number(params[1])) as never;
      }
      const row = msgs.find((m) => m.id === Number(params[0]));
      return (row ? [row] : []) as never;
    }
    if (sql.startsWith("UPDATE tx_conversations SET last_message")) {
      const c = convs.get(Number(params[2]));
      if (c) { c.last_message = params[0]; c.last_message_at = new Date(); }
      return [] as never;
    }
    if (sql.startsWith("UPDATE tx_messages SET delivery = 'sent'")) {
      const row = msgs.find((m) => m.id === Number(params[0]));
      if (row && !row.delivery) row.delivery = "sent";
      return [] as never;
    }
    if (sql.startsWith("SELECT id FROM tx_messages WHERE id IN")) {
      return (params as number[]).filter((id) => msgs.find((m) => m.id === id && m.delivery === "sent")).map((id) => ({ id })) as never;
    }
    if (sql.startsWith("UPDATE tx_messages SET delivery = 'delivered'")) {
      for (const id of params as number[]) { const row = msgs.find((m) => m.id === id); if (row) { row.delivery = "delivered"; row.delivered_at = new Date(); } }
      return [] as never;
    }
    if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND sender IN")) {
      const senders = params.slice(1) as string[];
      return msgs.filter((m) => m.conversation_id === Number(params[0]) && senders.includes(m.sender) && m.delivery === "sent").map((m) => ({ id: m.id })) as never;
    }
    if (sql.startsWith("SELECT value FROM tx_settings")) {
      return [{ value: JSON.stringify({ enabled: botEnabled, delayMs: 0, instructions: botInstructions }) }] as never;
    }
    if (sql.startsWith("SELECT created_at FROM tx_messages")) {
      /* Loop guard (fix/chat-handoff-loop): getLastTakebackAt looks for
         the take-back note, not the handoff note — check it first. */
      if (sql.includes("wapas le li hai")) {
        const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "system" && typeof m.body === "string" && m.body.includes("wapas le li hai")).sort((a, b) => b.id - a.id);
        return (rows.length ? [{ created_at: rows[0].created_at }] : []) as never;
      }
      const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "system" && typeof m.body === "string" && m.body.startsWith("Passed to staff:")).sort((a, b) => b.id - a.id);
      return (rows.length ? [{ created_at: rows[0].created_at }] : []) as never;
    }
    if (sql.startsWith("SELECT sender, body")) {
      if (sql.includes("AND id > ?")) {
        /* ask-ai dead-button fix (fix/ask-ai-dead-button): the latest
           ai/staff follow-up after the last customer message. */
        const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.id > Number(params[1]) && (m.sender === "ai" || m.sender === "staff")).sort((a, b) => b.id - a.id);
        return (rows.length ? [{ sender: rows[0].sender, body: rows[0].body }] : []) as never;
      }
      /* Loop guard (fix/chat-handoff-loop): countConsecutiveUnclearHandoffs.
         P2-A14 (QA-3): the query now selects kind too — rows carry it
         when written through addMessage; directly seeded rows have
         kind null and fall back to the body text (see lib/chat.ts). */
      return msgs.filter((m) => m.conversation_id === Number(params[0]) && (m.sender === "system" || m.sender === "staff")).sort((a, b) => b.id - a.id).slice(0, 40).map((m) => ({ sender: m.sender, body: m.body, kind: m.kind ?? null })) as never;
    }
    if (sql.startsWith("SELECT * FROM tx_messages WHERE conversation_id = ? AND sender = 'customer'")) {
      const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "customer").sort((a, b) => b.id - a.id);
      return (rows.length ? [rows[0]] : []) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND id > ?")) {
      const row = msgs.find((m) => m.conversation_id === Number(params[0]) && m.id > Number(params[1]) && (m.sender === "ai" || m.sender === "staff"));
      return (row ? [{ id: row.id }] : []) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND status = 'waiting_staff'")) {
      /* Handoff-expiry sweep (fix/handoff-expiry-sweep): the candidate list. */
      return [...convs.values()].filter((c) => c.status === "waiting_staff").map((c) => ({ id: c.id })) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND sender = 'staff' AND created_at > ?")) {
      /* Handoff-expiry sweep: has staff replied since the handoff? */
      const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "staff" && m.created_at > (params[1] as Date)).sort((a, b) => a.id - b.id);
      return (rows.length ? [{ id: rows[0].id }] : []) as never;
    }
    if (sql.startsWith("UPDATE tx_conversations SET status = 'open', handled_by = 'ai'")) {
      const c = convs.get(Number(params[0]));
      if (c && c.status === "waiting_staff") { c.status = "open"; c.handled_by = "ai"; return { affectedRows: 1 } as never; }
      return { affectedRows: 0 } as never;
    }
    if (sql.startsWith("UPDATE tx_conversations SET status = 'waiting_staff'")) {
      const c = convs.get(Number(params[0]));
      if (c) c.status = "waiting_staff";
      return [] as never;
    }
    if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) {
      const rows = msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "customer");
      return [{ mx: rows.length ? Math.max(...rows.map((m) => m.id)) : null }] as never;
    }
    return [] as never; // every other UPDATE/SELECT: no-op, never throws
  });
}

/* Seed a waiting_staff thread: an old customer message, the AI's reply,
   then the handoff note `minutesAgo` minutes ago. `unanswered` adds a
   customer message after the handoff with nothing after it. */
function seedThread(opts: { handoffMinutesAgo?: number | null; unanswered?: string | null } = {}) {
  convs.set(74, freshConv());
  const old = insertMsg([74, "customer", null, "salam", null, null, null, null]);
  old.created_at = new Date(NOW - 4 * 60 * 60 * 1000);
  const ai = insertMsg([74, "ai", null, "Wa alaikum assalam!", null, null, null, null]);
  ai.created_at = new Date(NOW - 4 * 60 * 60 * 1000 + 1000);
  if (opts.handoffMinutesAgo != null) {
    const h = insertMsg([74, "system", null, "Passed to staff: AI was not sure", null, null, null, null]);
    h.created_at = new Date(NOW - opts.handoffMinutesAgo * 60 * 1000);
  }
  if (opts.unanswered) {
    const u = insertMsg([74, "customer", null, opts.unanswered, null, null, null, null]);
    u.created_at = new Date(NOW - 60 * 1000);
    u.delivery = "sent";
  }
}

/* Seed an OPEN (AI-owned) thread with a handoff history but no staff
   reply — the post-take-back state (fix/chat-handoff-loop). Used for
   the cooldown + cap tests: `unclearHandoffs` seeds that many
   "Passed to staff: AI was not sure" notes; `takebackMinutesAgo`
   seeds one handoff note plus a take-back note that old. */
function seedOpenThread(opts: { unclearHandoffs?: number; takebackMinutesAgo?: number | null } = {}) {
  const c = freshConv();
  c.status = "open";
  convs.set(74, c);
  const old = insertMsg([74, "customer", null, "salam", null, null, null, null]);
  old.created_at = new Date(NOW - 4 * 60 * 60 * 1000);
  const ai = insertMsg([74, "ai", null, "Wa alaikum assalam!", null, null, null, null]);
  ai.created_at = new Date(NOW - 4 * 60 * 60 * 1000 + 1000);
  const n = opts.unclearHandoffs ?? (opts.takebackMinutesAgo != null ? 1 : 0);
  for (let i = 0; i < n; i++) {
    const h = insertMsg([74, "system", null, "Passed to staff: AI was not sure", null, null, null, null]);
    h.created_at = new Date(NOW - (60 + i) * 60 * 1000);
  }
  if (opts.takebackMinutesAgo != null) {
    const tb = insertMsg([74, "system", null, "Team 2 minute mein jawab nahi de saki — assistant ne chat wapas le li hai.", null, null, null, null]);
    tb.created_at = new Date(NOW - opts.takebackMinutesAgo * 60 * 1000);
  }
}

/* Same error mapping as the live server (src/server.ts). */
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

describe("staff-handoff expiry (fix/fullflow-partials)", () => {
  const captured: { room: string; event: string; payload: unknown }[] = [];
  const fakeIO = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => { captured.push({ room, event, payload }); },
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    captured.length = 0;
    setIO(fakeIO as never);
    convs = new Map();
    msgs = [];
    nextMsgId = 500;
    botEnabled = true;
    botInstructions = "";
    installFakeDb();
  });
  afterEach(() => setIO(null));

  it("expiry is 2 minutes", () => {
    expect(HANDOFF_TAKEBACK_MS).toBe(2 * 60 * 1000);
  });

  it("expired handoff: a new customer message gets a real AI reply, not silence", async () => {
    seedThread({ handoffMinutesAgo: 300 }); // 5 hours ago — the live-test case
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "salam" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().message.body).toBe("salam");
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].sender).toBe("ai");
    expect(res.json().replies[0].body).toContain("Wa alaikum assalam");
    expect(convs.get(74).status).toBe("open"); // taken back; greeting needs no handoff
    expect(msgs.some((m) => m.sender === "system" && m.body.startsWith("Team 2 minute mein jawab nahi de saki"))).toBe(true);
    expect(captured.some((c) => c.event === "needs_staff" && (c.payload as { reason?: string }).reason === "customer_reply")).toBe(false);
    await app.close();
  });

  it("fresh handoff (inside 2 min): AI stays silent and staff get re-pinged", async () => {
    seedThread({ handoffMinutesAgo: 0.5 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "salam" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toEqual([]);
    expect(convs.get(74).status).toBe("waiting_staff");
    const ping = captured.find((c) => c.event === "needs_staff");
    expect(ping).toBeTruthy();
    expect((ping!.payload as { reason?: string }).reason).toBe("customer_reply");
    await app.close();
  });

  it("no handoff record (stale data): treated as expired, answered rather than left silent", async () => {
    seedThread({ handoffMinutesAgo: null });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "salam" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].sender).toBe("ai");
    await app.close();
  });

  it("take-back reply no longer loops: an 'unclear' answer after take-back is substantive and stays with the AI (fix/chat-handoff-loop)", async () => {
    seedThread({ handoffMinutesAgo: 300 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "Hello? koi hai?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].sender).toBe("ai");
    /* Substantive fallback, not the old deferral — and no re-handoff. */
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(res.json().replies[0].body).not.toContain("team se confirm");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(1); // only the seeded one
    await app.close();
  });

  it("second unclear message inside the 10-minute cooldown: still answered, still no handoff", async () => {
    seedThread({ handoffMinutesAgo: 300 });
    const app = await makeApp();
    const first = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "Hello? koi hai?" },
    });
    expect(first.statusCode).toBe(201);
    expect(convs.get(74).status).toBe("open");
    const second = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "aur sunao, koi jawab nahi de raha" },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().replies).toHaveLength(1);
    expect(second.json().replies[0].sender).toBe("ai");
    expect(second.json().replies[0].body).toContain("madad karoon");
    expect(second.json().replies[0].body).not.toContain("team se confirm");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(1);
    await app.close();
  });

  it("cap: two prior unclear handoffs with no staff reply — a third unclear is answered, not handed off", async () => {
    seedOpenThread({ unclearHandoffs: 2 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "Hello? koi hai?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(2); // no third
    await app.close();
  });

  it("cooldown: take-back note 5 minutes ago — an unclear message is answered, not handed off", async () => {
    seedOpenThread({ takebackMinutesAgo: 5 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "Hello? koi hai?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(1); // only the seeded one
    await app.close();
  });

  it("genuine escalation after a take-back still hands off (human)", async () => {
    seedThread({ handoffMinutesAgo: 300 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "manager se baat karwao" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("team se karwa raha hoon");
    expect(convs.get(74).status).toBe("waiting_staff");
    expect(msgs.some((m) => m.body === "Passed to staff: customer asked for a person")).toBe(true);
    await app.close();
  });

  it("ask-ai after expiry answers with the substantive fallback instead of looping", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "Hello? koi hai?" });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": TOKEN_W },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(res.json().replies[0].body).not.toContain("team se confirm");
    expect(convs.get(74).status).toBe("open");
    await app.close();
  });

  it("ask-ai pulls the AI back early, inside the window — and a second ask-ai 409s once the AI owns the thread", async () => {
    seedThread({ handoffMinutesAgo: 0.5, unanswered: "salam" });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": TOKEN_W },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].sender).toBe("ai");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.some((m) => m.sender === "system" && m.body.startsWith("Aap ne AI se jawab manga"))).toBe(true);
    const again = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": TOKEN_W },
      payload: {},
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("not_waiting_staff");
    await app.close();
  });

  it("ask-ai with a wrong token 404s", async () => {
    seedThread({ handoffMinutesAgo: 0.5, unanswered: "salam" });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": "d".repeat(32) },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("loading a stale waiting_staff thread answers the unanswered message in the same response", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "salam" });
    const app = await makeApp();
    const res = await app.inject({
      method: "GET", url: "/chat/conversations/74",
      headers: { "x-chat-token": TOKEN_W },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("open");
    expect(res.json().handoffAt).toBe(new Date(NOW - 300 * 60 * 1000).toISOString());
    const bodies = res.json().messages.map((m: { body: string | null }) => m.body);
    expect(bodies).toContain("salam");
    expect(bodies.some((b: string | null) => b?.includes("Wa alaikum assalam"))).toBe(true);
    await app.close();
  });

  it("loading a fresh waiting_staff thread does NOT trigger a reply", async () => {
    seedThread({ handoffMinutesAgo: 0.5, unanswered: "salam" });
    const app = await makeApp();
    const res = await app.inject({
      method: "GET", url: "/chat/conversations/74",
      headers: { "x-chat-token": TOKEN_W },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("waiting_staff");
    /* customer, ai, unanswered — the "Passed to staff" handoff note is a
       team-only note since 24 Nov 2026 and is not in the customer's thread */
    expect(res.json().messages).toHaveLength(3);
    expect(res.json().messages.some((m: { sender: string; id: number }) => m.sender === "ai" && m.id > 502)).toBe(false);
    await app.close();
  });

  it("bot switched off: no take-back — the thread stays with staff and keeps pinging them", async () => {
    botEnabled = false;
    seedThread({ handoffMinutesAgo: 300 });
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/messages",
      headers: { "x-chat-token": TOKEN_W },
      payload: { body: "salam" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies).toEqual([]);
    expect(convs.get(74).status).toBe("waiting_staff");
    const ask = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": TOKEN_W },
      payload: {},
    });
    expect(ask.statusCode).toBe(409);
    expect(ask.json().code).toBe("ai_unavailable");
    await app.close();
  });
});

describe("ask-ai after a deferral / media-ack handoff (fix/ask-ai-dead-button)", () => {
  const captured: { room: string; event: string; payload: unknown }[] = [];
  const fakeIO = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => { captured.push({ room, event, payload }); },
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    captured.length = 0;
    setIO(fakeIO as never);
    convs = new Map();
    msgs = [];
    nextMsgId = 500;
    botEnabled = true;
    botInstructions = "";
    installFakeDb();
  });
  afterEach(() => setIO(null));

  /* Seed a waiting_staff thread whose last customer message is
     `customer` (body + optional media) and whose only follow-up is
     the AI message `aiBody`, then the handoff note. `staffReply`
     adds a real staff reply after the handoff. Mirrors the user's
     live thread (13 Nov 2026 00:11 PKT): voice note → canned ack →
     "Passed to staff: AI was not sure", staff silent since. */
  function seedHandoffThread(opts: {
    customerBody?: string | null; mediaType?: string | null;
    aiBody: string | null; handoffNote?: string; staffReply?: string | null;
  }) {
    convs.set(74, freshConv());
    const cust = insertMsg([74, "customer", null, opts.customerBody ?? null, opts.mediaType ?? null, opts.mediaType ? "/media/0123456789abcdef01234567.mp3" : null, null, null]);
    cust.created_at = new Date(NOW - 7 * 60 * 60 * 1000);
    if (opts.aiBody !== null) {
      const ai = insertMsg([74, "ai", null, opts.aiBody, null, null, null, null]);
      ai.created_at = new Date(NOW - 7 * 60 * 60 * 1000 + 1000);
    }
    const h = insertMsg([74, "system", null, opts.handoffNote ?? "Passed to staff: AI was not sure", null, null, null, null]);
    h.created_at = new Date(NOW - 7 * 60 * 60 * 1000 + 2000);
    if (opts.staffReply) {
      const s = insertMsg([74, "staff", 1, opts.staffReply, null, null, null, null]);
      s.created_at = new Date(NOW - 6 * 60 * 60 * 1000);
    }
  }

  async function askAi() {
    const app = await makeApp();
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/74/ask-ai",
      headers: { "x-chat-token": TOKEN_W },
      payload: {},
    });
    return { app, res };
  }

  it("(a) ask-ai after a plain deferral handoff answers substantively — no ai_unavailable", async () => {
    seedHandoffThread({ customerBody: "ok", aiBody: AGENT_DEFERRAL });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(res.json().replies[0].body).not.toContain("team se confirm");
    expect(convs.get(74).status).toBe("open");
    await app.close();
  });

  it("(b) ask-ai after a legacy media-ack handoff answers the voice note — the user's live case", async () => {
    seedHandoffThread({ customerBody: null, mediaType: "voice", aiBody: LEGACY_MEDIA_ACKS[0] });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("mil gaya, shukriya");
    expect(res.json().replies[0].body).toContain("Bataiye");
    expect(res.json().replies[0].body).not.toContain("Hamari team sun kar");
    expect(convs.get(74).status).toBe("open");
    expect(msgs.filter((m) => m.sender === "system" && typeof m.body === "string" && m.body.startsWith("Passed to staff:"))).toHaveLength(1); // no re-handoff
    await app.close();
  });

  it("(b2) ask-ai after the current media-ack handoff also answers", async () => {
    seedHandoffThread({ customerBody: null, mediaType: "photo", aiBody: mediaAckBody("photo") });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("Bataiye");
    expect(convs.get(74).status).toBe("open");
    await app.close();
  });

  it("(c) ask-ai after a substantive AI reply (price escalation) STILL refuses", async () => {
    seedHandoffThread({
      customerBody: "discount chahiye, best price batao",
      aiBody: "Price ki baat hamari sales team karti hai. Main ne unhein bata diya hai, woh abhi aap ko best offer batayenge.",
      handoffNote: "Passed to staff: price question",
    });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("ai_unavailable");
    expect(convs.get(74).status).toBe("waiting_staff");
    await app.close();
  });

  it("(d) ask-ai after a real staff reply STILL refuses", async () => {
    seedHandoffThread({ customerBody: "ok", aiBody: AGENT_DEFERRAL, staffReply: "Ji, bataiye kya chahiye?" });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("ai_unavailable");
    expect(convs.get(74).status).toBe("waiting_staff");
    await app.close();
  });

  it("(e) ask-ai after a deferral delivered as bot.instructions answers", async () => {
    botInstructions = "Hum jald jawab denge, shukriya!";
    seedHandoffThread({ customerBody: "ok", aiBody: "Hum jald jawab denge, shukriya!" });
    const { app, res } = await askAi();
    expect(res.statusCode).toBe(200);
    expect(res.json().tookBack).toBe(true);
    expect(res.json().replies).toHaveLength(1);
    expect(res.json().replies[0].body).toContain("madad karoon");
    expect(convs.get(74).status).toBe("open");
    await app.close();
  });
});

describe("handoff-expiry sweep (fix/handoff-expiry-sweep)", () => {
  const captured: { room: string; event: string; payload: unknown }[] = [];
  const fakeIO = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => { captured.push({ room, event, payload }); },
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    captured.length = 0;
    setIO(fakeIO as never);
    convs = new Map();
    msgs = [];
    nextMsgId = 500;
    botEnabled = true;
    botInstructions = "";
    installFakeDb();
  });
  afterEach(() => setIO(null));

  /* waiting_staff thread where staff replied AFTER the handoff (30 min
     ago) and the customer then sent one more unanswered message. The
     staff reply sits BEFORE the last customer message in id order, so
     takeBackFromStaff's own follow-up check would NOT block — only the
     sweep's staff-since-handoff check can skip this thread. */
  function seedStaffRepliedThread() {
    convs.set(74, freshConv());
    const old = insertMsg([74, "customer", null, "salam", null, null, null, null]);
    old.created_at = new Date(NOW - 4 * 60 * 60 * 1000);
    const ai = insertMsg([74, "ai", null, "Wa alaikum assalam!", null, null, null, null]);
    ai.created_at = new Date(NOW - 4 * 60 * 60 * 1000 + 1000);
    const h = insertMsg([74, "system", null, "Passed to staff: AI was not sure", null, null, null, null]);
    h.created_at = new Date(NOW - 300 * 60 * 1000);
    const s = insertMsg([74, "staff", 1, "Ji, bataiye kya chahiye?", null, null, null, null]);
    s.created_at = new Date(NOW - 30 * 60 * 1000);
    const u = insertMsg([74, "customer", null, "aur batao", null, null, null, null]);
    u.created_at = new Date(NOW - 60 * 1000);
    u.delivery = "sent";
  }

  it("sweep runs every 30 seconds", () => {
    expect(HANDOFF_SWEEP_MS).toBe(30 * 1000);
  });

  it("(a) sweep takes back an expired handoff with no new message and no thread load — the re-test defect", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "salam" });
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 1, tookBack: 1 });
    expect(convs.get(74).status).toBe("open");
    expect(msgs.some((m) => m.sender === "system" && m.body.startsWith("Team 2 minute mein jawab nahi de saki"))).toBe(true);
    expect(msgs.some((m) => m.sender === "ai" && m.body.includes("Wa alaikum assalam"))).toBe(true);
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(1); // no re-handoff
  });

  it("(b) sweep leaves a fresh handoff (inside 2 min) alone", async () => {
    seedThread({ handoffMinutesAgo: 0.5, unanswered: "salam" });
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 0, tookBack: 0 });
    expect(convs.get(74).status).toBe("waiting_staff");
    expect(msgs.some((m) => m.sender === "ai" && m.id > 504)).toBe(false);
  });

  it("(c) sweep does NOT take back a handoff where staff replied after the handoff", async () => {
    seedStaffRepliedThread();
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 1, tookBack: 0 });
    expect(convs.get(74).status).toBe("waiting_staff");
    expect(msgs.some((m) => m.sender === "system" && m.body.startsWith("Team 2 minute mein jawab nahi de saki"))).toBe(false);
  });

  it("(d) sweep take-back is guarded: an unclear message is answered substantively, never re-handed off", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "Hello? koi hai?" });
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 1, tookBack: 1 });
    expect(convs.get(74).status).toBe("open");
    const ai = msgs.filter((m) => m.sender === "ai").pop();
    expect(ai.body).toContain("madad karoon");
    expect(ai.body).not.toContain("team se confirm");
    expect(msgs.filter((m) => m.body === "Passed to staff: AI was not sure")).toHaveLength(1); // cap/cooldown guard held
  });

  it("sweep is idempotent: a second sweep takes back nothing", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "salam" });
    expect(await sweepExpiredHandoffs(NOW)).toEqual({ checked: 1, tookBack: 1 });
    expect(await sweepExpiredHandoffs(NOW)).toEqual({ checked: 0, tookBack: 0 });
    expect(msgs.filter((m) => m.sender === "system" && m.body.startsWith("Team 2 minute mein jawab nahi de saki"))).toHaveLength(1);
    expect(msgs.filter((m) => m.sender === "ai")).toHaveLength(2); // seeded greeting + one take-back reply
  });

  it("sweep skips open threads entirely", async () => {
    seedOpenThread({ unclearHandoffs: 1 });
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 0, tookBack: 0 });
    expect(convs.get(74).status).toBe("open");
  });

  it("sweep takes nothing back when the bot is switched off", async () => {
    botEnabled = false;
    seedThread({ handoffMinutesAgo: 300, unanswered: "salam" });
    const r = await sweepExpiredHandoffs(NOW);
    expect(r).toEqual({ checked: 1, tookBack: 0 });
    expect(convs.get(74).status).toBe("waiting_staff");
  });

  it("overlapping ticks do not double-sweep: the second concurrent sweep returns at once", async () => {
    seedThread({ handoffMinutesAgo: 300, unanswered: "salam" });
    const [first, second] = await Promise.all([sweepExpiredHandoffs(NOW), sweepExpiredHandoffs(NOW)]);
    expect(first).toEqual({ checked: 1, tookBack: 1 });
    expect(second).toEqual({ checked: 0, tookBack: 0 });
    expect(msgs.filter((m) => m.sender === "system" && m.body.startsWith("Team 2 minute mein jawab nahi de saki"))).toHaveLength(1);
  });
});
