/* Brief build round 2 (13 Nov 2026) — API items.
   B29: POST /web/requests (support) also writes a row into the CRM
       `tickets` table with ticket_code = the SUP reference, best-effort
       (a ticket failure never fails the 201); a non-empty
       details.invoice must match a real sales_orders.order_number or
       invoices.invoice_number, else 400 invoice_not_found.
   GET /account/orders: each row carries invoiceNumber (null when none).
   Payment note: a payment_confirmation with no matching order no
       longer hands off or claims "Passed to staff" — it gets an honest
       awaiting-order-match note; a matched order still hands off.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake
   via setIO, never a real socket.
Run: JWT_SECRET=<secret-16+-chars> APP_ENV=test npx vitest run test/brief-r2.test.ts
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

const { q } = await import("../src/db.js");
const { setIO, addMessage } = await import("../src/lib/chat.js");
const { webRequestRoutes } = await import("../src/routes/webrequests.js");
const { accountRoutes } = await import("../src/routes/account.js");

const TOKEN = "a".repeat(32);
const FAKE_IO = { to: () => ({ emit: () => {} }), sockets: { adapter: { rooms: new Map() } } } as never;

function errorHandler(err: any, _req: any, reply: any) {
  if (err instanceof ZodError) return reply.status(400).send({ error: "invalid" });
  if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
  return reply.status(500).send({ error: err.message ?? "Something went wrong" });
}

async function makeApp(register: (app: any) => Promise<void>) {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  setIO(FAKE_IO);
  await register(app);
  return app;
}

/* ---------- B29: support → CRM ticket sync + invoice validation ---------- */
describe("B29 — POST /web/requests support syncs a CRM ticket; invoice validated", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let tickets: any[];
  let requests: any[];
  let invoiceKnown: boolean;
  let ticketInsertFails: boolean;

  const supportBody = (details: Record<string, string>) => ({
    kind: "support", name: "Test Check", phone: "03001234567", details,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    tickets = []; requests = []; invoiceKnown = false; ticketInsertFails = false;
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS tx_web_requests")) return [] as never;
      if (sql.includes("UNION ALL") && sql.includes("FROM sales_orders")) {
        return (invoiceKnown ? [{ found: 1 }] : []) as never;
      }
      if (sql.startsWith("INSERT INTO tx_web_requests")) {
        requests.push({ code: params[1], kind: params[2], name: params[3] });
        return { insertId: requests.length } as never;
      }
      if (sql.startsWith("INSERT INTO tickets")) {
        if (ticketInsertFails) throw new Error("tickets table unavailable");
        tickets.push({ company_id: params[0], ticket_code: params[1], subject: params[2], description: params[3], customer_name: params[4], customer_phone: params[5], sql });
        return { insertId: tickets.length } as never;
      }
      return [] as never;
    });
    app = await makeApp((a) => a.register(webRequestRoutes));
  });
  afterEach(async () => { await app.close(); });

  it("support submission creates a ticket row with the SUP code", async () => {
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ model: "Dell Latitude 5490", invoice: "", issue: "Screen flickers" }),
    });
    expect(res.statusCode).toBe(201);
    const code = res.json().code;
    expect(code).toMatch(/^SUP-[0-9A-F]{6}$/);
    expect(requests).toHaveLength(1);
    expect(tickets).toHaveLength(1);
    const t = tickets[0];
    expect(t.ticket_code).toBe(code);
    expect(t.subject).toBe("Support request — Dell Latitude 5490");
    expect(t.description).toContain("Screen flickers");
    expect(t.description).toContain("Laptop: Dell Latitude 5490");
    expect(t.description).toContain(`Reference code: ${code}`);
    expect(t.description).toContain("Phone: 03001234567");
    expect(t.customer_name).toBe("Test Check");
    expect(t.customer_phone).toBe("03001234567");
    expect(t.sql).toContain("category");
    expect(t.sql).toContain("'support'");
    expect(t.sql).toContain("'website'");
    expect(t.sql).toContain("'open'");
  });

  it("subject falls back to 'Laptop support' when no model is given", async () => {
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ issue: "Battery drains fast" }),
    });
    expect(res.statusCode).toBe(201);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].subject).toBe("Support request — Laptop support");
  });

  it("a ticket insert failure still returns 201 (request itself is saved)", async () => {
    ticketInsertFails = true;
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ model: "HP EliteBook 840", issue: "Wi-Fi drops" }),
    });
    expect(res.statusCode).toBe(201);
    expect(requests).toHaveLength(1);
    expect(tickets).toHaveLength(0);
  });

  it("non-support kinds create no ticket", async () => {
    for (const kind of ["tradein", "b2b", "alert"]) {
      const res = await app.inject({
        method: "POST", url: "/web/requests",
        payload: { kind, name: "Test User", phone: "03001234567", details: { model: "Dell 7490" } },
      });
      expect(res.statusCode).toBe(201);
    }
    expect(requests).toHaveLength(3);
    expect(tickets).toHaveLength(0);
  });

  it("a known invoice number submits fine (201)", async () => {
    invoiceKnown = true;
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ model: "Dell Latitude 5490", invoice: "SO-2026-0009", issue: "Screen flickers" }),
    });
    expect(res.statusCode).toBe(201);
    expect(requests).toHaveLength(1);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].description).toContain("Invoice/order: SO-2026-0009");
  });

  it("an unknown invoice number is a 400 invoice_not_found and saves nothing", async () => {
    invoiceKnown = false;
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ model: "Dell Latitude 5490", invoice: "NOPE-1234", issue: "Screen flickers" }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("invoice_not_found");
    expect(res.json().error).toMatch(/could not find that invoice/i);
    expect(requests).toHaveLength(0);
    expect(tickets).toHaveLength(0);
  });

  it("an empty invoice stays allowed (201)", async () => {
    const res = await app.inject({
      method: "POST", url: "/web/requests",
      payload: supportBody({ model: "Dell Latitude 5490", invoice: "   ", issue: "Screen flickers" }),
    });
    expect(res.statusCode).toBe(201);
    expect(requests).toHaveLength(1);
  });
});

/* ---------- GET /account/orders: invoiceNumber ---------- */
describe("GET /account/orders carries invoiceNumber", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let orderRow: any;
  const accountToken = () => jwt.sign({ sub: "9" }, process.env.JWT_SECRET!, { audience: "customer" });

  beforeEach(async () => {
    vi.clearAllMocks();
    orderRow = {
      tracking_code: "TXX29MJ4SR", total: 47999, created_at: new Date(), order_number: "SO-2026-0009",
      so_status: "invoiced", status: "pending", courier: null, tracking_no: null,
      items: "Dell Latitude 7300", invoice_number: "50-2026-0042",
    };
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT * FROM tx_accounts")) {
        return [{ id: 9, phone: "03001234567", name: "Test User", customer_id: null, referral_code: "TXTEST1", referred_by: null }] as never;
      }
      if (sql.startsWith("SELECT o.tracking_code")) return [orderRow] as never;
      return [] as never;
    });
    app = await makeApp((a) => a.register(accountRoutes));
  });
  afterEach(async () => { await app.close(); });

  it("returns the invoice number from the LEFT JOIN", async () => {
    const res = await app.inject({ method: "GET", url: "/account/orders", headers: { "x-account-token": accountToken() } });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows).toHaveLength(1);
    expect(rows[0].orderNumber).toBe("SO-2026-0009");
    expect(rows[0].invoiceNumber).toBe("50-2026-0042");
    expect(rows[0].trackingCode).toBe("TXX29MJ4SR");
  });

  it("invoiceNumber is null when the order has no invoice yet", async () => {
    orderRow = { ...orderRow, invoice_number: null };
    const res = await app.inject({ method: "GET", url: "/account/orders", headers: { "x-account-token": accountToken() } });
    expect(res.statusCode).toBe(200);
    expect(res.json()[0].invoiceNumber).toBeNull();
  });

  it("still 401 without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/account/orders" });
    expect(res.statusCode).toBe(401);
  });
});

/* ---------- Payment note: no handoff claim without a matched order ---------- */
describe("payment_confirmation note only claims a staff handoff when one happened", () => {
  let convs: Map<number, any>;
  let messages: any[];
  let nextMsgId: number;
  let matchOrder: boolean;

  function seedConv(id: number, phone: string | null) {
    convs.set(id, {
      id, company_id: 1, channel: "website", status: "open", handled_by: "ai",
      visitor_id: "wtest123", customer_token: TOKEN, phone, lead_id: 5, topic: "general",
      context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", context_price: 47999,
      staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
      advisor_workload: null, advisor_budget: null,
      last_message: null, last_message_at: new Date(),
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    convs = new Map(); messages = []; nextMsgId = 0; matchOrder = false;
    seedConv(42, "03001234567");
    seedConv(43, null);
    setIO(FAKE_IO);
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
        const c = convs.get(Number(params[0]));
        return (c ? [c] : []) as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET status = 'waiting_staff'")) {
        const c = convs.get(Number(params[0]));
        if (c) c.status = "waiting_staff";
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET last_message")) {
        const c = convs.get(Number(params[2]));
        if (c) c.last_message = params[0];
        return [] as never;
      }
      if (sql.startsWith("INSERT INTO tx_messages")) {
        const row = {
          id: ++nextMsgId, conversation_id: params[0], sender: params[1], staff_user_id: params[2] ?? null,
          body: params[3] ?? null, media_type: params[4] ?? null, media_url: params[5] ?? null,
          label: params[6] ?? null, external_id: params[7] ?? null, delivery: null,
          delivered_at: null, read_at: null, starred: 0, created_at: new Date(), staff_name: null,
        };
        messages.push(row);
        return { insertId: row.id } as never;
      }
      if (sql.includes("FROM tx_messages m LEFT JOIN users u") && sql.includes("WHERE m.id = ?")) {
        const m = messages.find((x) => x.id === Number(params[0]));
        return (m ? [m] : []) as never;
      }
      if (sql.startsWith("SELECT value FROM tx_settings")) {
        if (params[1] === "bot") return [{ value: JSON.stringify({ enabled: false, delayMs: 1000, instructions: "" }) }] as never;
        return [] as never;
      }
      if (sql.startsWith("SELECT o.id, so.order_number FROM tx_online_orders")) {
        return (matchOrder ? [{ id: 11, order_number: "SO-2026-0009" }] : []) as never;
      }
      return [] as never;
    });
  });

  const sendPayment = (convId: number) =>
    addMessage(convId, "customer", { body: null, mediaType: "image", mediaUrl: "/media/abc123.png", label: "payment_confirmation" }, null, { runAgent: false });

  it("no matching order: awaiting-match note, no 'Passed to staff', no handoff", async () => {
    await sendPayment(42);
    const sys = messages.filter((m) => m.conversation_id === 42 && m.sender === "system");
    expect(sys.some((m) => String(m.body).includes("awaiting order match"))).toBe(true);
    expect(sys.some((m) => String(m.body).startsWith("Passed to staff:"))).toBe(false);
    expect(convs.get(42)!.status).toBe("open");
  });

  it("no phone on the thread: awaiting-match note, no handoff", async () => {
    await sendPayment(43);
    const sys = messages.filter((m) => m.conversation_id === 43 && m.sender === "system");
    expect(sys.some((m) => String(m.body).includes("awaiting order match"))).toBe(true);
    expect(sys.some((m) => String(m.body).startsWith("Passed to staff:"))).toBe(false);
    expect(convs.get(43)!.status).toBe("open");
  });

  it("matching order: submitted + handoff + 'Passed to staff' note as before", async () => {
    matchOrder = true;
    await sendPayment(42);
    const sys = messages.filter((m) => m.conversation_id === 42 && m.sender === "system");
    expect(sys.some((m) => String(m.body).includes("Payment confirmation received for order SO-2026-0009"))).toBe(true);
    expect(sys.some((m) => m.body === "Passed to staff: payment confirmation to verify")).toBe(true);
    expect(convs.get(42)!.status).toBe("waiting_staff");
    const update = vi.mocked(q).mock.calls.find((c) => String(c[0]).startsWith("UPDATE tx_online_orders SET payment_status"));
    expect(update).toBeDefined();
  });
});
