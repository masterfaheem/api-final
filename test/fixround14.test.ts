/* Fix round 14 (PDF pp. 10 + 13) — route + unit tests.
   Real server (src/server.ts) + sql-sniffing q mock, same pattern
   as test/designv3-routes.test.ts. Staff tokens via signSession.
Run: JWT_SECRET=<redacted> */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");
const { deriveStage, FOLLOW_UP_AFTER_MS } = await import("../src/lib/labels.js");
const { isInspectionToday, marketPriceStale } = await import("../src/routes/phase2.js");

const SECRET = "test-secret-12345678";

let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastInsertId: number;
let staffRow: any;
let rolePerms: string[];
let tradeinRow: any;
let marketRows: any[];
let marketSeq: number;
let followupCandidates: any[];
let openReminders: number[];
let convStageUpdates: number[];

function baseTradein(over: Record<string, unknown> = {}) {
  return {
    id: 11, company_id: 1, account_id: null, name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7",
    processor: null, generation: 7, ram: "8GB", ssd: "256GB", gpu: null, upgrade_to: null, condition_score: 8, battery_percent: 78,
    is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: JSON.stringify(["/media/a.jpg", "/media/b.jpg", "/media/c.jpg", "/media/d.jpg"]),
    matched_product_id: null, purchase_price: null, eligible: 1, eligibility_notes: null, estimate_percent: null, estimate_amount: null,
    status: "needs_review", expected_price: null,
    v3_point: 64500, v3_low: 59000, v3_high: 69000, v3_valid_until: new Date("2026-11-22T00:00:00.000Z"), v3_breakdown: "{}",
    v3_approval: "team", visit_slot: null, visit_booked_at: null,
    sent_low: null, sent_high: null, sent_note: null, sent_at: null,
    accepted_payout: null, offer_accepted_at: null, offer_declined_at: null,
    final_price: null, final_condition: null, final_battery_percent: null, final_battery_report: null,
    final_testing_report: null, final_percent: null, final_at: null,
    payout_method: null, payout_amount: null, payout_bonus: 0, payout_reference: null, payout_paid_at: null,
    review_due_at: null, created_at: new Date(),
    ...over,
  };
}

describe("fix round 14 — PDF pp. 10 + 13", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    rateLimits = new Map(); lastInsertId = 0;
    staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };
    rolePerms = ["orders.online", "inbox.reply"];
    staffToken = signSession(1, "faheem@technox.test");
    tradeinRow = baseTradein();
    marketRows = [];
    marketSeq = 0;
    followupCandidates = [
      { id: 74, phone: "03001234567", last_customer_at: new Date(Date.now() - 30 * 3600 * 1000) },
      { id: 75, phone: "03007654321", last_customer_at: new Date(Date.now() - 26 * 3600 * 1000) },
    ];
    openReminders = [];
    convStageUpdates = [];

    const staffAuth = async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("INSERT INTO tx_rate_limits")) {
        const [k, now, timeWindow] = params as [string, number, number];
        const row = rateLimits.get(k);
        if (!row || row.window_start_ms + timeWindow <= now) { rateLimits.set(k, { current: 1, window_start_ms: now }); lastInsertId = 1; }
        else { row.current += 1; lastInsertId = row.current; }
        return [] as never;
      }
      if (sql.startsWith("SELECT LAST_INSERT_ID()")) return [{ n: lastInsertId }] as never;
      if (sql.startsWith("SELECT current, window_start_ms FROM tx_rate_limits")) {
        const row = rateLimits.get(params[0] as string);
        return (row ? [{ current: row.current, window_start_ms: row.window_start_ms }] : []) as never;
      }
      if (sql.startsWith("SELECT 1 FROM sessions")) return [{ "1": 1 }] as never;
      if (sql.startsWith("SELECT u.id, u.company_id")) return [staffRow] as never;
      if (sql.includes("FROM role_permissions rp")) return rolePerms.map((permission_key) => ({ permission_key })) as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never;
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE company_id = ?")) {
        /* The real list filter runs in SQL — the mock honours it the
           same way, so ?status= tests prove the filter, not the mock. */
        let rows = [tradeinRow];
        if (sql.includes("payout_method IS NOT NULL")) rows = rows.filter((r) => r.payout_method != null);
        else if (sql.includes("status = 'visit_booked'")) rows = rows.filter((r) => r.status === "visit_booked");
        else if (sql.includes("status = ?")) rows = rows.filter((r) => r.status === params[1]);
        return rows as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET sent_low")) {
        tradeinRow = { ...tradeinRow, sent_low: params[0], sent_high: params[1], sent_note: params[2], sent_at: new Date(), status: "visit_booked" };
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET visit_slot")) {
        tradeinRow = { ...tradeinRow, visit_slot: params[0], visit_booked_at: new Date(), status: "visit_booked" };
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET status = 'offer_accepted'")) {
        tradeinRow = { ...tradeinRow, status: "offer_accepted", accepted_payout: params[0], offer_accepted_at: new Date() };
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET status = 'offer_declined'")) {
        tradeinRow = { ...tradeinRow, status: "offer_declined", offer_declined_at: new Date() };
        return [] as never;
      }
      if (sql.startsWith("SELECT * FROM tx_market_prices WHERE company_id = ? AND model = ?")) {
        return marketRows.filter((r) => r.model === params[1] && r.config === params[2]) as never;
      }
      if (sql.startsWith("SELECT * FROM tx_market_prices WHERE id = ?")) {
        return marketRows.filter((r) => r.id === params[0]) as never;
      }
      if (sql.startsWith("SELECT * FROM tx_market_prices WHERE company_id = ?")) return marketRows as never;
      if (sql.startsWith("INSERT INTO tx_market_prices")) {
        const [, model, config, resale_price, source, stock, as_of_date] = params as any[];
        const existing = marketRows.find((r) => r.model === model && r.config === config);
        if (existing) Object.assign(existing, { resale_price, source, stock, as_of_date, updated_at: new Date() });
        else { marketSeq += 1; marketRows.push({ id: marketSeq, company_id: 1, model, config, resale_price, source, stock, as_of_date, created_at: new Date(), updated_at: new Date() }); }
        return [] as never;
      }
      if (sql.startsWith("DELETE FROM tx_market_prices")) {
        marketRows = marketRows.filter((r) => r.id !== params[0]);
        return [] as never;
      }
      if (sql.includes("AS last_customer_at")) return followupCandidates as never;
      if (sql.startsWith("SELECT id FROM tx_followup_reminders")) {
        return openReminders.includes(params[1] as number) ? [{ id: 9 }] : [] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET lead_stage = 'follow-up'")) {
        convStageUpdates.push(params[0] as number);
        return [] as never;
      }
      if (sql.startsWith("INSERT INTO tx_followup_reminders")) {
        openReminders.push(params[1] as number);
        return [] as never;
      }
      return [] as never;
    };
    vi.mocked(q).mockImplementation(staffAuth);
    vi.mocked(tx).mockImplementation(async (fn: any) => fn({ query: async (s: string, p: unknown[] = []) => q(s, p) } as never));
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });

  afterEach(async () => { await app.close(); });

  const staff = () => ({ authorization: `Bearer ${staffToken}` });

  it("G13-2/3: approve stores an EDITED range + note and returns the sent range", async () => {
    const res = await app.inject({ method: "POST", url: "/admin/trade-ins/11/approve", headers: staff(),
      payload: { low: 58000, high: 68000, note: "Final price after inspection at shop" } });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.status).toBe("visit_booked");
    expect(d.sentRange).toEqual({ low: 58000, high: 68000, note: "Final price after inspection at shop", at: expect.any(String) });
    /* The sent range is the EDITED one; the computed v3 range stays
       visible to staff alongside it (admin shape keeps point +
       breakdown — the customer shape never carries them). */
    expect(d.valuation.low).toBe(59000);
    expect(d.valuation.high).toBe(69000);
    expect(d.valuation.point).toBe(64500);
  });

  it("G13-2/3: approve without a range sends the computed v3 range; without any valuation it 400s", async () => {
    const res = await app.inject({ method: "POST", url: "/admin/trade-ins/11/approve", headers: staff(), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().sentRange.low).toBe(59000);
    expect(res.json().sentRange.high).toBe(69000);
    tradeinRow = baseTradein({ v3_point: null, v3_low: null, v3_high: null });
    const res2 = await app.inject({ method: "POST", url: "/admin/trade-ins/11/approve", headers: staff(), payload: {} });
    expect(res2.statusCode).toBe(400);
    const res3 = await app.inject({ method: "POST", url: "/admin/trade-ins/11/approve", headers: staff(), payload: { low: 50000 } });
    expect(res3.statusCode).toBe(400);
  });

  it("G13-1: market prices start EMPTY; upsert + stale flag + delete work, no prices invented", async () => {
    const empty = await app.inject({ method: "GET", url: "/admin/market-prices", headers: staff() });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual([]);
    const up = await app.inject({ method: "POST", url: "/admin/market-prices", headers: staff(),
      payload: { model: "Dell XPS 13 9370", config: "i7 · 16/512", resalePrice: 85000, source: "Our last 5 sales", stock: 2, asOfDate: new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10) } });
    expect(up.statusCode).toBe(201);
    expect(up.json()).toMatchObject({ model: "Dell XPS 13 9370", resalePrice: 85000, source: "Our last 5 sales", stock: 2, stale: false });
    const old = await app.inject({ method: "POST", url: "/admin/market-prices", headers: staff(),
      payload: { model: "HP EliteBook 840 G8", config: "i7 · 16/512", resalePrice: 132000, source: "Market avg", stock: 11, asOfDate: "2026-09-01" } });
    expect(old.json()).toMatchObject({ stale: true });
    expect(old.json().staleDays).toBeGreaterThan(30);
    const list = await app.inject({ method: "GET", url: "/admin/market-prices", headers: staff() });
    expect(list.json()).toHaveLength(2);
    /* Same model+config upserts instead of duplicating. */
    await app.inject({ method: "POST", url: "/admin/market-prices", headers: staff(),
      payload: { model: "Dell XPS 13 9370", config: "i7 · 16/512", resalePrice: 86000, source: "Our last 5 sales", stock: 3 } });
    expect((await app.inject({ method: "GET", url: "/admin/market-prices", headers: staff() })).json()).toHaveLength(2);
    const id = up.json().id;
    const del = await app.inject({ method: "DELETE", url: `/admin/market-prices/${id}`, headers: staff() });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/admin/market-prices", headers: staff() })).json()).toHaveLength(1);
    const missing = await app.inject({ method: "DELETE", url: "/admin/market-prices/999", headers: staff() });
    expect(missing.statusCode).toBe(404);
  });

  it("G13-4: admin list filters by the new statuses", async () => {
    const all = await app.inject({ method: "GET", url: "/admin/trade-ins", headers: staff() });
    expect(all.statusCode).toBe(200);
    expect(all.json()).toHaveLength(1);
    const paid = await app.inject({ method: "GET", url: "/admin/trade-ins?status=paid", headers: staff() });
    expect(paid.json()).toHaveLength(0); // no payout recorded on this row
    tradeinRow = baseTradein({ status: "visit_booked", visit_slot: "Sun 2:00pm", payout_method: "bank", payout_amount: 66500 });
    const paid2 = await app.inject({ method: "GET", url: "/admin/trade-ins?status=paid", headers: staff() });
    expect(paid2.json()).toHaveLength(1);
    const accepted = await app.inject({ method: "GET", url: "/admin/trade-ins?status=offer_accepted", headers: staff() });
    expect(accepted.json()).toHaveLength(0);
    tradeinRow = baseTradein({ status: "offer_accepted", accepted_payout: "bank" });
    const accepted2 = await app.inject({ method: "GET", url: "/admin/trade-ins?status=offer_accepted", headers: staff() });
    expect(accepted2.json()).toHaveLength(1);
  });

  it("G13-4: inspection-today matches the slot's day token against today (PKT)", () => {
    expect(isInspectionToday("Sun 2:00pm", new Date("2026-11-15T07:00:00Z").getTime())).toBe(true); // Sun 15 Nov 2026, 12:00 PKT
    expect(isInspectionToday("Sat 2:00pm", new Date("2026-11-15T07:00:00Z").getTime())).toBe(false);
    expect(isInspectionToday("Sunday 2:00pm", new Date("2026-11-15T07:00:00Z").getTime())).toBe(true);
    expect(isInspectionToday(null)).toBe(false);
    expect(marketPriceStale("2026-11-14", 30, new Date("2026-11-15T00:00:00Z").getTime())).toEqual({ stale: false, staleDays: 1 });
    expect(marketPriceStale("2026-10-01", 30, new Date("2026-11-15T00:00:00Z").getTime()).stale).toBe(true);
    expect(marketPriceStale(null, 30)).toEqual({ stale: true, staleDays: null });
  });

  it("G12-10: GET /trade-ins/:code reads the request (phone ownership), wrong phone 404s", async () => {
    const res = await app.inject({ method: "GET", url: "/trade-ins/11?phone=03001234567" });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(11);
    expect(res.json().valuation).toEqual({ low: 59000, high: 69000, validUntil: expect.any(String) });
    const wrong = await app.inject({ method: "GET", url: "/trade-ins/11?phone=03009999999" });
    expect(wrong.statusCode).toBe(404);
    const anon = await app.inject({ method: "GET", url: "/trade-ins/11" });
    expect(anon.statusCode).toBe(404);
  });

  it("G12-10: book-visit alias validates against /trade-ins/slots and sets visit_booked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-01T07:00:00Z")); // a Tuesday: Sunday is days away
    const res = await app.inject({ method: "POST", url: "/trade-ins/11/book-visit",
      payload: { day: "Sun", time: "14:00", phone: "03001234567" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("visit_booked");
    expect(res.json().visit.slot).toBe("Sun 6 Dec, 2:00pm"); vi.useRealTimers();
    tradeinRow = baseTradein();
    const bad = await app.inject({ method: "POST", url: "/trade-ins/11/book-visit",
      payload: { day: "Sun", time: "21:30", phone: "03001234567" } });
    expect(bad.statusCode).toBe(400);
  });

  it("G12-10: accept stores the payout choice, decline records the decision; both need a final offer", async () => {
    const early = await app.inject({ method: "POST", url: "/trade-ins/11/accept", payload: { payout: "bank", phone: "03001234567" } });
    expect(early.statusCode).toBe(400); // needs_review: no final price yet
    tradeinRow = baseTradein({ status: "final", final_price: 66500, final_condition: 8, final_battery_percent: 78, final_at: new Date() });
    const acc = await app.inject({ method: "POST", url: "/trade-ins/11/accept", payload: { payout: "trade_in_credit", phone: "03001234567" } });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().status).toBe("offer_accepted");
    expect(acc.json().offer).toEqual({ decision: "accepted", payout: "trade_in_credit", at: expect.any(String) });
    tradeinRow = baseTradein({ status: "final", final_price: 66500, final_condition: 8, final_battery_percent: 78, final_at: new Date() });
    const dec = await app.inject({ method: "POST", url: "/trade-ins/11/decline", payload: { phone: "03001234567" } });
    expect(dec.statusCode).toBe(200);
    expect(dec.json().status).toBe("offer_declined");
    expect(dec.json().offer.decision).toBe("declined");
    const badPayout = await app.inject({ method: "POST", url: "/trade-ins/11/accept", payload: { payout: "crypto", phone: "03001234567" } });
    expect(badPayout.statusCode).toBe(400);
  });

  it("G10-4: follow-up sweep dry-run previews without writing; real run flags + reminds once", async () => {
    const dry = await app.inject({ method: "POST", url: "/admin/sweeps/followup?dry=1", headers: staff() });
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({ dry: true, checked: 2, flagged: 2, remindersCreated: 0 });
    expect(dry.json().conversations).toHaveLength(2);
    expect(convStageUpdates).toEqual([]);
    const run = await app.inject({ method: "POST", url: "/admin/sweeps/followup", headers: staff() });
    expect(run.json()).toMatchObject({ dry: false, checked: 2, flagged: 2, remindersCreated: 2 });
    expect(convStageUpdates).toEqual([74, 75]);
    /* Second run: both already have open reminders — nothing new. */
    const run2 = await app.inject({ method: "POST", url: "/admin/sweeps/followup", headers: staff() });
    expect(run2.json()).toMatchObject({ checked: 2, flagged: 0, remindersCreated: 0 });
  });

  it("G10-3: FOLLOW_UP_AFTER_MS is 24 hours", () => {
    expect(FOLLOW_UP_AFTER_MS).toBe(24 * 3600 * 1000);
    expect(deriveStage({ lastCustomerAt: new Date(Date.now() - 24 * 3600 * 1000 - 1000) })).toBe("follow-up");
  });
});
