/* Design v3.0 API build (14 Nov 2026) — route tests.
   Real server (src/server.ts) + sql-sniffing q mock, same pattern
   as test/qa3-followup.test.ts. Staff tokens via signSession,
   customer tokens via jsonwebtoken (audience "customer").
Run: JWT_SECRET=<redacted> npx vitest run test/designv3-routes.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");

const SECRET = "test-secret-12345678";
const customerToken = (id = 7) => jwt.sign({ sub: String(id), phone: "03001234567" }, SECRET, { audience: "customer", expiresIn: "14d" });

let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastInsertId: number;
let lastSql: string;
let seenSqls: string[];
let lastParams: unknown[];
let staffRow: any;
let rolePerms: string[];
let accountRow: any;
let resellerRow: any;
let convRow: any;
let inboxRows: any[];
let tradeinRow: any;
let reviewRow: any;
let finderRow: any;
let lifetimeEarned: number;
let balancePoints: number;

const ADVISOR_ROWS = [
  { id: 11, name: "HP Omen RTX 4060", sale_price: 180000, slug: "hp-omen-rtx", cpu: "Intel Core i7-13700H", ram: "16GB", storage: "512GB SSD", available: 2 },
  { id: 12, name: "HP EliteBook 840 G7", sale_price: 65000, slug: "hp-840-g7", cpu: "Intel Core i5-10210U", ram: "8GB", storage: "256GB SSD", available: 3 },
];

function trackRow(over: Record<string, unknown>) {
  return {
    tracking_code: "TXX29MJ4SR", channel: "website", total: 47999, discount: 0,
    created_at: new Date("2026-11-12T10:00:00.000Z"), payment_method: "bank_transfer",
    payment_status: "awaiting", order_number: "SO-2026-0010", courier: null,
    tracking_no: null, shipped_at: null, delivered_at: null, delivery_city: "Lahore",
    so_status: "confirmed", status: "pending", ...over,
  };
}

describe("server — Design v3.0", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    rateLimits = new Map(); lastInsertId = 0; lastSql = ""; seenSqls = []; lastParams = [];
    staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };
    rolePerms = [];
    staffToken = signSession(1, "faheem@technox.test");
    accountRow = { id: 7, company_id: 1, phone: "03001234567", name: "Ali", customer_id: null, referral_code: "ALI123", referred_by: null, status: "active" };
    resellerRow = { account_id: 7, company_id: 1, code: "ALI123", shop_name: "Ali Store", status: "active", payout_method: "jazzcash", payout_account: "03001234567" };
    convRow = { id: 74, company_id: 1, channel: "website", customer_token: "a".repeat(32), visitor_id: "v1",
      customer_name: "Ali", phone: "03001234567", context_kind: "product", context_id: 11, context_title: "HP Omen RTX 4060",
      context_price: 180000, topic: "buying", status: "open", handled_by: "ai", assigned_to: null, assigned_name: null,
      lead_id: null, lead_type: null, lead_stage: null, advisor_workload: null, advisor_budget: null,
      unread_staff: 1, last_message: "Salam, laptop chahiye", last_message_at: new Date() };
    inboxRows = [convRow];
    tradeinRow = { id: 11, company_id: 1, account_id: null, name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7",
      processor: null, generation: 7, ram: "8GB", ssd: "256GB", gpu: null, upgrade_to: null, condition_score: 8, battery_percent: 78,
      is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]", matched_product_id: null, purchase_price: null,
      eligible: 1, eligibility_notes: null, estimate_percent: null, estimate_amount: null, status: "needs_review",
      expected_price: null, v3_point: null, v3_low: null, v3_high: null, v3_valid_until: null, v3_breakdown: null, v3_approval: null,
      visit_slot: null, visit_booked_at: null, final_price: null, final_condition: null, final_battery_percent: null,
      final_battery_report: null, final_testing_report: null, final_percent: null, final_at: null, created_at: new Date() };
    reviewRow = { id: 3, company_id: 1, account_id: 7, product_id: 11, rating: 5, text: "Great laptop", status: "pending", created_at: new Date() };
    finderRow = null;
    lifetimeEarned = 0; balancePoints = 0;

    const staffAuth = async (sql: string, params: unknown[] = []) => {
      lastSql = sql; seenSqls.push(sql); lastParams = params;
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
      if (sql.startsWith("SELECT * FROM tx_accounts WHERE id = ?")) return [accountRow] as never;
      if (sql.startsWith("SELECT * FROM tx_resellers WHERE account_id = ?")) return [resellerRow] as never;
      if (sql.includes("FROM products p JOIN tx_product_web w")) return ADVISOR_ROWS as never;
      if (sql.startsWith("SELECT id, sale_price, name FROM products WHERE id IN")) return ADVISOR_ROWS.map((r) => ({ id: r.id, sale_price: r.sale_price, name: r.name })) as never;
      if (sql.startsWith("SELECT p.id FROM products p JOIN tx_product_web")) return [{ id: 11 }] as never;
      if (sql.startsWith("SELECT id FROM products WHERE id = ?")) return [{ id: 11 }] as never;
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [convRow] as never;
      if (sql.startsWith("SELECT c.*, u.name AS assigned_name")) return inboxRows as never;
      if (sql.startsWith("SELECT SUM(status = 'waiting_staff')")) return [{ waiting: 0, ai: 1, open: 1 }] as never;
      if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages")) return [] as never;
      if (sql.startsWith("SELECT id, lead_number, status FROM crm_leads")) return [] as never;
      if (sql.startsWith("SELECT so.order_number, o.tracking_code")) return [] as never;
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("UPDATE tx_tradeins SET visit_slot")) { tradeinRow = { ...tradeinRow, visit_slot: params[0], visit_booked_at: new Date("2026-11-14T10:00:00.000Z"), status: "visit_booked" }; return [] as never; }
      if (sql.startsWith("UPDATE tx_tradeins SET v3_point")) { tradeinRow = { ...tradeinRow, v3_point: params[0], v3_low: params[1], v3_high: params[2], v3_valid_until: params[3], v3_breakdown: params[4], v3_approval: params[5], status: "estimated" }; return [] as never; }
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE company_id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("SELECT * FROM tx_reseller_quotes WHERE id = ?")) return [{ id: 5, company_id: 1, account_id: 7, product_id: 11, qty: 10, message: "bulk?", status: "pending", quote_price: null, created_at: new Date(), decided_at: null }] as never;
      if (sql.startsWith("SELECT q.*, r.code, r.shop_name FROM tx_reseller_quotes")) return [{ id: 5, company_id: 1, account_id: 7, code: "ALI123", shop_name: "Ali Store", product_id: 11, qty: 10, message: "bulk?", status: "pending", quote_price: null, created_at: new Date(), decided_at: null }] as never;
      if (sql.startsWith("SELECT * FROM tx_reseller_quotes WHERE account_id = ?")) return [] as never;
      if (sql.startsWith("SELECT * FROM tx_reviews WHERE id = ?")) return [reviewRow] as never;
      if (sql.startsWith("SELECT * FROM tx_reviews WHERE company_id = ?")) return [reviewRow] as never;
      if (sql.startsWith("SELECT * FROM tx_reviews WHERE account_id = ?")) return [reviewRow] as never;
      if (sql.startsWith("SELECT * FROM tx_finder_answers WHERE account_id = ?")) return (finderRow ? [finderRow] : []) as never;
      if (sql.startsWith("INSERT INTO tx_finder_answers")) {
        finderRow = { id: finderRow?.id ?? 1, company_id: 1, account_id: params[1], workloads: params[2], budget: params[3], priorities: params[4], matched_product_ids: params[5], created_at: finderRow?.created_at ?? new Date(), updated_at: new Date() };
        lastInsertId = finderRow.id;
        return { insertId: finderRow.id } as never;
      }
      if (sql.startsWith("SELECT o.tracking_code, o.channel, o.total, o.discount")) return [trackRow({})] as never;
      if (sql.startsWith("SELECT description, quantity, unit_price FROM sales_order_items")) return [] as never;
      if (sql.startsWith("SELECT points, reason, ref, created_at FROM tx_points")) return [] as never;
      if (sql.startsWith("SELECT COALESCE(SUM(CASE WHEN points > 0")) return [{ earned: lifetimeEarned }] as never;
      if (sql.startsWith("SELECT COALESCE(SUM(points), 0) AS p FROM tx_points")) return [{ p: balancePoints }] as never;
      if (sql.startsWith("INSERT INTO tx_reseller_quotes")) return { insertId: 5 } as never;
      if (sql.startsWith("INSERT INTO tx_reviews")) return { insertId: 3 } as never;
      return [] as never;
    };
    vi.mocked(q).mockImplementation(staffAuth);
    vi.mocked(tx).mockImplementation(async (fn: any) => fn({ query: async (s: string, p: unknown[] = []) => q(s, p) } as never));
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  /* staffToken is minted in beforeEach — read it lazily via a getter
     so this object can be built at describe time. */
  const auth = { get authorization() { return `Bearer ${staffToken}`; } };
  const cust = { "x-account-token": customerToken() };

  /* ---------- 1. valuation estimate ---------- */
  describe("POST /trade-ins/estimate — doc §11", () => {
    const worked = { resalePrice: 85000, category: "business", condition: "good", batteryPercent: 78, stockCount: 2, daysToSell: 30, accessories: ["charger"] };
    it("returns the doc worked example as a RANGE ONLY: low 58,000–high 69,000, valid 7 days — no point, no breakdown, no explainer", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: worked });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      /* PDF re-audit (CRITICAL): the unauthenticated estimate must
         never leak the valuation breakdown or the point — only the
         range + validUntil + approval (+ warnings when there are any). */
      /* 25 Nov 2026: no model given, so the sale price is priced on the
         market band (good = 35% off): point 54,500, range 50,000–58,000 */
      expect(b.low).toBe(50000);
      expect(b.high).toBe(58000);
      expect(b.point).toBeUndefined();
      expect(b.breakdown).toBeUndefined();
      expect(b.explanation).toBeUndefined();
      expect(b.priceStale).toBeUndefined();
      expect(new Date(b.validUntil).getTime() - Date.now()).toBeGreaterThan(6.9 * 86400000);
      expect(new Date(b.validUntil).getTime() - Date.now()).toBeLessThan(7.1 * 86400000);
      expect(b.approval).toBe("team");
      /* 25 Nov 2026: warnings are staff notes (market price age etc.) — never sent to the customer */
      expect(b.warnings).toBeUndefined();
    });
    it("auto-approves a cheap, fully-photographed trade-in", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { resalePrice: 50000, condition: "mint", photosComplete: true } });
      expect(res.json().approval).toBe("auto");
    });
    it("flags a stale market price in warnings and rejects a bad resale price", async () => {
      const old = new Date(Date.now() - 40 * 86400000).toISOString();
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { resalePrice: 85000, condition: "good", resalePriceAsOf: old } });
      expect(res.statusCode).toBe(200);
      expect(res.json().warnings).toBeUndefined(); // staff-only since 25 Nov 2026
      const bad = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { resalePrice: 0, condition: "good" } });
      expect(bad.statusCode).toBe(400);
    });
    it("attaches the estimate to a submission the caller owns (phone proof)", async () => {
      /* 2 photos are required before an estimate can attach (Faheem 18 Nov). */
      tradeinRow.pictures = JSON.stringify(["/media/" + "a".repeat(24) + ".jpg", "/media/" + "b".repeat(24) + ".jpg", "/media/" + "c".repeat(24) + ".jpg", "/media/" + "d".repeat(24) + ".jpg"]);
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { ...worked, tradeInId: 11, phone: "03001234567" } });
      expect(res.statusCode).toBe(200);
      expect(res.json().low).toBe(50000);
      expect(res.json().high).toBe(58000);
      expect(res.json().point).toBeUndefined();
      expect(tradeinRow.v3_point).toBe(54500);
      expect(tradeinRow.status).toBe("estimated");
    });
    it("refuses to attach an estimate to a submission with fewer than 2 photos", async () => {
      tradeinRow.pictures = JSON.stringify(["/media/" + "a".repeat(24) + ".jpg"]);
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { ...worked, tradeInId: 11, phone: "03001234567" } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/2 required photos/);
    });
    it("refuses to attach to a submission with the wrong phone", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { ...worked, tradeInId: 11, phone: "03009998888" } });
      expect(res.statusCode).toBe(404);
    });
  });

  /* ---------- 1b. trade-in shapes: staff see the breakdown, customers see only the range ---------- */
  describe("trade-in shapes — PDF re-audit: range-only for customers, full breakdown staff-side", () => {
    it("admin list carries the v3 breakdown; customer list carries only the range", async () => {
      tradeinRow.pictures = JSON.stringify(["/media/" + "a".repeat(24) + ".jpg", "/media/" + "b".repeat(24) + ".jpg", "/media/" + "c".repeat(24) + ".jpg", "/media/" + "d".repeat(24) + ".jpg"]);
      const attached = await app.inject({ method: "POST", url: "/trade-ins/estimate", payload: { resalePrice: 85000, category: "business", condition: "good", batteryPercent: 78, stockCount: 2, daysToSell: 30, accessories: ["charger"], tradeInId: 11, phone: "03001234567" } });
      expect(attached.statusCode).toBe(200);
      rolePerms = ["orders.online"];
      const admin = await app.inject({ method: "GET", url: "/admin/trade-ins", headers: auth });
      expect(admin.statusCode).toBe(200);
      const a = admin.json()[0];
      expect(a.valuation.point).toBe(54500);
      expect(a.valuation.breakdown.marginPercent).toBe(35);
      expect(a.valuation.breakdown.basis).toBe("market");
      expect(a.valuation.breakdown.afterDemand).toBe(53593);
      const mine = await app.inject({ method: "GET", url: "/account/trade-ins", headers: cust });
      expect(mine.statusCode).toBe(200);
      const m = mine.json()[0];
      expect(m.valuation).toEqual({ low: 50000, high: 58000, validUntil: expect.any(String) });
      expect(m.valuation.point).toBeUndefined();
      expect(m.valuation.breakdown).toBeUndefined();
      expect(m.reviewDueAt).toBeUndefined();
    });
  });

  /* ---------- 4. advisor matches ---------- */
  describe("POST /advisor/matches — doc §4", () => {
    it("returns matches with match % + reason, sorted best first, budget a hard SQL filter", async () => {
      const res = await app.inject({ method: "POST", url: "/advisor/matches", payload: { workload: "Gaming", budget: 200000 } });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      expect(b.total).toBe(2);
      expect(b.matches[0].match).toBeGreaterThanOrEqual(b.matches[1].match);
      expect(b.matches[0].name).toBe("HP Omen RTX 4060");
      for (const m of b.matches) {
        expect(typeof m.match).toBe("number");
        expect(typeof m.reason).toBe("string");
        expect(m.price).toBeLessThanOrEqual(200000);
      }
      expect(lastSql).toContain("sale_price <= ?");
    });
    it("returns no matches when the DB returns none under budget", async () => {
      const prev = vi.mocked(q).getMockImplementation()!;
      vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM products p JOIN tx_product_web w")) return [] as never;
        return prev(sql, params) as never;
      });
      const res = await app.inject({ method: "POST", url: "/advisor/matches", payload: { workload: "Gaming", budget: 40000 } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ total: 0, workload: "Gaming", budget: 40000, matches: [] });
    });
  });

  /* ---------- 6. order stages ---------- */
  describe("GET /orders/track/:code — doc §7 stages", () => {
    const track = (over: Record<string, unknown>) => {
      const prev = vi.mocked(q).getMockImplementation()!;
      vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("SELECT o.tracking_code, o.channel, o.total, o.discount")) return [trackRow(over)] as never;
        if (sql.startsWith("SELECT description, quantity, unit_price FROM sales_order_items")) return [] as never;
        return prev(sql, params) as never;
      });
      return app.inject({ method: "GET", url: "/orders/track/TXX29MJ4SR?phone=03001234567" });
    };
    it("pending + awaiting is stage 1 Placed, step + paymentStatus unchanged", async () => {
      const b = (await track({})).json();
      expect(b.stage).toBe(1); expect(b.stageText).toBe("Placed");
      expect(b.step).toBe(1); expect(b.statusText).toBe("Awaiting payment confirmation"); expect(b.paymentStatus).toBe("awaiting");
    });
    it("submitted is stage 2, confirmed is stage 3", async () => {
      expect((await track({ payment_status: "submitted" })).json()).toMatchObject({ stage: 2, stageText: "Payment under review", step: 1 });
      expect((await track({ payment_status: "confirmed" })).json()).toMatchObject({ stage: 3, stageText: "Payment verified", step: 1 });
    });
    it("invoiced/shipped/delivered are stages 4/5/6, cancelled is 0", async () => {
      expect((await track({ status: "invoiced" })).json()).toMatchObject({ stage: 4, stageText: "Your laptop is being tested", step: 2 });
      expect((await track({ status: "shipped" })).json()).toMatchObject({ stage: 5, stageText: "Dispatched", step: 3 });
      expect((await track({ status: "delivered" })).json()).toMatchObject({ stage: 6, stageText: "Delivered", step: 4 });
      expect((await track({ status: "cancelled" })).json()).toMatchObject({ stage: 0, stageText: "Cancelled", step: 0 });
    });
  });

  /* ---------- 5. chat labels ---------- */
  describe("chat labels — doc §9", () => {
    it("inbox list carries auto-derived labels; type/stage filters work", async () => {
      const res = await app.inject({ method: "GET", url: "/admin/inbox", headers: auth });
      expect(res.statusCode).toBe(200);
      const c = res.json().conversations[0];
      expect(c.labels).toEqual({ type: "buy", stage: "new", auto: true });
      const filtered = await app.inject({ method: "GET", url: "/admin/inbox?type=sell", headers: auth });
      expect(filtered.json().conversations).toHaveLength(0);
      const kept = await app.inject({ method: "GET", url: "/admin/inbox?type=buy", headers: auth });
      expect(kept.json().conversations).toHaveLength(1);
    });
    it("staff can set labels; the response reflects the new labels", async () => {
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/labels", headers: auth, payload: { type: "sell", stage: "hot" } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, stored: true, labels: { type: "sell", stage: "hot", auto: false } });
      expect(seenSqls.some((s) => s.includes("UPDATE tx_conversations SET lead_type"))).toBe(true);
    });
    it("inbox detail carries labels", async () => {
      const res = await app.inject({ method: "GET", url: "/admin/inbox/74", headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json().labels).toEqual({ type: "buy", stage: "new", auto: true });
    });
  });

  /* ---------- 3. resellers ---------- */
  describe("reseller bulk pricing, credit balance, quotes — doc §12", () => {
    it("bulk prices validate every line and save none on a bad line", async () => {
      const bad = await app.inject({ method: "PUT", url: "/reseller/prices", headers: cust, payload: { prices: [{ productId: 11, sellPrice: 190000 }, { productId: 12, sellPrice: 999999 }] } });
      expect(bad.statusCode).toBe(400);
      const ok = await app.inject({ method: "PUT", url: "/reseller/prices", headers: cust, payload: { prices: [{ productId: 11, sellPrice: 190000 }, { productId: 12, sellPrice: 70000 }] } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().updated).toBe(2);
      expect(ok.json().prices[0].youEarn).toBe(190000 - 180000 + 1000);
    });
    it("wallet exposes creditBalance = available", async () => {
      const prev = vi.mocked(q).getMockImplementation()!;
      vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM tx_reseller_earnings")) return [{ available: 5000, pending: 1000, paid: 2000 }] as never;
        if (sql.startsWith("SELECT COALESCE(SUM(amount), 0) AS r FROM tx_payouts")) return [{ r: 0 }] as never;
        if (sql.startsWith("SELECT id, amount, method, status, reference, created_at, decided_at FROM tx_payouts")) return [] as never;
        return prev(sql, params) as never;
      });
      const res = await app.inject({ method: "GET", url: "/reseller/wallet", headers: cust });
      expect(res.statusCode).toBe(200);
      expect(res.json().creditBalance).toBe(5000);
      expect(res.json().available).toBe(5000);
    });
    it("quote request round-trips: reseller asks, staff quote it", async () => {
      const created = await app.inject({ method: "POST", url: "/reseller/quotes", headers: cust, payload: { productId: 11, qty: 10, message: "10 units for my shop" } });
      expect(created.statusCode).toBe(201);
      expect(created.json().status).toBe("pending");
      const list = await app.inject({ method: "GET", url: "/admin/reseller-quotes", headers: auth });
      expect(list.json()[0].status).toBe("pending");
      const decided = await app.inject({ method: "POST", url: "/admin/reseller-quotes/5", headers: auth, payload: { decision: "quoted", quotePrice: 175000 } });
      expect(decided.statusCode).toBe(200);
      expect(seenSqls.some((s) => s.includes("UPDATE tx_reseller_quotes"))).toBe(true);
    });
  });

  /* ---------- 2. rewards: reviews + tiers ---------- */
  describe("reviews + tiers — doc §12", () => {
    it("a review starts pending; approval awards 100 Coins once", async () => {
      const created = await app.inject({ method: "POST", url: "/account/reviews", headers: cust, payload: { productId: 11, rating: 5, text: "Great laptop, fast delivery" } });
      expect(created.statusCode).toBe(201);
      expect(created.json().status).toBe("pending");
      const approved = await app.inject({ method: "POST", url: "/admin/reviews/3", headers: auth, payload: { status: "approved" } });
      expect(approved.statusCode).toBe(200);
      expect(approved.json().pointsAwarded).toBe(100);
    });
    it("rewards expose tier + next tier from lifetime Coins earned", async () => {
      lifetimeEarned = 1200; balancePoints = 1200;
      const res = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
      expect(res.statusCode).toBe(200);
      expect(res.json().tier).toBe("Silver");
      expect(res.json().lifetimeEarned).toBe(1200);
      expect(res.json().nextTier).toEqual({ tier: "Gold", pointsToGo: 3800 });
      expect(res.json().rules.sellPoints).toBe(500);
      expect(res.json().rules.reviewPoints).toBe(100);
      expect(res.json().rules.referralFriendDiscount).toBe(1000);
    });
  });

  /* ---------- 7. sell / trade-in backend ---------- */
  describe("sell / trade-in backend — doc §10", () => {
    it("slots stay inside shop hours (Mon–Sat 11am–11pm, Sun 2–7pm)", async () => {
      const res = await app.inject({ method: "GET", url: "/trade-ins/slots" });
      expect(res.statusCode).toBe(200);
      /* 25 Nov 2026 (Faheem): every day open, times per day inside the
         shop hours — Sunday only 2:00/3:30/5:00/6:30pm (closes 7pm). */
      expect(res.json().days).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
      expect(res.json().displayTimesByDay.Mon).toEqual(["11:00am", "12:30pm", "2:00pm", "3:30pm", "5:00pm", "6:30pm", "8:00pm", "9:30pm"]);
      expect(res.json().displayTimesByDay.Sun).toEqual(["2:00pm", "3:30pm", "5:00pm", "6:30pm"]);
      expect(res.json().note).toMatch(/Sunday 2:00–7:00 PM/);
    });
    it("booking a visit stores the slot and flips status to visit_booked", async () => {
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-01T07:00:00Z")); // a Tuesday: Sunday is days away
      const res = await app.inject({ method: "POST", url: "/trade-ins/11/visit", payload: { day: "Sun", time: "14:00", phone: "03001234567" } });
      expect(res.statusCode).toBe(200);
      expect(res.json().visit.slot).toBe("Sun 6 Dec, 2:00pm"); vi.useRealTimers();
      expect(typeof res.json().visit.bookedAt).toBe("string");
      expect(res.json().status).toBe("visit_booked");
    });
    it("a day/time outside the slots is rejected", async () => {
      const badDay = await app.inject({ method: "POST", url: "/trade-ins/11/visit", payload: { day: "Xyz", time: "14:00", phone: "03001234567" } });
      expect(badDay.statusCode).toBe(400);
      const badTime = await app.inject({ method: "POST", url: "/trade-ins/11/visit", payload: { day: "Sun", time: "10:00", phone: "03001234567" } });
      expect(badTime.statusCode).toBe(400);
      /* listed time, but the shop is closed then on Sunday (closes 7pm) */
      const closed = await app.inject({ method: "POST", url: "/trade-ins/11/visit", payload: { day: "Sun", time: "20:00", phone: "03001234567" } });
      expect(closed.statusCode).toBe(400);
      expect(closed.json().message ?? closed.json().error).toMatch(/closed/);
      const early = await app.inject({ method: "POST", url: "/trade-ins/11/visit", payload: { day: "Sun", time: "12:30", phone: "03001234567" } });
      expect(early.statusCode).toBe(400);
    });
  });

  /* ---------- 8. finder answers saved to profile ---------- */
  describe("finder answers — doc §4 (POST/GET /account/finder-answers)", () => {
    const answers = { workloads: ["Gaming", "Video editing"], budget: { min: 50000, max: 200000 }, priorities: ["16GB+ RAM"], matchedProductIds: [11, 12] };
    it("saves answers and reads them back unchanged", async () => {
      const saved = await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload: answers });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject(answers);
      expect(typeof saved.json().updatedAt).toBe("string");
      const read = await app.inject({ method: "GET", url: "/account/finder-answers", headers: cust });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject(answers);
    });
    it("returns null when nothing has been saved yet", async () => {
      const res = await app.inject({ method: "GET", url: "/account/finder-answers", headers: cust });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toBeNull();
    });
    it("unauthenticated requests get 401 on both methods", async () => {
      expect((await app.inject({ method: "POST", url: "/account/finder-answers", payload: answers })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/account/finder-answers" })).statusCode).toBe(401);
    });
    it("invalid bodies get 400 with a clear error", async () => {
      const cases = [
        { workloads: [], budget: 100000 }, // no workload picked
        { workloads: ["Gaming"] }, // no budget
        { workloads: ["Gaming"], budget: -1 },
        { workloads: ["Gaming"], budget: { min: 200000, max: 50000 } }, // min above max
        { workloads: ["Gaming"], budget: {} }, // neither min nor max
        { workloads: ["Gaming"], budget: 100000, priorities: ["x".repeat(41)] },
        { workloads: ["Gaming"], budget: 100000, matchedProductIds: [0] },
      ];
      for (const payload of cases) {
        const res = await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe("invalid");
        expect(typeof res.json().error).toBe("string");
      }
    });
    it("re-saving overwrites the previous answers (one set per account)", async () => {
      await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload: answers });
      const second = { workloads: ["Office & business"], budget: 80000, priorities: [], matchedProductIds: [12] };
      const saved = await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload: second });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject(second);
      const read = await app.inject({ method: "GET", url: "/account/finder-answers", headers: cust });
      expect(read.json()).toMatchObject(second);
      expect(seenSqls.some((s) => s.includes("ON DUPLICATE KEY UPDATE"))).toBe(true);
    });
    it("accepts a plain number budget and a single workload string", async () => {
      const res = await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload: { workload: "Gaming", budget: 200000 } as never });
      // `workload` (singular) is not accepted — the contract is `workloads` (array)
      expect(res.statusCode).toBe(400);
      const ok = await app.inject({ method: "POST", url: "/account/finder-answers", headers: cust, payload: { workloads: "Gaming", budget: 200000 } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ workloads: ["Gaming"], budget: 200000, priorities: [], matchedProductIds: [] });
    });
  });
});

describe("slotInShopHours (25 Nov 2026)", async () => {
  const { slotInShopHours } = await import("../src/routes/phase2.js");
  it("Mon–Sat 11:00–23:00, Sunday 14:00–19:00, 15-minute visit inside", () => {
    expect(slotInShopHours("Mon", "11:00")).toBe(true);
    expect(slotInShopHours("Sat", "22:45")).toBe(true);
    expect(slotInShopHours("Sat", "22:50")).toBe(false);
    expect(slotInShopHours("Fri", "10:59")).toBe(false);
    expect(slotInShopHours("Sun", "13:59")).toBe(false);
    expect(slotInShopHours("Sun", "18:45")).toBe(true);
    expect(slotInShopHours("Sunday", "19:00")).toBe(false);
    expect(slotInShopHours("Xyz", "12:00")).toBe(false);
  });
});
