/* QA fixes — 14 Nov 2026 consolidated report (fix/designv3-api).
   P1-9 web/request kinds, P2-12 honest OTP, P2-8 sell intent,
   P2-11 lazy (deferred) chat creation, inspection report (017).
   Real server (src/server.ts) + sql-sniffing q mock, same pattern
   as test/designv3-routes.test.ts. Staff tokens via signSession.
Run: JWT_SECRET=<redacted>
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET="qa-fixes-secret-2026";
process.env.DB_PASSWORD="x";
process.env.APP_ENV = "test";

const { q, tx } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");
const { agentReply } = await import("../src/lib/agent.js");
const { rewriteBannerPrice } = await import("../src/routes/cms.js");
const { DEFAULTS } = await import("../src/lib/settings.js");

const SECRET = "test-secret-12345678";

let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastInsertId: number;
let seenSqls: string[];
let webRows: any[];
let convRow: any;
let msgId: number;
let productWeb: any;
let siteSettingsRow: any;

const CONV = (over: Record<string, unknown> = {}) => ({
  id: 99, company_id: 1, channel: "website", customer_token: "b".repeat(32), visitor_id: "v-defer-1",
  customer_name: null, phone: null, context_kind: null, context_id: null, context_title: null,
  context_price: null, topic: null, status: "open", handled_by: "ai", assigned_to: null,
  lead_id: null, lead_type: null, lead_stage: null, advisor_workload: null, advisor_budget: null,
  unread_staff: 0, last_message: null, last_message_at: new Date(), staff_seen_id: 0,
  customer_seen_id: 0, staff_last_seen_at: null, ...over,
});

describe("QA fixes 14 Nov 2026", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    rateLimits = new Map(); lastInsertId = 0; seenSqls = []; webRows = []; convRow = null; msgId = 500; siteSettingsRow = null;
    productWeb = { product_id: 11, company_id: 1, slug: "dell-latitude-7300", published: 1, grade: null, battery_health: null, inspection_date: null, inspection_checks: null };
    staffToken = signSession(1, "faheem@technox.test");
    const staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };

    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      seenSqls.push(sql);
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
      if (sql.includes("FROM role_permissions rp")) return [] as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) return (siteSettingsRow ? [siteSettingsRow] : []) as never;
      if (sql.includes("MIN(p.sale_price)")) return [{ cheapest: 51999 }] as never;
      /* web requests */
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS tx_web_requests")) return [] as never;
      if (sql.startsWith("INSERT INTO tx_web_requests")) {
        const row = { id: webRows.length + 1, company_id: params[0], code: params[1], kind: params[2], name: params[3], phone: params[4], product_id: params[5], details: params[6], crm_sync_status: params[7] ?? "not_applicable", status: "new", created_at: new Date(), updated_at: new Date(), crm_synced_at: null, crm_sync_error: null };
        webRows.push(row); lastInsertId = row.id; return { insertId: row.id } as never;
      }
      if (sql.startsWith("SELECT * FROM tx_web_requests WHERE company_id = ? AND code = ?")) return webRows.filter((r) => r.code === params[1]) as never;
      if (sql.startsWith("SELECT * FROM tx_web_requests WHERE")) return webRows as never;
      /* OTP */
      if (sql.startsWith("SELECT COUNT(*) AS n FROM tx_otps")) return [{ n: 0 }] as never;
      if (sql.startsWith("INSERT INTO tx_otps")) return [] as never;
      /* conversations */
      /* 24 Nov 2026: the dedupe now also reads lead_type (one chat per department) */
      if (sql.startsWith("SELECT id FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?") || sql.startsWith("SELECT id, lead_type FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return (convRow ? [convRow] : []) as never;
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return (convRow ? [convRow] : []) as never;
      if (sql.startsWith("INSERT INTO tx_conversations")) {
        convRow = CONV({ id: 99, channel: params[1], visitor_id: params[4], customer_token: params[3], topic: params[11] });
        lastInsertId = 99; return { insertId: 99 } as never;
      }
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return (convRow && convRow.id === params[0] ? [convRow] : []) as never;
      if (sql.startsWith("SELECT customer_token FROM tx_conversations WHERE id = ?")) return (convRow ? [{ customer_token: convRow.customer_token }] : []) as never;
      if (sql.startsWith("UPDATE tx_conversations SET advisor_workload")) return [] as never;
      if (sql.startsWith("UPDATE tx_conversations SET last_message")) return [] as never;
      if (sql.startsWith("UPDATE tx_conversations SET status = 'waiting_staff'")) { if (convRow) convRow.status = "waiting_staff"; return [] as never; }
      if (sql.startsWith("UPDATE tx_conversations SET topic = CASE")) {
        const [topic, id] = params as [string | null, number];
        if (convRow?.id === id && convRow.topic !== "order" && convRow.topic !== "support") convRow.topic = topic ?? convRow.topic;
        return [] as never;
      }
      if (sql.startsWith("UPDATE tx_conversations SET topic")) return [] as never;
      if (sql.startsWith("INSERT INTO tx_messages")) { msgId += 1; lastInsertId = msgId; return { insertId: msgId } as never; }
      if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages m")) {
        return [{ id: msgId, sender: "customer", staff_name: null, body: "Salam", media_type: null, media_url: null, label: null, delivery: "sent", delivered_at: null, read_at: null, starred: 0, created_at: new Date() }] as never;
      }
      if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) return [{ mx: msgId }] as never;
      if (sql.startsWith("UPDATE tx_conversations SET staff_seen_id")) return [] as never;
      if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND sender = 'customer' AND id <= ?")) return [] as never;
      if (sql.startsWith("UPDATE tx_messages SET delivery = 'sent' WHERE id = ?")) return [] as never;
      if (sql.startsWith("UPDATE tx_messages SET delivery = 'read'")) return [] as never;
      /* inspection / catalog */
      if (sql.startsWith("SELECT id, name FROM products WHERE id = ?")) return [{ id: 11, name: "Dell Latitude 7300" }] as never;
      if (sql.startsWith("SELECT product_id FROM tx_product_web WHERE company_id = ? AND slug = ?")) return [] as never;
      if (sql.startsWith("INSERT INTO tx_product_web")) return [] as never;
      if (sql.startsWith("UPDATE tx_product_web SET inspection_date") || sql.startsWith("UPDATE tx_product_web SET inspection_checks")) {
        if (sql.includes("inspection_date = ?")) productWeb.inspection_date = params[0];
        if (sql.includes("inspection_checks = ?")) productWeb.inspection_checks = params[sql.includes("inspection_date = ?") ? 1 : 0];
        return [] as never;
      }
      if (sql.startsWith("SELECT inspection_date, inspection_checks FROM tx_product_web")) return [productWeb] as never;
      if (sql.includes("FROM products p") && sql.includes("tx_product_web w") && sql.includes("w.slug = ?")) {
        return [{ id: 11, name: "Dell Latitude 7300", sale_price: 47999, slug: "dell-latitude-7300", brand: "Dell", cpu: "Core i5-8350U", ram: "8GB", storage: "256GB SSD", screen: "14 inch", grade: productWeb.grade, battery_health: productWeb.battery_health, warranty_days: 100, images: "[]", featured: 0, description: null, video_url: null, seo_title: null, seo_description: null, category_id: 1, category_name: "Laptops", available: 1, inspection_date: productWeb.inspection_date, inspection_checks: productWeb.inspection_checks }] as never;
      }
      if (sql.startsWith("SELECT * FROM tx_product_addons WHERE product_id = ?")) return [] as never;
      return [] as never;
    });
    vi.mocked(tx).mockImplementation(async (fn: any) => fn({ query: async (s: string, p: unknown[] = []) => q(s, p) } as never));
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  const auth = { get authorization() { return `Bearer ${staffToken}`; } };

  /* ---------- P1-9: suggestion / complaint kinds ---------- */
  describe("POST /web/requests — suggestion + complaint", () => {
    it("suggestion → 201 with an SUG- code and a stored row", async () => {
      const res = await app.inject({ method: "POST", url: "/web/requests", payload: { kind: "suggestion", name: "Ali", phone: "03001234567", details: { message: "Add more HP laptops" } } });
      expect(res.statusCode).toBe(201);
      const b = res.json();
      expect(b.kind).toBe("suggestion"); expect(b.code).toMatch(/^SUG-[0-9A-F]{6}$/);
      expect(webRows).toHaveLength(1); expect(webRows[0].kind).toBe("suggestion");
    });
    it("complaint → 201 with a CMP- code", async () => {
      const res = await app.inject({ method: "POST", url: "/web/requests", payload: { kind: "complaint", name: "Ali", details: { message: "Late delivery" } } });
      expect(res.statusCode).toBe(201);
      expect(res.json().code).toMatch(/^CMP-[0-9A-F]{6}$/);
    });
    it("unknown kind → 400, no row stored", async () => {
      const res = await app.inject({ method: "POST", url: "/web/requests", payload: { kind: "feedback", name: "Ali" } });
      expect(res.statusCode).toBe(400);
      expect(webRows).toHaveLength(0);
    });
    it("admin list filters by kind=suggestion", async () => {
      await app.inject({ method: "POST", url: "/web/requests", payload: { kind: "suggestion", name: "Ali" } });
      const res = await app.inject({ method: "GET", url: "/admin/requests?kind=suggestion", headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()[0].kind).toBe("suggestion");
    });
  });

  /* ---------- P2-12: honest OTP ---------- */
  describe("POST /account/otp — honest when nothing was sent", () => {
    it("no WhatsApp sender → HTTP 503 + ok:false + sentBy pending + clear error, no devCode (tester #36)", async () => {
      const res = await app.inject({ method: "POST", url: "/account/otp", payload: { phone: "03001234567" } });
      expect(res.statusCode).toBe(503);
      const b = res.json();
      expect(b.ok).toBe(false);
      expect(b.sentBy).toBe("pending");
      expect(b.error).toMatch(/couldn't send/i);
      expect(b.devCode).toBeUndefined();
    });
  });

  /* ---------- P2-8: sell intent ---------- */
  describe("agentReply — sell intent gets the sell flow, never a buy-list", () => {
    const sellConv = { id: 42, context_kind: null, context_id: null, context_title: null, channel: "website", phone: null };
    it("mera laptop bechna hai → sell flow", async () => {
      const r = await agentReply(sellConv, "Mera laptop bechna hai");
      expect(r.topic).toBe("sell");
      expect(r.body).toMatch(/bech sakte hain/i);
      expect(r.body).not.toMatch(/abhi available hain/);
      expect(r.handoff).toBeUndefined();
    });
    it("I want to sell my Dell laptop → sell flow", async () => {
      const r = await agentReply(sellConv, "I want to sell my Dell laptop");
      expect(r.topic).toBe("sell");
      expect(r.body).not.toMatch(/abhi available hain/);
    });
    it("buying intent still gets the buy-list (no regression)", async () => {
      const r = await agentReply(sellConv, "Dell i5 under 60k chahiye");
      expect(r.topic).toBe("buying");
      expect(r.body).toMatch(/abhi available hain|stock mein nahi/);
    });
  });

  /* ---------- P2-11: lazy chat creation ---------- */
  describe("POST /chat/conversations — deferred until the first message", () => {
    it("defer:true creates NO row, returns a pendingToken", async () => {
      const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "v-defer-1", defer: true } });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      expect(b.deferred).toBe(true);
      expect(b.conversationId).toBeNull();
      expect(typeof b.pendingToken).toBe("string");
      expect(seenSqls.join("\n")).not.toContain("INSERT INTO tx_conversations");
    });
    it("redeeming the pending token with the first message creates the conversation WITH its message", async () => {
      const d = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "v-defer-1", defer: true } });
      const pendingToken = d.json().pendingToken;
      const res = await app.inject({ method: "POST", url: "/chat/conversations/pending/messages", payload: { pendingToken, body: "Salam" } });
      expect(res.statusCode).toBe(201);
      const b = res.json();
      expect(b.conversationId).toBe(99);
      expect(typeof b.token).toBe("string");
      expect(b.message).toBeTruthy();
      expect(convRow).not.toBeNull();
    });
    it("Support mode stays Support after the AI reply", async () => {
      const d = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "v-support-1", defer: true, support: true } });
      const res = await app.inject({ method: "POST", url: "/chat/conversations/pending/messages", payload: { pendingToken: d.json().pendingToken, body: "Salam" } });
      expect(res.statusCode).toBe(201);
      expect(convRow.topic).toBe("support");
    });
    it("a forged/expired pending token → 404, no row", async () => {
      const res = await app.inject({ method: "POST", url: "/chat/conversations/pending/messages", payload: { pendingToken: "forged.token", body: "Salam" } });
      expect(res.statusCode).toBe(404);
      expect(convRow).toBeNull();
    });
    it("defer with an existing open conversation returns that conversation (dedupe intact)", async () => {
      convRow = CONV({});
      const res = await app.inject({ method: "POST", url: "/chat/conversations", payload: { channel: "website", visitorId: "v-defer-1", defer: true } });
      expect(res.statusCode).toBe(201);
      expect(res.json().conversationId).toBe(99);
      expect(res.json().pendingToken).toBeUndefined();
    });
  });

  /* ---------- Inspection report (017) ---------- */
  describe("PUT /admin/products/:id/web — inspection report", () => {
    const body = { published: true, slug: "dell-latitude-7300", grade: "A", batteryHealth: 85, inspectionDate: "2026-11-13", checks: { displayBody: "pass", performance: "pass", battery: "fair", keyboardTrackpad: "pass", portsConnectivity: "not_checked", softwareOs: "pass" } };
    it("without staff auth → 401/403", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/products/11/web", payload: body });
      expect([401, 403]).toContain(res.statusCode);
    });
    it("valid body → 200, inspection saved + echoed", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/products/11/web", headers: auth, payload: body });
      expect(res.statusCode).toBe(200);
      const b = res.json();
      expect(b.ok).toBe(true);
      expect(b.inspection.date).toBe("2026-11-13");
      expect(b.inspection.checks.battery).toBe("fair");
      expect(b.inspection.checks.portsConnectivity).toBe("not_checked");
      expect(productWeb.inspection_date).toBe("2026-11-13");
    });
    it("bad check value → 400", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/products/11/web", headers: auth, payload: { ...body, checks: { displayBody: "excellent" } } });
      expect(res.statusCode).toBe(400);
    });
    it("bad inspection date → 400", async () => {
      const res = await app.inject({ method: "PUT", url: "/admin/products/11/web", headers: auth, payload: { ...body, inspectionDate: "13-11-2026" } });
      expect(res.statusCode).toBe(400);
    });
    it("detail response carries the inspection (null when never inspected)", async () => {
      const fresh = await app.inject({ method: "GET", url: "/catalog/products/dell-latitude-7300" });
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json().inspection).toBeNull();
      productWeb.inspection_date = "2026-11-13";
      productWeb.inspection_checks = JSON.stringify({ displayBody: "pass", battery: "fair" });
      const withData = await app.inject({ method: "GET", url: "/catalog/products/dell-latitude-7300" });
      expect(withData.json().inspection).toEqual({ date: "2026-11-13", checks: { displayBody: "pass", battery: "fair" } });
    });
  });

  /* ---------- P2-6: /cms/site banner price never stale ---------- */
  describe("GET /cms/site — banner 'from Rs N' rewrites to the live cheapest", () => {
    it("stored stale 'from Rs 39,999' → 'from Rs 51,999'", async () => {
      siteSettingsRow = { value: JSON.stringify({ banners: [{ title: "Tested laptops from Rs 39,999", subtitle: "x", href: "/shop", image: "" }] }) };
      const res = await app.inject({ method: "GET", url: "/cms/site" });
      expect(res.statusCode).toBe(200);
      expect(res.json().banners[0].title).toBe("Tested laptops from Rs 51,999");
    });
    it("price-free title untouched", async () => {
      siteSettingsRow = { value: JSON.stringify({ banners: [{ title: "Tested laptops. Real warranty.", subtitle: "x", href: "/shop", image: "" }] }) };
      const res = await app.inject({ method: "GET", url: "/cms/site" });
      expect(res.json().banners[0].title).toBe("Tested laptops. Real warranty.");
    });
    it("default banner carries no price", () => {
      expect(DEFAULTS.site.banners[0].title).not.toMatch(/Rs [\d,]+/);
    });
    it("rewriteBannerPrice: no cheapest → titles untouched", () => {
      expect(rewriteBannerPrice([{ title: "Tested laptops from Rs 39,999", href: "/shop" }], null)[0].title).toBe("Tested laptops from Rs 39,999");
    });
  });
});
