import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { logAudit } from "../lib/audit.js";
import { HttpError, notFound } from "../lib/errors.js";
import { getSetting, setSetting } from "../lib/settings.js";
import { safeJson } from "../lib/safeJson.js";
import { slugify, withCurrentYear } from "../lib/text.js";
import { AVAILABLE_SQL } from "../lib/stock.js";

/* P2-6 (14 Nov 2026): a banner title can carry a stale "from Rs N"
   price (the old default said "from Rs 39,999" while the cheapest
   live laptop is higher). Rewrite it to the live cheapest on every
   read — staff-edited titles without a price are untouched, and a
   missing/empty catalog leaves titles as they are. */
export function rewriteBannerPrice(banners: { title: string; subtitle?: string; href: string; image?: string }[], cheapest: number | null) {
  if (cheapest == null) return banners;
  const price = `Rs ${cheapest.toLocaleString("en-PK")}`;
  return banners.map((b) => ({ ...b, title: b.title.replace(/from Rs [\d,]+/i, `from ${price}`) }));
}

const C = () => config.COMPANY_ID;

/* Page = list of blocks the website and app know how to draw */
const block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hero"), title: z.string().max(200), subtitle: z.string().max(400).optional(), showSearch: z.boolean().default(true) }),
  z.object({ type: z.literal("products"), title: z.string().max(200), brand: z.string().max(60).optional(), maxPrice: z.number().optional(), category: z.number().int().optional(), limit: z.number().int().min(1).max(24).default(8) }),
  z.object({ type: z.literal("text"), title: z.string().max(200).optional(), body: z.string().max(20000) }),
  z.object({ type: z.literal("banner"), title: z.string().max(200), subtitle: z.string().max(400).optional(), href: z.string().max(300), image: z.string().max(500).optional() }),
  z.object({ type: z.literal("faq"), items: z.array(z.object({ q: z.string().max(300), a: z.string().max(2000) })).max(30) }),
  z.object({ type: z.literal("chat"), prompt: z.string().max(200) }),
  z.object({ type: z.literal("listings"), title: z.string().max(200), kind: z.enum(["incoming", "partner", "all"]).default("all") }),
]);
const pageBody = z.object({
  title: z.string().trim().min(2).max(200), slug: z.string().max(120).optional(), blocks: z.array(block).max(40),
  seoTitle: z.string().max(190).optional(), seoDescription: z.string().max(300).optional(), status: z.enum(["draft", "live"]).default("draft"),
});
/* F-06: safe JSON.parse (see lib/safeJson.ts) — a corrupt blocks column
   used to 500 the page endpoint. Falls back to [] and logs the page id. */
const shape = (p: any) => ({ id: p.id, slug: p.slug, title: p.title, blocks: safeJson<unknown[]>(p.blocks, [], p.id),
  seo: { title: withCurrentYear(p.seo_title) || `${p.title} | TechnoX`, description: withCurrentYear(p.seo_description) }, status: p.status, updatedAt: p.updated_at });

/* Design v3.0 (§1) + video V3-11: CMS-managed footer / More links.
   Groups mirror the website: shop / help / earn (footer columns) and
   more (the /more page). Table + seed live in migration 019. The
   public endpoint returns exactly {id, label, href, group}; admin
   reads also carry sortOrder + createdAt. */
const linkBody = z.object({
  label: z.string().trim().min(1).max(100),
  href: z.string().trim().min(1).max(255),
  group: z.string().trim().min(1).max(50),
  sortOrder: z.number().int().min(0).default(0),
});
const linkShape = (r: any) => ({ id: r.id, label: r.label, href: r.href, group: r.group });

/* Store hours (14 Nov 2026, provisional — see migration 020): a
   key/value settings table so staff can change hours from the
   back-end. The website falls back to its hardcoded constant when a
   key is missing. */
export const DEFAULT_SHOP_HOURS = "Mon–Sat 11:00 AM – 11:00 PM, Sunday 2:00 PM – 7:00 PM";
const settingKey = z.string().regex(/^[a-z0-9_]{1,50}$/);

export async function cmsRoutes(app: FastifyInstance) {
  app.get("/cms/links", async () => {
    const rows = await q<any[]>(`SELECT id, label, href, \`group\` FROM tx_cms_links WHERE company_id = ? ORDER BY \`group\`, sort_order, id`, [C()]);
    return rows.map(linkShape);
  });
  /* GET /cms/settings returns every setting as one key -> value
     object, e.g. { shop_hours: "Mon–Sat …" }. If the table does not
     exist yet (migration 020 not applied), the known default is
     returned instead of a 500 — the website has the same fallback. */
  app.get("/cms/settings", async () => {
    try {
      const rows = await q<any[]>(`SELECT \`key\`, value FROM tx_cms_settings`);
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    } catch (e: any) {
      if (e?.code === "ER_NO_SUCH_TABLE") return { shop_hours: DEFAULT_SHOP_HOURS };
      throw e;
    }
  });
  app.put("/admin/cms/settings/:key", async (req) => {
    const a = await requirePerm(req, "website.edit");
    const { key } = z.object({ key: settingKey }).parse(req.params);
    const { value } = z.object({ value: z.string().trim().min(1).max(2000) }).parse(req.body);
    /* Fix round 2: audit trail — this is the store-hours change
       (key "shop_hours" in tx_cms_settings). Old value first so
       the entry carries before/after. */
    let oldValue: string | null = null;
    try {
      const [prev] = await q<any[]>(`SELECT value FROM tx_cms_settings WHERE \`key\` = ?`, [key]);
      oldValue = prev?.value ?? null;
    } catch { /* pre-020 table: no old value, still log the change */ }
    await q(`INSERT INTO tx_cms_settings (\`key\`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`, [key, value]);
    await logAudit({ userId: a.userId, action: "cms_settings_change", entityType: "cms_setting",
      oldValues: { key, value: oldValue }, newValues: { key, value },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return { ok: true, key, value };
  });
  app.get("/admin/cms/links", async (req) => {
    await requirePerm(req, "website.edit");
    return (await q<any[]>(`SELECT * FROM tx_cms_links WHERE company_id = ? ORDER BY \`group\`, sort_order, id`, [C()]))
      .map((r) => ({ ...linkShape(r), sortOrder: Number(r.sort_order), createdAt: r.created_at }));
  });
  app.post("/admin/cms/links", async (req, reply) => {
    await requirePerm(req, "website.edit");
    const b = linkBody.parse(req.body);
    try {
      const r = await q<any>(`INSERT INTO tx_cms_links (company_id, label, href, \`group\`, sort_order) VALUES (?, ?, ?, ?, ?)`,
        [C(), b.label, b.href, b.group, b.sortOrder]);
      reply.status(201); return { id: r.insertId };
    } catch (e: any) { if (e.code === "ER_DUP_ENTRY") throw new HttpError(409, "A link with this address already exists in this group", "link_taken"); throw e; }
  });
  app.put("/admin/cms/links/:id", async (req) => {
    await requirePerm(req, "website.edit");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = linkBody.parse(req.body);
    const r = await q<any>(`UPDATE tx_cms_links SET label = ?, href = ?, \`group\` = ?, sort_order = ? WHERE id = ? AND company_id = ?`,
      [b.label, b.href, b.group, b.sortOrder, id, C()]);
    if (!r.affectedRows) throw notFound("Link not found");
    return { ok: true };
  });
  app.delete("/admin/cms/links/:id", async (req) => {
    await requirePerm(req, "website.edit");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const r = await q<any>(`DELETE FROM tx_cms_links WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!r.affectedRows) throw notFound("Link not found");
    return { ok: true };
  });
  /* P2-6: banner "from Rs N" prices are rewritten to the live cheapest
     available laptop (same availability as the catalog list) so a stale
     stored title can never quote a price below the cheapest in stock. */
  app.get("/cms/site", async () => {
    const site = await getSetting("site");
    const [row] = await q<any[]>(`SELECT MIN(p.sale_price) AS cheapest FROM products p JOIN tx_product_web w ON w.product_id = p.id AND w.company_id = p.company_id WHERE p.company_id = ? AND p.status = 'active' AND w.published = 1 AND ${AVAILABLE_SQL("p")} > 0`, [C()]);
    const cheapest = row?.cheapest != null ? Number(row.cheapest) : null;
    return { ...site, banners: rewriteBannerPrice(site.banners, cheapest) };
  });
  app.get("/cms/pages/:slug", async (req) => {
    const { slug } = z.object({ slug: z.string().max(120) }).parse(req.params);
    const [p] = await q<any[]>(`SELECT * FROM tx_pages WHERE company_id = ? AND slug = ? AND status = 'live'`, [C(), slug]);
    if (!p) throw notFound("Page not found");
    return shape(p);
  });

  app.get("/admin/cms/pages", async (req) => {
    await requirePerm(req, "website.edit");
    return (await q<any[]>(`SELECT * FROM tx_pages WHERE company_id = ? ORDER BY slug`, [C()])).map(shape);
  });
  app.post("/admin/cms/pages", async (req, reply) => {
    const a = await requirePerm(req, "website.edit");
    const b = pageBody.parse(req.body);
    const slug = b.slug ? slugify(b.slug) : slugify(b.title);
    try {
      const r = await q<any>(`INSERT INTO tx_pages (company_id, slug, title, blocks, seo_title, seo_description, status, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [C(), slug, b.title, JSON.stringify(b.blocks), b.seoTitle ?? null, b.seoDescription ?? null, b.status, a.userId]);
      reply.status(201); return { id: r.insertId, slug };
    } catch (e: any) { if (e.code === "ER_DUP_ENTRY") throw new HttpError(409, "A page with this address already exists", "slug_taken"); throw e; }
  });
  app.put("/admin/cms/pages/:id", async (req) => {
    const a = await requirePerm(req, "website.edit");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = pageBody.parse(req.body);
    const r = await q<any>(`UPDATE tx_pages SET title = ?, blocks = ?, seo_title = ?, seo_description = ?, status = ?, updated_by = ? WHERE id = ? AND company_id = ?`,
      [b.title, JSON.stringify(b.blocks), b.seoTitle ?? null, b.seoDescription ?? null, b.status, a.userId, id, C()]);
    if (!r.affectedRows) throw notFound("Page not found");
    return { ok: true };
  });
  app.delete("/admin/cms/pages/:id", async (req) => {
    await requirePerm(req, "website.edit");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    await q(`UPDATE tx_pages SET status = 'draft' WHERE id = ? AND company_id = ?`, [id, C()]); // unpublish, never hard-delete
    return { ok: true };
  });
  app.put("/admin/cms/site", async (req) => {
    const a = await requirePerm(req, "website.edit");
    const b = z.object({
      announcement: z.string().max(200), phone: z.string().max(20), whatsapp: z.string().max(20), address: z.string().max(200),
      menu: z.array(z.object({ label: z.string().max(40), href: z.string().max(200) })).max(12),
      banners: z.array(z.object({ title: z.string().max(120), subtitle: z.string().max(240).optional(), href: z.string().max(200), image: z.string().max(500).optional() })).max(8),
    }).partial().parse(req.body);
    /* Fix round 2: audit trail (see lib/audit.ts). */
    const before = await getSetting("site");
    const after = await setSetting("site", b);
    await logAudit({ userId: a.userId, action: "cms_site_change", entityType: "setting",
      oldValues: { key: "site", value: before }, newValues: { key: "site", value: after },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return after;
  });
}
