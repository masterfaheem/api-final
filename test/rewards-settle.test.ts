/* (24) live test 15 Nov 2026 — NO Coins credited on delivery.
   SO-2026-0017 was Delivered 02:41 PKT and /account still showed
   Coins 0 minutes later; CRM Referral Rewards: 0 awarded all time.
   Root causes found in code:
   (a) settle() only ran on an HOURLY setInterval (server.ts) plus
       manual `npm run settle` — F-23 had removed the settle-on-read,
       so a delivery credited up to an hour late, and a process
       restart (the live host restarts often — 120-process ceiling)
       resets the timer, so it could lag indefinitely.
   (b) settle()'s credit query required o.account_id IS NOT NULL —
       a guest order later claimed by phone (the /account reads match
       by account_id OR phone) earned NOTHING, forever.
   Fix: settle() resolves the earning account by phone when
   account_id is NULL, and GET /account/me + /account/rewards settle
   lazily on read (idempotent INSERT IGNORE / uq_once, failures never
   break the read). These tests prove the read triggers the credit,
   the credit covers phone-linked orders, and a re-run cannot
   double-credit (same INSERT IGNORE, stable ref = tracking code).
   Update 1 (02:54 PKT): the Completed test proved a second gap —
   a CRM-entered review ("Add Review" on the dispatch board) never
   touched tx_reviews, the only review-credit path, so it paid 0.
   settle() now credits handover reviews too (ref
   `review-handover-<id>`). A completed order also read "Delivered"
   everywhere customer-facing; its status text is now "Completed"
   (journey stage stays 6 "Delivered").
Run: JWT_SECRET=<16+ chars> DB_PASSWORD=<any> npx vitest run test/rewards-settle.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

const { q } = await import("../src/db.js");

const SECRET = "test-secret-12345678";
const customerToken = (id = 7) => jwt.sign({ sub: String(id), phone: "03001234567" }, SECRET, { audience: "customer", expiresIn: "14d" });

const accountRow = { id: 7, company_id: 1, phone: "03001234567", name: "Ali", customer_id: null, referral_code: "ALI123", referred_by: null, status: "active" };

let seenSqls: string[];
/* Fail ONLY the settle credit INSERTs (simulates a settle error) —
   the read's own SELECTs must still work, proving the try/catch. */
let failSettleInserts = false;

function rowsFor(sql: string): unknown {
  if (sql.startsWith("SELECT value FROM tx_settings")) return [];
  if (sql.startsWith("SELECT * FROM tx_accounts WHERE id = ?")) return [accountRow];
  if (sql.startsWith("SELECT r.code, r.status FROM tx_resellers")) return [];
  if (sql.startsWith("SELECT COUNT(*) AS n FROM tx_online_orders WHERE account_id = ? OR phone = ?")) return [{ n: 1 }];
  if (sql.startsWith("SELECT points, reason, ref, created_at FROM tx_points")) return [];
  if (sql.startsWith("SELECT COALESCE(SUM(CASE WHEN points > 0")) return [{ earned: 0 }];
  if (sql.startsWith("SELECT COALESCE(SUM(points), 0) AS p FROM tx_points")) return [{ p: 0 }];
  if (sql.startsWith("SELECT o.tracking_code, o.total - o.discount")) return [{
    tracking_code: "TX8RWG99MK", total: 47999, delivery_option: "standard", delivery_fee: 0,
    reservation_expires_at: null, city: "Lahore", created_at: new Date("2026-11-15T02:00:00.000Z"),
    payment_status: "confirmed", order_number: "SO-2026-0017", so_status: "confirmed",
    status: "completed", courier: "TCS", tracking_no: "TEST-CN-0017", invoice_number: "TX-INV-000011",
    items: "Dell Latitude 7300",
  }];
  if (sql.startsWith("INSERT IGNORE INTO tx_points")) {
    if (failSettleInserts) throw new Error("settle boom");
    return [];
  }
  return [];
}

describe("rewards settle — delivery credit (24)", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  const cust = { "x-account-token": customerToken() };

  beforeEach(async () => {
    vi.clearAllMocks();
    failSettleInserts = false;
    seenSqls = [];
    vi.mocked(q).mockImplementation(async (sql: string) => {
      seenSqls.push(sql);
      return rowsFor(sql) as never;
    });
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  const orderCreditSqls = () =>
    seenSqls.filter((s) => s.startsWith("INSERT IGNORE INTO tx_points") && s.includes("'order'"));
  const reviewCreditSqls = () =>
    seenSqls.filter((s) => s.startsWith("INSERT IGNORE INTO tx_points") && s.includes("'review'"));

  it("GET /account/rewards settles on read: the delivered-order credit runs", async () => {
    const res = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    expect(res.statusCode).toBe(200);
    const credits = orderCreditSqls();
    expect(credits).toHaveLength(1);
    /* fires on Delivered AND Completed — never waits for Completed */
    expect(credits[0]).toContain("h.status IN ('delivered','completed')");
    /* 1 Coin per Rs 100 spent, from the configured rules */
    expect(credits[0]).toContain("FLOOR((o.total - o.discount) / 100 * ?)");
    expect(credits[0]).toContain("'order'");
  });

  it("the credit covers phone-linked orders, not just account_id orders", async () => {
    const res = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    expect(res.statusCode).toBe(200);
    const credits = orderCreditSqls();
    expect(credits).toHaveLength(1);
    /* a guest order claimed by phone earns via the tx_accounts join */
    expect(credits[0]).toContain("LEFT JOIN tx_accounts a ON a.company_id = o.company_id AND a.phone = o.phone");
    expect(credits[0]).toContain("COALESCE(o.account_id, a.id)");
    expect(credits[0]).not.toContain("o.account_id IS NOT NULL");
  });

  it("a repeat read re-issues the SAME idempotent credit — it cannot double-award", async () => {
    await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    const first = orderCreditSqls();
    await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    const both = orderCreditSqls();
    expect(both).toHaveLength(2);
    expect(both[1]).toBe(first[0]);
    /* INSERT IGNORE + uq_once (account_id, reason, ref) + the stable
       tracking-code ref: the second run inserts 0 rows. No plain
       INSERT into tx_points anywhere on this read. */
    expect(seenSqls.filter((s) => s.startsWith("INSERT INTO tx_points"))).toHaveLength(0);
    expect(both[0]).toContain("o.tracking_code");
  });

  it("GET /account/me settles on read too — the Coins shown there are current", async () => {
    const res = await app.inject({ method: "GET", url: "/account/me", headers: cust });
    expect(res.statusCode).toBe(200);
    expect(orderCreditSqls()).toHaveLength(1);
  });

  it("a settle failure never breaks the rewards read", async () => {
    failSettleInserts = true;
    const res = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    expect(res.statusCode).toBe(200);
    expect(res.json().points).toBe(0);
    expect(res.json().history).toEqual([]);
  });

  /* (24) update 1 — the CRM-entered 5-star review on SO-2026-0017
     paid 0 Coins: the only review credit lived on the
     customer-submitted tx_reviews approval path. settle() now also
     credits a handover review (rating recorded, order delivered or
     completed). */
  it("GET /account/rewards settles a CRM-entered handover review: 100 Coins, stable handover ref", async () => {
    const res = await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    expect(res.statusCode).toBe(200);
    const credits = reviewCreditSqls();
    expect(credits).toHaveLength(1);
    expect(credits[0]).toContain("h.status IN ('delivered','completed')");
    expect(credits[0]).toContain("h.review_rating IS NOT NULL");
    /* ref review-handover-<id>: a different namespace from the
       customer-review ref review-<tx_reviews id>, so the two
       channels never collide on uq_once. */
    expect(credits[0]).toContain("CONCAT('review-handover-', h.id)");
    expect(credits[0]).toContain("'review'");
  });

  it("a repeat read re-issues the SAME review credit — it cannot double-pay", async () => {
    await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    const first = reviewCreditSqls();
    await app.inject({ method: "GET", url: "/account/rewards", headers: cust });
    const both = reviewCreditSqls();
    expect(both).toHaveLength(2);
    expect(both[1]).toBe(first[0]);
  });

  /* (24) update 1 — a completed order read "Delivered" everywhere
     customer-facing, exactly like a merely-delivered one. The
     journey stage stays 6 "Delivered" (the PDF journey ends at
     delivery); the status text now says "Completed". */
  it("GET /account/orders shows a completed order as Completed (stage still Delivered)", async () => {
    const res = await app.inject({ method: "GET", url: "/account/orders", headers: cust });
    expect(res.statusCode).toBe(200);
    const [o] = res.json();
    expect(o.orderNumber).toBe("SO-2026-0017");
    expect(o.status).toBe("completed");
    expect(o.statusText).toBe("Completed");
    expect(o.stage).toBe(6);
    expect(o.stageText).toBe("Delivered");
  });
});
