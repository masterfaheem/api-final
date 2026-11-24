/* Fix round 2 (15 Nov 2026) — tier on /account/me + business-action
   audit trail (lib/audit.ts).
   Real server (src/server.ts) + sql-sniffing q mock, same pattern
   as test/designv3-routes.test.ts. Staff tokens via signSession,
   customer tokens via jsonwebtoken (audience "customer").
Run: JWT_SECRET=<redacted>
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test-password";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");
const { logAudit } = await import("../src/lib/audit.js");

const SECRET = "test-secret-12345678";
const customerToken = (id = 7) => jwt.sign({ sub: String(id), phone: "03001234567" }, SECRET, { audience: "customer", expiresIn: "14d" });

let seenSqls: string[];
let seenParams: unknown[][];
let staffRow: any;
let accountRow: any;
let tradeinRow: any;
let reviewRow: any;
let orderRow: any;
let lifetimeEarned: number;
let balancePoints: number;
let failAudit: boolean;

const auditInserts = () => seenParams.filter((_, i) => seenSqls[i].startsWith("INSERT INTO audit_logs"));

describe("server — fix round 2: tier + audit trail", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken: string;
  const cust = { "x-account-token": customerToken() };
  const auth = { authorization: `Bearer ${""}` }; // set in beforeEach

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    seenSqls = []; seenParams = [];
    staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };
    staffToken = signSession(1, "faheem@technox.test");
    (auth as any).authorization = `Bearer ${staffToken}`;
    accountRow = { id: 7, company_id: 1, phone: "03001234567", name: "Ali", customer_id: null, referral_code: "ALI123", referred_by: null, status: "active" };
    tradeinRow = { id: 11, company_id: 1, account_id: 7, name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7",
      processor: null, generation: 7, ram: "8GB", ssd: "256GB", gpu: null, upgrade_to: null, condition_score: 8, battery_percent: 78,
      is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]", matched_product_id: null, purchase_price: 50000,
      eligible: 1, eligibility_notes: null, estimate_percent: null, estimate_amount: null, status: "needs_review",
      expected_price: null, v3_point: null, v3_low: null, v3_high: null, v3_valid_until: null, v3_breakdown: null, v3_approval: null,
      visit_slot: null, visit_booked_at: null, review_due_at: null, final_price: null, final_condition: null, final_battery_percent: null,
      final_battery_report: null, final_testing_report: null, final_percent: null, final_at: null,
      payout_method: null, payout_amount: null, payout_bonus: 0, payout_reference: null, payout_paid_at: null, payout_by: null,
      created_at: new Date() };
    reviewRow = { id: 3, company_id: 1, account_id: 7, product_id: 11, rating: 5, text: "Great laptop", status: "pending", created_at: new Date() };
    orderRow = { id: 21, company_id: 1, tracking_code: "TXSV5ZW5EG", sales_order_id: 31, handover_id: 41, customer_id: 51, account_id: 7,
      payment_method: "bank_transfer", payment_status: "submitted", total: 47999, discount: 0, delivery_fee: 0,
      order_number: "SO-2026-0017", reseller_id: null, points_used: 0 };
    lifetimeEarned = 0; balancePoints = 0; failAudit = false;

    const mock = async (sql: string, params: unknown[] = []) => {
      seenSqls.push(sql); seenParams.push(params);
      if (failAudit && sql.startsWith("INSERT INTO audit_logs")) throw new Error("Table 'technox_crm.audit_logs' doesn't exist");
      if (sql.startsWith("SELECT 1 FROM sessions")) return [{ "1": 1 }] as never;
      if (sql.startsWith("SELECT u.id, u.company_id")) return [staffRow] as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never;
      if (sql.startsWith("SELECT * FROM tx_accounts WHERE id = ?")) return [accountRow] as never;
      if (sql.startsWith("SELECT r.code, r.status FROM tx_resellers")) return [] as never;
      if (sql.startsWith("SELECT COUNT(*) AS n FROM tx_online_orders")) return [{ n: 1 }] as never;
      if (sql.startsWith("SELECT COALESCE(SUM(CASE WHEN points > 0")) return [{ earned: lifetimeEarned }] as never;
      if (sql.startsWith("SELECT COALESCE(SUM(points), 0) AS p FROM tx_points")) return [{ p: balancePoints }] as never;
      if (sql.startsWith("SELECT * FROM tx_reviews WHERE id = ?")) return [reviewRow] as never;
      if (sql.startsWith("UPDATE tx_reviews SET status")) { reviewRow = { ...reviewRow, status: params[0] }; return [] as never; }
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("SELECT id, purchase_price, sale_price FROM products WHERE id = ?")) return [{ id: 11, purchase_price: 50000, sale_price: 54999 }] as never;
      if (sql.startsWith("UPDATE tx_tradeins SET matched_product_id")) {
        tradeinRow = { ...tradeinRow, matched_product_id: params[0], purchase_price: params[1], estimate_percent: params[2], estimate_amount: params[3], status: params[4] };
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET final_condition")) {
        tradeinRow = { ...tradeinRow, final_condition: params[0], final_battery_percent: params[1], final_price: params[5], status: "final" };
        return [] as never;
      }
      if (sql.startsWith("SELECT o.*, so.order_number FROM tx_online_orders")) return [orderRow] as never;
      if (sql.startsWith("SELECT value FROM tx_cms_settings")) return [] as never;
      return [] as never;
    };
    vi.mocked(q).mockImplementation(mock);
    /* c.query must mimic mysql2: [rows, fields] — orders.ts `one()`
       reads [0][0] off it, so bare rows would 404 every tx read. */
    vi.mocked(tx).mockImplementation(async (fn: any) => fn({ query: async (s: string, p: unknown[] = []) => [await q(s, p), []] } as never));
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });

  afterEach(async () => { await app.close(); });

  /* ---------- item 2: tier on /account/me ---------- */
  describe("tier — /account/me carries the same tier as /account/rewards", () => {
    it("Silver at 1,200 lifetime Coins, on both endpoints", async () => {
      lifetimeEarned = 1200; balancePoints = 1200;
      const me = await app.inject({ method: "GET", url: "/account/me", headers: cust });
      expect(me.statusCode).toBe(200);
      expect(me.json().tier).toBe("Silver");
      expect(me.json().lifetimeEarned).toBe(1200);
      expect(me.json().nextTier).toEqual({ tier: "Gold", pointsToGo: 3800 });
      const rw = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
      expect(rw.json().tier).toBe("Silver");
      expect(rw.json().nextTier).toEqual({ tier: "Gold", pointsToGo: 3800 });
    });

    it("Ali live case: 579 lifetime Coins is below Silver (1,000) — tier null, 421 to go", async () => {
      lifetimeEarned = 579; balancePoints = 579;
      const me = await app.inject({ method: "GET", url: "/account/me", headers: cust });
      expect(me.statusCode).toBe(200);
      expect(me.json().points).toBe(579);
      expect(me.json().tier).toBeNull();
      expect(me.json().lifetimeEarned).toBe(579);
      expect(me.json().nextTier).toEqual({ tier: "Silver", pointsToGo: 421 });
    });
  });

  /* ---------- item 5: audit trail ---------- */
  describe("audit — business actions write audit_logs rows", () => {
    it("payment confirm writes payment_confirm with order + amount", async () => {
      const res = await app.inject({ method: "POST", url: "/admin/orders/TXSV5ZW5EG/confirm-payment", headers: auth, payload: {} });
      expect(res.statusCode).toBe(200);
      expect(res.json().paymentStatus).toBe("confirmed");
      const rows = auditInserts();
      expect(rows.length).toBe(1);
      expect(rows[0][2]).toBe("payment_confirm");
      expect(rows[0][3]).toBe("order");
      expect(rows[0][1]).toBe(1); // staff user Faheem
      expect(JSON.parse(rows[0][6] as string)).toMatchObject({ trackingCode: "TXSV5ZW5EG", orderNumber: "SO-2026-0017", amount: 47999 });
    });

    it("review approve / reject write review_approve / review_reject", async () => {
      const ok = await app.inject({ method: "POST", url: "/admin/reviews/3", headers: auth, payload: { status: "approved" } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().pointsAwarded).toBe(100);
      expect(auditInserts()[0][2]).toBe("review_approve");
      expect(auditInserts()[0][3]).toBe("review");

      reviewRow = { ...reviewRow, status: "pending" };
      const no = await app.inject({ method: "POST", url: "/admin/reviews/3", headers: auth, payload: { status: "rejected" } });
      expect(no.statusCode).toBe(200);
      expect(no.json().pointsAwarded).toBe(0);
      expect(auditInserts()[1][2]).toBe("review_reject");
    });

    it("trade-in match on an ineligible laptop writes tradein_reject (the reject decision)", async () => {
      tradeinRow = { ...tradeinRow, eligible: 0 };
      const res = await app.inject({ method: "POST", url: "/admin/trade-ins/11/match", headers: auth, payload: { productId: 11 } });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("rejected");
      expect(auditInserts()[0][2]).toBe("tradein_reject");
      expect(auditInserts()[0][3]).toBe("tradein");
    });

    it("trade-in match on an eligible laptop writes tradein_match", async () => {
      const res = await app.inject({ method: "POST", url: "/admin/trade-ins/11/match", headers: auth, payload: { productId: 11 } });
      expect(res.statusCode).toBe(200);
      expect(auditInserts()[0][2]).toBe("tradein_match");
    });

    it("trade-in final writes tradein_final with the final price", async () => {
      const res = await app.inject({ method: "POST", url: "/admin/trade-ins/11/final", headers: auth,
        payload: { conditionScore: 8, batteryPercent: 78, batteryReport: "holds charge", testingReport: "all good" } });
      expect(res.statusCode).toBe(200);
      expect(auditInserts()[0][2]).toBe("tradein_final");
      expect(JSON.parse(auditInserts()[0][6] as string).finalPrice).toBeGreaterThan(0);
    });

    it("hours change writes cms_settings_change with key shop_hours + old/new", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/cms/settings/shop_hours", headers: auth,
        payload: { value: "Mon–Sat 11:00 AM – 11:00 PM, Sunday 2:00 PM – 7:00 PM" } });
      expect(res.statusCode).toBe(200);
      const rows = auditInserts();
      expect(rows.length).toBe(1);
      expect(rows[0][2]).toBe("cms_settings_change");
      expect(JSON.parse(rows[0][6] as string)).toMatchObject({ key: "shop_hours" });
    });

    it("rewards settings change writes settings_change (covers tier thresholds)", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/settings/rewards", headers: auth, payload: { tierSilverAt: 500 } });
      expect(res.statusCode).toBe(200);
      expect(res.json().tierSilverAt).toBe(500);
      expect(auditInserts()[0][2]).toBe("settings_change");
      expect(JSON.parse(auditInserts()[0][6] as string).key).toBe("rewards");
    });

    it("a failed audit insert never fails the business action (best-effort)", async () => {
      failAudit = true;
      const res = await app.inject({ method: "POST", url: "/admin/reviews/3", headers: auth, payload: { status: "approved" } });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("approved");
    });
  });

  /* ---------- lib/audit unit ---------- */
  describe("logAudit helper", () => {
    it("writes company_id + action + entity + JSON values", async () => {
      await logAudit({ userId: 1, action: "payment_confirm", entityType: "order", entityId: 21,
        oldValues: { paymentStatus: "awaiting" }, newValues: { paymentStatus: "confirmed" }, ip: "127.0.0.1", userAgent: "test" });
      const rows = auditInserts();
      expect(rows.length).toBe(1);
      expect(rows[0][0]).toBe(1); // company_id
      expect(rows[0][2]).toBe("payment_confirm");
      expect(JSON.parse(rows[0][5] as string)).toEqual({ paymentStatus: "awaiting" });
    });

    it("never throws when the table is missing", async () => {
      failAudit = true;
      await expect(logAudit({ action: "payment_confirm" })).resolves.toBeUndefined();
    });
  });
});
