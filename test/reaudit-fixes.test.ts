/* PDF re-audit fixes (14 Nov 2026) — route + unit tests.
   Real server (src/server.ts) + sql-sniffing q mock, same pattern
   as test/designv3-routes.test.ts. Staff tokens via signSession,
   customer tokens via jsonwebtoken (audience "customer").
Run: JWT_SECRET=<redacted> npx vitest run test/reaudit-fixes.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";

const UPLOAD_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "technox-reaudit-"));
process.env.UPLOAD_DIR = UPLOAD_TMP;

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");
const { valueTradeIn } = await import("../src/lib/valuation.js");
const { deliveryEtaFor, orderReservationExpiresAt, sweepExpiredOrderReservations } = await import("../src/routes/orders.js");
const { sweepExpiredLeadReservations } = await import("../src/lib/reservations.js");

const SECRET = "test-secret-12345678";
const customerToken = (id = 7) => jwt.sign({ sub: String(id), phone: "03001234567" }, SECRET, { audience: "customer", expiresIn: "14d" });
const PHOTO = (c: string) => `/media/${c.repeat(24)}.jpg`;

let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastInsertId: number;
let seenSqls: string[];
let lastTradeinParams: unknown[] = [];
let staffRow: any;
let rolePerms: string[];
let accountRow: any;
let convRow: any;
let tradeinRow: any;
let reservationRow: any;

describe("server — PDF re-audit fixes", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    rateLimits = new Map(); lastInsertId = 0; seenSqls = [];
    staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };
    rolePerms = [];
    staffToken = signSession(1, "faheem@technox.test");
    accountRow = { id: 7, company_id: 1, phone: "03001234567", name: "Ali", customer_id: null, referral_code: "ALI123", referred_by: null, status: "active" };
    convRow = { id: 74, company_id: 1, channel: "website", customer_token: "a".repeat(32), visitor_id: "v1",
      customer_name: "Ali", phone: "03001234567", context_kind: "product", context_id: 11, context_title: "HP EliteBook 840 G7",
      context_price: 65000, topic: "buying", status: "open", handled_by: "ai", assigned_to: null, assigned_name: null,
      lead_id: 5, lead_type: null, lead_stage: null, advisor_workload: null, advisor_budget: null,
      unread_staff: 1, last_message: "Salam", last_message_at: new Date() };
    tradeinRow = { id: 11, company_id: 1, account_id: null, name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7",
      processor: null, generation: 7, ram: "8GB", ssd: "256GB", gpu: null, upgrade_to: null, condition_score: 8, battery_percent: 78,
      is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]", matched_product_id: null, purchase_price: 50000,
      eligible: 1, eligibility_notes: null, estimate_percent: 20, estimate_amount: 40000, status: "needs_review",
      expected_price: null, v3_point: null, v3_low: null, v3_high: null, v3_valid_until: null, v3_breakdown: null, v3_approval: null,
      visit_slot: null, visit_booked_at: null, review_due_at: null, final_price: null, final_condition: null, final_battery_percent: null,
      final_battery_report: null, final_testing_report: null, final_percent: null, final_at: null,
      payout_method: null, payout_amount: null, payout_bonus: 0, payout_reference: null, payout_paid_at: null, payout_by: null,
      created_at: new Date() };
    reservationRow = { id: 9, company_id: 1, conversation_id: 74, lead_id: 5, product_id: 11, reserved_by: 1,
      reserved_at: new Date(), expires_at: new Date(Date.now() + 24 * 3600000), released_at: null, status: "active" };

    const mock = async (sql: string, params: unknown[] = []) => {
      seenSqls.push(sql);
      if (sql.startsWith("INSERT INTO tx_tradeins")) lastTradeinParams = params;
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
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [convRow] as never;
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE company_id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("INSERT INTO tx_tradeins")) return { insertId: 11 } as never;
      if (sql.startsWith("UPDATE tx_tradeins SET final_condition")) {
        tradeinRow = { ...tradeinRow, final_condition: params[0], final_battery_percent: params[1], final_battery_report: params[2],
          final_testing_report: params[3], final_percent: params[4], final_price: params[5], final_at: new Date(), status: "final" };
        return { affectedRows: 1 } as never;
      }
      if (sql.startsWith("UPDATE tx_tradeins SET payout_method")) {
        tradeinRow = { ...tradeinRow, payout_method: params[0], payout_amount: params[1], payout_bonus: params[2],
          payout_reference: params[3], payout_paid_at: new Date() };
        return { affectedRows: 1 } as never;
      }
      if (sql.startsWith("SELECT id, name, purchase_price FROM products WHERE company_id = ?")) return [] as never;
      if (sql.startsWith("SELECT id, name FROM products WHERE id = ?")) return [{ id: 11, name: "HP EliteBook 840 G7" }] as never;
      if (sql.startsWith("SELECT id FROM products WHERE id = ?")) return [{ id: 11 }] as never;
      if (sql.startsWith("SELECT p.id, p.name,")) return [{ id: 11, name: "HP EliteBook 840 G7", available: 1 }] as never;
      if (sql.startsWith("SELECT product_id FROM tx_product_web WHERE product_id = ?")) return [] as never;
      if (sql.startsWith("SELECT images FROM tx_product_web WHERE product_id = ?")) return [{ images: JSON.stringify([PHOTO("e")]) }] as never;
      if (sql.startsWith("UPDATE tx_product_web SET featured")) return { affectedRows: 1 } as never;
      if (sql.startsWith("UPDATE tx_product_web SET images")) return { affectedRows: 1 } as never;
      if (sql.startsWith("SELECT o.tracking_code, o.channel, o.total, o.discount")) return [{
        tracking_code: "TXX29MJ4SR", channel: "website", total: 47999, discount: 0, delivery_option: "standard", delivery_fee: 500,
        reservation_expires_at: new Date(Date.now() + 20 * 3600000), created_at: new Date("2026-11-12T10:00:00.000Z"),
        payment_method: "bank_transfer", payment_status: "awaiting", order_number: "SO-2026-0010", so_status: "confirmed", status: "pending",
        courier: null, tracking_no: null, shipped_at: null, delivered_at: null, delivery_city: "Lahore",
      }] as never;
      if (sql.startsWith("SELECT description, quantity, unit_price FROM sales_order_items")) return [] as never;
      if (sql.startsWith("SELECT o.tracking_code, o.total - o.discount + o.delivery_fee")) return [{
        tracking_code: "TXX29MJ4SR", total: 48499, delivery_option: "standard", delivery_fee: 500,
        reservation_expires_at: new Date(Date.now() + 20 * 3600000), city: "Lahore", created_at: new Date("2026-11-12T10:00:00.000Z"),
        payment_status: "awaiting", order_number: "SO-2026-0010", so_status: "confirmed", status: "pending",
        courier: null, tracking_no: null, invoice_number: null, items: "HP EliteBook 840 G7",
      }] as never;
      if (sql.startsWith("SELECT o.tracking_code, o.city, so.order_number")) return [{
        tracking_code: "TXX29MJ4SR", city: "Lahore", order_number: "SO-2026-0010",
        delivered_at: new Date(Date.now() - 10 * 86400000), items: "HP EliteBook 840 G7",
      }] as never;
      if (sql.startsWith("INSERT INTO tx_web_requests")) return { insertId: 1 } as never;
      if (sql.startsWith("SELECT id FROM tx_lead_reservations WHERE company_id = ? AND conversation_id = ?")) return [] as never;
      if (sql.startsWith("INSERT INTO tx_lead_reservations")) return { insertId: 9 } as never;
      if (sql.startsWith("SELECT * FROM tx_lead_reservations WHERE id = ?")) return [reservationRow] as never;
      if (sql.startsWith("SELECT * FROM tx_lead_reservations WHERE company_id = ? AND conversation_id = ?")) return [reservationRow] as never;
      if (sql.startsWith("UPDATE tx_lead_reservations SET status = 'released'")) return { affectedRows: 1 } as never;
      if (sql.includes("FROM tx_lead_reservations WHERE company_id = ? AND status = 'active'")) return [{ id: 9 }] as never;
      if (sql.startsWith("UPDATE tx_lead_reservations SET status = 'expired'")) return { affectedRows: 1 } as never;
      if (sql.startsWith("SELECT o.id, o.sales_order_id, o.handover_id, o.tracking_code FROM tx_online_orders o")) {
        return [{ id: 3, sales_order_id: 21, handover_id: 31, tracking_code: "TXX29MJ4SR" }] as never;
      }
      if (sql.startsWith("UPDATE crm_order_handovers SET status = 'cancelled'")) return { affectedRows: 1 } as never;
      if (sql.startsWith("UPDATE sales_orders SET status = 'Cancelled'")) return { affectedRows: 1 } as never;
      if (sql.startsWith("SELECT COUNT(*) AS n")) return [{ n: 0 }] as never;
      return [] as never;
    };
    vi.mocked(q).mockImplementation(mock);
    vi.mocked(tx).mockImplementation(async (fn: any) => fn({ query: async (s: string, p: unknown[] = []) => q(s, p) } as never));
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  const auth = { get authorization() { return `Bearer ${staffToken}`; } };
  const cust = { "x-account-token": customerToken() };
  const fourPhotos = [PHOTO("a"), PHOTO("b"), PHOTO("c"), PHOTO("d")];

  /* ---------- 1. estimate leak: range-only + 2-photo gate ---------- */
  describe("estimate leak + photos", () => {
    it("POST /trade-ins rejects fewer than 2 photos and accepts 2 (recording review_due_at)", async () => {
      const body = { name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7", conditionScore: 8, pictures: [PHOTO("a")] };
      const few = await app.inject({ method: "POST", url: "/trade-ins", payload: body });
      expect(few.statusCode).toBe(400);
      expect(few.json().error).toMatch(/2 required photos/);
      const ok = await app.inject({ method: "POST", url: "/trade-ins", payload: { ...body, pictures: [PHOTO("a"), PHOTO("b")] } });
      expect(ok.statusCode).toBe(201);
      expect(ok.json().status).toBe("needs_review");
      expect(seenSqls.some((s) => s.includes("review_due_at"))).toBe(true);
    });
    /* QA 21 Nov 2026: Fair (7/10) / Rough (6/10) / weak battery used to be
       stored "rejected" the moment they were sent (customer saw "Not
       accepted" right after being shown a price range). They now go to
       the team as needs_review, flagged ineligible with the reasons. */
    it("a Fair (7/10) trade-in is not auto-rejected: needs_review, eligible 0, reason kept", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins", payload: { name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7", conditionScore: 7, batteryPercent: 60, pictures: [PHOTO("a"), PHOTO("b")] } });
      expect(res.statusCode).toBe(201);
      expect(lastTradeinParams).not.toContain("rejected");
      expect(lastTradeinParams).toContain("needs_review");
      expect(lastTradeinParams).toContain(0);
      expect(lastTradeinParams.some((v) => typeof v === "string" && v.includes("Condition is below 8/10") && v.includes("Battery health is below 70%"))).toBe(true);
    });
    it("POST /trade-ins returns the OLD-flow estimate as a range only (no percent, no breakdown)", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins", payload: { name: "Ali", phone: "03001234567", company: "HP", model: "EliteBook 840 G7", conditionScore: 8, pictures: fourPhotos } });
      expect(res.statusCode).toBe(201);
      /* mock tradeinRow carries estimate_amount 40,000: ±8% floored to Rs 1,000 → 36,000–43,000. */
      expect(res.json().estimate).toEqual({ low: 36000, high: 43000 });
      expect(res.json().estimate.percent).toBeUndefined();
      expect(res.json().estimate.breakdown).toBeUndefined();
    });
  });

  /* ---------- 3+4+5. orders: total, ETA, reservation ---------- */
  describe("orders — total, delivery ETA, 24h reservation", () => {
    it("deliveryEtaFor: Lahore within 24 hours, other cities 2–3 days, same-day Today", () => {
      expect(deliveryEtaFor("Lahore")).toBe("Within 24 hours");
      expect(deliveryEtaFor("lahore")).toBe("Within 24 hours");
      expect(deliveryEtaFor("Karachi")).toBe("2–3 days");
      expect(deliveryEtaFor("Lahore", "same_day")).toBe("Today");
    });
    it("orderReservationExpiresAt is placedAt + 24h exactly", () => {
      const placed = new Date("2026-11-14T10:00:00.000Z");
      expect(orderReservationExpiresAt(placed).getTime() - placed.getTime()).toBe(24 * 3600 * 1000);
    });
    it("/track returns deliveryEta + reservationExpiresAt and the total WITH the delivery fee", async () => {
      const res = await app.inject({ method: "GET", url: "/orders/track/TXX29MJ4SR?phone=03001234567" });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      expect(b.total).toBe(48499);
      expect(b.deliveryEta).toBe("Within 24 hours");
      expect(typeof b.reservationExpiresAt).toBe("string");
    });
    it("/account/orders total includes the delivery fee (was Rs 500 short)", async () => {
      const res = await app.inject({ method: "GET", url: "/account/orders", headers: cust });
      expect(res.statusCode).toBe(200);
      const b = res.json()[0];
      expect(b.total).toBe(48499);
      expect(b.deliveryFee).toBe(500);
      expect(b.deliveryEta).toBe("Within 24 hours");
      expect(typeof b.reservationExpiresAt).toBe("string");
    });
    it("sweepExpiredOrderReservations releases an awaiting order past its reservation", async () => {
      const out = await sweepExpiredOrderReservations(Date.now());
      expect(out).toEqual({ checked: 1, released: 1 });
      expect(seenSqls.some((s) => s.includes("reservation_expires_at"))).toBe(true);
    });
  });

  /* ---------- 6. trade-in payout ---------- */
  describe("trade-in payout", () => {
    it("final with trade-in credit pays final price + Rs 2,000 bonus; bank pays the final price as-is", async () => {
      rolePerms = ["orders.online"];
      const fin = await app.inject({ method: "POST", url: "/admin/trade-ins/11/final", headers: auth,
        payload: { conditionScore: 9, batteryPercent: 90, batteryReport: "Health 90%", testingReport: "All good", payoutMethod: "trade_in_credit", payoutReference: "CREDIT-1" } });
      expect(fin.statusCode).toBe(200);
      /* purchase 50,000, deduction 22.5% → final 38,750; +2,000 bonus → 40,750 (client figure, 22 Nov). */
      expect(fin.json().final.price).toBe(38750);
      expect(fin.json().final.payout).toMatchObject({ method: "trade_in_credit", amount: 40750, bonus: 2000, reference: "CREDIT-1" });
      expect(fin.json().final.payout.dueAt).toBeNull();
      tradeinRow = { ...tradeinRow, status: "final", final_price: 38750, final_at: new Date(), payout_method: null, payout_amount: null, payout_bonus: 0 };
      const pay = await app.inject({ method: "POST", url: "/admin/trade-ins/11/payout", headers: auth, payload: { payoutMethod: "bank", payoutReference: "BANK-REF" } });
      expect(pay.statusCode).toBe(200);
      expect(pay.json().final.payout).toMatchObject({ method: "bank", amount: 38750, bonus: 0 });
      expect(typeof pay.json().final.payout.dueAt).toBe("string");
    });
  });

  /* ---------- 7. my devices ---------- */
  describe("GET /account/devices", () => {
    it("derives devices from delivered orders with 100-day warranty from delivery, serial null", async () => {
      const res = await app.inject({ method: "GET", url: "/account/devices", headers: cust });
      expect(res.statusCode).toBe(200);
      const d = res.json()[0];
      expect(d.orderNumber).toBe("SO-2026-0010");
      expect(d.warrantyDaysLeft).toBe(90);
      expect(d.warrantyActive).toBe(true);
      expect(typeof d.warrantyExpiresAt).toBe("string");
      expect(d.serial).toBeNull();
    });
    it("unauthenticated requests get 401", async () => {
      expect((await app.inject({ method: "GET", url: "/account/devices" })).statusCode).toBe(401);
    });
  });

  /* ---------- 8. warranty claims ---------- */
  describe("warranty claims", () => {
    it("POST /web/requests accepts kind warranty with a WAR- code and CRM ticket sync", async () => {
      const res = await app.inject({ method: "POST", url: "/web/requests",
        payload: { kind: "warranty", name: "Ali", phone: "03001234567", details: { model: "HP EliteBook 840 G7", issue: "Battery drains fast" } } });
      expect(res.statusCode).toBe(201);
      expect(res.json().kind).toBe("warranty");
      expect(res.json().code).toMatch(/^WAR-/);
      /* category is inlined in the ticket SQL (internal enum), so the literal is visible there. */
      expect(seenSqls.some((s) => s.includes("INSERT INTO tickets") && s.includes("'warranty'"))).toBe(true);
    });
  });

  /* ---------- 11. charger accessory ---------- */
  describe("charger accessory", () => {
    it("valueTradeIn prices the charger bonus", () => {
      const out = valueTradeIn({ resalePrice: 100000, condition: "mint", accessories: ["charger"] });
      expect(out.breakdown.accessoriesTotal).toBe(1000);
      expect(out.breakdown.accessories).toEqual(expect.arrayContaining([
        { key: "charger", amount: 1000 },
      ]));
    });
    it("estimate accepts charger", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins/estimate",
        payload: { resalePrice: 85000, condition: "good", accessories: ["charger"] } });
      expect(res.statusCode).toBe(200);
      expect(res.json().low).toBeGreaterThan(0);
    });
  });

  /* ---------- F1. featured flag ---------- */
  describe("featured flag", () => {
    it("PUT /admin/products/:id/featured sets the flag; ?featured=true filters the catalog", async () => {
      rolePerms = ["website.catalog"];
      const set = await app.inject({ method: "PUT", url: "/admin/products/11/featured", headers: auth, payload: { featured: true } });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toEqual({ ok: true, id: 11, featured: true });
      const list = await app.inject({ method: "GET", url: "/catalog/products?featured=true" });
      expect(list.statusCode).toBe(200);
      expect(seenSqls.some((s) => s.includes("w.featured = 1"))).toBe(true);
    });
  });

  /* ---------- F2. warranty rules settings ---------- */
  describe("warranty rules settings", () => {
    it("GET /admin/settings exposes warranty rules; PUT saves claim SLA hours with history", async () => {
      rolePerms = ["orders.online"];
      const all = await app.inject({ method: "GET", url: "/admin/settings", headers: auth });
      expect(all.statusCode).toBe(200);
      expect(all.json().warranty.claimSlaHours).toBeNull();
      expect(all.json().warranty.coverageText).toMatch(/100-day/);
      const saved = await app.inject({ method: "PUT", url: "/admin/settings/warranty", headers: auth, payload: { claimSlaHours: 48 } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().claimSlaHours).toBe(48);
      const hist = await app.inject({ method: "GET", url: "/admin/settings/warranty/history", headers: auth });
      expect(hist.statusCode).toBe(200);
      expect(hist.json()).toEqual({ history: [] });
    });
  });

  /* ---------- F3. reserve unit ---------- */
  describe("reserve unit (inbox)", () => {
    it("reserve → list → release round-trips with a 24h expiry on the lead", async () => {
      rolePerms = ["inbox.reply"];
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/reserve", headers: auth, payload: { productId: 11 } });
      expect(res.statusCode).toBe(201);
      const r = res.json().reservation;
      expect(r.leadId).toBe(5);
      expect(r.productId).toBe(11);
      expect(r.status).toBe("active");
      expect(new Date(r.expiresAt).getTime() - Date.now()).toBeGreaterThan(23 * 3600000);
      const list = await app.inject({ method: "GET", url: "/admin/inbox/74/reservations", headers: auth });
      expect(list.json()).toHaveLength(1);
      const rel = await app.inject({ method: "POST", url: "/admin/inbox/74/release", headers: auth, payload: { reservationId: 9 } });
      expect(rel.json()).toEqual({ ok: true, released: 1 });
    });
    it("sweepExpiredLeadReservations expires lapsed holds", async () => {
      const out = await sweepExpiredLeadReservations(Date.now());
      expect(out).toEqual({ checked: 1, expired: 1 });
    });
  });

  /* ---------- F4. product photos ---------- */
  describe("product photos", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const boundary = "----reauditboundary";
    const multipart = (filename: string) => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    it("POST /admin/products/:id/photos uploads through the media infra and lists the photo", async () => {
      rolePerms = ["website.catalog"];
      const res = await app.inject({ method: "POST", url: "/admin/products/11/photos", headers: { ...auth, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: multipart("laptop.png") });
      expect(res.statusCode).toBe(201);
      expect(res.json().added).toHaveLength(1);
      expect(res.json().added[0]).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
      expect(fs.readdirSync(UPLOAD_TMP)).toHaveLength(1);
      expect(seenSqls.some((s) => s.includes("INSERT INTO tx_media"))).toBe(true);
    });
    it("DELETE /admin/products/:id/photos removes the URL from the listing", async () => {
      rolePerms = ["website.catalog"];
      const res = await app.inject({ method: "DELETE", url: "/admin/products/11/photos", headers: auth, payload: { url: PHOTO("e") } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, images: [] });
    });
  });
});

describe("cleanProductName (Q3)", async () => {
  const { cleanProductName, seoProductTitle } = await import("../src/lib/text.js");
  it("drops the SEO tail and keeps it for the title", () => {
    expect(cleanProductName("Dell Latitude 5400 Core i5 8th Gen – Price in Pakistan 2026")).toBe("Dell Latitude 5400 Core i5 8th Gen");
    expect(cleanProductName("HP EliteBook 840 G5 Laptop Price in Pakistan")).toBe("HP EliteBook 840 G5");
    expect(cleanProductName("Lenovo ThinkPad T480")).toBe("Lenovo ThinkPad T480");
    expect(seoProductTitle("Lenovo ThinkPad T480")).toMatch(/^Lenovo ThinkPad T480 – Price in Pakistan \d{4} \| TechnoX$/);
  });
});

describe("current year in SEO (1 Dec 2026)", async () => {
  const { withCurrentYear, seoProductTitle, currentYearPK } = await import("../src/lib/text.js");
  it("moves the Pakistan year to the running year, Pakistan time", () => {
    const ny = new Date("2026-12-31T19:30:00Z"); // 00:30 on 1 Jan 2027 in Lahore
    expect(currentYearPK(ny)).toBe(2027);
    expect(withCurrentYear("Dell 5400 – Price in Pakistan 2026 | TechnoX", ny)).toBe("Dell 5400 – Price in Pakistan 2027 | TechnoX");
    expect(withCurrentYear("Model year 2019, best in Pakistan", ny)).toBe("Model year 2019, best in Pakistan");
    expect(seoProductTitle("HP 840 G5", ny)).toBe("HP 840 G5 – Price in Pakistan 2027 | TechnoX");
  });
});

describe("visit slot dates (1 Dec 2026)", async () => {
  process.env.DB_PASSWORD ||= "x";
  const { nextSlotDate, slotDateLabel, isInspectionToday } = await import("../src/routes/phase2.js");
  it("next date in Pakistan time", () => {
    const now = Date.parse("2026-12-01T12:00:00Z"); // Tue 5:00pm PKT
    expect(slotDateLabel(nextSlotDate("Wed", "14:00", now))).toBe("2 Dec");
    expect(slotDateLabel(nextSlotDate("Tue", "20:00", now))).toBe("1 Dec");
    expect(slotDateLabel(nextSlotDate("Tue", "11:00", now))).toBe("8 Dec");
    expect(isInspectionToday("Tue 1 Dec, 8:00pm", now)).toBe(true);
    expect(isInspectionToday("Tue 8 Dec, 8:00pm", now)).toBe(false);
    expect(isInspectionToday("Tue 8:00pm", now)).toBe(true);
  });
});
