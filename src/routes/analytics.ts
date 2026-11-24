import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { lookup } from "../lib/geo.js";

const C = () => config.COMPANY_ID;

export const EVENT_TYPES = ["page_view", "product_view", "listing_view", "search", "add_to_cart", "checkout_start", "call_click", "message_click"] as const;

const trackBody = z.object({
  visitorId: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{4,40}$/).optional(),
  channel: z.enum(["website", "app"]),
  events: z.array(z.object({
    type: z.enum(EVENT_TYPES),
    productId: z.number().int().positive().optional(),
    listingId: z.number().int().positive().optional(),
    path: z.string().max(300).optional(),
    search: z.string().max(120).optional(),
  })).min(1).max(20),
});

/* Date range in Pakistan time: from/to are YYYY-MM-DD, default last 30 days */
const range = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).transform((r) => {
  const today = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
  const to = r.to ?? today;
  const from = r.from ?? new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
  return { from: `${from} 00:00:00`, to: `${to} 23:59:59`, label: { from, to } };
});

export async function analyticsRoutes(app: FastifyInstance) {
  /* ---------- crash / error reports (QA 21 Nov 2026, checklist 9.1) ----------
     The website and the app send uncaught errors here; each one is written
     to the server log as one "[client-error]" line, which shows in
     Hostinger > the API site > Runtime logs. No personal data is accepted:
     message, where, stack (trimmed), app version, platform. A real crash
     dashboard (Sentry / Crashlytics) still needs an account. */
  app.post("/client-errors", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = z.object({
      source: z.enum(["website", "app", "crm"]),
      message: z.string().max(500),
      where: z.string().max(300).optional(),
      stack: z.string().max(4000).optional(),
      version: z.string().max(40).optional(),
      platform: z.string().max(60).optional(),
    }).safeParse(req.body);
    if (!b.success) return reply.status(204).send();
    const e = b.data;
    console.error("[client-error]", JSON.stringify({ at: new Date().toISOString(), source: e.source, platform: e.platform, version: e.version, where: e.where, message: e.message, stack: e.stack?.split("\n").slice(0, 8).join(" | ") }));
    return reply.status(204).send();
  });

  /* ---------- public: website and app send events in small batches ---------- */
  app.post("/track", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = trackBody.parse(req.body);
    const g = await lookup(req.ip, req.headers as Record<string, unknown>);
    const last = b.events[b.events.length - 1];
    await q(
      `INSERT INTO tx_visitors (visitor_id, company_id, channel, first_ip, last_ip, city, region, country, last_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE last_ip = VALUES(last_ip), last_seen = CURRENT_TIMESTAMP, last_path = VALUES(last_path),
         visits = visits + IF(last_seen < NOW() - INTERVAL 30 MINUTE, 1, 0),
         city = COALESCE(VALUES(city), city), region = COALESCE(VALUES(region), region), country = COALESCE(VALUES(country), country)`,
      [b.visitorId, C(), b.channel, req.ip, req.ip, g.city, g.region, g.country, last.path ?? null]);
    const rows = b.events.map((e) => [C(), b.visitorId, b.sessionId ?? null, b.channel, e.type, e.productId ?? null, e.listingId ?? null, e.path ?? null, e.search ?? null, g.city, g.country]);
    await q(`INSERT INTO tx_events (company_id, visitor_id, session_id, channel, type, product_id, listing_id, path, search, city, country) VALUES ?`, [rows]);
    reply.status(204);
  });

  /* ---------- admin reports ---------- */
  app.get("/admin/analytics/summary", async (req) => {
    await requirePerm(req, "analytics.view");
    const r = range.parse(req.query);
    const A = [C(), r.from, r.to];
    const [tot] = await q<any[]>(
      `SELECT COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS events,
              COUNT(DISTINCT CASE WHEN type = 'product_view' THEN visitor_id END) AS viewed_product,
              COUNT(DISTINCT CASE WHEN type = 'add_to_cart' THEN visitor_id END) AS added_to_cart,
              COUNT(DISTINCT CASE WHEN type = 'checkout_start' THEN visitor_id END) AS started_checkout,
              COUNT(DISTINCT CASE WHEN type IN ('call_click','message_click') THEN visitor_id END) AS contacted
         FROM tx_events WHERE company_id = ? AND created_at BETWEEN ? AND ?`, A);
    const [ord] = await q<any[]>(
      `SELECT COUNT(*) AS orders, COUNT(DISTINCT visitor_id) AS buyers, COALESCE(SUM(total), 0) AS revenue
         FROM tx_online_orders WHERE company_id = ? AND created_at BETWEEN ? AND ?`, A);
    const cities = await q<any[]>(
      `SELECT COALESCE(e.city, 'Unknown') AS city, COUNT(DISTINCT e.visitor_id) AS visitors,
              COUNT(DISTINCT o.id) AS orders
         FROM tx_events e
         LEFT JOIN tx_online_orders o ON o.visitor_id = e.visitor_id AND o.created_at BETWEEN ? AND ?
        WHERE e.company_id = ? AND e.created_at BETWEEN ? AND ?
        GROUP BY COALESCE(e.city, 'Unknown') ORDER BY visitors DESC LIMIT 25`, [r.from, r.to, ...A]);
    const channels = await q<any[]>(
      `SELECT channel, COUNT(DISTINCT visitor_id) AS visitors FROM tx_events WHERE company_id = ? AND created_at BETWEEN ? AND ? GROUP BY channel`, A);
    const searches = await q<any[]>(
      `SELECT LOWER(search) AS term, COUNT(*) AS n FROM tx_events WHERE company_id = ? AND created_at BETWEEN ? AND ? AND type = 'search' AND search IS NOT NULL
        GROUP BY LOWER(search) ORDER BY n DESC LIMIT 15`, A);
    const n = (v: unknown) => Number(v ?? 0);
    return {
      range: r.label,
      visitors: n(tot.visitors),
      funnel: [
        { step: "Visited", visitors: n(tot.visitors) },
        { step: "Viewed a laptop", visitors: n(tot.viewed_product) },
        { step: "Added to cart", visitors: n(tot.added_to_cart) },
        { step: "Started checkout", visitors: n(tot.started_checkout) },
        { step: "Ordered", visitors: n(ord.buyers) },
      ],
      contacted: n(tot.contacted),
      orders: n(ord.orders), revenue: n(ord.revenue),
      cities: cities.map((c) => ({ city: c.city, visitors: n(c.visitors), orders: n(c.orders) })),
      channels: channels.map((c) => ({ channel: c.channel, visitors: n(c.visitors) })),
      topSearches: searches.map((s) => ({ term: s.term, count: n(s.n) })),
    };
  });

  /* Per laptop: who looked, who bought. Two views the owner asked for:
     explored but not bought, and explored and bought. */
  app.get("/admin/analytics/products", async (req) => {
    await requirePerm(req, "analytics.view");
    const r = range.parse(req.query);
    const { city } = z.object({ city: z.string().max(100).optional() }).parse(req.query);
    const rows = await q<any[]>(
      `SELECT p.id, p.name, p.sale_price,
              COUNT(DISTINCT e.id) AS views, COUNT(DISTINCT e.visitor_id) AS viewers,
              COUNT(DISTINCT CASE WHEN e2.type IN ('call_click','message_click') THEN e2.visitor_id END) AS contacted,
              COUNT(DISTINCT b.visitor_id) AS buyers
         FROM tx_events e
         JOIN products p ON p.id = e.product_id
         LEFT JOIN tx_events e2 ON e2.visitor_id = e.visitor_id AND e2.product_id = e.product_id AND e2.type IN ('call_click','message_click') AND e2.created_at BETWEEN ? AND ?
         LEFT JOIN (
           SELECT DISTINCT o.visitor_id, soi.product_id FROM tx_online_orders o
             JOIN sales_order_items soi ON soi.sales_order_id = o.sales_order_id
            WHERE o.company_id = ? AND o.created_at BETWEEN ? AND ? AND o.visitor_id IS NOT NULL
         ) b ON b.visitor_id = e.visitor_id AND b.product_id = e.product_id
        WHERE e.company_id = ? AND e.type = 'product_view' AND e.created_at BETWEEN ? AND ? ${city ? "AND e.city = ?" : ""}
        GROUP BY p.id ORDER BY viewers DESC LIMIT 200`,
      [r.from, r.to, C(), r.from, r.to, C(), r.from, r.to, ...(city ? [city] : [])]);
    const items = rows.map((x) => {
      const viewers = Number(x.viewers), buyers = Number(x.buyers);
      return { productId: x.id, name: x.name, price: Number(x.sale_price), views: Number(x.views), viewers,
        contacted: Number(x.contacted), buyers, viewedNotBought: viewers - buyers,
        conversion: viewers ? Math.round((buyers / viewers) * 1000) / 10 : 0 };
    });
    return {
      range: r.label, city: city ?? null,
      exploredNotBought: items.filter((i) => i.viewedNotBought > 0).sort((a, b) => b.viewedNotBought - a.viewedNotBought),
      exploredAndBought: items.filter((i) => i.buyers > 0).sort((a, b) => b.buyers - a.buyers),
    };
  });

  app.get("/admin/analytics/live", async (req) => {
    await requirePerm(req, "analytics.view");
    const rows = await q<any[]>(
      `SELECT visitor_id, channel, COALESCE(city, 'Unknown') AS city, last_path, last_seen, visits
         FROM tx_visitors WHERE company_id = ? AND last_seen > NOW() - INTERVAL 5 MINUTE ORDER BY last_seen DESC LIMIT 100`, [C()]);
    return { now: rows.length, visitors: rows.map((v) => ({ visitor: v.visitor_id.slice(0, 6), channel: v.channel, city: v.city, page: v.last_path, returning: Number(v.visits) > 1 })) };
  });
}
