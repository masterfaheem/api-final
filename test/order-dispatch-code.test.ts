/* C-18 (live test 15 Nov 2026): Dispatch search by tracking code
   returned "No orders here" while search by order number worked.
   Root cause (API side): the CRM board searches
   crm_order_handovers.tracking_code, but POST /orders stored the TX
   code ONLY on tx_online_orders — nothing ever wrote it onto the
   handover row. placeOrder now mirrors the code onto the handover
   in the same transaction. This is the regression test: a guest
   website order must issue that UPDATE with the exact code the
   response returns.
Run: JWT_SECRET=<16+ chars> DB_PASSWORD=<any> npx vitest run test/order-dispatch-code.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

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

/* Fail the handover tracking_code UPDATE in a chosen way:
   null = works; "missing-column" = ER_BAD_FIELD_ERROR (stale DB
   without the CRM-ensured column); "boom" = any other error. */
let failHandoverCode: null | "missing-column" | "boom" = null;

function rowsFor(sql: string): unknown {
  if (sql.startsWith("SELECT value FROM tx_settings")) return [];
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
  if (sql.startsWith("UPDATE crm_order_handovers SET tracking_code = ?")) {
    if (failHandoverCode === "missing-column") {
      const e = new Error("Unknown column 'tracking_code' in 'field list'") as Error & { code?: string };
      e.code = "ER_BAD_FIELD_ERROR";
      throw e;
    }
    if (failHandoverCode === "boom") throw new Error("boom");
    return { affectedRows: 1 };
  }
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

describe("POST /orders — handover carries the tracking code (C-18)", () => {
  beforeEach(() => {
    vi.mocked(q).mockReset();
    vi.mocked(tx).mockReset();
    failHandoverCode = null;
    vi.mocked(q).mockImplementation(async (sql: string) => rowsFor(sql) as never);
    /* mysql2-style conn: query returns [rows, fields]; placeOrder's
       local one() and the `const [x] = await c.query(...)` shapes
       both rely on that tuple. The conn delegates to the same mocked
       q, so every statement (module-level or in-transaction) is
       recorded in q.mock.calls for the assertions below. */
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: async (s: string, p: unknown[] = []) => [await vi.mocked(q)(s, p), undefined] } as never));
  });

  it("mirrors the returned tracking code onto the handover row", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: ORDER });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.orderNumber).toBe("SO-2026-0015");
    expect(body.trackingCode).toMatch(/^TX[A-Z2-9]{8}$/);
    const updates = vi.mocked(q).mock.calls.filter(([sql]) => String(sql).startsWith("UPDATE crm_order_handovers SET tracking_code = ?"));
    expect(updates).toHaveLength(1);
    expect(updates[0][1]).toEqual([body.trackingCode, 41]);
  });

  it("still places the order when the handover column is missing on a stale DB", async () => {
    failHandoverCode = "missing-column";
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: ORDER });
    expect(res.statusCode).toBe(201);
    expect(res.json().trackingCode).toMatch(/^TX[A-Z2-9]{8}$/);
  });

  it("still fails loudly on an unexpected handover-update error", async () => {
    failHandoverCode = "boom";
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: ORDER });
    expect(res.statusCode).toBe(500);
  });
});
