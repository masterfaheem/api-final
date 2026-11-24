/* (25) live test 15 Nov 2026 — VERIFY the Rs 1,500 first-order
   discount: it did not show for the SO-2026-0017 account, but that
   account already HAD an order, so the discount correctly no longer
   applies. The question is whether a FRESH signed-in account (zero
   prior orders) gets it at checkout. These tests pin the server-side
   rule in placeOrder (orders.ts): signed-in, non-reseller, zero prior
   orders by account_id OR phone → firstOrderDiscount applies
   (Rs 1,500, or Rs 1,000 instead for a referred friend); any prior
   order → no discount. The website shows the same line from
   GET /account/me (firstOrderDiscount) and subtracts it in the
   payable, so a passing server test + the website summary line is
   the whole chain. No live order is placed for this.
Run: JWT_SECRET=<16+ chars> DB_PASSWORD=<any> npx vitest run test/first-order-discount.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { orderRoutes } = await import("../src/routes/orders.js");
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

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

const SECRET = "test-secret-12345678";
const customerToken = (id = 7) => jwt.sign({ sub: String(id), phone: "03001234567" }, SECRET, { audience: "customer", expiresIn: "14d" });

/* 0 = fresh account (no prior orders); 1 = already ordered (SO-2026-0017 case) */
let prevOrders = 0;
/* null = not referred; number = referrer account id */
let referredBy: number | null = null;

function rowsFor(sql: string): unknown {
  if (sql.startsWith("SELECT value FROM tx_settings")) return [];
  if (sql.startsWith("SELECT * FROM tx_accounts WHERE id = ?")) return [{ id: 7, company_id: 1, phone: "03001234567", name: "QA Test", customer_id: null, referral_code: "QATEST1", referred_by: referredBy, status: "active" }];
  if (sql.startsWith("SELECT COUNT(*) AS n FROM tx_online_orders WHERE company_id = ? AND (account_id = ? OR phone = ?)")) return [{ n: prevOrders }];
  if (sql.startsWith("SELECT id FROM products WHERE id = ? AND company_id = ? FOR UPDATE")) return [{ id: 11 }];
  if (sql.startsWith("SELECT p.id, p.name, p.sale_price")) return [{ id: 11, name: "Dell Latitude 7300", sale_price: 47999, available: 1 }];
  if (sql.includes("FROM customers WHERE company_id = ? AND (")) return []; // findCustomerByPhone: new customer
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
  if (sql.startsWith("INSERT INTO tx_online_orders")) return { insertId: 51 };
  if (sql.startsWith("UPDATE crm_order_handovers SET tracking_code = ?")) return { affectedRows: 1 };
  if (sql.startsWith("SELECT id FROM tx_online_orders WHERE tracking_code = ?")) return [{ id: 51 }];
  if (sql.startsWith("UPDATE tx_accounts SET customer_id = ?")) return {};
  return [];
}

const ORDER = {
  channel: "website",
  items: [{ productId: 11, qty: 1 }],
  customer: { name: "QA Test", phone: "03001234567" },
  delivery: { area: "Gulberg", city: "Lahore" },
  payment: "bank_transfer",
};

describe("POST /orders — Rs 1,500 first-order discount (25)", () => {
  beforeEach(() => {
    vi.mocked(q).mockReset();
    vi.mocked(tx).mockReset();
    prevOrders = 0;
    referredBy = null;
    vi.mocked(q).mockImplementation(async (sql: string) => rowsFor(sql) as never);
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: async (s: string, p: unknown[] = []) => [await vi.mocked(q)(s, p), undefined] } as never));
  });

  const place = async () => {
    const app = await buildApp();
    return app.inject({ method: "POST", url: "/orders", payload: ORDER, headers: { "x-account-token": customerToken() } });
  };
  /* params of the INSERT INTO tx_online_orders call: index 12 is discount */
  const onlineOrderDiscount = () => {
    const call = vi.mocked(q).mock.calls.find(([sql]) => String(sql).startsWith("INSERT INTO tx_online_orders"));
    return (call?.[1] as unknown[] | undefined)?.[12];
  };

  it("a fresh signed-in account gets Rs 1,500 off: discount 1500, payable 46,499", async () => {
    const res = await place();
    expect(res.statusCode).toBe(201);
    const b = res.json();
    expect(b.firstOrderDiscount).toBe(true);
    expect(b.discount).toBe(1500);
    expect(b.payable).toBe(46499);
    expect(onlineOrderDiscount()).toBe(1500);
  });

  it("an account with a prior order gets NO discount — the SO-2026-0017 case", async () => {
    prevOrders = 1;
    const res = await place();
    expect(res.statusCode).toBe(201);
    const b = res.json();
    expect(b.firstOrderDiscount).toBe(false);
    expect(b.discount).toBe(0);
    expect(b.payable).toBe(47999);
    expect(onlineOrderDiscount()).toBe(0);
  });

  it("a referred friend's first order gets Rs 1,000 instead of Rs 1,500", async () => {
    referredBy = 3;
    const res = await place();
    expect(res.statusCode).toBe(201);
    const b = res.json();
    expect(b.firstOrderDiscount).toBe(true);
    expect(b.discount).toBe(1000);
    expect(b.payable).toBe(46999);
  });

  it("a guest checkout (no account token) gets no first-order discount", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: ORDER });
    expect(res.statusCode).toBe(201);
    const b = res.json();
    expect(b.firstOrderDiscount).toBe(false);
    expect(b.discount).toBe(0);
    expect(b.payable).toBe(47999);
  });
});
