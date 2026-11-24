/* Pay-first checkout (round 16, Faheem video 2): POST /orders accepts
   optional paymentProof / paymentReference / transactionId; an order
   created WITH proof is born payment_status "submitted" (the existing
   "screenshot received, under review" state — NO new status), without
   proof it stays "awaiting"; linkOrderToChat flips its auto-message
   from asking for a screenshot to confirming receipt, with the proof
   media attached under label payment_confirmation.
Run: JWT_SECRET=<16+ chars> APP_ENV=test npx vitest run test/payfirst-r16.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { orderRoutes, hasPaymentProof } = await import("../src/routes/orders.js");
const { linkOrderToChat } = await import("../src/lib/chat.js");
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

describe("hasPaymentProof — proof is the attached screenshot, not a bare reference", () => {
  it("is true only with a media URL", () => {
    expect(hasPaymentProof({ paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" } })).toBe(true);
    expect(hasPaymentProof({})).toBe(false);
    expect(hasPaymentProof({ paymentProof: undefined })).toBe(false);
    expect(hasPaymentProof({ paymentProof: { mediaUrl: "   " } })).toBe(false);
  });
});

/* ---------- linkOrderToChat ---------- */
describe("linkOrderToChat — pay-first message flip", () => {
  const convRow = { id: 5, company_id: 1, channel: "website", status: "open", handled_by: "ai", customer_token: "a".repeat(32) };
  const msgRow = (body: string) => ({
    id: 9, conversation_id: 5, sender: "system", staff_user_id: null, body, media_type: null, media_url: null,
    label: null, external_id: null, kind: null, delivery: null, delivered_at: null, read_at: null, starred: 0,
    created_at: new Date(), staff_name: null,
  });
  function mockChat() {
    const bodies: unknown[][] = [];
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return [convRow] as never;
      if (sql.startsWith("INSERT INTO tx_messages")) { bodies.push([...params]); return { insertId: 9 } as never; }
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [convRow] as never;
      if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages")) return [msgRow("x")] as never;
      return [] as never;
    });
    return { bodies };
  }
  beforeEach(() => { vi.mocked(q).mockReset(); });

  /* 24 Nov 2026 (owner): the screenshot is the CUSTOMER's own message in
     their order chat, with the model names; the order is found through
     the chat link, and the team is alerted. */
  function mockOrderChat(open: Record<string, unknown>[] = [convRow], otherOrderOn: number[] = []) {
    const bodies: unknown[][] = [];
    const updates: [string, unknown[]][] = [];
    let inserted = 0;
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return open.filter((c) => c.context_title === params[3] || c.context_title === params[4]) as never;
      if (sql.startsWith("SELECT 1 AS x FROM tx_online_orders WHERE conversation_id = ?")) return (otherOrderOn.includes(Number(params[0])) ? [{ x: 1 }] : []) as never;
      if (sql.startsWith("INSERT INTO tx_conversations")) { inserted = 77; return { insertId: 77 } as never; }
      if (sql.startsWith("SELECT id, lead_id FROM tx_online_orders WHERE tracking_code = ?")) return [{ id: 51, lead_id: 21 }] as never;
      if (sql.includes("o.conversation_id = ?") && sql.includes("payment_status IN ('awaiting', 'submitted')")) return [{ id: 51, order_number: "SO-2026-0001" }] as never;
      if (sql.startsWith("INSERT INTO tx_messages")) { bodies.push([...params]); return { insertId: 9 } as never; }
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [{ ...convRow, id: params[0] }] as never;
      if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages")) return [msgRow("x")] as never;
      if (sql.startsWith("UPDATE")) updates.push([sql, [...params]]);
      return [] as never;
    });
    return { bodies, updates, inserted: () => inserted };
  }

  it("with proof: a NEW order chat, the customer's screenshot message with the models, matched to THIS order, team alerted", async () => {
    const { bodies, updates, inserted } = mockOrderChat();
    const id = await linkOrderToChat({
      channel: "website", visitorId: "v-1", name: "Ali", phone: "03001234567",
      orderNumber: "SO-2026-0001", trackingCode: "TXX29MJ4SR", payable: 47999,
      items: "1 x Dell Latitude 7300",
      paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
      paymentReference: "FT2431874521", transactionId: "FT2431874521",
    });
    expect(inserted()).toBe(77); // the visitor's earlier chat is not reused
    expect(id).toBe(77);
    const [convId, sender, , body, mediaType, mediaUrl, label] = bodies[0] as unknown[];
    expect(convId).toBe(77);
    expect(sender).toBe("customer");
    expect(String(body)).toBe("Order SO-2026-0001: 1 x Dell Latitude 7300. Payment Rs 47,999 by bank transfer, ref FT2431874521.");
    expect(mediaType).toBe("image");
    expect(mediaUrl).toBe("/media/abc123.png");
    expect(label).toBe("payment_confirmation");
    const texts = bodies.map((b) => String((b as unknown[])[3]));
    expect(texts.some((t) => t.includes("Payment confirmation received for order SO-2026-0001"))).toBe(true);
    expect(texts.some((t) => t.includes("reserved for 24 hours") && t.includes("Tracking code: TXX29MJ4SR"))).toBe(true);
    expect(texts.join(" ")).not.toContain("—");
    // the order is linked to this chat, and the chat is the Buy team's order chat
    expect(updates.some(([sql, p]) => sql.startsWith("UPDATE tx_online_orders SET conversation_id = ?") && p[0] === 77 && p[1] === 51)).toBe(true);
    expect(updates.some(([sql]) => sql.includes("SET lead_type = 'order'"))).toBe(true);
    // handed to the team (alert)
    expect(updates.some(([sql]) => sql.includes("status = 'waiting_staff'"))).toBe(true);
  });

  it("reuses only the chat already opened for this same order (a retried request)", async () => {
    const { inserted } = mockOrderChat([{ ...convRow, id: 9, context_title: "Order SO-2026-0001" }]);
    const id = await linkOrderToChat({
      channel: "website", visitorId: "v-1", orderNumber: "SO-2026-0001",
      trackingCode: "TXX29MJ4SR", payable: 47999, paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
    });
    expect(inserted()).toBe(0);
    expect(id).toBe(9);
  });

  it("with proof but no reference: no ref printed", async () => {
    const { bodies } = mockOrderChat();
    await linkOrderToChat({
      channel: "website", visitorId: "v-1", orderNumber: "SO-2026-0001",
      trackingCode: "TXX29MJ4SR", payable: 47999,
      paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
    });
    const body = String((bodies[0] as unknown[])[3]);
    expect(body).toBe("Order SO-2026-0001. Payment Rs 47,999 by bank transfer.");
    expect((bodies[0] as unknown[])[6]).toBe("payment_confirmation");
  });

  it("never uses the visitor's support chat: opens a new order chat instead", async () => {
    const { bodies, inserted } = mockOrderChat([{ ...convRow, id: 6, lead_type: "support" }]);
    const id = await linkOrderToChat({
      channel: "website", visitorId: "v-1", name: "Bilal", phone: "03001234567", orderNumber: "SO-2026-0001",
      trackingCode: "TXX29MJ4SR", payable: 47999, paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
    });
    expect(inserted()).toBe(77);
    expect(id).toBe(77);
    expect(bodies.every((b) => (b as unknown[])[0] === 77)).toBe(true);
  });

  it("never uses a Buy chat that already carries another order", async () => {
    const { inserted } = mockOrderChat([{ ...convRow, id: 8 }], [8]);
    const id = await linkOrderToChat({
      channel: "website", visitorId: "v-1", orderNumber: "SO-2026-0002",
      trackingCode: "TXNEW00001", payable: 47999, paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
    });
    expect(inserted()).toBe(77);
    expect(id).toBe(77);
  });

  it("does not attach the same screenshot twice when it is already in the chat", async () => {
    const { bodies } = mockOrderChat([{ ...convRow, context_title: "Order SO-2026-0001" }]);
    const base = vi.mocked(q).getMockImplementation()!;
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND media_url = ?")) return [{ id: 3 }] as never;
      return base(sql, params);
    });
    await linkOrderToChat({
      channel: "app", visitorId: "v-1", orderNumber: "SO-2026-0001",
      trackingCode: "TXX29MJ4SR", payable: 47999, paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" },
    });
    const first = bodies[0] as unknown[];
    expect(first[1]).toBe("customer");
    expect(first[5]).toBeNull();
  });

  it("without proof: today's ask-for-screenshot message, unchanged, no media/label", async () => {
    const { bodies } = mockChat();
    await linkOrderToChat({
      channel: "website", visitorId: "v-1", orderNumber: "SO-2026-0001",
      trackingCode: "TXX29MJ4SR", payable: 47999, items: "1 x Dell Latitude 7300",
    });
    expect(bodies).toHaveLength(1);
    const [, , , body, mediaType, mediaUrl, label] = bodies[0] as unknown[];
    expect(String(body)).toContain("Order SO-2026-0001 place ho gaya hai");
    expect(String(body)).toContain("payment ki screenshot is chat mein bhej dein");
    expect(mediaType).toBeNull();
    expect(mediaUrl).toBeNull();
    expect(label).toBeNull();
  });
});

/* ---------- POST /orders ---------- */
async function buildApp() {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "Please check the details", code: "invalid" });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    return reply.status(500).send({ error: "Something went wrong", code: "server_error" });
  });
  await app.register(orderRoutes);
  return app;
}

function rowsFor(sql: string): unknown {
  if (sql.startsWith("SELECT value FROM tx_settings")) return [];
  if (sql.startsWith("SELECT id FROM products WHERE id = ? AND company_id = ? FOR UPDATE")) return [{ id: 11 }];
  if (sql.startsWith("SELECT p.id, p.name, p.sale_price")) return [{ id: 11, name: "Dell Latitude 7300", sale_price: 47999, available: 1 }];
  if (sql.includes("FROM customers WHERE company_id = ? AND (")) return [];
  if (sql.startsWith("SELECT COUNT(*) AS cnt FROM customers")) return [{ cnt: 0 }];
  if (sql.startsWith("SELECT id FROM customers WHERE company_id = ? AND customer_code = ?")) return [];
  if (sql.startsWith("INSERT INTO customers")) return { insertId: 5 };
  if (sql.startsWith("SELECT MAX(CAST(SUBSTRING(lead_number, 6)")) return [{ mx: 16 }];
  if (sql.startsWith("INSERT INTO crm_leads")) return { insertId: 21 };
  if (sql.startsWith("INSERT IGNORE INTO crm_doc_counters")) return {};
  if (sql.startsWith("SELECT seq FROM crm_doc_counters")) return [{ seq: 14 }];
  if (sql.startsWith("SELECT MAX(CAST(SUBSTRING_INDEX(order_number")) return [{ m: 14 }];
  if (sql.startsWith("UPDATE crm_doc_counters SET seq")) return {};
  if (sql.startsWith("INSERT INTO sales_orders")) return { insertId: 31 };
  if (sql.startsWith("INSERT INTO sales_order_items")) return {};
  if (sql.startsWith("INSERT INTO crm_order_handovers")) return { insertId: 41 };
  if (sql.startsWith("SELECT 1 AS x FROM tx_online_orders WHERE tracking_code = ?")) return [];
  if (sql.includes("INSERT INTO") && sql.includes("tx_online_orders")) return { insertId: 51 };
  if (sql.startsWith("UPDATE crm_order_handovers SET tracking_code = ?")) return { affectedRows: 1 };
  if (sql.startsWith("SELECT id FROM tx_online_orders WHERE tracking_code = ?")) return [{ id: 51 }];
  return [];
}

const ORDER = {
  channel: "website",
  items: [{ productId: 11, qty: 1 }],
  customer: { name: "QA Test", phone: "03001234567" },
  delivery: { area: "Gulberg", city: "Lahore" },
  payment: "bank_transfer",
};

describe("POST /orders — pay-first proof fields", () => {
  beforeEach(() => {
    vi.mocked(q).mockReset();
    vi.mocked(tx).mockReset();
    vi.mocked(q).mockImplementation(async (sql: string) => rowsFor(sql) as never);
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: async (s: string, p: unknown[] = []) => [await vi.mocked(q)(s, p), undefined] } as never));
  });

  function onlineOrderInsert() {
    const calls = vi.mocked(q).mock.calls.filter(([sql]) => String(sql).includes("tx_online_orders") && String(sql).includes("INSERT INTO"));
    expect(calls).toHaveLength(1);
    return calls[0];
  }

  it("with proof: creates the order 'submitted' and stores proof/reference/txn id", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST", url: "/orders",
      payload: { ...ORDER, paymentProof: { mediaUrl: "/media/abc123.png", mediaType: "image" }, paymentReference: "FT2431874521", transactionId: "TXN-9" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.paymentStatus).toBe("submitted");
    expect(body.paymentProof).toEqual({ mediaUrl: "/media/abc123.png", mediaType: "image", fileName: null });
    expect(body.paymentReference).toBe("FT2431874521");
    expect(body.transactionId).toBe("TXN-9");
    const [sql, args] = onlineOrderInsert() as [string, unknown[]];
    expect(sql).toContain("payment_proof_url");
    expect(sql).toContain("payment_reference");
    expect(sql).toContain("transaction_id");
    expect(args[15]).toBe("submitted"); // payment_status
    expect(args[20]).toBe("/media/abc123.png");
    expect(args[21]).toBe("image");
    expect(args[22]).toBe("FT2431874521");
    expect(args[23]).toBe("TXN-9");
  });

  it("without proof: creates the order 'awaiting', exactly as today", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: ORDER });
    expect(res.statusCode).toBe(201);
    expect(res.json().paymentStatus).toBe("awaiting");
    expect(res.json().paymentProof).toBeNull();
    const [, args] = onlineOrderInsert() as [string, unknown[]];
    expect(args[15]).toBe("awaiting");
    expect(args[20]).toBeNull();
    expect(args[22]).toBeNull();
    expect(args[23]).toBeNull();
  });

  it("reference alone (no screenshot) stores the reference but stays 'awaiting'", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: { ...ORDER, paymentReference: "FT2431874521" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().paymentStatus).toBe("awaiting");
    const [, args] = onlineOrderInsert() as [string, unknown[]];
    expect(args[15]).toBe("awaiting");
    expect(args[22]).toBe("FT2431874521");
  });

  it("rejects a non-bank-transfer payment and an invalid proof media type", async () => {
    const app = await buildApp();
    const cod = await app.inject({ method: "POST", url: "/orders", payload: { ...ORDER, payment: "cod" } });
    expect(cod.statusCode).toBe(400);
    const badType = await app.inject({
      method: "POST", url: "/orders",
      payload: { ...ORDER, paymentProof: { mediaUrl: "/media/x.mp3", mediaType: "voice" } },
    });
    expect(badType.statusCode).toBe(400);
  });
});
