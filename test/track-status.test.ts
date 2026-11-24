/* Route-level test for GET /orders/track/:code (full-test P0, 12 Nov 2026).
   Live bug: SO-2026-0010 / TXX29MJ4SR was cancelled in the CRM Sales Orders
   (sales_orders.status = 'Cancelled') but /track still returned status
   "pending" / "Order confirmed" step 1/4 plus a "Pay Rs 47,999…" block,
   because the endpoint mapped crm_order_handovers.status and the CRM
   cancel never touches the handover. The canonical status is now
   cancelled when EITHER the sales order or the handover says so, and a
   cancelled order returns no payment details at all.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/track-status.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { q } from "../src/db.js";
import { orderRoutes } from "../src/routes/orders.js";

const BASE = {
  tracking_code: "TXX29MJ4SR", channel: "website", total: 47999, discount: 0,
  created_at: new Date("2026-11-12T10:00:00.000Z"), payment_method: "bank_transfer",
  payment_status: "awaiting", order_number: "SO-2026-0010", courier: null,
  tracking_no: null, shipped_at: null, delivered_at: null, delivery_city: "Lahore",
};

async function buildApp() {
  const app = Fastify();
  await app.register(orderRoutes);
  return app;
}

/* First q call = the order row, second = its items. */
function mockOrder(row: Record<string, unknown> | null) {
  vi.mocked(q).mockResolvedValueOnce(row ? [row] : []).mockResolvedValueOnce([]);
}

async function track() {
  const app = await buildApp();
  const res = await app.inject({ method: "GET", url: "/orders/track/TXX29MJ4SR?phone=03001234567" });
  await app.close();
  return res;
}

describe("GET /orders/track/:code — cancelled status", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns cancelled with no payment block when the CRM sales order is Cancelled (handover still pending)", async () => {
    mockOrder({ ...BASE, so_status: "Cancelled", status: "pending" });
    const res = await track();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("cancelled");
    expect(body.step).toBe(0);
    expect(body.statusText).toBe("Cancelled");
    expect(body.paymentMethod).toBeNull();
    expect(body.paymentStatus).toBeNull();
    expect(body.paymentText).toBeNull();
    expect(vi.mocked(q).mock.calls[0][0]).toContain("so.status");
  });

  it("returns cancelled when the handover itself is cancelled", async () => {
    mockOrder({ ...BASE, so_status: "confirmed", status: "cancelled" });
    const res = await track();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("cancelled");
    expect(body.step).toBe(0);
    expect(body.paymentMethod).toBeNull();
    expect(body.paymentText).toBeNull();
  });

  it("keeps the existing behaviour for a pending order (payment block intact)", async () => {
    mockOrder({ ...BASE, so_status: "confirmed", status: "pending" });
    const res = await track();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("pending");
    expect(body.step).toBe(1);
    /* QA 21 Nov 2026 (BUG-14): unpaid bank transfer is not "confirmed" yet */
    expect(body.statusText).toBe("Awaiting payment confirmation");
    expect(body.paymentMethod).toBe("bank_transfer");
    expect(body.paymentStatus).toBe("awaiting");
    expect(body.paymentText).toContain("Waiting for your bank transfer");
  });

  it("keeps the existing behaviour for a confirmed payment", async () => {
    mockOrder({ ...BASE, so_status: "confirmed", status: "pending", payment_status: "confirmed" });
    const res = await track();
    expect(res.statusCode).toBe(200);
    expect(res.json().paymentText).toBe("Payment confirmed");
  });

  it("never renders a submitted screenshot as paid (Addition 2, 12 Nov 2026)", async () => {
    mockOrder({ ...BASE, so_status: "confirmed", status: "pending", payment_status: "submitted" });
    const res = await track();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("pending");
    expect(body.paymentStatus).toBe("submitted");
    expect(body.paymentText).toContain("verifying");
    expect(body.paymentText).not.toMatch(/paid/i);
    expect(body.paymentText).not.toBe("Payment confirmed");
  });

  it("still 404s for an unknown code/phone", async () => {
    mockOrder(null);
    const res = await track();
    expect(res.statusCode).toBe(404);
  });
});
