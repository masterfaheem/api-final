/* Same-day delivery 2pm cutoff (Design v3.0 §7, "order before 2pm"):
   POST /orders must reject deliveryOption='same_day' with a 400 when
   the current time in Asia/Karachi is 2:00 PM or later. City
   validation (Lahore only) is unchanged and applies alongside the
   cutoff. Route tests with a mocked db (same pattern as
   pdf-finish.test.ts).
   PKT = UTC+5, no DST — every fixed `now` below is written in UTC
   with the intended Karachi time in a comment, e.g. 06:00Z == 11:00
   PKT, 09:00Z == 14:00 PKT.
Run: JWT_SECRET=test-secret-12345678 npx vitest run test/same-day-cutoff.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));
vi.mock("../src/lib/auth.js", () => ({ requirePerm: vi.fn(async () => ({ userId: 1, name: "Faheem" })) }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";

import Fastify from "fastify";
import { ZodError } from "zod";

/* Dynamic imports AFTER the env above: config.ts parses process.env
   at import time, and static imports are hoisted above the assignments. */
const { q, tx } = await import("../src/db.js");
const { HttpError } = await import("../src/lib/errors.js");
const { orderRoutes, resolveDeliveryOption, karachiMinutesSinceMidnight, SAME_DAY_CUTOFF_MINUTES } = await import("../src/routes/orders.js");

async function buildApp() {
  const app = Fastify();
  /* Same error mapping as src/server.ts (bare Fastify would 500 an HttpError). */
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "Please check the details", code: "invalid" });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    return reply.status(500).send({ error: "Something went wrong", code: "server_error" });
  });
  await app.register(orderRoutes);
  return app;
}

const ORDER_BODY = {
  channel: "website",
  items: [{ productId: 11, qty: 1 }],
  customer: { name: "Ali Raza", phone: "03001234567" },
  delivery: { area: "Gulberg", city: "Lahore" },
};

/* Fixed instants (UTC) and the Karachi time they represent. */
const PKT_11_00 = new Date("2026-11-14T06:00:00Z"); // 11:00 AM PKT
const PKT_13_59 = new Date("2026-11-14T08:59:00Z"); // 1:59 PM PKT
const PKT_14_00 = new Date("2026-11-14T09:00:00Z"); // 2:00 PM PKT — the cutoff, inclusive
const PKT_17_00 = new Date("2026-11-14T12:00:00Z"); // 5:00 PM PKT
const PKT_00_30 = new Date("2026-11-13T19:30:00Z"); // 12:30 AM PKT (midnight edge)
const PKT_23_30 = new Date("2026-11-14T18:30:00Z"); // 11:30 PM PKT

function expectCutoffRejection(fn: () => unknown) {
  try {
    fn();
    throw new Error("should have rejected at/after the 2pm cutoff");
  } catch (e: any) {
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(400);
    expect(e.message).toMatch(/before 2pm \(Pakistan time\)/);
  }
}

describe("karachiMinutesSinceMidnight — explicit Asia/Karachi time, not server TZ", () => {
  it("converts UTC instants to Karachi wall-clock minutes", () => {
    expect(karachiMinutesSinceMidnight(PKT_11_00)).toBe(11 * 60);
    expect(karachiMinutesSinceMidnight(PKT_13_59)).toBe(13 * 60 + 59);
    expect(karachiMinutesSinceMidnight(PKT_14_00)).toBe(14 * 60);
    expect(karachiMinutesSinceMidnight(PKT_00_30)).toBe(30);
  });
  it("the cutoff is 2:00 PM = 840 minutes", () => {
    expect(SAME_DAY_CUTOFF_MINUTES).toBe(840);
  });
});

describe("resolveDeliveryOption — 2pm cutoff (PDF §7)", () => {
  it("same_day + Lahore before 2pm PKT is accepted with fee Rs 500", () => {
    expect(resolveDeliveryOption("same_day", "Lahore", PKT_11_00)).toEqual({ deliveryOption: "same_day", deliveryFee: 500 });
    expect(resolveDeliveryOption("same_day", "Lahore", PKT_13_59)).toEqual({ deliveryOption: "same_day", deliveryFee: 500 });
  });
  it("same_day + Lahore just after midnight PKT is accepted (new day, before 2pm)", () => {
    expect(resolveDeliveryOption("same_day", "Lahore", PKT_00_30)).toEqual({ deliveryOption: "same_day", deliveryFee: 500 });
  });
  it("same_day + Lahore at exactly 2:00 PM PKT is rejected with 400", () => {
    expectCutoffRejection(() => resolveDeliveryOption("same_day", "Lahore", PKT_14_00));
  });
  it("same_day + Lahore after 2pm PKT (5pm) is rejected with 400", () => {
    expectCutoffRejection(() => resolveDeliveryOption("same_day", "Lahore", PKT_17_00));
  });
  it("same_day + non-Lahore before 2pm is still rejected by the city rule", () => {
    for (const city of ["Karachi", "Islamabad", "Rawalpindi"]) {
      try {
        resolveDeliveryOption("same_day", city, PKT_11_00);
        throw new Error(`should have rejected ${city}`);
      } catch (e: any) {
        expect(e).toBeInstanceOf(HttpError);
        expect(e.status).toBe(400);
        expect(e.message).toMatch(/Lahore only/);
      }
    }
  });
  it("same_day + non-Lahore after 2pm is rejected by the city rule first", () => {
    try {
      resolveDeliveryOption("same_day", "Karachi", PKT_17_00);
      throw new Error("should have rejected Karachi");
    } catch (e: any) {
      expect(e.status).toBe(400);
      expect(e.message).toMatch(/Lahore only/);
    }
  });
  it("standard delivery is accepted in any city at any time", () => {
    expect(resolveDeliveryOption("standard", "Karachi", PKT_17_00)).toEqual({ deliveryOption: "standard", deliveryFee: 0 });
    expect(resolveDeliveryOption("standard", "Lahore", PKT_23_30)).toEqual({ deliveryOption: "standard", deliveryFee: 0 });
    expect(resolveDeliveryOption("standard", "Islamabad", PKT_14_00)).toEqual({ deliveryOption: "standard", deliveryFee: 0 });
  });
});

describe("POST /orders — 2pm cutoff enforced before any DB work", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.useRealTimers());

  async function postSameDay(at: Date, over: Record<string, unknown> = {}) {
    /* shouldAdvanceTime: Fastify's inject needs real timer progression;
       the Date itself stays pinned by setSystemTime. */
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(at);
    const app = await buildApp();
    try {
      return await app.inject({ method: "POST", url: "/orders",
        payload: { ...ORDER_BODY, deliveryOption: "same_day", ...over } });
    } finally {
      await app.close();
    }
  }

  it("rejects same_day in Lahore at 5pm PKT with 400 and never touches the DB", async () => {
    const res = await postSameDay(PKT_17_00);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/before 2pm \(Pakistan time\)/);
    expect(vi.mocked(q)).not.toHaveBeenCalled();
    expect(vi.mocked(tx)).not.toHaveBeenCalled();
  });

  it("rejects same_day in Lahore at exactly 2:00 PM PKT with 400", async () => {
    const res = await postSameDay(PKT_14_00);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/before 2pm \(Pakistan time\)/);
  });

  it("accepts same_day in Lahore at 11am PKT (passes validation; fails later only because the mocked DB has no laptop)", async () => {
    vi.mocked(q).mockResolvedValue([]);
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: vi.fn(async () => [[]]), }));
    const res = await postSameDay(PKT_11_00);
    expect(res.statusCode).toBe(404); // product lookup: "no longer available"
    expect(res.json().error).toMatch(/no longer available/);
  });

  it("standard delivery at 5pm PKT passes the cutoff (no 400 from delivery validation)", async () => {
    vi.mocked(q).mockResolvedValue([]);
    vi.mocked(tx).mockImplementation(async (fn: any) =>
      fn({ query: vi.fn(async () => [[]]), }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(PKT_17_00);
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "POST", url: "/orders",
        payload: { ...ORDER_BODY, deliveryOption: "standard" } });
      expect(res.statusCode).toBe(404); // product lookup, not a delivery 400
      expect(res.json().error).toMatch(/no longer available/);
    } finally {
      await app.close();
    }
  });
});
