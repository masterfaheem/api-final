/* QA merged fix round (12 Nov 2026) — API items.
   Covers: M-P0-2 webhook signature fail-closed, M-P1-3 open tokens,
   M-P1-2 bot.instructions only over the plain deferral, M-P1-1 trade-in
   purchasePrice strip, F-06 safe JSON, F-09 per-IP OTP cap, F-13 Meta
   media host allowlist, F-15 payment screenshot acknowledgement,
   F-16 media-only first message (no handoff), F-20 media upload binding.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake via
   setIO, never a real socket.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/qa-merged.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { q } from "../src/db.js";
import { config } from "../src/config.js";
import { setIO } from "../src/lib/chat.js";
import { chatRoutes } from "../src/routes/chat.js";
import { phase2Routes } from "../src/routes/phase2.js";
import { verifySignature, isMetaMediaHost } from "../src/lib/meta.js";
import { issueOpenToken, verifyOpenToken, maskVisitorId } from "../src/lib/openToken.js";
import { safeJson } from "../src/lib/safeJson.js";
import { checkOtpIpCap } from "../src/lib/accounts.js";
import { AGENT_DEFERRAL } from "../src/lib/agent.js";

const TOKEN = "a".repeat(32);
const FAKE_IO = { to: () => ({ emit: () => {} }), sockets: { adapter: { rooms: new Map() } } } as never;

async function makeChatApp() {
  const app = Fastify();
  app.setErrorHandler((err: any, _req: any, reply: any) => reply.status(err.status ?? 500).send({ error: err.message, code: err.code ?? "server_error" }));
  setIO(FAKE_IO);
  await app.register(chatRoutes);
  return app;
}

/* ---------- M-P0-2: webhook signature fails closed ---------- */
describe("verifySignature (M-P0-2)", () => {
  const OLD = config.META_APP_SECRET;
  afterEach(() => { config.META_APP_SECRET = OLD; });

  it("rejects unsigned posts when no secret is configured, in any env", () => {
    config.META_APP_SECRET = undefined;
    expect(verifySignature(Buffer.from("{}"), "sha256=deadbeef")).toBe(false);
    expect(verifySignature(Buffer.from("{}"), undefined)).toBe(false);
  });

  it("verifies HMAC-SHA256 with a constant-time compare when the secret is set", () => {
    config.META_APP_SECRET = "meta-secret";
    const raw = Buffer.from('{"object":"whatsapp_business_account"}');
    const good = "sha256=" + crypto.createHmac("sha256", "meta-secret").update(raw).digest("hex");
    expect(verifySignature(raw, good)).toBe(true);
    expect(verifySignature(raw, "sha256=" + "0".repeat(64))).toBe(false);
    expect(verifySignature(Buffer.from("tampered"), good)).toBe(false);
  });
});

/* ---------- M-P1-3: open tokens ---------- */
describe("open tokens (M-P1-3)", () => {
  it("issue + verify round-trips for the right conversation + visitor only", () => {
    const t = issueOpenToken(42, "wtest123");
    expect(verifyOpenToken(t, 42, "wtest123")).toBe(true);
    expect(verifyOpenToken(t, 73, "wtest123")).toBe(false);
    expect(verifyOpenToken(t, 42, "wother99")).toBe(false);
    expect(verifyOpenToken(t + "x", 42, "wtest123")).toBe(false);
    expect(verifyOpenToken("garbage", 42, "wtest123")).toBe(false);
  });

  it("expires after 10 minutes", () => {
    const t = issueOpenToken(42, "wtest123", Date.now());
    expect(verifyOpenToken(t, 42, "wtest123", Date.now() + 9 * 60 * 1000)).toBe(true);
    expect(verifyOpenToken(t, 42, "wtest123", Date.now() + 11 * 60 * 1000)).toBe(false);
  });

  it("maskVisitorId never shows more than 6 chars", () => {
    expect(maskVisitorId("wtest123456")).toBe("wtest1…");
    expect(maskVisitorId(null)).toBe("—");
  });
});

/* ---------- F-06 safe JSON + F-13 media hosts + F-09 OTP cap ---------- */
describe("safeJson / media hosts / OTP cap (F-06, F-13, F-09)", () => {
  it("safeJson falls back on corrupt JSON and passes values through", () => {
    expect(safeJson('{"a":1}', {}, 9)).toEqual({ a: 1 });
    expect(safeJson("not json{", [], 9)).toEqual([]);
    expect(safeJson(null, {}, 9)).toEqual({});
    expect(safeJson([1, 2], [], 9)).toEqual([1, 2]);
  });

  it("isMetaMediaHost allows Meta CDNs and rejects everything else", () => {
    expect(isMetaMediaHost("graph.facebook.com")).toBe(true);
    expect(isMetaMediaHost("scontent-lhr8-1.xx.fbcdn.net")).toBe(true);
    expect(isMetaMediaHost("scontent.cdninstagram.com")).toBe(true);
    expect(isMetaMediaHost("lookaside.facebook.com")).toBe(true);
    expect(isMetaMediaHost("evil.example.com")).toBe(false);
    expect(isMetaMediaHost("169.254.169.254")).toBe(false);
    expect(isMetaMediaHost("localhost")).toBe(false);
  });

  it("checkOtpIpCap allows 20/hour/IP and refuses the 21st", () => {
    const ip = "203.0.113.99";
    for (let i = 0; i < 20; i++) checkOtpIpCap(ip);
    expect(() => checkOtpIpCap(ip)).toThrowError(/Too many codes/);
    expect(() => checkOtpIpCap("203.0.113.100")).not.toThrow(); // another IP unaffected
    expect(() => checkOtpIpCap(undefined)).not.toThrow(); // no IP, no cap
  });
});

/* ---------- M-P1-1: trade-in purchasePrice strip ---------- */
describe("trade-in responses never leak purchasePrice to customers (M-P1-1)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GET /account/trade-ins strips purchasePrice from the shape and the breakdown", async () => {
    const app = Fastify();
    app.setErrorHandler((err: any, _req: any, reply: any) => reply.status(err.status ?? 500).send({ error: err.message, code: err.code ?? "server_error" }));
    await app.register(phase2Routes);
    const token = jwt.sign({ sub: "7", phone: "03001234567" }, config.JWT_SECRET, { audience: "customer", expiresIn: "14d" });
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM tx_accounts")) return [{ id: 7, phone: "03001234567", name: "Test", company_id: 1, status: "active", customer_id: null, referral_code: "TEST123", referred_by: null }] as never;
      if (sql.includes("FROM tx_tradeins")) return [{
        id: 5, name: "Test", phone: "03001234567", company: "Dell", model: "Latitude 7300", processor: "i5",
        generation: 8, ram: "8GB", ssd: "256GB", gpu: null, condition_score: 9, battery_percent: 85,
        is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]", matched_product_id: 3,
        purchase_price: 50000, eligible: 1, eligibility_notes: null,
        estimate_percent: 20, estimate_amount: 40000, status: "estimated", created_at: new Date(),
        final_condition: null, final_battery_percent: null, final_battery_report: null,
        final_testing_report: null, final_percent: null, final_price: null, final_at: null,
      }] as never;
      return [] as never;
    });
    const res = await app.inject({ method: "GET", url: "/account/trade-ins", headers: { "x-account-token": token } });
    expect(res.statusCode).toBe(200);
    const row = res.json()[0];
    expect("purchasePrice" in row).toBe(false);
    expect(JSON.stringify(row)).not.toContain("50000");
    /* PDF re-audit: the old-flow estimate is range-only for customers
       now — no amount, no percent, no breakdown (the 40,000 amount
       becomes the ±8% range 36,000–43,000). */
    expect(row.estimate).toEqual({ low: 36000, high: 43000 });
    expect(row.estimate.amount).toBeUndefined();
    expect(row.estimate.percent).toBeUndefined();
    expect(row.estimate.breakdown).toBeUndefined();
    await app.close();
  });
});

/* ---------- chat behaviour: bot.instructions, media-only, payment screenshot, media binding ---------- */
describe("chat behaviour (M-P1-2, F-15, F-16, F-20)", () => {
  let convs: Map<number, any>;
  let msgs: any[];
  let nextMsgId: number;
  let botInstructions: string;

  function freshConv() {
    return {
      id: 74, company_id: 1, channel: "website", status: "open", handled_by: "ai",
      visitor_id: "wtest123", customer_token: TOKEN, phone: null, topic: "general",
      context_kind: null, context_id: null, context_title: null, context_price: null,
      staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
      last_message: null, last_message_at: new Date(),
    };
  }

  function installFakeDb() {
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
        const c = convs.get(Number(params[0]));
        return (c ? [c] : []) as never;
      }
      if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND customer_token = ?")) {
        const c = [...convs.values()].find((x) => x.customer_token === params[1]);
        return (c ? [{ id: c.id }] : []) as never;
      }
      if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND id = ?")) {
        const c = convs.get(Number(params[1]));
        return (c ? [{ id: c.id }] : []) as never;
      }
      if (sql.startsWith("INSERT INTO tx_messages")) {
        const [conversation_id, sender, staff_user_id, body, media_type, media_url, label] = params as any[];
        const row = { id: ++nextMsgId, conversation_id, sender, staff_user_id, body: body ?? null, media_type: media_type ?? null, media_url: media_url ?? null, label: label ?? null, staff_name: null, created_at: new Date(), delivery: null, delivered_at: null, read_at: null, starred: 0 };
        msgs.push(row);
        return { insertId: row.id } as never;
      }
      if (sql.startsWith("SELECT m.*, u.name AS staff_name")) {
        if (sql.includes("WHERE m.conversation_id = ?")) return msgs.filter((m) => m.conversation_id === Number(params[0]) && m.id > Number(params[1])) as never;
        const row = msgs.find((m) => m.id === Number(params[0]));
        return (row ? [row] : []) as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET last_message")) {
        const c = convs.get(Number(params[2]));
        if (c) { c.last_message = params[0]; c.last_message_at = new Date(); }
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET status = 'waiting_staff'")) {
        const c = convs.get(Number(params[0]));
        if (c) c.status = "waiting_staff";
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET topic")) return [] as never;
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
      if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) {
        const mx = Math.max(0, ...msgs.filter((m) => m.conversation_id === Number(params[0]) && m.sender === "customer").map((m) => m.id));
        return [{ mx }] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET staff_seen_id")) return [] as never;
      if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND sender = 'customer'")) return [] as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) {
        return [{ value: JSON.stringify({ enabled: true, delayMs: 0, instructions: botInstructions }) }] as never;
      }
      if (sql.startsWith("SELECT created_at FROM tx_messages")) return [] as never;
      if (sql.startsWith("SELECT sender, body FROM tx_messages")) return [] as never;
      if (sql.startsWith("SELECT o.id, so.order_number FROM tx_online_orders")) return [] as never; // F-15: no matching order
      return [] as never;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    convs = new Map([[74, freshConv()]]);
    msgs = [];
    nextMsgId = 0;
    botInstructions = "";
    installFakeDb();
  });

  it("M-P1-2: bot.instructions replaces ONLY the plain deferral, never a substantive answer", async () => {
    botInstructions = "CUSTOM WORDS — team will reply soon.";
    const app = await makeChatApp();
    // vague message -> agent deferral (AGENT_DEFERRAL) -> instructions substitute
    const vague = await app.inject({ method: "POST", url: "/chat/conversations/74/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "xyzzy qwerty plugh" } });
    expect(vague.statusCode).toBe(201);
    const aiReply = vague.json().replies[0];
    /* 24 Nov 2026: long dashes in assistant text become commas (plainPunctuation) */
    expect(aiReply.body).toBe("CUSTOM WORDS, team will reply soon.");
    expect(convs.get(74)!.status).toBe("waiting_staff"); // the unclear handoff still happens
    // substantive answer -> greeting, instructions must NOT overwrite it
    convs.get(74)!.status = "open";
    const greet = await app.inject({ method: "POST", url: "/chat/conversations/74/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "salam" } });
    expect(greet.statusCode).toBe(201);
    expect(greet.json().replies[0].body).toContain("Wa alaikum assalam");
    expect(greet.json().replies[0].body).not.toContain("CUSTOM WORDS");
    expect(convs.get(74)!.status).toBe("open"); // no handoff for a greeting
    await app.close();
  });

  it("the plain deferral constant is the agent's unmatched answer", async () => {
    expect(AGENT_DEFERRAL).toContain("team se confirm");
  });

  it("F-16: a media-only first message is acknowledged and asked about — no handoff", async () => {
    const app = await makeChatApp();
    const res = await app.inject({ method: "POST", url: "/chat/conversations/74/messages", headers: { "x-chat-token": TOKEN }, payload: { mediaUrl: `/media/${"a".repeat(24)}.jpg`, mediaType: "image" } });
    expect(res.statusCode).toBe(201);
    const replies = res.json().replies;
    expect(replies).toHaveLength(1);
    expect(replies[0].body).toMatch(/Photo mil gaya/);
    expect(replies[0].body).toMatch(/kya poochna hai/);
    expect(convs.get(74)!.status).toBe("open"); // no "Passed to staff" for a photo alone
    expect(msgs.some((m) => m.sender === "system" && String(m.body ?? "").startsWith("Passed to staff"))).toBe(false);
    await app.close();
  });

  it("F-15 (brief round 2): a payment screenshot with no matching order gets an honest awaiting-match note — NO staff handoff, no 'Passed to staff'", async () => {
    const app = await makeChatApp();
    convs.get(74)!.phone = "03001234567"; // phone on the thread, but no order for it
    const res = await app.inject({ method: "POST", url: "/chat/conversations/74/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "payment screenshot", label: "payment_confirmation" } });
    expect(res.statusCode).toBe(201);
    expect(convs.get(74)!.status).toBe("open"); // no handoff: nothing matched, so nothing to hand off
    const note = msgs.find((m) => m.sender === "system" && String(m.body ?? "").includes("awaiting order match"));
    expect(note).toBeTruthy();
    expect(String(note.body)).toMatch(/order number/);
    expect(msgs.some((m) => m.sender === "system" && String(m.body ?? "").startsWith("Passed to staff:"))).toBe(false);
    await app.close();
  });

  it("F-15 (brief round 2): a payment screenshot with no phone on the thread gets an awaiting-match note asking for the order number — no handoff", async () => {
    const app = await makeChatApp();
    const res = await app.inject({ method: "POST", url: "/chat/conversations/74/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "payment screenshot", label: "payment_confirmation" } });
    expect(res.statusCode).toBe(201);
    expect(convs.get(74)!.status).toBe("open");
    const note = msgs.find((m) => m.sender === "system" && String(m.body ?? "").includes("share your order number"));
    expect(note).toBeTruthy();
    expect(String(note.body)).toContain("awaiting order match");
    expect(msgs.some((m) => m.sender === "system" && String(m.body ?? "").startsWith("Passed to staff:"))).toBe(false);
    await app.close();
  });

  it("F-20: /media without a chat token or conversation id is rejected", async () => {
    const app = await makeChatApp();
    const res = await app.inject({ method: "POST", url: "/media" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("F-20: /media with a valid chat token passes the binding check (fails later on the missing file, not on auth)", async () => {
    const app = await makeChatApp();
    const res = await app.inject({ method: "POST", url: "/media", headers: { "x-chat-token": TOKEN } });
    expect(res.statusCode).not.toBe(401);
    await app.close();
  });

  it("F-20: /media with a bogus chat token is rejected", async () => {
    const app = await makeChatApp();
    const res = await app.inject({ method: "POST", url: "/media", headers: { "x-chat-token": "f".repeat(32) } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
