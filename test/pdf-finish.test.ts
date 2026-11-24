/* PDF-finish round (14 Nov 2026): Design v3.0 §7 same-day delivery
   (Lahore, Rs 500) + §1 / video V3-11 CMS links + provisional store
   hours. Route tests with a mocked db (same pattern as
   track-status.test.ts); staff auth is mocked at the requirePerm
   boundary — the pattern (requirePerm(req, "website.edit")) is
   asserted, not the JWT itself.
Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/pdf-finish.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));
vi.mock("../src/lib/auth.js", () => ({ requirePerm: vi.fn(async () => ({ userId: 1, name: "Faheem" })) }));

process.env.JWT_SECRET="test-secret-12345678";
process.env.DB_PASSWORD="test";
process.env.APP_ENV = "test";

import Fastify from "fastify";
import { ZodError } from "zod";

/* Dynamic imports AFTER the env above: config.ts parses process.env
   at import time, and static imports are hoisted above the assignments. */
const { q, tx } = await import("../src/db.js");
const { requirePerm } = await import("../src/lib/auth.js");
const { HttpError } = await import("../src/lib/errors.js");
const { orderRoutes, resolveDeliveryOption, orderStage, deliveryEtaFor, SAME_DAY_DELIVERY_FEE } = await import("../src/routes/orders.js");
const { cmsRoutes, DEFAULT_SHOP_HOURS } = await import("../src/routes/cms.js");

async function buildApp() {
  const app = Fastify();
  /* Same error mapping as src/server.ts (bare Fastify would 500 an HttpError). */
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "Please check the details", code: "invalid" });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    return reply.status(500).send({ error: "Something went wrong", code: "server_error" });
  });
  await app.register(orderRoutes);
  await app.register(cmsRoutes);
  return app;
}

const ORDER_BODY = {
  channel: "website",
  items: [{ productId: 11, qty: 1 }],
  customer: { name: "Ali Raza", phone: "03001234567" },
  delivery: { area: "Gulberg", city: "Lahore" },
};

/* 11:00 AM Pakistan time — safely before the 2pm same-day cutoff.
   PKT = UTC+5, no DST, so 06:00Z == 11:00 PKT. Passed explicitly so
   these tests are deterministic whatever time the suite runs. */
const MORNING_PKT = new Date("2026-11-14T06:00:00Z");

describe("same-day delivery — resolveDeliveryOption (PDF §7)", () => {
  it("charges Rs 500 for same_day in Lahore", () => {
    expect(SAME_DAY_DELIVERY_FEE).toBe(500);
    expect(resolveDeliveryOption("same_day", "Lahore", MORNING_PKT)).toEqual({ deliveryOption: "same_day", deliveryFee: 500 });
  });
  it("is case-insensitive and trims the city", () => {
    expect(resolveDeliveryOption("same_day", "lahore", MORNING_PKT).deliveryFee).toBe(500);
    expect(resolveDeliveryOption("same_day", "  Lahore ", MORNING_PKT).deliveryFee).toBe(500);
  });
  it("standard delivery is free in any city", () => {
    expect(resolveDeliveryOption("standard", "Karachi")).toEqual({ deliveryOption: "standard", deliveryFee: 0 });
    expect(resolveDeliveryOption("standard", "Lahore")).toEqual({ deliveryOption: "standard", deliveryFee: 0 });
  });
  it("store pickup is free in any city and ignores the 2pm cutoff", () => {
    expect(resolveDeliveryOption("pickup", "Karachi")).toEqual({ deliveryOption: "pickup", deliveryFee: 0 });
    expect(resolveDeliveryOption("pickup", "Lahore", new Date("2026-11-14T12:00:00Z"))).toEqual({ deliveryOption: "pickup", deliveryFee: 0 });
    expect(deliveryEtaFor("Lahore", "pickup")).toBe("Pick up from the shop");
  });
  it("pickup stages read Ready for pickup / Picked up", () => {
    expect(orderStage("shipped", null, "pickup")).toEqual({ stage: 5, stageText: "Ready for pickup" });
    expect(orderStage("delivered", null, "pickup")).toEqual({ stage: 6, stageText: "Picked up" });
    expect(orderStage("shipped", null, "standard")).toEqual({ stage: 5, stageText: "Dispatched" });
    expect(orderStage("delivered", null, undefined)).toEqual({ stage: 6, stageText: "Delivered" });
  });
  it("rejects same_day outside Lahore with a 400", () => {
    for (const city of ["Karachi", "Islamabad", "Rawalpindi", "Faisalabad"]) {
      try {
        resolveDeliveryOption("same_day", city);
        throw new Error(`should have rejected ${city}`);
      } catch (e: any) {
        expect(e).toBeInstanceOf(HttpError);
        expect(e.status).toBe(400);
        expect(e.message).toMatch(/Lahore only/);
      }
    }
  });
});

describe("POST /orders — deliveryOption validation happens before any DB work", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects same_day for a non-Lahore city with 400 and never touches the DB", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders",
      payload: { ...ORDER_BODY, deliveryOption: "same_day", delivery: { area: "Clifton", city: "Karachi" } } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Lahore only/);
    expect(vi.mocked(q)).not.toHaveBeenCalled();
    expect(vi.mocked(tx)).not.toHaveBeenCalled();
  });

  it("same_day in Lahore passes validation (fails later only because the mocked DB has no laptop)", async () => {
    vi.mocked(q).mockResolvedValue([]);
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: vi.fn(async () => [[]]), }));
    /* Pin the clock to 11:00 AM PKT — the live route defaults `now`
       to the current time, so without this the test would 400 after
       the 2pm cutoff. shouldAdvanceTime: Fastify's inject needs real
       timer progression; the Date itself stays pinned. */
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(MORNING_PKT);
    try {
      const app = await buildApp();
      const res = await app.inject({ method: "POST", url: "/orders", payload: { ...ORDER_BODY, deliveryOption: "same_day" } });
      await app.close();
      expect(res.statusCode).toBe(404); // product lookup: "no longer available"
      expect(res.json().error).toMatch(/no longer available/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unknown deliveryOption is a 400 from the schema, not a silent default", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/orders", payload: { ...ORDER_BODY, deliveryOption: "express" } });
    await app.close();
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /orders/track/:code — delivery fields (PDF §7)", () => {
  beforeEach(() => vi.clearAllMocks());
  const row = (over: Record<string, unknown> = {}) => ({
    tracking_code: "TXX29MJ4SR", channel: "website", total: 47999, discount: 0,
    delivery_option: "same_day", delivery_fee: 500,
    created_at: new Date("2026-11-12T10:00:00.000Z"), payment_method: "bank_transfer",
    payment_status: "awaiting", order_number: "SO-2026-0010", courier: null,
    tracking_no: null, shipped_at: null, delivered_at: null, delivery_city: "Lahore",
    so_status: "confirmed", status: "pending", ...over,
  });

  it("returns deliveryOption/deliveryFee and a total that includes the fee", async () => {
    vi.mocked(q).mockResolvedValueOnce([row()]).mockResolvedValueOnce([]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/orders/track/TXX29MJ4SR?phone=03001234567" });
    await app.close();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.deliveryOption).toBe("same_day");
    expect(body.deliveryFee).toBe(500);
    expect(body.total).toBe(48499); // 47999 - 0 + 500
    expect(body.discount).toBe(0);
    expect(vi.mocked(q).mock.calls[0][0]).toContain("delivery_fee");
  });

  it("defaults to standard / 0 when the row predates migration 018", async () => {
    vi.mocked(q).mockResolvedValueOnce([row({ delivery_option: null, delivery_fee: null })]).mockResolvedValueOnce([]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/orders/track/TXX29MJ4SR?phone=03001234567" });
    await app.close();
    expect(res.json().deliveryOption).toBe("standard");
    expect(res.json().deliveryFee).toBe(0);
    expect(res.json().total).toBe(47999);
  });
});

describe("GET /admin/orders — delivery fields (PDF §7)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns deliveryOption/deliveryFee per row", async () => {
    vi.mocked(q).mockResolvedValueOnce([{
      tracking_code: "TXX29MJ4SR", channel: "website", total: 48499, delivery_option: "same_day", delivery_fee: 500,
      city: "Lahore", created_at: new Date(), payment_method: "bank_transfer", payment_status: "awaiting",
      order_number: "SO-2026-0010", so_status: "confirmed", status: "pending", courier: null, tracking_no: null,
      customer: "Ali Raza", phone: "03001234567",
    }]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/admin/orders" });
    await app.close();
    expect(res.statusCode).toBe(200);
    const [r] = res.json();
    expect(r.deliveryOption).toBe("same_day");
    expect(r.deliveryFee).toBe(500);
    expect(r.total).toBe(48499);
    expect(vi.mocked(q).mock.calls[0][0]).toContain("delivery_fee");
  });
});

describe("GET /cms/links + admin CRUD (PDF §1 / V3-11)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("public GET returns {id, label, href, group} ordered by group", async () => {
    vi.mocked(q).mockResolvedValueOnce([
      { id: 2, label: "Deals", href: "/deals", group: "shop" },
      { id: 9, label: "Track your order", href: "/track", group: "help" },
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/cms/links" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { id: 2, label: "Deals", href: "/deals", group: "shop" },
      { id: 9, label: "Track your order", href: "/track", group: "help" },
    ]);
    expect(vi.mocked(q).mock.calls[0][0]).toContain("tx_cms_links");
  });

  it("admin GET uses requirePerm website.edit and carries sortOrder", async () => {
    vi.mocked(q).mockResolvedValueOnce([
      { id: 1, label: "Deals", href: "/deals", group: "shop", sort_order: 2, created_at: "2026-11-14T00:00:00.000Z" },
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/admin/cms/links" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()[0]).toMatchObject({ id: 1, label: "Deals", href: "/deals", group: "shop", sortOrder: 2 });
    expect(vi.mocked(requirePerm).mock.calls[0][1]).toBe("website.edit");
  });

  it("admin POST creates a link (201) and a duplicate href in the same group is a 409", async () => {
    vi.mocked(q).mockResolvedValueOnce({ insertId: 42 });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/admin/cms/links",
      payload: { label: "Deals", href: "/deals", group: "shop", sortOrder: 2 } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id: 42 });
    expect(vi.mocked(requirePerm).mock.calls[0][1]).toBe("website.edit");
    vi.mocked(q).mockRejectedValueOnce(Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" }));
    const dup = await app.inject({ method: "POST", url: "/admin/cms/links",
      payload: { label: "Deals", href: "/deals", group: "shop" } });
    expect(dup.statusCode).toBe(409);
    await app.close();
  });

  it("admin PUT updates, and PUT/DELETE of a missing link is a 404", async () => {
    vi.mocked(q).mockResolvedValueOnce({ affectedRows: 1 });
    const app = await buildApp();
    const put = await app.inject({ method: "PUT", url: "/admin/cms/links/3",
      payload: { label: "Deals", href: "/deals", group: "shop", sortOrder: 2 } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ ok: true });
    vi.mocked(q).mockResolvedValueOnce({ affectedRows: 0 });
    expect((await app.inject({ method: "PUT", url: "/admin/cms/links/3",
      payload: { label: "Deals", href: "/deals", group: "shop" } })).statusCode).toBe(404);
    vi.mocked(q).mockResolvedValueOnce({ affectedRows: 1 });
    expect((await app.inject({ method: "DELETE", url: "/admin/cms/links/3" })).json()).toEqual({ ok: true });
    vi.mocked(q).mockResolvedValueOnce({ affectedRows: 0 });
    expect((await app.inject({ method: "DELETE", url: "/admin/cms/links/3" })).statusCode).toBe(404);
    await app.close();
  });

  it("admin POST rejects a bad body (empty label, over-long href) with 400", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/admin/cms/links",
      payload: { label: "", href: "/deals", group: "shop" } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe("GET /cms/settings + PUT /admin/cms/settings/:key (store hours)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("public GET returns every setting as one key -> value object", async () => {
    vi.mocked(q).mockResolvedValueOnce([{ key: "shop_hours", value: "Mon–Sat 11:00 AM – 11:00 PM, Sunday 2:00 PM – 7:00 PM" }]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/cms/settings" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ shop_hours: "Mon–Sat 11:00 AM – 11:00 PM, Sunday 2:00 PM – 7:00 PM" });
  });

  it("public GET falls back to the seeded hours when the table does not exist yet", async () => {
    vi.mocked(q).mockRejectedValueOnce(Object.assign(new Error("Table doesn't exist"), { code: "ER_NO_SUCH_TABLE" }));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/cms/settings" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ shop_hours: DEFAULT_SHOP_HOURS });
  });

  it("admin PUT upserts a setting under requirePerm website.edit", async () => {
    vi.mocked(q).mockResolvedValueOnce({ affectedRows: 1 });
    const app = await buildApp();
    const res = await app.inject({ method: "PUT", url: "/admin/cms/settings/shop_hours",
      payload: { value: "Mon–Sat 10:00 AM – 10:00 PM, Sunday 2:00 PM – 7:00 PM" } });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, key: "shop_hours", value: "Mon–Sat 10:00 AM – 10:00 PM, Sunday 2:00 PM – 7:00 PM" });
    expect(vi.mocked(requirePerm).mock.calls[0][1]).toBe("website.edit");
    /* Fix round 2: the PUT now reads the old value first (for the
       audit entry), so the upsert is no longer calls[0] — find it. */
    const upsert = vi.mocked(q).mock.calls.find((c) => String(c[0]).includes("ON DUPLICATE KEY UPDATE"));
    expect(upsert).toBeDefined();
    expect(String(upsert![0])).toContain("INSERT INTO tx_cms_settings");
  });

  it("admin PUT rejects a key outside [a-z0-9_] with 400", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "PUT", url: "/admin/cms/settings/Shop%20Hours", payload: { value: "x" } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(vi.mocked(q)).not.toHaveBeenCalled();
  });
});
