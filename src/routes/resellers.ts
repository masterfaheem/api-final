import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q, tx } from "../db.js";
import { requireAccount } from "../lib/accounts.js";
import { logAudit } from "../lib/audit.js";
import { requirePerm } from "../lib/auth.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { getSetting, setSetting } from "../lib/settings.js";
import { resolveValuationRules } from "../lib/valuation.js";
import { safeJson } from "../lib/safeJson.js";
import { AVAILABLE_SQL } from "../lib/stock.js";

/* ============================================================
   RESELLERS (Markaz style): anyone joins free, picks laptops,
   sets their own price within the allowed margin and shares a
   link. TechnoX delivers and collects cash; the reseller earns
   margin + delivery bonus, paid N days after delivery.
============================================================ */
const C = () => config.COMPANY_ID;

async function requireReseller(req: any) {
  const a = await requireAccount(req);
  const [r] = await q<any[]>(`SELECT * FROM tx_resellers WHERE account_id = ?`, [a.id]);
  if (!r) throw new HttpError(403, "Join as a reseller first", "not_reseller");
  if (r.status !== "active") throw new HttpError(403, r.status === "pending" ? "Your reseller account is waiting for approval" : "Reseller account suspended", "reseller_inactive");
  return { account: a, reseller: r };
}

async function wallet(accountId: number) {
  const [w] = await q<any[]>(
    `SELECT COALESCE(SUM(CASE WHEN status = 'available' THEN margin + bonus END), 0) AS available,
            COALESCE(SUM(CASE WHEN status = 'pending' THEN margin + bonus END), 0) AS pending,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN margin + bonus END), 0) AS paid
       FROM tx_reseller_earnings WHERE account_id = ?`, [accountId]);
  const [req] = await q<any[]>(`SELECT COALESCE(SUM(amount), 0) AS r FROM tx_payouts WHERE account_id = ? AND status = 'requested'`, [accountId]);
  return { available: Number(w.available) - Number(req.r), pending: Number(w.pending), paid: Number(w.paid), requested: Number(req.r) };
}

export async function resellerRoutes(app: FastifyInstance) {
  /* ---------- reseller side (app / website) ---------- */
  app.post("/reseller/join", async (req, reply) => {
    const a = await requireAccount(req);
    const b = z.object({ shopName: z.string().trim().min(2).max(120), payoutMethod: z.enum(["jazzcash", "easypaisa", "bank"]).optional(),
      payoutAccount: z.string().trim().max(60).optional() }).parse(req.body);
    const [exists] = await q<any[]>(`SELECT status, code FROM tx_resellers WHERE account_id = ?`, [a.id]);
    if (exists) return { status: exists.status, code: exists.code };
    const base = b.shopName.replace(/[^A-Za-z]/g, "").slice(0, 6).toUpperCase() || "TX";
    /* F-22 (QA-3): the old loop checked for a duplicate code and then
       inserted — a race between two joins could still collide on the
       UNIQUE KEY and 500. Retry the INSERT itself on ER_DUP_ENTRY
       with a fresh code (up to 5 tries); only then fail cleanly 409. */
    let code = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      for (let i = 0; i < 10; i++) {
        code = base + crypto.randomInt(10, 1000);
        const [dup] = await q<any[]>(`SELECT 1 FROM tx_resellers WHERE company_id = ? AND code = ?`, [C(), code]);
        if (!dup) break;
      }
      try {
        await q(`INSERT INTO tx_resellers (account_id, company_id, code, shop_name, payout_method, payout_account) VALUES (?, ?, ?, ?, ?, ?)`,
          [a.id, C(), code, b.shopName, b.payoutMethod ?? null, b.payoutAccount ?? null]);
        reply.status(201);
        return { status: "pending", code };
      } catch (e: any) {
        if (e.code === "ER_DUP_ENTRY") continue; // raced another join — fresh code, try again
        throw e;
      }
    }
    throw new HttpError(409, "Could not pick a free reseller code — please try again", "code_taken");
  });

  /* Laptops a reseller can share, with our price, their price and the allowed range */
  app.get("/reseller/catalog", async (req) => {
    const { account, reseller } = await requireReseller(req);
    const rs = await getSetting("reseller");
    const rows = await q<any[]>(
      `SELECT * FROM (SELECT p.id, p.name, p.sale_price, w.slug, w.cpu, w.ram, w.storage, w.images, rp.sell_price, ${AVAILABLE_SQL("p")} AS available
         FROM products p JOIN tx_product_web w ON w.product_id = p.id AND w.published = 1
         LEFT JOIN tx_reseller_prices rp ON rp.product_id = p.id AND rp.account_id = ?
        WHERE p.company_id = ? AND p.status = 'active') x WHERE x.available > 0 ORDER BY x.sale_price`, [account.id, C()]);
    return {
      code: reseller.code, deliveryBonus: rs.deliveryBonus, maxMarginPercent: rs.maxMarginPercent,
      items: rows.map((r) => {
        const price = Number(r.sale_price), sell = r.sell_price ? Number(r.sell_price) : null;
        return { productId: r.id, name: r.name, slug: r.slug, specs: [r.cpu, r.ram, r.storage].filter(Boolean).join(" · "),
          technoxPrice: price, yourPrice: sell, maxPrice: Math.round(price * (1 + rs.maxMarginPercent / 100)),
          youEarn: (sell ? sell - price : 0) + rs.deliveryBonus, shareUrl: `/r/${reseller.code}/${r.slug}`, inStock: Number(r.available) };
      }),
    };
  });

  app.put("/reseller/prices/:productId", async (req) => {
    const { account } = await requireReseller(req);
    const { productId } = z.object({ productId: z.coerce.number().int() }).parse(req.params);
    const { sellPrice } = z.object({ sellPrice: z.number().positive() }).parse(req.body);
    const rs = await getSetting("reseller");
    const [p] = await q<any[]>(`SELECT sale_price, name FROM products WHERE id = ? AND company_id = ?`, [productId, C()]);
    if (!p) throw notFound("Laptop not found");
    const price = Number(p.sale_price), max = Math.round(price * (1 + rs.maxMarginPercent / 100));
    if (sellPrice < price || sellPrice > max) throw badRequest(`Set a price between Rs ${price.toLocaleString("en-PK")} and Rs ${max.toLocaleString("en-PK")}`);
    await q(`INSERT INTO tx_reseller_prices (account_id, product_id, sell_price) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE sell_price = VALUES(sell_price)`, [account.id, productId, sellPrice]);
    return { ok: true, youEarn: sellPrice - price + rs.deliveryBonus };
  });

  /* Design v3.0 (§12) bulk per-unit pricing: set many own prices in
     one call. Each line is validated against the same floor/ceiling
     as the single-price route; an invalid line fails the whole call
     (no partial save) so the price list is never half-applied. */
  app.put("/reseller/prices", async (req) => {
    const { account } = await requireReseller(req);
    const b = z.object({ prices: z.array(z.object({ productId: z.number().int().positive(), sellPrice: z.number().positive() })).min(1).max(100) }).parse(req.body);
    const rs = await getSetting("reseller");
    const ids = [...new Set(b.prices.map((p) => p.productId))];
    if (ids.length !== b.prices.length) throw badRequest("Each laptop can appear only once in a bulk update");
    const rows = await q<any[]>(`SELECT id, sale_price, name FROM products WHERE id IN (${ids.map(() => "?").join(",")}) AND company_id = ?`, [...ids, C()]);
    const byId = new Map(rows.map((r: any) => [Number(r.id), r]));
    const checked = b.prices.map((p) => {
      const prod = byId.get(p.productId);
      if (!prod) throw notFound(`Laptop ${p.productId} not found`);
      const price = Number(prod.sale_price), max = Math.round(price * (1 + rs.maxMarginPercent / 100));
      if (p.sellPrice < price || p.sellPrice > max) throw badRequest(`Price for ${prod.name} must be between Rs ${price.toLocaleString("en-PK")} and Rs ${max.toLocaleString("en-PK")}`);
      return { ...p, youEarn: p.sellPrice - price + rs.deliveryBonus };
    });
    return tx(async (c) => {
      for (const p of checked) {
        await c.query(`INSERT INTO tx_reseller_prices (account_id, product_id, sell_price) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE sell_price = VALUES(sell_price)`, [account.id, p.productId, p.sellPrice]);
      }
      return { ok: true, updated: checked.length, prices: checked };
    });
  });

  /* What a customer sees on a reseller's shared link: the reseller's price, TechnoX delivery and warranty */
  app.get("/share/:code/:slug", async (req) => {
    const { code, slug } = z.object({ code: z.string().max(16), slug: z.string().max(190) }).parse(req.params);
    const [r] = await q<any[]>(`SELECT r.account_id, r.code, r.shop_name FROM tx_resellers r WHERE r.company_id = ? AND r.code = ? AND r.status = 'active'`, [C(), code.toUpperCase()]);
    if (!r) throw notFound("This link is not active");
    const [p] = await q<any[]>(
      `SELECT p.id, p.name, p.sale_price, w.cpu, w.ram, w.storage, w.screen, w.grade, w.battery_health, w.warranty_days, w.images, rp.sell_price, ${AVAILABLE_SQL("p")} AS available
         FROM products p JOIN tx_product_web w ON w.product_id = p.id AND w.published = 1
         LEFT JOIN tx_reseller_prices rp ON rp.product_id = p.id AND rp.account_id = ?
        WHERE p.company_id = ? AND w.slug = ?`, [r.account_id, C(), slug]);
    if (!p) throw notFound("Laptop not found");
    return { resellerCode: r.code, sellerName: r.shop_name, productId: p.id, name: p.name, price: Number(p.sell_price ?? p.sale_price),
      specs: { cpu: p.cpu, ram: p.ram, storage: p.storage, screen: p.screen }, grade: p.grade, batteryHealth: p.battery_health,
      warrantyDays: p.warranty_days, images: safeJson<unknown[]>(p.images, [], p.id), inStock: Number(p.available),
      /* F-08 (QA-3): this used to promise "cash on delivery" — TechnoX
         has NO COD. Payment is bank transfer first, then dispatch. */
      note: "Delivered by TechnoX with the TechnoX warranty. Payment is by bank transfer before dispatch — no cash on delivery." };
  });

  app.get("/reseller/orders", async (req) => {
    const { account } = await requireReseller(req);
    const rows = await q<any[]>(
      `SELECT o.tracking_code, o.total, o.city, o.created_at, h.status, e.margin, e.bonus, e.status AS earning_status, e.available_at,
              (SELECT GROUP_CONCAT(description SEPARATOR ', ') FROM sales_order_items WHERE sales_order_id = o.sales_order_id) AS items
         FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id JOIN tx_reseller_earnings e ON e.online_order_id = o.id
        WHERE o.reseller_id = ? ORDER BY o.id DESC LIMIT 100`, [account.id]);
    return rows.map((r) => ({ trackingCode: r.tracking_code, items: r.items, customerPays: Number(r.total), city: r.city, placedAt: r.created_at,
      orderStatus: r.status, earning: Number(r.margin) + Number(r.bonus), earningStatus: r.earning_status, availableAt: r.available_at }));
  });

  app.get("/reseller/wallet", async (req) => {
    const { account, reseller } = await requireReseller(req);
    const w = await wallet(account.id);
    const rs = await getSetting("reseller");
    const payouts = await q<any[]>(`SELECT id, amount, method, status, reference, created_at, decided_at FROM tx_payouts WHERE account_id = ? ORDER BY id DESC LIMIT 30`, [account.id]);
    /* Design v3.0 (§12) calls the withdrawable balance the reseller's
       CREDIT balance — same number as `available`, exposed under
       both names so neither client has to guess. */
    return { ...w, creditBalance: w.available, minPayout: rs.minPayout, holdDays: rs.holdDays, payoutMethod: reseller.payout_method, payoutAccount: reseller.payout_account,
      payouts: payouts.map((p) => ({ ...p, amount: Number(p.amount) })) };
  });

  app.post("/reseller/payouts", async (req, reply) => {
    const { account, reseller } = await requireReseller(req);
    const b = z.object({ amount: z.number().positive(), method: z.enum(["jazzcash", "easypaisa", "bank"]).optional(), accountNo: z.string().trim().max(60).optional() }).parse(req.body);
    const rs = await getSetting("reseller");
    const method = b.method ?? reseller.payout_method, accountNo = b.accountNo ?? reseller.payout_account;
    if (!method || !accountNo) throw badRequest("Add your JazzCash, Easypaisa or bank account first");
    return tx(async (c) => {
      await c.query(`SELECT account_id FROM tx_resellers WHERE account_id = ? FOR UPDATE`, [account.id]);
      const w = await wallet(account.id);
      if (b.amount < rs.minPayout) throw badRequest(`Minimum withdrawal is Rs ${rs.minPayout.toLocaleString("en-PK")}`);
      if (b.amount > w.available) throw badRequest(`You can withdraw up to Rs ${w.available.toLocaleString("en-PK")}`);
      const [r] = await c.query(`INSERT INTO tx_payouts (company_id, account_id, amount, method, account_no) VALUES (?, ?, ?, ?, ?)`, [C(), account.id, b.amount, method, accountNo]);
      reply.status(201);
      return { id: (r as any).insertId, status: "requested" };
    });
  });

  /* ---------- reseller quotes (Design v3.0 §12) ---------- */
  /* Design v3.0 (§12) reseller quote requests: a reseller asks for a
     bulk quote (one laptop, or a general request), staff answer with
     a price or decline. No invented data — quotes are only rows a
     reseller actually submitted. */
  const quoteShape = (r: any) => ({
    id: r.id, accountId: r.account_id, code: r.code ?? null, shopName: r.shop_name ?? null,
    productId: r.product_id, qty: Number(r.qty), message: r.message, status: r.status,
    quotePrice: r.quote_price == null ? null : Number(r.quote_price), createdAt: r.created_at, decidedAt: r.decided_at,
  });

  app.post("/reseller/quotes", async (req, reply) => {
    const { account } = await requireReseller(req);
    const b = z.object({
      productId: z.number().int().positive().optional(),
      qty: z.number().int().min(1).max(1000).default(1),
      message: z.string().trim().max(2000).optional(),
    }).parse(req.body);
    if (!b.productId && !b.message) throw badRequest("Say which laptop (or what) you need a quote for");
    if (b.productId) {
      const [p] = await q<any[]>(`SELECT id FROM products WHERE id = ? AND company_id = ? AND status = 'active'`, [b.productId, C()]);
      if (!p) throw notFound("Laptop not found");
    }
    const r = await q<any>(`INSERT INTO tx_reseller_quotes (company_id, account_id, product_id, qty, message, status) VALUES (?, ?, ?, ?, ?, 'pending')`,
      [C(), account.id, b.productId ?? null, b.qty, b.message ?? null]);
    const [row] = await q<any[]>(`SELECT * FROM tx_reseller_quotes WHERE id = ?`, [r.insertId]);
    reply.status(201);
    return quoteShape(row);
  });

  app.get("/reseller/quotes", async (req) => {
    const { account } = await requireReseller(req);
    const rows = await q<any[]>(`SELECT * FROM tx_reseller_quotes WHERE account_id = ? ORDER BY id DESC LIMIT 100`, [account.id]);
    return rows.map(quoteShape);
  });

  app.get("/admin/reseller-quotes", async (req) => {
    await requirePerm(req, "affiliates.manage");
    const rows = await q<any[]>(
      `SELECT q.*, r.code, r.shop_name FROM tx_reseller_quotes q JOIN tx_resellers r ON r.account_id = q.account_id
        WHERE q.company_id = ? ORDER BY q.status = 'pending' DESC, q.id DESC LIMIT 300`, [C()]);
    return rows.map(quoteShape);
  });

  app.post("/admin/reseller-quotes/:id", async (req) => {
    const a = await requirePerm(req, "affiliates.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ decision: z.enum(["quoted", "declined"]), quotePrice: z.number().positive().max(100_000_000).optional() }).parse(req.body);
    if (b.decision === "quoted" && b.quotePrice == null) throw badRequest("Add the quoted price");
    const [r] = await q<any[]>(`SELECT * FROM tx_reseller_quotes WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!r) throw notFound("Quote request not found");
    if (r.status !== "pending") return { ok: true, already: true, status: r.status };
    await q(`UPDATE tx_reseller_quotes SET status = ?, quote_price = ?, decided_by = ?, decided_at = NOW() WHERE id = ?`,
      [b.decision, b.decision === "quoted" ? b.quotePrice : null, a.userId, id]);
    const [row] = await q<any[]>(`SELECT * FROM tx_reseller_quotes WHERE id = ?`, [id]);
    return quoteShape(row);
  });

  /* ---------- admin ---------- */
  app.get("/admin/resellers", async (req) => {
    await requirePerm(req, "affiliates.manage");
    const rows = await q<any[]>(
      `SELECT r.account_id, r.code, r.shop_name, r.status, r.created_at, a.name, a.phone, a.city,
              (SELECT COUNT(*) FROM tx_online_orders o WHERE o.reseller_id = r.account_id) AS orders,
              (SELECT COALESCE(SUM(o.total), 0) FROM tx_online_orders o WHERE o.reseller_id = r.account_id) AS sales,
              (SELECT COALESCE(SUM(e.margin + e.bonus), 0) FROM tx_reseller_earnings e WHERE e.account_id = r.account_id AND e.status <> 'cancelled') AS earned
         FROM tx_resellers r JOIN tx_accounts a ON a.id = r.account_id WHERE r.company_id = ? ORDER BY r.status = 'pending' DESC, sales DESC`, [C()]);
    const payouts = await q<any[]>(
      `SELECT p.*, r.code, a.name FROM tx_payouts p JOIN tx_resellers r ON r.account_id = p.account_id JOIN tx_accounts a ON a.id = p.account_id
        WHERE p.company_id = ? AND p.status = 'requested' ORDER BY p.id`, [C()]);
    return {
      resellers: rows.map((r) => ({ accountId: r.account_id, code: r.code, shopName: r.shop_name, name: r.name, phone: r.phone, city: r.city,
        status: r.status, orders: Number(r.orders), sales: Number(r.sales), earned: Number(r.earned), joined: r.created_at })),
      payoutsWaiting: payouts.map((p) => ({ id: p.id, code: p.code, name: p.name, amount: Number(p.amount), method: p.method, accountNo: p.account_no, requestedAt: p.created_at })),
      settings: await getSetting("reseller"),
    };
  });

  app.post("/admin/resellers/:accountId/status", async (req) => {
    const a = await requirePerm(req, "affiliates.manage");
    const { accountId } = z.object({ accountId: z.coerce.number().int() }).parse(req.params);
    const { status } = z.object({ status: z.enum(["active", "suspended"]) }).parse(req.body);
    const r = await q<any>(`UPDATE tx_resellers SET status = ?, approved_by = IF(? = 'active', ?, approved_by), approved_at = IF(? = 'active', NOW(), approved_at) WHERE account_id = ? AND company_id = ?`,
      [status, status, a.userId, status, accountId, C()]);
    if (!r.affectedRows) throw notFound("Reseller not found");
    return { ok: true };
  });

  /* Paying out: marks the earnings paid, oldest first, up to the amount */
  app.post("/admin/payouts/:id", async (req) => {
    const a = await requirePerm(req, "affiliates.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ decision: z.enum(["paid", "rejected"]), reference: z.string().trim().max(80).optional() }).parse(req.body);
    return tx(async (c) => {
      const [[p]] = (await c.query(`SELECT * FROM tx_payouts WHERE id = ? AND company_id = ? FOR UPDATE`, [id, C()])) as any;
      if (!p || p.status !== "requested") throw notFound("Payout request not found");
      if (b.decision === "paid") {
        if (!b.reference) throw badRequest("Add the JazzCash / bank transaction reference");
        /* F-22 (QA-3): re-check available earnings BEFORE marking paid.
           The request-time check (wallet.available) is stale by approval
           time — another payout may have consumed the same earnings, or
           an order may have been cancelled since. Refuse cleanly when
           the available balance no longer covers the amount, instead of
           marking earnings paid that were never there. The earnings rows
           are locked (FOR UPDATE above) so this check-and-mark is atomic. */
        const [[avail]] = (await c.query(`SELECT COALESCE(SUM(margin + bonus), 0) AS s FROM tx_reseller_earnings WHERE account_id = ? AND status = 'available'`, [p.account_id])) as any;
        if (Number(avail.s) < Number(p.amount)) {
          throw new HttpError(409, `Available earnings (Rs ${Number(avail.s).toLocaleString("en-PK")}) no longer cover this payout of Rs ${Number(p.amount).toLocaleString("en-PK")} — reject it or wait for more earnings to become available`, "insufficient_earnings");
        }
        let left = Number(p.amount);
        const [rows] = (await c.query(`SELECT id, margin + bonus AS amt FROM tx_reseller_earnings WHERE account_id = ? AND status = 'available' ORDER BY id FOR UPDATE`, [p.account_id])) as any;
        /* Re-verify on the locked rows: the SUM above ran before the
           row locks, so confirm the locked total still covers the
           payout before marking anything paid. */
        const lockedTotal = (rows as any[]).reduce((s, e) => s + Number(e.amt), 0);
        if (lockedTotal < Number(p.amount)) {
          throw new HttpError(409, `Available earnings (Rs ${lockedTotal.toLocaleString("en-PK")}) no longer cover this payout of Rs ${Number(p.amount).toLocaleString("en-PK")} — reject it or wait for more earnings to become available`, "insufficient_earnings");
        }
        for (const e of rows) { if (left <= 0) break; await c.query(`UPDATE tx_reseller_earnings SET status = 'paid', payout_id = ? WHERE id = ?`, [id, e.id]); left -= Number(e.amt); }
      }
      await c.query(`UPDATE tx_payouts SET status = ?, reference = ?, decided_by = ?, decided_at = NOW() WHERE id = ?`, [b.decision, b.reference ?? null, a.userId, id]);
      return { ok: true };
    });
  });

  app.put("/admin/settings/:key", async (req) => {
    const { key } = z.object({ key: z.enum(["reseller", "rewards", "gpt", "payment", "addons", "tradein", "bot", "valuation", "inspection", "warranty"]) }).parse(req.params);
    const perms = {
      reseller: "affiliates.manage", rewards: "rewards.manage", gpt: "gpt.reports",
      payment: "website.edit", addons: "website.catalog", tradein: "orders.online", bot: "inbox.reply",
      valuation: "orders.online", inspection: "orders.online", warranty: "orders.online",
    } as const;
    const a = await requirePerm(req, perms[key]);
    const priceList = z.array(z.object({ size: z.string().min(1).max(20), price: z.number().min(0).max(1000000) })).max(12);
    const num01 = z.number().min(0).max(1);
    const valNum = (max: number) => z.number().min(0).max(max);
    const schemas = {
      reseller: z.object({ deliveryBonus: z.number().min(0).max(100000), maxMarginPercent: z.number().min(0).max(100), holdDays: z.number().int().min(0).max(60), minPayout: z.number().min(0) }).partial(),
      rewards: z.object({ pointsPer100: z.number().min(0).max(100), rupeesPerPoint: z.number().min(0).max(100), firstOrderDiscount: z.number().min(0).max(100000), referralPoints: z.number().int().min(0), maxRedeemPercent: z.number().min(0).max(100),
        sellPoints: z.number().int().min(0).max(100000), reviewPoints: z.number().int().min(0).max(100000), referralFriendDiscount: z.number().min(0).max(100000),
        tierSilverAt: z.number().int().min(0), tierGoldAt: z.number().int().min(0) }).partial(),
      gpt: z.object({ ownerNumbers: z.array(z.string().regex(/^03\d{9}$/)).max(10) }).partial(),
      payment: z.object({ bankName: z.string().trim().min(1).max(80), accountTitle: z.string().trim().min(1).max(120), accountNumber: z.string().trim().min(1).max(40), iban: z.string().trim().min(1).max(40) }).partial(),
      addons: z.object({ ram: priceList, ssd: priceList, warranty6m: z.number().int().min(0).max(1000000), warranty12m: z.number().int().min(0).max(1000000), warrantyMode: z.enum(["percent", "flat"]), warranty6mPct: z.number().min(0).max(100), warranty12mPct: z.number().min(0).max(100) }).partial(),
      tradein: z.object({ bestPercent: z.number().min(0).max(50), worstPercent: z.number().min(0).max(60), weakBatteryBelow: z.number().int().min(50).max(100),
        reviewSlaHours: z.number().min(0.5).max(72), reviewHoursStart: z.string().regex(/^\d{2}:\d{2}$/), reviewHoursEnd: z.string().regex(/^\d{2}:\d{2}$/) }).partial(),
      /* PDF re-audit: admin-managed warranty rules (CRM Warranty Rules
         module). claimSlaHours is nullable — null means the team has
         not set a claim SLA yet; no hours are invented. Exceptions
         replace wholesale (they are a list, not a mergeable map). */
      warranty: z.object({
        coverageText: z.string().trim().min(1).max(2000),
        claimSlaHours: z.number().int().min(1).max(720).nullable(),
        claimFormFields: z.array(z.string().trim().min(1).max(40)).max(12),
        exceptions: z.array(z.object({ model: z.string().trim().min(1).max(150), note: z.string().trim().min(1).max(500) })).max(50),
      }).partial(),
      bot: z.object({ enabled: z.boolean(), delayMs: z.number().int().min(0).max(10000), instructions: z.string().max(1000) }).partial(),
      /* Design v3.0 (§11): the valuation rule table. Nested objects
         are partial in the request, but the stored row is always
         COMPLETE — the patch is deep-merged over the current rules
         below, because setSetting only merges top-level keys. */
      valuation: z.object({
        margins: z.object({ default: valNum(90), macbook: valNum(90), gamingWorkstation: valNum(90), olderThan8thGen: valNum(90) }).partial(),
        condition: z.object({ mint: num01, excellent: num01, good: num01, fair: num01, rough: num01 }).partial(),
        battery: z.object({ band80: num01, band70: num01, below70Deduction: valNum(100000) }).partial(),
        stock: z.object({ band3: num01, band6: num01, band11: num01 }).partial(),
        demand: z.object({ fast: z.number().min(0).max(2), slow: z.number().min(0).max(2), verySlow: z.number().min(0).max(2) }).partial(),
        issues: z.object({ screen_spots: valNum(100000), keys_not_working: valNum(100000), loose_hinge: valNum(100000), battery_not_charging: valNum(100000), speaker_mic: valNum(100000) }).partial(),
        accessories: z.object({ charger: valNum(100000), box: valNum(100000), bag: valNum(100000), receipt: valNum(100000) }).partial(),
        accessoriesCap: valNum(100000),
        tradeInBonus: valNum(100000), rangePercent: valNum(50), validDays: z.number().int().min(1).max(90),
        autoApproveBelow: z.number().int().min(0), managerAbove: z.number().int().min(0), priceStaleDays: z.number().int().min(1).max(365),
      }).partial(),
      inspection: z.object({
        days: z.array(z.enum(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])).min(1).max(7),
        times: z.array(z.string().regex(/^\d{2}:\d{2}$/)).min(1).max(8),
      }).partial(),
    } as const;
    const parsed = schemas[key].parse(req.body);
    /* Fix round 2: audit trail — a settings change (incl. the
       rewards tier thresholds) is a business action. Capture the
       old value BEFORE the write; setSetting returns the merged
       new value. */
    const before = await getSetting(key);
    let after: unknown;
    /* Valuation patches deep-merge over the CURRENT rules (not the
       defaults) so an edit to one margin never resets the others. */
    if (key === "valuation") {
      const current = resolveValuationRules(await getSetting("valuation"));
      const p = parsed as Partial<import("../lib/valuation.js").ValuationRules>;
      const merged = {
        ...current, ...p,
        margins: { ...current.margins, ...(p.margins ?? {}) },
        condition: { ...current.condition, ...(p.condition ?? {}) },
        battery: { ...current.battery, ...(p.battery ?? {}) },
        stock: { ...current.stock, ...(p.stock ?? {}) },
        demand: { ...current.demand, ...(p.demand ?? {}) },
        issues: { ...current.issues, ...(p.issues ?? {}) },
        accessories: { ...current.accessories, ...(p.accessories ?? {}) },
      };
      after = await setSetting(key, merged as never, a.userId);
    } else {
      after = await setSetting(key, parsed as never, a.userId);
    }
    await logAudit({ userId: a.userId, action: "settings_change", entityType: "setting",
      oldValues: { key, value: before }, newValues: { key, value: after },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return after;
  });

  /* Design v3.0 (§11): valuation change history (migration 015).
     A missing history table (pre-015 DB) returns an empty list. */
  app.get("/admin/settings/valuation/history", async (req) => {
    await requirePerm(req, "orders.online");
    try {
      const rows = await q<any[]>(`SELECT id, old_value, new_value, changed_by, changed_at FROM tx_settings_history WHERE company_id = ? AND skey = 'valuation' ORDER BY id DESC LIMIT 20`, [C()]);
      return { history: rows.map((r) => ({ id: r.id, oldValue: safeJson(r.old_value, {}), newValue: safeJson(r.new_value, {}), changedBy: r.changed_by, at: r.changed_at })) };
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") return { history: [] };
      throw e;
    }
  });

  /* PDF re-audit: warranty-rules change history — same table and
     pattern as valuation (setSetting records it; see settings.ts). */
  app.get("/admin/settings/warranty/history", async (req) => {
    await requirePerm(req, "orders.online");
    try {
      const rows = await q<any[]>(`SELECT id, old_value, new_value, changed_by, changed_at FROM tx_settings_history WHERE company_id = ? AND skey = 'warranty' ORDER BY id DESC LIMIT 20`, [C()]);
      return { history: rows.map((r) => ({ id: r.id, oldValue: safeJson(r.old_value, {}), newValue: safeJson(r.new_value, {}), changedBy: r.changed_by, at: r.changed_at })) };
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") return { history: [] };
      throw e;
    }
  });

  app.get("/admin/settings", async (req) => {
    await requirePerm(req);
    return {
      reseller: await getSetting("reseller"), rewards: await getSetting("rewards"), gpt: await getSetting("gpt"), site: await getSetting("site"),
      payment: await getSetting("payment"), addons: await getSetting("addons"), tradein: await getSetting("tradein"), bot: await getSetting("bot"),
      valuation: resolveValuationRules(await getSetting("valuation")), inspection: await getSetting("inspection"),
      warranty: await getSetting("warranty"),
    };
  });
}
