import crypto from "node:crypto";
import fs from "node:fs";
import { baseParts, upgradeOptions } from "../lib/upgradeOptions.js";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { AVAILABLE_SQL, READY_SQL, RESERVED_SQL } from "../lib/stock.js";
import { scoreMatch, searchLaptops } from "../lib/agent.js";
import { getSetting, productWarrantyPrice } from "../lib/settings.js";
import { safeJson } from "../lib/safeJson.js";
import { facetCounts } from "../lib/shopFacets.js";
import { cleanProductName, normalizePhone, seoProductTitle, slugify, withCurrentYear } from "../lib/text.js";
import { UPLOAD_DIR } from "./chat.js";
import { contentMatchesType } from "../lib/fileSniff.js";

const C = () => config.COMPANY_ID;
/* F-06: safe JSON.parse (see lib/safeJson.ts) — a corrupt images column
   used to 500 the whole catalog. */
const json = (v: unknown, rowId?: unknown) => safeJson<unknown[]>(v, [], rowId);

/* ---------- public shapes (never expose purchase price or partner details) ---------- */
/* Inspection Report (017, 14 Nov 2026): per-unit inspection data, real
   staff-recorded data only — NO fake defaults. inspection is null
   until staff record an inspection date and/or checks; a checks
   object with no real measurement for a category carries
   "not_checked" for it (never a % score). The website renders null
   as "not inspected yet". */
export const INSPECTION_CATEGORIES = ["displayBody", "performance", "battery", "keyboardTrackpad", "portsConnectivity", "softwareOs"] as const;
export const INSPECTION_RESULTS = ["pass", "fair", "fail", "not_checked"] as const;
export type InspectionResult = (typeof INSPECTION_RESULTS)[number];
export type InspectionChecks = Partial<Record<(typeof INSPECTION_CATEGORIES)[number], InspectionResult>>;

export function inspectionOf(r: any): { date: string | null; checks: InspectionChecks | null } | null {
  const date = r.inspection_date ? String(r.inspection_date).slice(0, 10) : null;
  const raw = safeJson<Record<string, unknown>>(r.inspection_checks, {}, r.id);
  const checks: InspectionChecks | null = raw && typeof raw === "object"
    ? Object.fromEntries(
        INSPECTION_CATEGORIES.filter((k) => typeof (raw as Record<string, unknown>)[k] === "string"
          && (INSPECTION_RESULTS as readonly string[]).includes(String((raw as Record<string, unknown>)[k])))
          .map((k) => [k, (raw as Record<string, unknown>)[k] as InspectionResult]))
    : null;
  if (!date && (!checks || !Object.keys(checks).length)) return null;
  return { date, checks: checks && Object.keys(checks).length ? checks : null };
}

const FEATURE_KEYS = ["touch", "convertible", "backlit", "fhd", "ips", "fingerprint", "face_unlock", "type_c_charging", "thunderbolt", "numpad", "stylus", "sim", "hdmi", "lan"];
function cleanFeatureList(v: unknown): string[] {
  let arr: unknown = v;
  try { arr = JSON.parse(String(v)); } catch { arr = []; }
  const set = new Set(Array.isArray(arr) ? arr.map(String) : []);
  return FEATURE_KEYS.filter((k) => set.has(k));
}

function productCard(r: any) {
  return {
    id: r.id, slug: r.slug, name: cleanProductName(r.name), brand: r.brand, price: Number(r.sale_price),
    specs: { cpu: r.cpu, ram: r.ram, storage: r.storage, screen: r.screen },
    grade: r.grade, batteryHealth: r.battery_health, warrantyDays: r.warranty_days,
    inspection: inspectionOf(r),
    images: json(r.images, r.id), inStock: Number(r.available), category: r.category_name ?? null, featured: !!r.featured,
    /* Product-cards sheet (15 Nov 2026): staff-set badge (Best Seller /
       Value Pick) + strikethrough old price. NULL until staff set them —
       the cards show no badge / no strikethrough, never a fake one. */
    badge: (r.badge === "best_seller" || r.badge === "value_pick") ? r.badge : null,
    comparePrice: r.compare_price != null ? Number(r.compare_price) : null,
  };
}

const LISTING_STATUS_TEXT: Record<string, string> = {
  ordered: "Ordered", on_the_way: "On the way", at_customs: "At customs",
  received_testing: "Arrived, being tested", at_partner: "Ships in a few days",
};
/* 2 Dec 2026: partner units already ordered (orders that are not
   cancelled). The order line carries "(partner stock <code>)". */
export const PARTNER_ORDERED_SQL = (alias: string) =>
  `COALESCE((SELECT SUM(soi.quantity) FROM sales_order_items soi JOIN sales_orders so ON so.id = soi.sales_order_id
     WHERE so.company_id = ${alias}.company_id AND LOWER(COALESCE(so.status, '')) <> 'cancelled'
       AND soi.description LIKE CONCAT('%(partner stock ', ${alias}.code, ')')), 0)`;

function listingCard(r: any) {
  const left = r.type === "partner" && r.ordered != null ? Math.max(0, Number(r.units) - Number(r.ordered)) : null;
  return {
    id: r.id, slug: r.slug, type: r.type, title: r.title, brand: r.brand,
    specs: { cpu: r.cpu, ram: r.ram, storage: r.storage, screen: r.screen },
    expectedPrice: r.expected_price == null ? null : Number(r.expected_price),
    eta: r.eta ?? null, shipsInDays: r.ships_in_days,
    statusText: LISTING_STATUS_TEXT[r.status] ?? r.status,
    canPrebook: !!r.prebook_enabled, prebookAmount: Number(r.prebook_amount),
    canBuy: r.type === "partner" && !!r.buy_enabled && (left == null || left > 0), images: json(r.images, r.id),
    unitsLeft: left,
    waiting: Number(r.waiting ?? 0),
  };
}

/* Minimal tx_product_web row (unpublished) for endpoints that touch a
   single web field — featured, photos — on a laptop the team never set
   up for the website. Slug comes from the product name. */
async function ensureWebRow(productId: number, name: string) {
  const [w] = await q<any[]>(`SELECT product_id FROM tx_product_web WHERE product_id = ?`, [productId]);
  if (!w) {
    await q(`INSERT IGNORE INTO tx_product_web (product_id, company_id, slug, published, featured) VALUES (?, ?, ?, 0, 0)`,
      [productId, C(), slugify(name)]);
  }
}

/* D5-note (QA-5): the public alias is `available`, NOT `ready` — it holds
   ready − reserved (AVAILABLE_SQL: sellable stock minus units already
   promised to unpaid online orders). It used to be aliased `ready`,
   which overstated what a customer could actually buy. No behaviour
   change: the same number, honestly named. Admin lists keep the raw
   `ready`/`reserved` split (see /admin/products below). */
const PUBLIC_SELECT = `
  SELECT p.id, p.name, p.sale_price, w.slug, w.brand, w.cpu, w.ram, w.storage, w.screen, w.grade,
         w.battery_health, w.warranty_days, w.images, w.featured, w.badge, w.compare_price, w.description, w.video_url,
         w.inspection_date, w.inspection_checks,
         w.seo_title, w.seo_description, p.category_id, c.name AS category_name, ${AVAILABLE_SQL("p")} AS available
    FROM products p
    JOIN tx_product_web w ON w.product_id = p.id AND w.company_id = p.company_id
    LEFT JOIN product_categories c ON c.id = p.category_id`;


/* Tester #13/#29 (22 Nov 2026): a 5-second response cache for the
   public list. The list query (stock ledger + reservations per
   product) is the heaviest public read, and the homepage + /shop hit
   it on every render. 5 s keeps load low while a sold laptop drops
   out within seconds; placing or cancelling an online order clears
   it at once (invalidateCatalogCache, called from orders.ts). */
const LIST_TTL_MS = process.env.APP_ENV === "test" ? 0 : 5_000;
const listCache = new Map<string, { at: number; body: unknown }>();
export function invalidateCatalogCache() { listCache.clear(); }

export async function catalogRoutes(app: FastifyInstance) {
  /* ================= public: website and app ================= */
  app.get("/catalog/products", async (req) => {
    const cacheKey = req.url;
    const hit = listCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.body;
    const body = await listProducts(req);
    if (listCache.size > 500) listCache.clear();
    listCache.set(cacheKey, { at: Date.now(), body });
    return body;
  });
  async function listProducts(req: { query: unknown }) {
    const f = z.object({
      q: z.string().trim().max(100).optional(), brand: z.string().max(60).optional(),
      category: z.coerce.number().int().optional(), ram: z.string().max(20).optional(),
      min: z.coerce.number().min(0).optional(), max: z.coerce.number().min(0).optional(),
      sort: z.enum(["new", "price_asc", "price_desc"]).default("new"),
      page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(1).max(60).default(24),
      ids: z.string().max(1000).optional(),
      /* PDF re-audit: ?featured=true powers the website's Featured
         Deals section — only laptops staff marked Featured. */
      featured: z.string().optional(),
    }).parse(req.query);
    const where = ["p.company_id = ?", "p.status = 'active'", "w.published = 1"];
    const args: unknown[] = [C()];
    if (f.q) { where.push("(p.name LIKE ? OR w.cpu LIKE ? OR w.brand LIKE ?)"); const like = `%${f.q}%`; args.push(like, like, like); }
    if (f.brand) { where.push("w.brand = ?"); args.push(f.brand); }
    if (f.featured === "true") where.push("w.featured = 1");
    if (f.category) { where.push("p.category_id = ?"); args.push(f.category); }
    if (f.ram) { where.push("w.ram LIKE ?"); args.push(`${f.ram}%`); }
    if (f.min != null) { where.push("p.sale_price >= ?"); args.push(f.min); }
    if (f.max != null) { where.push("p.sale_price <= ?"); args.push(f.max); }
    /* Explicit id list (the Compare page's selection): strictly sanitized to
       positive integers, deduped in request order, capped at 50. The filter is
       part of `where`, so it applies BEFORE the COUNT and the LIMIT/OFFSET
       pagination. A non-empty `ids` with no valid token fails closed (1 = 0)
       instead of silently returning the whole catalog. */
    const rawIds = f.ids?.trim() ?? "";
    const ids: number[] = [];
    if (rawIds) {
      for (const tok of rawIds.split(",")) {
        const t = tok.trim();
        if (!/^\d+$/.test(t)) continue;
        const n = Number(t);
        if (!Number.isSafeInteger(n) || n <= 0 || ids.includes(n)) continue;
        ids.push(n);
        if (ids.length >= 50) break;
      }
      if (ids.length) { where.push(`p.id IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
      else where.push("1 = 0");
    }
    let order = { new: "x.featured DESC, x.id DESC", price_asc: "x.sale_price ASC", price_desc: "x.sale_price DESC" }[f.sort];
    const orderArgs: unknown[] = [];
    /* With an explicit id list, the caller's selection order wins over `sort`. */
    if (ids.length) { order = `FIELD(x.id, ${ids.map(() => "?").join(",")})`; orderArgs.push(...ids); }
    /* only laptops that are ready to sell right now */
    const sql = `SELECT * FROM (${PUBLIC_SELECT} WHERE ${where.join(" AND ")}) x WHERE x.available > 0`;
    const [{ n }] = await q<any[]>(`SELECT COUNT(*) AS n FROM (${sql}) y`, args);
    const rows = await q<any[]>(`${sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [...args, ...orderArgs, f.size, (f.page - 1) * f.size]);
    /* 20e (live test 15 Nov 2026): facet counts from the SAME
       filtered set as the list (same WHERE + available > 0, no
       LIMIT), in the SAME response — the website panel counted from
       its own second fetch (a different 15s cache entry), so a stock
       change left "Core i5 (3)" against 4 listed i5s. Same response
       + same row set means the counts can never disagree with the
       list; the panel must read these instead of re-fetching. */
    const facetRows = await q<any[]>(`SELECT y.brand, y.cpu, y.ram, y.storage, y.screen FROM (${sql}) y /* catalog-facets */`, args);
    return { total: Number(n), page: f.page, items: rows.map(productCard), facets: facetCounts(facetRows) };
  }

  app.get("/catalog/products/:slug", async (req) => {
    const { slug } = z.object({ slug: z.string().max(190) }).parse(req.params);
    const [r] = await q<any[]>(`${PUBLIC_SELECT} WHERE p.company_id = ? AND w.slug = ? AND w.published = 1 AND p.status = 'active'`, [C(), slug]);
    if (!r) throw notFound("This laptop is not available");
    /* F3 (QA final, 13 Nov 2026): the strict rule below is a ±25% price
       band, and the Precision 5570 (Rs 248,999) is a price outlier — no
       other in-stock laptop sits within 25% of it, so it returned zero
       similar laptops and the website hid the whole section. Fall back
       to the nearest in-stock laptops (same category, then same brand,
       then nearest price) so the section is never empty. Products that
       already get 4 strict matches are untouched — the fallback only
       fills the remaining slots. */
    let similar = await q<any[]>(
      `SELECT * FROM (${PUBLIC_SELECT} WHERE p.company_id = ? AND w.published = 1 AND p.status = 'active' AND p.id <> ?
         AND p.sale_price BETWEEN ? AND ?) x WHERE x.available > 0 ORDER BY ABS(x.sale_price - ?) LIMIT 4`,
      [C(), r.id, Number(r.sale_price) * 0.75, Number(r.sale_price) * 1.25, Number(r.sale_price)]
    );
    if (similar.length < 4) {
      const seen = similar.map((s: any) => Number(s.id));
      const notIn = seen.length ? ` AND p.id NOT IN (${seen.map(() => "?").join(",")})` : "";
      const extra = await q<any[]>(
        `SELECT * FROM (${PUBLIC_SELECT} WHERE p.company_id = ? AND w.published = 1 AND p.status = 'active' AND p.id <> ?${notIn}) x
           WHERE x.available > 0 ORDER BY (x.category_id <=> ?) DESC, (x.brand <=> ?) DESC, ABS(x.sale_price - ?) LIMIT ? /* similar-fallback */`,
        [C(), r.id, ...seen, r.category_id ?? null, r.brand ?? null, Number(r.sale_price), 4 - similar.length]
      );
      similar = [...similar, ...extra];
    }
    /* add-ons: RAM/SSD upgrades from the team's price list, and the
       TechnoX Extensive Warranty when this laptop offers it — a FLAT
       price for every laptop (B15, brief round 1: 6 months Rs 2,999,
       12 months Rs 5,999, from the `addons` setting), or this laptop's
       own price when the CRM's Laptop setup set one (warranty_custom = 1,
       25 Nov 2026). The old percent columns stay ignored; only
       warranty_enabled gates the offer (warranty: null still hides the
       selector). */
    const [ad] = await q<any[]>(`SELECT * FROM tx_product_addons WHERE product_id = ?`, [r.id]);
    let addons: unknown = null;
    if (ad) {
      const prices = await getSetting("addons");
      addons = {
        upgrades: upgradeOptions(ad, prices, await baseParts((sql, params) => q<any[]>(sql, params), Number(r.id))),
        warranty: ad.warranty_enabled
          ? { sixMonths: productWarrantyPrice(6, prices, ad), twelveMonths: productWarrantyPrice(12, prices, ad) }
          : null,
      };
    }
    /* 4 Dec 2026: the model's features from the CRM's Laptop setup
       (touch, backlit, Full HD…) — [] when not set or no such table */
    let features: string[] = [];
    try {
      const [sp] = await q<any[]>(`SELECT features, touch FROM crm_product_specs WHERE product_id = ?`, [r.id]);
      if (sp) features = sp.features != null ? cleanFeatureList(sp.features) : Number(sp.touch) === 1 ? ["touch"] : [];
    } catch { features = []; }
    return {
      ...productCard(r), description: r.description, videoUrl: r.video_url, addons, features,
      seo: { title: withCurrentYear(r.seo_title) || seoProductTitle(r.name), description: withCurrentYear(r.seo_description) },
      soldOut: Number(r.available) <= 0,
      contact: { call: "0328-4350505", messageContext: { kind: "product", id: r.id, title: cleanProductName(r.name), price: Number(r.sale_price) } },
      similar: similar.map(productCard),
    };
  });

  /* Design v3.0 (§4) AI Finder matches: workload + budget (+ optional
     priorities) → in-stock matches sorted by match %, each with a
     plain-language reason. Budget is a HARD filter: searchLaptops'
     SQL caps sale_price at the budget, so no over-budget pick can
     ever be returned. */
  app.post("/advisor/matches", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const b = z.object({
      /* QA 21 Nov 2026: blank workload / text or decimal budget no longer
         fail with "Please check the details" — they are tidied or dropped. */
      workload: z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined), z.string().optional()),
      budget: z.preprocess((v) => { const n = typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : typeof v === "number" ? v : NaN; return Number.isFinite(n) && n > 0 && n <= 100_000_000 ? Math.round(n) : undefined; }, z.number().int().optional()),
      priorities: z.array(z.string().trim().max(40)).max(6).default([]),
      limit: z.number().int().min(1).max(12).default(6),
    }).parse(req.body);
    const rows = await searchLaptops("laptop", b.budget ?? undefined, { workload: b.workload || undefined, limit: 20, maxResults: 12 });
    const matches = rows
      .map((r) => ({
        id: r.id, slug: r.slug, name: cleanProductName(r.name), price: Number(r.sale_price),
        specs: { cpu: r.cpu, ram: r.ram, storage: r.storage }, inStock: Number(r.available),
        ...scoreMatch(r, { workload: b.workload ?? null, budget: b.budget ?? null, priorities: b.priorities }),
      }))
      .sort((x, y) => y.match - x.match || x.price - y.price)
      .slice(0, b.limit);
    return { total: matches.length, workload: b.workload ?? null, budget: b.budget ?? null, matches };
  });

  app.get("/catalog/categories", async () => {
    /* F-17 (QA-3): counts used to include out-of-stock products (27
       listed vs 18 actually buyable). `products` counts only laptops
       with available stock > 0; `totalProducts` keeps the full
       published/active count so the shop can tell the two apart. */
    const rows = await q<any[]>(
      `SELECT c.id, c.name,
              COUNT(DISTINCT CASE WHEN ${AVAILABLE_SQL("p")} > 0 THEN p.id END) AS products,
              COUNT(DISTINCT CASE WHEN w.product_id IS NOT NULL THEN p.id END) AS total_products
         FROM product_categories c
         LEFT JOIN products p ON p.category_id = c.id AND p.status = 'active'
         LEFT JOIN tx_product_web w ON w.product_id = p.id AND w.published = 1
        WHERE c.company_id = ? AND c.status = 'active' GROUP BY c.id ORDER BY c.name`, [C()]);
    return rows.map((r) => ({ id: r.id, name: r.name, products: Number(r.products), totalProducts: Number(r.total_products) }));
  });

  const LISTING_SELECT = `SELECT l.*, (SELECT COUNT(*) FROM tx_listing_requests r WHERE r.listing_id = l.id AND r.kind = 'notify') AS waiting, ${PARTNER_ORDERED_SQL("l")} AS ordered FROM tx_listings l`;

  app.get("/catalog/listings", async (req) => {
    const { type } = z.object({ type: z.enum(["incoming", "partner"]).optional() }).parse(req.query);
    const rows = await q<any[]>(
      `${LISTING_SELECT} WHERE l.company_id = ? AND l.visible = 1 AND l.status <> 'closed' ${type ? "AND l.type = ?" : ""}
       ORDER BY l.eta IS NULL, l.eta, l.id DESC`, type ? [C(), type] : [C()]);
    return rows.map(listingCard);
  });

  app.get("/catalog/listings/:slug", async (req) => {
    const { slug } = z.object({ slug: z.string().max(190) }).parse(req.params);
    const [r] = await q<any[]>(`${LISTING_SELECT} WHERE l.company_id = ? AND l.slug = ? AND l.visible = 1 AND l.status <> 'closed'`, [C(), slug]);
    if (!r) throw notFound("This listing is not available");
    return { ...listingCard(r), contact: { call: "0322-4350505", messageContext: { kind: "listing", id: r.id, title: r.title } } };
  });

  /* Pre-book or "notify me" for an incoming / partner listing */
  app.post("/catalog/listings/:id/requests", async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ kind: z.enum(["prebook", "notify"]), name: z.string().trim().min(2).max(150), phone: z.string().max(30), city: z.string().trim().max(100).optional() }).parse(req.body);
    const phone = normalizePhone(b.phone);
    if (!phone) throw badRequest("Please enter a valid mobile number, e.g. 0300 1234567");
    const [l] = await q<any[]>(`SELECT * FROM tx_listings WHERE id = ? AND company_id = ? AND visible = 1 AND status <> 'closed'`, [id, C()]);
    if (!l) throw notFound("This listing is not available");
    if (b.kind === "prebook" && !l.prebook_enabled) throw badRequest("Pre-booking is not open for this listing");
    const res = await q<any>(
      `INSERT INTO tx_listing_requests (company_id, listing_id, kind, name, phone, city, amount) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), city = VALUES(city)`,
      [C(), id, b.kind, b.name, phone, b.city ?? null, b.kind === "prebook" ? l.prebook_amount : 0]);
    reply.status(res.affectedRows === 1 ? 201 : 200);
    return { ok: true, kind: b.kind, amountToPay: b.kind === "prebook" ? Number(l.prebook_amount) : 0, alreadyRequested: res.affectedRows !== 1 };
  });

  /* ================= admin: website editor and stock team ================= */
  app.get("/admin/products", async (req) => {
    await requirePerm(req, "website.catalog");
    const rows = await q<any[]>(
      `SELECT p.id, p.sku, p.name, p.sale_price, p.status, ${READY_SQL("p")} AS ready, ${RESERVED_SQL("p")} AS reserved,
              w.slug, w.published, w.brand, w.grade, JSON_LENGTH(w.images) AS photos, w.cpu, w.ram, w.storage, w.screen, w.battery_health, w.images, w.description, w.featured, w.inspection_date, w.inspection_checks
         FROM products p LEFT JOIN tx_product_web w ON w.product_id = p.id
        WHERE p.company_id = ? ORDER BY p.id DESC LIMIT 500`, [C()]);
    return rows.map((r) => ({
      id: r.id, sku: r.sku, name: r.name, price: Number(r.sale_price), ready: Number(r.ready), reservedOnline: Number(r.reserved),
      online: r.slug ? (r.published ? (Number(r.ready) - Number(r.reserved) > 0 ? "live" : "published_sold_out") : "draft") : "not_set_up",
      slug: r.slug, brand: r.brand, grade: r.grade, photos: Number(r.photos ?? 0), inspection: inspectionOf(r),
      web: r.slug ? { published: !!r.published, brand: r.brand, cpu: r.cpu, ram: r.ram, storage: r.storage, screen: r.screen, grade: r.grade,
        batteryHealth: r.battery_health, images: json(r.images, r.id), description: r.description, featured: !!r.featured } : null,
    }));
  });

  const webBody = z.object({
    published: z.boolean().default(false), slug: z.string().max(190).optional(),
    brand: z.string().max(60).optional(), cpu: z.string().max(120).optional(), ram: z.string().max(60).optional(),
    storage: z.string().max(60).optional(), screen: z.string().max(60).optional(),
    grade: z.enum(["A+", "A", "B", "C"]).optional(), batteryHealth: z.number().int().min(0).max(100).optional(),
    warrantyDays: z.number().int().min(0).max(1000).default(100),
    images: z.array(z.string().url()).max(20).default([]), videoUrl: z.string().url().optional(),
    description: z.string().max(20000).optional(), seoTitle: z.string().max(190).optional(),
    seoDescription: z.string().max(300).optional(), featured: z.boolean().default(false),
    /* Product-cards sheet: badge is one of the two sheet badges (null
       clears it); comparePrice is the old price shown struck through
       (must be a real positive price — 0/negative is rejected). */
    badge: z.enum(["best_seller", "value_pick"]).nullable().optional(),
    comparePrice: z.number().positive().max(10000000).nullable().optional(),
    /* Inspection Report (017, 14 Nov 2026): grade + batteryHealth
       above already update through this same endpoint; inspectionDate
       (YYYY-MM-DD, the day THIS unit was inspected) and checks (one
       result per category) are new. null clears a field; omitted
       leaves it untouched. "not_checked" is the honest value when a
       category was not measured — never a % score. */
    inspectionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Inspection date must be YYYY-MM-DD")
      .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), "Inspection date must be a real calendar date")
      .nullable().optional(),
    checks: z.object({
      displayBody: z.enum(INSPECTION_RESULTS), performance: z.enum(INSPECTION_RESULTS),
      battery: z.enum(INSPECTION_RESULTS), keyboardTrackpad: z.enum(INSPECTION_RESULTS),
      portsConnectivity: z.enum(INSPECTION_RESULTS), softwareOs: z.enum(INSPECTION_RESULTS),
    }).partial().nullable().optional(),
  });

  /* Web details only. Name, price and stock stay in the CRM and are never edited here. */
  app.put("/admin/products/:id/web", async (req) => {
    const a = await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = webBody.parse(req.body);
    const [p] = await q<any[]>(`SELECT id, name FROM products WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    const slug = slugify(b.slug || p.name);
    const [clash] = await q<any[]>(`SELECT product_id FROM tx_product_web WHERE company_id = ? AND slug = ? AND product_id <> ?`, [C(), slug, id]);
    if (clash) throw new HttpError(409, "Another laptop already uses this web address", "slug_taken");
    await q(
      `INSERT INTO tx_product_web (product_id, company_id, slug, published, brand, cpu, ram, storage, screen, grade, battery_health,
         warranty_days, images, video_url, description, seo_title, seo_description, featured, badge, compare_price, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE slug = VALUES(slug), published = VALUES(published), brand = VALUES(brand), cpu = VALUES(cpu),
         ram = VALUES(ram), storage = VALUES(storage), screen = VALUES(screen), grade = VALUES(grade),
         battery_health = VALUES(battery_health), warranty_days = VALUES(warranty_days), images = VALUES(images),
         video_url = VALUES(video_url), description = VALUES(description), seo_title = VALUES(seo_title),
         seo_description = VALUES(seo_description), featured = VALUES(featured), badge = VALUES(badge),
         compare_price = VALUES(compare_price), updated_by = VALUES(updated_by)`,
      [id, C(), slug, b.published ? 1 : 0, b.brand ?? null, b.cpu ?? null, b.ram ?? null, b.storage ?? null, b.screen ?? null,
       b.grade ?? null, b.batteryHealth ?? null, b.warrantyDays, JSON.stringify(b.images), b.videoUrl ?? null,
       b.description ?? null, b.seoTitle ?? null, b.seoDescription ?? null, b.featured ? 1 : 0,
       b.badge ?? null, b.comparePrice ?? null, a.userId]);
    /* Inspection Report (017): stored in a separate UPDATE so a
       pre-017 database still saves everything else above — the
       missing-column error only skips the inspection fields (logged,
       never a 500). The main upsert above always runs first, so the
       tx_product_web row exists for this UPDATE. */
    let inspection: { date: string | null; checks: InspectionChecks | null } | null = null;
    if (b.inspectionDate !== undefined || b.checks !== undefined) {
      /* Only the fields actually sent are touched — sending just a
         date must not wipe previously stored checks, and vice versa. */
      const sets: string[] = []; const vals: unknown[] = [];
      if (b.inspectionDate !== undefined) { sets.push("inspection_date = ?"); vals.push(b.inspectionDate); }
      if (b.checks !== undefined) { sets.push("inspection_checks = ?"); vals.push(b.checks ? JSON.stringify(b.checks) : null); }
      try {
        await q(`UPDATE tx_product_web SET ${sets.join(", ")} WHERE product_id = ? AND company_id = ?`, [...vals, id, C()]);
        const [row] = await q<any[]>(`SELECT inspection_date, inspection_checks FROM tx_product_web WHERE product_id = ?`, [id]);
        inspection = inspectionOf(row ?? {});
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
        console.warn("[catalog] inspection: 017 columns missing, inspection data not stored for product", id);
      }
    }
    return { ok: true, slug, ...(inspection !== null ? { inspection } : {}) };
  });

  /* PDF re-audit: the Featured flag already lives on tx_product_web
     (migration 002) and is already in the public catalog response
     (productCard) and settable through PUT /admin/products/:id/web —
     the CRM only lacked a toggle to call. This dedicated endpoint
     sets/clears it without touching any other web field; it creates
     the minimal web row (unpublished) when the laptop has never been
     set up for the website. No new migration was needed for the flag
     itself. The CRM fixer wires its toggle UI to this endpoint. */
  app.put("/admin/products/:id/featured", async (req) => {
    await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ featured: z.boolean() }).parse(req.body);
    const [p] = await q<any[]>(`SELECT id, name FROM products WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    await ensureWebRow(id, p.name);
    const res = await q<any>(`UPDATE tx_product_web SET featured = ? WHERE product_id = ? AND company_id = ?`, [b.featured ? 1 : 0, id, C()]);
    if (!res.affectedRows) throw new HttpError(409, "Could not set Featured for this laptop — its web address clashes with another laptop", "slug_taken");
    return { ok: true, id, featured: b.featured };
  });

  /* PDF re-audit: admin product photos. The CRM could not upload
     product photos at all (single read-only image_path) and 15/18
     products have a single photo. This reuses the existing media
     infrastructure — same UPLOAD_DIR, same random 24-hex filenames,
     same tx_media rows, same GET /media/:name serving as the staff
     inbox media upload (chat.ts) and the trade-in photo upload
     (phase2.ts). No parallel upload system. Photos are appended to
     tx_product_web.images, so the public catalog/product response
     (productCard) and GET /admin/products pick them up with no other
     change. JPEG/PNG/WebP only, 16 MB per file, max 20 photos per
     laptop (same cap as the web editor). */
  const PRODUCT_PHOTO: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
  const MEDIA_URL_RE = /^\/media\/[a-f0-9]{24}\.[a-z0-9]+$/;
  app.post("/admin/products/:id/photos", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const a = await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const [p] = await q<any[]>(`SELECT id, name FROM products WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    const files: { mimetype: string; buf: Buffer; truncated: boolean }[] = [];
    for await (const part of req.parts({ limits: { fileSize: 16 * 1024 * 1024 } })) {
      if (part.type === "file") {
        const buf = await part.toBuffer();
        files.push({ mimetype: part.mimetype, buf, truncated: part.file.truncated });
      }
    }
    if (!files.length) throw badRequest("Attach at least one photo");
    for (const f of files) {
      if (!PRODUCT_PHOTO[f.mimetype]) throw badRequest("Only photos (JPEG, PNG, WebP)");
      if (f.truncated) throw badRequest("Each photo must be smaller than 16 MB");
      if (!contentMatchesType(f.mimetype, f.buf)) throw badRequest("One of the files is not a real JPEG, PNG or WebP photo");
    }
    await ensureWebRow(id, p.name);
    const [w] = await q<any[]>(`SELECT images FROM tx_product_web WHERE product_id = ? AND company_id = ?`, [id, C()]);
    const existing = json(w?.images, id) as string[];
    if (existing.length + files.length > 20) throw badRequest("A laptop can have at most 20 photos");
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const urls: string[] = [];
    for (const f of files) {
      const fid = crypto.randomBytes(12).toString("hex");
      const name = `${fid}.${PRODUCT_PHOTO[f.mimetype]}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, name), f.buf);
      /* conversation_id is NULL for product photos (migration 010
         added the column; pre-migration DBs fall back to the old
         insert, same as the inbox media upload). */
      try {
        await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) VALUES (?, ?, 'image', ?, ?, ?, NULL)`,
          [fid, C(), f.mimetype, f.buf.length, name]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
        await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, 'image', ?, ?, ?)`,
          [fid, C(), f.mimetype, f.buf.length, name]);
      }
      urls.push(`/media/${name}`);
    }
    const images = [...existing, ...urls];
    await q(`UPDATE tx_product_web SET images = ?, updated_by = ? WHERE product_id = ? AND company_id = ?`,
      [JSON.stringify(images), a.userId, id, C()]);
    reply.status(201);
    return { images, added: urls };
  });

  /* Remove one photo from a laptop (the CRM add/remove UI calls
     this). Only the listing is changed — the file stays on disk, so
     a photo referenced anywhere else (chat, trade-in) never breaks. */
  app.delete("/admin/products/:id/photos", async (req) => {
    const a = await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ url: z.string().regex(MEDIA_URL_RE, "That photo URL is not a product photo") }).parse(req.body);
    const [p] = await q<any[]>(`SELECT id FROM products WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    const [w] = await q<any[]>(`SELECT images FROM tx_product_web WHERE product_id = ? AND company_id = ?`, [id, C()]);
    const existing = json(w?.images, id) as string[];
    if (!existing.includes(b.url)) throw notFound("That photo is not on this laptop");
    const images = existing.filter((u) => u !== b.url);
    await q(`UPDATE tx_product_web SET images = ?, updated_by = ? WHERE product_id = ? AND company_id = ?`,
      [JSON.stringify(images), a.userId, id, C()]);
    return { ok: true, images };
  });

  /* ---------- product add-ons: upgrades switch + extensive warranty ---------- */  const addonsBody = z.object({
    upgradesEnabled: z.boolean().default(true),
    warrantyEnabled: z.boolean().default(false),
    warranty6mPrice: z.number().min(0).nullable().optional(),
    warranty12mPrice: z.number().min(0).nullable().optional(),
    warranty6mPercent: z.number().min(0).max(100).nullable().optional(),
    warranty12mPercent: z.number().min(0).max(100).nullable().optional(),
  });
  const addonsShape = (r: any) => r ? {
    upgradesEnabled: !!r.upgrades_enabled, warrantyEnabled: !!r.warranty_enabled,
    warranty6mPrice: r.warranty_6m_price == null ? null : Number(r.warranty_6m_price),
    warranty12mPrice: r.warranty_12m_price == null ? null : Number(r.warranty_12m_price),
    warranty6mPercent: r.warranty_6m_percent == null ? null : Number(r.warranty_6m_percent),
    warranty12mPercent: r.warranty_12m_percent == null ? null : Number(r.warranty_12m_percent),
  } : { upgradesEnabled: true, warrantyEnabled: false, warranty6mPrice: null, warranty12mPrice: null, warranty6mPercent: null, warranty12mPercent: null };

  app.get("/admin/products/:id/addons", async (req) => {
    await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const [r] = await q<any[]>(`SELECT * FROM tx_product_addons WHERE product_id = ?`, [id]);
    return addonsShape(r);
  });

  app.put("/admin/products/:id/addons", async (req) => {
    const a = await requirePerm(req, "website.catalog");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = addonsBody.parse(req.body);
    const [p] = await q<any[]>(`SELECT id FROM products WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    await q(
      `INSERT INTO tx_product_addons (product_id, company_id, upgrades_enabled, warranty_enabled, warranty_6m_price, warranty_12m_price, warranty_6m_percent, warranty_12m_percent, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE upgrades_enabled = VALUES(upgrades_enabled), warranty_enabled = VALUES(warranty_enabled),
         warranty_6m_price = VALUES(warranty_6m_price), warranty_12m_price = VALUES(warranty_12m_price),
         warranty_6m_percent = VALUES(warranty_6m_percent), warranty_12m_percent = VALUES(warranty_12m_percent), updated_by = VALUES(updated_by)`,
      [id, C(), b.upgradesEnabled ? 1 : 0, b.warrantyEnabled ? 1 : 0, b.warranty6mPrice ?? null, b.warranty12mPrice ?? null,
       b.warranty6mPercent ?? null, b.warranty12mPercent ?? null, a.userId]);
    const [r] = await q<any[]>(`SELECT * FROM tx_product_addons WHERE product_id = ?`, [id]);
    return addonsShape(r);
  });

  /* ---------- listings: incoming batches and partner stock ---------- */
  const listingBody = z.object({
    type: z.enum(["incoming", "partner"]), title: z.string().trim().min(3).max(255),
    brand: z.string().max(60).optional(), cpu: z.string().max(120).optional(), ram: z.string().max(60).optional(),
    storage: z.string().max(60).optional(), screen: z.string().max(60).optional(),
    expectedPrice: z.number().min(0).optional(), units: z.number().int().min(1).max(10000).default(1),
    partnerName: z.string().max(150).optional(), partnerPhone: z.string().max(40).optional(),
    eta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), shipsInDays: z.number().int().min(0).max(60).optional(),
    status: z.enum(["ordered", "on_the_way", "at_customs", "received_testing", "at_partner", "closed"]).optional(),
    visible: z.boolean().default(false), prebookEnabled: z.boolean().default(false),
    prebookAmount: z.number().min(0).default(2000), buyEnabled: z.boolean().default(false),
    images: z.array(z.string().url()).max(20).default([]), notes: z.string().max(5000).optional(),
  });

  async function nextCode(type: "incoming" | "partner") {
    const prefix = type === "incoming" ? "IN" : "PS";
    const [r] = await q<any[]>(`SELECT MAX(CAST(SUBSTRING(code, 4) AS UNSIGNED)) AS n FROM tx_listings WHERE company_id = ? AND code LIKE ?`, [C(), `${prefix}-%`]);
    return `${prefix}-${String(Number(r.n ?? 0) + 1).padStart(3, "0")}`;
  }

  async function insertListing(userId: number, b: z.infer<typeof listingBody>, poId: number | null) {
    if (b.type === "partner" && !b.partnerName) throw badRequest("Partner stock needs the partner's name");
    const code = await nextCode(b.type);
    const slug = `${slugify(b.title)}-${code.toLowerCase()}`;
    const status = b.status ?? (b.type === "partner" ? "at_partner" : "ordered");
    const res = await q<any>(
      `INSERT INTO tx_listings (company_id, code, type, slug, title, brand, cpu, ram, storage, screen, expected_price, units,
         purchase_order_id, partner_name, partner_phone, eta, ships_in_days, status, visible, prebook_enabled, prebook_amount,
         buy_enabled, images, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [C(), code, b.type, slug, b.title, b.brand ?? null, b.cpu ?? null, b.ram ?? null, b.storage ?? null, b.screen ?? null,
       b.expectedPrice ?? null, b.units, poId, b.partnerName ?? null, b.partnerPhone ?? null, b.eta ?? null,
       b.shipsInDays ?? null, status, b.visible ? 1 : 0, b.prebookEnabled ? 1 : 0, b.prebookAmount,
       b.type === "partner" && b.buyEnabled ? 1 : 0, JSON.stringify(b.images), b.notes ?? null, userId]);
    return { id: res.insertId as number, code, slug };
  }

  app.get("/admin/listings", async (req) => {
    await requirePerm(req, "listings.manage");
    const rows = await q<any[]>(
      `SELECT l.*, po.po_number,
              (SELECT COUNT(*) FROM tx_listing_requests r WHERE r.listing_id = l.id AND r.kind = 'prebook') AS prebooked,
              (SELECT COUNT(*) FROM tx_listing_requests r WHERE r.listing_id = l.id AND r.kind = 'notify') AS waiting,
              ${PARTNER_ORDERED_SQL("l")} AS ordered
         FROM tx_listings l LEFT JOIN purchase_orders po ON po.id = l.purchase_order_id
        WHERE l.company_id = ? ORDER BY l.status = 'closed', l.id DESC`, [C()]);
    return rows.map((r) => ({ ...listingCard(r), code: r.code, status: r.status, visible: !!r.visible, units: r.units,
      poNumber: r.po_number, partnerName: r.partner_name, partnerPhone: r.partner_phone ?? null, notes: r.notes ?? null,
      buyEnabled: !!r.buy_enabled, prebookEnabled: !!r.prebook_enabled, ordered: Number(r.ordered ?? 0),
      prebooked: Number(r.prebooked), waiting: Number(r.waiting) }));
  });

  app.post("/admin/listings", async (req, reply) => {
    const a = await requirePerm(req, "listings.manage");
    const out = await insertListing(a.userId, listingBody.parse(req.body), null);
    reply.status(201); return out;
  });

  /* Create an incoming listing from a CRM purchase order (read-only use of the PO) */
  app.post("/admin/listings/from-po/:poId", async (req, reply) => {
    const a = await requirePerm(req, "listings.manage");
    const { poId } = z.object({ poId: z.coerce.number().int() }).parse(req.params);
    const [po] = await q<any[]>(`SELECT * FROM purchase_orders WHERE id = ? AND company_id = ?`, [poId, C()]);
    if (!po) throw notFound("Purchase order not found");
    const items = await q<any[]>(`SELECT description, quantity, product_id FROM purchase_order_items WHERE purchase_order_id = ?`, [poId]);
    if (!items.length) throw badRequest("This purchase order has no items");
    const extra = listingBody.partial().parse(req.body ?? {});
    const units = items.reduce((s, i) => s + Number(i.quantity), 0);
    const title = extra.title ?? (items[0].description || `Batch ${po.po_number}`);
    const eta: string | undefined = po.expected_date ?? undefined;
    const out = await insertListing(a.userId, listingBody.parse({ ...extra, type: "incoming", title, units, eta: extra.eta ?? eta }), poId);
    reply.status(201); return out;
  });

  app.patch("/admin/listings/:id", async (req) => {
    await requirePerm(req, "listings.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = listingBody.omit({ type: true }).partial().parse(req.body);
    /* 2 Dec 2026: units can't go below what customers already ordered */
    if (b.units !== undefined) {
      const used = await q<any[]>(`SELECT ${PARTNER_ORDERED_SQL("l")} AS n FROM tx_listings l WHERE l.id = ? AND l.company_id = ?`, [id, C()]);
      const n = Number(used[0]?.n ?? 0);
      if (b.units < n) throw badRequest(`${n} already ordered — units can't be fewer than that`);
    }
    const map: Record<string, [string, (v: any) => unknown]> = {
      title: ["title", (v) => v], brand: ["brand", (v) => v], cpu: ["cpu", (v) => v], ram: ["ram", (v) => v],
      storage: ["storage", (v) => v], screen: ["screen", (v) => v], expectedPrice: ["expected_price", (v) => v],
      units: ["units", (v) => v], partnerName: ["partner_name", (v) => v], partnerPhone: ["partner_phone", (v) => v],
      eta: ["eta", (v) => v], shipsInDays: ["ships_in_days", (v) => v], status: ["status", (v) => v],
      visible: ["visible", (v) => (v ? 1 : 0)], prebookEnabled: ["prebook_enabled", (v) => (v ? 1 : 0)],
      prebookAmount: ["prebook_amount", (v) => v], buyEnabled: ["buy_enabled", (v) => (v ? 1 : 0)],
      images: ["images", (v) => JSON.stringify(v)], notes: ["notes", (v) => v],
    };
    const sets: string[] = []; const args: unknown[] = [];
    for (const [k, v] of Object.entries(b)) { if (v === undefined || !map[k]) continue; sets.push(`${map[k][0]} = ?`); args.push(map[k][1](v)); }
    if (!sets.length) throw badRequest("Nothing to change");
    const res = await q<any>(`UPDATE tx_listings SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`, [...args, id, C()]);
    if (!res.affectedRows) throw notFound("Listing not found");
    return { ok: true };
  });

  app.get("/admin/listings/:id/requests", async (req) => {
    await requirePerm(req, "listings.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return q<any[]>(`SELECT id, kind, name, phone, city, amount, status, created_at FROM tx_listing_requests WHERE listing_id = ? AND company_id = ? ORDER BY kind, created_at`, [id, C()]);
  });
}
