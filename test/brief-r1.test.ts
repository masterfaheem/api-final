/* Brief build round 1 (13 Nov 2026) — API items.
   B2: POST /orders rejects payment "cod".
   B7: advisor { workload, budget } stored on the conversation and
       returned in thread / inbox responses.
   B12: POST /media with label=payment_confirmation auto-posts the
       chat message and returns it.
   B15: Extensive Warranty is flat Rs 2,999 / Rs 5,999 in the catalog.
   B32: POST /trade-ins/:id/photos uploads trade-in photos.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake
   via setIO, never a real socket. Uploads go to a temp dir via
   UPLOAD_DIR set before the route modules load.
Run: JWT_SECRET=<redacted> APP_ENV=test npx vitest run test/brief-r1.test.ts
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "technox-brief-r1-"));

const { q } = await import("../src/db.js");
const { setIO } = await import("../src/lib/chat.js");
const { chatRoutes } = await import("../src/routes/chat.js");
const { catalogRoutes } = await import("../src/routes/catalog.js");
const { orderRoutes } = await import("../src/routes/orders.js");
const { phase2Routes } = await import("../src/routes/phase2.js");
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

const TOKEN = "a".repeat(32);
const FAKE_IO = { to: () => ({ emit: () => {} }), sockets: { adapter: { rooms: new Map() } } } as never;

function errorHandler(err: any, _req: any, reply: any) {
  if (err instanceof ZodError) return reply.status(400).send({ error: "invalid" });
  if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
  return reply.status(500).send({ error: err.message ?? "Something went wrong" });
}

async function makeApp(register: (app: any) => Promise<void>, withMultipart = false) {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  setIO(FAKE_IO);
  if (withMultipart) await app.register(multipart);
  await register(app);
  return app;
}

/* ---------- shared chat fake DB (B7 + B12) ---------- */
let convs: Map<number, any>;
let messages: any[];
let nextMsgId: number;

function seedConv() {
  convs.set(42, {
    id: 42, company_id: 1, channel: "website", status: "open", handled_by: "ai",
    visitor_id: "wtest123", customer_token: TOKEN, phone: null, topic: "general",
    context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", context_price: 47999,
    staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
    advisor_workload: null, advisor_budget: null,
    last_message: null, last_message_at: new Date(),
  });
}

function installChatFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
      const c = convs.get(Number(params[0]));
      return (c ? [c] : []) as never;
    }
    if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND customer_token = ?")) {
      const c = [...convs.values()].find((v) => v.customer_token === params[1]);
      return (c ? [{ id: c.id }] : []) as never;
    }
    if (sql.includes("advisor_workload")) {
      const c = convs.get(Number(params[2]));
      if (c) {
        if (params[0] != null) c.advisor_workload = params[0];
        if (params[1] != null) c.advisor_budget = params[1];
      }
      return [] as never;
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
    if (sql.includes("FROM tx_messages m LEFT JOIN users u") && sql.includes("WHERE m.conversation_id = ?")) {
      const after = Number(params[1] ?? 0);
      return messages.filter((x) => x.conversation_id === Number(params[0]) && x.id > after) as never;
    }
    if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) {
      const mx = Math.max(0, ...messages.filter((x) => x.conversation_id === Number(params[0]) && x.sender === "customer").map((x) => x.id));
      return [{ mx }] as never;
    }
    if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ?")) return [] as never;
    if (sql.startsWith("SELECT * FROM tx_messages WHERE conversation_id = ?")) return [] as never;
    if (sql.startsWith("SELECT value FROM tx_settings")) {
      if (params[1] === "bot") return [{ value: JSON.stringify({ enabled: false, delayMs: 1000, instructions: "" }) }] as never;
      return [] as never;
    }
    if (sql.startsWith("INSERT INTO tx_media")) return [] as never;
    if (sql.startsWith("SELECT o.id, so.order_number FROM tx_online_orders")) return [] as never;
    return [] as never;
  });
}

const PNG_70 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

type Part = { name: string; value?: string; filename?: string; mime?: string; bytes?: Buffer };
function multipartBody(parts: Part[]) {
  const boundary = "----technox-brief-r1-boundary";
  const chunks: Buffer[] = [];
  for (const p of parts) {
    if (p.filename) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.mime}\r\n\r\n`, "utf8"), p.bytes!, Buffer.from("\r\n", "utf8"));
    } else {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`, "utf8"));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

/* ---------- B2: COD rejected ---------- */
describe("B2 — POST /orders rejects payment cod", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await makeApp((a) => a.register(orderRoutes));
  });
  afterEach(async () => { await app.close(); });

  const baseOrder = (payment: string) => ({
    channel: "website",
    items: [{ productId: 1, qty: 1 }],
    customer: { name: "Test User", phone: "03001234567" },
    delivery: { area: "Gulberg", city: "Lahore" },
    payment,
  });

  it("payment 'cod' is a 400 (validation, before any DB work)", async () => {
    const res = await app.inject({ method: "POST", url: "/orders", payload: baseOrder("cod") });
    expect(res.statusCode).toBe(400);
    expect(vi.mocked(q).mock.calls.length).toBe(0);
  });

  it("an unknown payment value is also a 400", async () => {
    const res = await app.inject({ method: "POST", url: "/orders", payload: baseOrder("cash") });
    expect(res.statusCode).toBe(400);
  });
});

/* ---------- B7: advisor structured data ---------- */
describe("B7 — advisor workload/budget stored + returned", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    convs = new Map(); messages = []; nextMsgId = 0;
    seedConv();
    installChatFakeDb();
    app = await makeApp((a) => a.register(chatRoutes));
  });
  afterEach(async () => { await app.close(); });

  it("POST messages stores advisor on the conversation and GET thread returns it", async () => {
    const send = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Mujhe laptop chahiye", advisor: { workload: "video editing", budget: 80000 } },
    });
    expect(send.statusCode).toBe(201);
    expect(send.json().advisor).toEqual({ workload: "video editing", budget: 80000 });
    const seen = vi.mocked(q).mock.calls.map((c) => String(c[0]));
    expect(seen.some((s) => s.includes("advisor_workload") && s.includes("advisor_budget"))).toBe(true);

    const thread = await app.inject({ method: "GET", url: "/chat/conversations/42", headers: { "x-chat-token": TOKEN } });
    expect(thread.statusCode).toBe(200);
    expect(thread.json().advisor).toEqual({ workload: "video editing", budget: 80000 });
    expect(thread.json().messages[0].body).toBe("Mujhe laptop chahiye");
  });

  it("a message without advisor leaves advisor null", async () => {
    const send = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Hello" },
    });
    expect(send.statusCode).toBe(201);
    expect(send.json().advisor).toBeNull();
  });

  /* QA 21 Nov 2026 (Faheem: "Please check the details" when workload or
     budget is not chosen properly): the message still goes through and
     the unreadable budget is simply not stored. */
  it("an unreadable budget is dropped, the message still sends", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Hi", advisor: { workload: "student", budget: "eighty thousand" } },
    });
    expect(res.statusCode).toBe(201);
  });
  it("a blank workload and a text budget like \"75,000\" are tidied, not refused", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Hi", advisor: { workload: "  ", budget: "75,000" } },
    });
    expect(res.statusCode).toBe(201);
  });
});

/* ---------- B12: media auto-post ---------- */
describe("B12 — POST /media label=payment_confirmation auto-posts the message", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    convs = new Map(); messages = []; nextMsgId = 0;
    seedConv();
    installChatFakeDb();
    app = await makeApp((a) => a.register(chatRoutes), true);
  });
  afterEach(async () => { await app.close(); });

  it("label after the file part still auto-posts; response carries the created message", async () => {
    const { payload, contentType } = multipartBody([
      { name: "file", filename: "payment.png", mime: "image/png", bytes: PNG_70 },
      { name: "label", value: "payment_confirmation" },
    ]);
    const res = await app.inject({
      method: "POST", url: "/media",
      headers: { "x-chat-token": TOKEN, "x-conversation-id": "42", "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.url).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
    expect(body.type).toBe("image");
    expect(body.message).not.toBeNull();
    expect(body.message.sender).toBe("customer");
    expect(body.message.label).toBe("payment_confirmation");
    expect(body.message.mediaUrl).toBe(body.url);
    expect(body.message.mediaType).toBe("image");
    // exactly one customer message was created for this upload (no second send needed)
    expect(messages.filter((m) => m.sender === "customer")).toHaveLength(1);
  });

  it("no label: plain upload, message is null", async () => {
    const { payload, contentType } = multipartBody([
      { name: "file", filename: "photo.png", mime: "image/png", bytes: PNG_70 },
    ]);
    const res = await app.inject({
      method: "POST", url: "/media",
      headers: { "x-chat-token": TOKEN, "x-conversation-id": "42", "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().message).toBeNull();
    expect(messages.filter((m) => m.sender === "customer")).toHaveLength(0);
  });

  it("still 401 without a valid chat token, even with the label", async () => {
    const { payload, contentType } = multipartBody([
      { name: "file", filename: "payment.png", mime: "image/png", bytes: PNG_70 },
      { name: "label", value: "payment_confirmation" },
    ]);
    const res = await app.inject({
      method: "POST", url: "/media",
      headers: { "x-conversation-id": "42", "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(401);
    expect(messages).toHaveLength(0);
  });
});

/* ---------- B15: flat warranty prices ---------- */
describe("B15 — catalog returns flat Extensive Warranty prices", () => {
  let addonsRow: any;
  let app: Awaited<ReturnType<typeof makeApp>>;
  const productRow = {
    id: 7, slug: "hp-elitebook-840-g7", name: "HP EliteBook 840 G7", brand: "HP", sale_price: 75000,
    cpu: "Core i5-10210U", ram: "8GB", storage: "256GB", screen: "14\"", grade: "A", battery_health: 88,
    warranty_days: 100, images: "[]", featured: 0, description: "Test laptop", video_url: null,
    seo_title: null, seo_description: null, category_id: 1, category_name: "HP Laptops", available: 3,
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    addonsRow = {
      upgrades_enabled: 0, warranty_enabled: 1,
      warranty_6m_price: null, warranty_12m_price: null,
      warranty_6m_percent: 6, warranty_12m_percent: 12,
    };
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.includes("w.slug = ?")) return [productRow] as never;
      if (sql.includes("BETWEEN") || sql.includes("similar-fallback")) return [] as never;
      if (sql.startsWith("SELECT * FROM tx_product_addons")) return [addonsRow] as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never; // defaults: 2999/5999
      return [] as never;
    });
    app = await makeApp((a) => a.register(catalogRoutes));
  });
  afterEach(async () => { await app.close(); });

  it("percent-based rows (6%/12%) still return Rs 2,999 / Rs 5,999", async () => {
    const res = await app.inject({ method: "GET", url: "/catalog/products/hp-elitebook-840-g7" });
    expect(res.statusCode).toBe(200);
    expect(res.json().addons.warranty).toEqual({ sixMonths: 2999, twelveMonths: 5999 });
  });

  it("warranty_enabled off still hides the selector (warranty null)", async () => {
    addonsRow = { ...addonsRow, warranty_enabled: 0 };
    const res = await app.inject({ method: "GET", url: "/catalog/products/hp-elitebook-840-g7" });
    expect(res.statusCode).toBe(200);
    expect(res.json().addons.warranty).toBeNull();
  });
});

/* ---------- B32: trade-in photo upload ---------- */
describe("B32 — POST /trade-ins/:id/photos", () => {
  let tradeinRow: any;
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    tradeinRow = {
      id: 5, account_id: null, name: "Test User", phone: "03001234567", company: "Dell", model: "Latitude 5400",
      processor: "i5", generation: 8, ram: "8GB", ssd: "256GB", gpu: null, condition_score: 9,
      battery_percent: 85, is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]",
      matched_product_id: null, purchase_price: null, eligible: 1, eligibility_notes: null,
      estimate_percent: null, estimate_amount: null, status: "needs_review",
      final_condition: null, final_battery_percent: null, final_battery_report: null,
      final_testing_report: null, final_percent: null, final_price: null, final_at: null,
      created_at: new Date(),
    };
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("UPDATE tx_tradeins SET pictures")) { tradeinRow.pictures = params[0] as string; return [] as never; }
      if (sql.startsWith("INSERT INTO tx_media")) return [] as never;
      return [] as never;
    });
    app = await makeApp((a) => a.register(phase2Routes), true);
  });
  afterEach(async () => { await app.close(); });

  it("phone matching the submission uploads photos and appends their URLs", async () => {
    const { payload, contentType } = multipartBody([
      { name: "phone", value: "0300-1234567" },
      { name: "photo", filename: "laptop.png", mime: "image/png", bytes: PNG_70 },
    ]);
    const res = await app.inject({ method: "POST", url: "/trade-ins/5/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.pictures).toHaveLength(1);
    expect(body.pictures[0]).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
    expect(fs.existsSync(path.join(process.env.UPLOAD_DIR!, path.basename(body.pictures[0])))).toBe(true);
  });

  it("a wrong phone 404s and uploads nothing", async () => {
    const { payload, contentType } = multipartBody([
      { name: "phone", value: "03009999999" },
      { name: "photo", filename: "laptop.png", mime: "image/png", bytes: PNG_70 },
    ]);
    const res = await app.inject({ method: "POST", url: "/trade-ins/5/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(tradeinRow.pictures)).toHaveLength(0);
  });

  it("a non-photo file is a 400", async () => {
    const { payload, contentType } = multipartBody([
      { name: "phone", value: "03001234567" },
      { name: "photo", filename: "doc.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF") },
    ]);
    const res = await app.inject({ method: "POST", url: "/trade-ins/5/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(400);
  });
});
