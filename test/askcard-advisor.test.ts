/* Ask-card (advisor) off-topic reply — fix/askcard-offtopic, 13 Nov 2026.
   Final test 02:35 PKT: the Ask card sent workload "Coding & business",
   budget Rs 80,000 — text "Mujhe laptop chahiye. Workload: Coding &
   business. Budget: Rs 80,000 tak." — and the bot answered about COD /
   payment instead of recommending laptops. Root cause: agentReply's
   delivery branch matched the SUBSTRING "cod" inside "coding", and it
   runs before the laptop-recommendation section. The round-1 probe
   (workload key "office") had no "cod" in its text, so it worked.
   Fix: (1) an advisor-carrying message goes to the recommendation path
   FIRST (advisorReply, numeric budget — text parsing misses odd
   budgets like Rs 47,999); (2) "cod" is a word-boundary regex, so
   "coding" no longer triggers the payment answer, while a genuine
   "COD hai?" still does.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake
   via setIO, never a real socket.
Run: JWT_SECRET=<redacted> APP_ENV=test npx vitest run test/askcard-advisor.test.ts
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

const { q } = await import("../src/db.js");
const { setIO } = await import("../src/lib/chat.js");
const { agentReply, advisorReply, searchLaptops } = await import("../src/lib/agent.js");
const { chatRoutes } = await import("../src/routes/chat.js");
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

const TOKEN = "a".repeat(32);
const FAKE_IO = { to: () => ({ emit: () => {} }), sockets: { adapter: { rooms: new Map() } } } as never;

const LAPTOPS = [
  { id: 1, name: "Dell Latitude 7300", sale_price: 47999, slug: "dell-latitude-7300", cpu: "Core i5-8350U", ram: "8GB", available: 1 },
  { id: 2, name: "HP EliteBook 840 G7", sale_price: 74999, slug: "hp-elitebook-840-g7", cpu: "Core i5-10210U", ram: "8GB", available: 2 },
];

const CONV = {
  id: 42, company_id: 1, channel: "website", status: "open", handled_by: "ai",
  visitor_id: "wtest123", customer_token: TOKEN, phone: null, topic: "general",
  context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", context_price: 47999,
  staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
  advisor_workload: null, advisor_budget: null,
  last_message: null, last_message_at: new Date(),
};

let messages: any[];
let nextMsgId: number;
let laptopRows: any[];
let lastSearchParams: unknown[] | null;

function installFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
      return [CONV] as never;
    }
    if (sql.includes("advisor_workload")) {
      if (params[0] != null) (CONV as any).advisor_workload = params[0];
      if (params[1] != null) (CONV as any).advisor_budget = params[1];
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
    if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) {
      const mx = Math.max(0, ...messages.filter((x) => x.conversation_id === 42 && x.sender === "customer").map((x) => x.id));
      return [{ mx }] as never;
    }
    if (sql.startsWith("SELECT value FROM tx_settings")) {
      if (params[1] === "bot") return [{ value: JSON.stringify({ enabled: true, delayMs: 0, instructions: "" }) }] as never;
      return [] as never;
    }
    /* searchLaptops: products JOIN tx_product_web, price-capped. */
    if (sql.includes("tx_product_web")) {
      lastSearchParams = params;
      return laptopRows as never;
    }
    if (sql.includes("UPDATE tx_messages SET delivery = 'delivered'")) return [] as never;
    return [] as never;
  });
}

function errorHandler(err: any, _req: any, reply: any) {
  if (err instanceof ZodError) return reply.status(400).send({ error: "invalid" });
  if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
  return reply.status(500).send({ error: err.message ?? "Something went wrong" });
}

async function makeApp() {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  setIO(FAKE_IO);
  await app.register(chatRoutes);
  return app;
}

const ASK_TEXT = "Mujhe laptop chahiye. Workload: Coding & business. Budget: Rs 80,000 tak.";
const AGENT_CONV = { id: 42, context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", channel: "website" };

/* ---------- the "cod" substring regression, at the agent level ---------- */
describe("agentReply — 'cod' must not match inside 'coding'", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    laptopRows = LAPTOPS;
    lastSearchParams = null;
    installFakeDb();
  });

  it("the exact final-test Ask text recommends laptops, not COD", async () => {
    const r = await agentReply(AGENT_CONV, ASK_TEXT);
    expect(r.body).not.toContain("Cash on delivery");
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.handoff).toBeUndefined();
  });

  it("a plain 'coding laptop' message also reaches recommendations", async () => {
    const r = await agentReply(AGENT_CONV, "Coding laptop chahiye under 80k");
    expect(r.body).not.toContain("Cash on delivery");
    expect(r.body).toContain("Dell Latitude 7300");
  });

  it("a genuine 'COD hai?' still gets the payment answer", async () => {
    const r = await agentReply(AGENT_CONV, "COD hai?");
    expect(r.body).toContain("Cash on delivery nahi hai");
    expect(r.body).toContain("bank transfer");
  });

  it("a genuine delivery question still gets the payment answer", async () => {
    const r = await agentReply(AGENT_CONV, "Karachi mein delivery hai?");
    expect(r.body).toContain("Cash on delivery nahi hai");
  });
});

/* ---------- advisorReply: label vs key workload, numeric budget ---------- */
describe("advisorReply — label or key workload, numeric budget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    laptopRows = LAPTOPS;
    lastSearchParams = null;
    installFakeDb();
  });

  it("label workload 'Coding & business' + Rs 80,000 recommends within budget", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "Coding & business", budget: 80000 });
    expect(r.body).toContain("Coding & business ke liye");
    expect(r.body).toContain("Rs 80,000 tak");
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.body).toContain("HP EliteBook 840 G7");
    expect(r.body).not.toContain("Cash on delivery");
    expect(r.handoff).toBeUndefined();
    /* the numeric budget drove the search (Rs 80,000 cap) */
    expect(lastSearchParams).toContain(80000);
  });

  it("key workload 'office' + Rs 80,000 also recommends", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "office", budget: 80000 });
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.handoff).toBeUndefined();
  });

  it("an odd budget (Rs 47,999) is used exactly — text parsing would miss it", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "Coding & business", budget: 47999 });
    expect(lastSearchParams).toContain(47999);
    expect(r.body).toContain("Rs 47,999 tak");
  });

  it("no laptops in budget: substantive no-stock reply + unclear handoff (staff find an option)", async () => {
    laptopRows = [];
    const r = await advisorReply(AGENT_CONV, { workload: "Coding & business", budget: 80000 });
    expect(r.body).toContain("stock mein nahi");
    expect(r.body).not.toContain("confirm kar ke batata hoon");
    expect(r.handoff).toBe("unclear");
  });

  it("searchLaptops honours an explicit maxPrice over text parsing", async () => {
    await searchLaptops("laptop 80,000", 47999);
    expect(lastSearchParams).toContain(47999);
  });
});

/* ---------- end to end: POST messages with advisor ---------- */
describe("POST /chat/conversations/:id/messages — advisor goes to recommendations first", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    messages = []; nextMsgId = 0;
    laptopRows = LAPTOPS;
    lastSearchParams = null;
    (CONV as any).advisor_workload = null;
    (CONV as any).advisor_budget = null;
    installFakeDb();
    app = await makeApp();
  });
  afterEach(async () => { await app.close(); });

  it("Ask card with label workload gets laptop recommendations, not the COD reply", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: ASK_TEXT, advisor: { workload: "Coding & business", budget: 80000 } },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.advisor).toEqual({ workload: "Coding & business", budget: 80000 });
    expect(body.replies).toHaveLength(1);
    expect(body.replies[0].body).toContain("Dell Latitude 7300");
    expect(body.replies[0].body).not.toContain("Cash on delivery");
    expect(body.replies[0].sender).toBe("ai");
  });

  it("Ask card with key workload also gets recommendations", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Mujhe laptop chahiye. Workload: office. Budget: Rs 80000 tak.", advisor: { workload: "office", budget: 80000 } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies[0].body).toContain("Dell Latitude 7300");
  });

  it("a genuine COD question without advisor still gets the payment answer", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "COD hai?" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies[0].body).toContain("Cash on delivery nahi hai");
  });

  it("a plain message without advisor is unaffected (greeting still greets)", async () => {
    const res = await app.inject({
      method: "POST", url: "/chat/conversations/42/messages",
      headers: { "x-chat-token": TOKEN },
      payload: { body: "Assalam o alaikum" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().replies[0].body).toContain("Wa alaikum assalam");
  });
});

/* Checklist 3.8 (QA 21 Nov 2026): a message typed offline is queued and
   re-sent when the network returns. If the first try reached the server
   but the reply was lost, the retry carries the same clientId and must
   NOT create a second message. */
describe("offline retry — clientId de-duplication", () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  beforeEach(async () => {
    vi.clearAllMocks();
    messages = []; nextMsgId = 0; laptopRows = LAPTOPS; lastSearchParams = null;
    installFakeDb();
    app = await makeApp();
  });
  afterEach(async () => { await app.close(); });

  it("the same clientId twice stores the message once and returns the first result", async () => {
    const send = () => app.inject({ method: "POST", url: "/chat/conversations/42/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "Offline wala message", clientId: "c_retry_000001" } });
    const a = await send();
    const b = await send();
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().message.id).toBe(a.json().message.id);
    expect(messages.filter((m) => m.sender === "customer" && m.body === "Offline wala message")).toHaveLength(1);
  });

  it("different clientIds are different messages; a malformed clientId is ignored", async () => {
    await app.inject({ method: "POST", url: "/chat/conversations/42/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "one", clientId: "c_aaaaaaaa1" } });
    await app.inject({ method: "POST", url: "/chat/conversations/42/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "two", clientId: "c_aaaaaaaa2" } });
    const bad = await app.inject({ method: "POST", url: "/chat/conversations/42/messages", headers: { "x-chat-token": TOKEN }, payload: { body: "three", clientId: "<script>" } });
    expect(bad.statusCode).toBe(201);
    expect(messages.filter((m) => m.sender === "customer").map((m) => m.body)).toEqual(["one", "two", "three"]);
  });
});
