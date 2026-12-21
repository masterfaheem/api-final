import { courierTrackUrl } from "../lib/courier.js";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { upgradeOptions } from "../lib/upgradeOptions.js";
import type { PoolConnection } from "mysql2/promise";
import { z } from "zod";
import { config } from "../config.js";
import { q, tx } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { logAudit } from "../lib/audit.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { AVAILABLE_SQL } from "../lib/stock.js";
import { invalidateCatalogCache, PARTNER_ORDERED_SQL } from "./catalog.js";
import { cleanProductName, normalizePhone } from "../lib/text.js";
import { accountFromRequest, pointsBalance, type AccountCtx } from "../lib/accounts.js";
import { addMessage, linkOrderToChat } from "../lib/chat.js";
import { couponDiscount, couponProblem, type CouponRow } from "../lib/coupons.js";
import { getSetting, productWarrantyPrice } from "../lib/settings.js";

/* ============================================================
   WEBSITE / APP ORDERS  ->  the CRM's own online-order flow
   Same records the CRM makes when staff convert a lead
   (src/app/api/leads/[id]/convert): customer (matched by phone),
   lead marked won, sales order SO-YYYY-NNNN 'confirmed', items,
   and a 'pending' handover, so the order shows on the CRM
   Dispatch board. Stock leaves when the CRM invoices it.
============================================================ */
const C = () => config.COMPANY_ID;
const SYSTEM_USER = null; // created_by for orders customers place themselves

type Conn = PoolConnection;
const one = async <T = any>(c: Conn, sql: string, args: unknown[] = []) => ((await c.query(sql, args))[0] as T[])[0];

/* --- copies of CRM helpers (orderHandover.ts / ledger.ts / leadsTable.ts) --- */
const NORM = (col: string) => `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(${col},''),' ',''),'-',''),'+',''),'(',''),')','')`;
async function findCustomerByPhone(c: Conn, phone: string) {
  const key = phone.replace(/\D/g, "").slice(-10);
  const cond = ["phone", "whatsapp", "alternate_phone"].map((col) => `(CHAR_LENGTH(${NORM(col)}) >= 10 AND RIGHT(${NORM(col)}, 10) = ?)`).join(" OR ");
  return one(c, `SELECT id, customer_code, name, city FROM customers WHERE company_id = ? AND (${cond}) ORDER BY id ASC LIMIT 1`, [C(), key, key, key]);
}
async function nextCustomerCode(c: Conn) {
  const r = await one(c, `SELECT COUNT(*) AS cnt FROM customers WHERE company_id = ?`, [C()]);
  let n = Number(r?.cnt || 0) + 1;
  for (let i = 0; i < 50; i++, n++) {
    const code = `CUST-${String(n).padStart(4, "0")}`;
    if (!(await one(c, `SELECT id FROM customers WHERE company_id = ? AND customer_code = ? LIMIT 1`, [C(), code]))) return code;
  }
  return `CUST-${Date.now()}`;
}
/* P2-A5 (QA-3): order numbers from a LOCKED counter, not MAX+1.
   nextDocNumber used to be MAX+1 with SELECT ... FOR UPDATE on an
   aggregate, which does not gap-lock in InnoDB — two concurrent
   checkouts could compute the same SO-YYYY-NNNN. This mirrors the
   CRM's own fix for the same bug (crm_doc_counters, locked counter
   row, src/lib/ledger.ts nextLockedDocNumber — the CP-2026-0002
   duplicate, 10 Nov 2026): the API and the CRM share one database,
   so they share the SAME counter table and key format
   (`sales_orders:SO:<year>`), and an API order and a CRM order can
   never take the same number. The counter row is created OUTSIDE the
   transaction (own connection, auto-commit: two open transactions
   inserting the same row would deadlock each other), then locked
   FOR UPDATE inside the caller's transaction until it commits, and
   seeded from the highest number already used — so a counter created
   after live orders exist continues the live sequence instead of
   restarting at 0001. Table/column/prefix are validated against a
   fixed allowlist: a raw identifier in SQL must never come from a
   variable without a check. If the counter table does not exist yet
   (CRM ensure code has not created it), falls back to the old MAX+1
   read. Exported for tests.
   NOTE (verified 13 Nov 2026): sales_orders.order_number has NO
   unique key in the CRM source (only customer_payments got one,
   uq_payment_number) — the CRM owns that table, so the API cannot
   add it (migrate.ts only touches tx_* tables). The locked counter
   is the duplicate prevention; the ER_DUP_ENTRY retry in placeOrder
   below is belt-and-braces for the day the CRM adds the key. */
const DOC_SPECS: Record<string, { table: string; column: string; prefix: string }> = {
  sales_orders: { table: "sales_orders", column: "order_number", prefix: "SO" },
};
export async function nextDocNumber(c: Conn, table: string, column: string, prefix: string) {
  const spec = DOC_SPECS[table];
  if (!spec || spec.column !== column || spec.prefix !== prefix) throw new Error(`No locked numbering spec for table ${table}`);
  const year = new Date(Date.now() + 5 * 3600000).getUTCFullYear();
  const key = `${table}:${prefix}:${year}`;
  try {
    await q(`INSERT IGNORE INTO crm_doc_counters (company_id, doc_key, seq) VALUES (?, ?, 0)`, [C(), key]);
    const ctr = await one(c, `SELECT seq FROM crm_doc_counters WHERE company_id = ? AND doc_key = ? FOR UPDATE`, [C(), key]);
    const r = await one(c, `SELECT MAX(CAST(SUBSTRING_INDEX(${column}, '-', -1) AS UNSIGNED)) AS m FROM ${table} WHERE company_id = ? AND ${column} LIKE ?`, [C(), `${prefix}-${year}-%`]);
    const seq = Math.max(Number(ctr?.seq || 0), Number(r?.m || 0)) + 1;
    await c.query(`UPDATE crm_doc_counters SET seq = ? WHERE company_id = ? AND doc_key = ?`, [seq, C(), key]);
    return `${prefix}-${year}-${String(seq).padStart(4, "0")}`;
  } catch (e) {
    if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") {
      const r = await one(c, `SELECT MAX(CAST(SUBSTRING_INDEX(${column}, '-', -1) AS UNSIGNED)) AS m FROM ${table} WHERE company_id = ? AND ${column} LIKE ? FOR UPDATE`, [C(), `${prefix}-${year}-%`]);
      return `${prefix}-${year}-${String(Number(r?.m || 0) + 1).padStart(4, "0")}`;
    }
    throw e;
  }
}
async function nextLeadNumber(c: Conn) {
  const r = await one(c, `SELECT MAX(CAST(SUBSTRING(lead_number, 6) AS UNSIGNED)) AS mx FROM crm_leads WHERE company_id = ? FOR UPDATE`, [C()]);
  return `LEAD-${String(Number(r?.mx || 0) + 1).padStart(4, "0")}`;
}
export const formatAddress = (d: { house?: string; street?: string; area?: string; landmark?: string; city: string }) =>
  [d.house, d.street, d.area, d.landmark ? (/^near\b/i.test(d.landmark) ? d.landmark : `Near ${d.landmark}`) : null, d.city]
    .map((x) => (x ?? "").trim()).filter(Boolean).join(", ");

function trackingCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  return "TX" + Array.from(crypto.randomBytes(8), (b) => A[b % A.length]).join("");
}

const STATUS_TEXT: Record<string, { step: number; text: string }> = {
  pending: { step: 1, text: "Order confirmed" },
  invoiced: { step: 2, text: "Your laptop is being tested" },
  shipped: { step: 3, text: "On the way" },
  delivered: { step: 4, text: "Delivered" },
  /* (24, live test 15 Nov 2026): a completed order (delivered +
     review recorded — the CRM Online Orders pipeline's final state)
     used to read "Delivered" everywhere customer-facing, exactly
     like a merely-delivered one. The journey STAGE stays 6
     "Delivered" (orderStage below — the PDF journey ends at
     delivery), but the status text now says "Completed" so /account
     My orders shows the true pipeline state. */
  completed: { step: 4, text: "Completed" },
  cancelled: { step: 0, text: "Cancelled" },
  /* 24 Nov 2026: the CRM pipeline's own stages (Orders board), so the
     customer's track page and My orders say where the order really is
     instead of a raw status word. `step` keeps the old 1–4 meaning. */
  confirmed: { step: 1, text: "Payment verified, order confirmed" },
  operations: { step: 2, text: "Your laptop is being tested" },
  ready: { step: 2, text: "Quality check passed" },
  packed: { step: 2, text: "Packed, ready to dispatch" },
};

/* Design v3.0 (§7) 6-stage order model, mapped from (handover
   status, payment_status). This is ADDITIVE: `step` (1–4) and
   `paymentStatus` keep their exact old values — the website
   TrackView contract reads those two — and the track/admin
   responses gain `stage` (1–6, 0 = cancelled) + `stageText`.
   Mapping notes: a submitted screenshot is "Payment under review",
   a confirmed payment is "Payment verified"; invoiced means the
   laptop passed testing/packing, i.e. the quality check. */
export function orderStage(status: string, paymentStatus: string | null, deliveryOption?: string | null): { stage: number; stageText: string } {
  if (status === "cancelled") return { stage: 0, stageText: "Cancelled" };
  if (status === "shipped") return deliveryOption === "pickup" ? { stage: 5, stageText: "Ready for pickup" } : { stage: 5, stageText: "Dispatched" };
  if (status === "delivered" || status === "completed") return deliveryOption === "pickup" ? { stage: 6, stageText: "Picked up" } : { stage: 6, stageText: "Delivered" };
  /* stages 1–6 keep their meaning (website + app steppers); the text
     says the exact step inside Quality check */
  if (status === "invoiced" || status === "operations") return { stage: 4, stageText: "Your laptop is being tested" };
  if (status === "ready") return { stage: 4, stageText: "Quality check passed" };
  if (status === "packed") return { stage: 4, stageText: deliveryOption === "pickup" ? "Packed, ready for pickup soon" : "Packed, ready to dispatch" };
  if (status === "confirmed") return { stage: 3, stageText: "Payment verified" };
  if (paymentStatus === "submitted") return { stage: 2, stageText: "Payment under review" };
  if (paymentStatus === "confirmed") return { stage: 3, stageText: "Payment verified" };
  return { stage: 1, stageText: "Placed" };
}

/* Design v3.0 (§7): same-day delivery in Lahore costs Rs 500 and is
   only for orders placed BEFORE 2:00 PM Pakistan time (Design v3 PDF
   §7, "order before 2pm"). Standard delivery stays free. Payable =
   total - discount + deliveryFee. Exported for tests. */
export const SAME_DAY_DELIVERY_FEE = 500;
/* 2:00 PM Pakistan time, as minutes since midnight in Asia/Karachi. */
export const SAME_DAY_CUTOFF_MINUTES = 14 * 60;
/* Karachi wall-clock minutes since midnight for a given instant. The
   server's own timezone is NOT Pakistan time, so the timeZone is
   explicit (Intl, no hardcoded UTC offset; PKT has no DST). With
   hourCycle 'h23' midnight is hour 0, but some runtimes still report
   hour "24" with hour12:false — normalise it to 0. */
export function karachiMinutesSinceMidnight(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).formatToParts(now);
  let hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  if (hour === 24) hour = 0;
  return hour * 60 + minute;
}
export function resolveDeliveryOption(option: "standard" | "same_day" | "pickup", city: string, now: Date = new Date()): { deliveryOption: "standard" | "same_day" | "pickup"; deliveryFee: number } {
  if (option === "pickup") return { deliveryOption: "pickup", deliveryFee: 0 };
  if (option === "same_day" && city.trim().toLowerCase() !== "lahore") {
    throw badRequest("Same-day delivery is available in Lahore only");
  }
  if (option === "same_day" && karachiMinutesSinceMidnight(now) >= SAME_DAY_CUTOFF_MINUTES) {
    throw badRequest("Same-day delivery is available for orders placed before 2pm (Pakistan time)");
  }
  return { deliveryOption: option, deliveryFee: option === "same_day" ? SAME_DAY_DELIVERY_FEE : 0 };
}

/* PDF re-audit: delivery ETA on the order + /track. City-derived —
   Lahore within 24 hours, every other city 2–3 days — except a same-day
   order, which arrives today. Exported for tests and for
   /account/orders (account.ts). */
export function deliveryEtaFor(city: string, deliveryOption?: string | null): string {
  if (deliveryOption === "pickup") return "Pick up from the shop";
  if (deliveryOption === "same_day") return "Today";
  /* 1 Dec 2026 (Q4): the promise on the website — Lahore within 24
     hours, every other city 2–3 days */
  return city.trim().toLowerCase() === "lahore" ? "Within 24 hours" : "2–3 days";
}

/* PDF re-audit: the 24h reservation. An unpaid order holds its stock
   only until placedAt + 24h (migration 021); the sweep below releases
   it. Exported for tests. */
export const ORDER_RESERVATION_TTL_MS = 24 * 3600 * 1000;
export const ORDER_RESERVATION_SWEEP_MS = 15 * 60 * 1000;
export const orderReservationExpiresAt = (placedAt: Date): Date =>
  new Date(placedAt.getTime() + ORDER_RESERVATION_TTL_MS);

/* Release sweep (model: sweepExpiredHandoffs in lib/chat.ts — a
   periodic interval in server.ts, idempotent, safe under
   multi-process operation). An order still awaiting payment whose
   reservation has lapsed is cancelled on BOTH sides the /track
   canonical status reads (sales_orders.status + the dispatch
   handover), which frees the stock hold: RESERVED_SQL only counts
   units whose handover is still 'pending'. Paid / under-review /
   already-dispatched orders are never touched — only
   payment_status='awaiting' rows past expiry. A missing
   reservation column (pre-021 DB) logs and returns 0 instead of
   failing the boot interval. */
export async function sweepExpiredOrderReservations(now = Date.now()): Promise<{ checked: number; released: number }> {
  let rows: any[];
  try {
    rows = await q<any[]>(
      `SELECT o.id, o.sales_order_id, o.handover_id, o.tracking_code FROM tx_online_orders o
        WHERE o.company_id = ? AND o.payment_status = 'awaiting'
          AND o.reservation_expires_at IS NOT NULL AND o.reservation_expires_at <= ?`,
      [C(), new Date(now)]);
  } catch (e) {
    if ((e as { code?: string }).code === "ER_BAD_FIELD_ERROR") {
      console.warn("[orders] reservation sweep: 021 column missing, skipping");
      return { checked: 0, released: 0 };
    }
    throw e;
  }
  let released = 0;
  for (const o of rows) {
    /* Conditional flips, so exactly one process wins per order and a
       re-run is a no-op: the handover must still be pending and the
       sales order still confirmed. */
    const h = await q<any>(`UPDATE crm_order_handovers SET status = 'cancelled' WHERE id = ? AND status = 'pending'`, [o.handover_id]);
    const so = await q<any>(`UPDATE sales_orders SET status = 'Cancelled', notes = CONCAT(IFNULL(notes, ''), ?) WHERE id = ? AND status = 'confirmed'`,
      [`\nReservation expired: no payment within 24 hours of placing the order — stock released.`, o.sales_order_id]);
    if (Number(h.affectedRows) || Number(so.affectedRows)) released++;
  }
  if (released > 0) invalidateCatalogCache();
  if (released > 0) console.info(`[orders] reservation sweep: released ${released} unpaid order(s) past the 24h reservation`);
  return { checked: rows.length, released };
}

/* Add-on selections on a laptop line: the customer picks a RAM / SSD
   upgrade size and/or an Extensive Warranty term. Only the CHOICE is
   sent — prices are always computed server-side from the team's price
   list (the `addons` setting) and the laptop's own warranty row
   (tx_product_addons), exactly as GET /catalog/products/:slug shows
   them. Any price a client sends is ignored. */
const addonSelection = z.object({
  ram: z.string().trim().min(1).max(20).optional(),
  ssd: z.string().trim().min(1).max(20).optional(),
  warrantyMonths: z.union([z.literal(6), z.literal(12)]).optional(),
});

const orderBody = z.object({
  channel: z.enum(["website", "app"]),
  items: z.array(z.union([
    z.object({ productId: z.number().int().positive(), qty: z.number().int().min(1).max(5).default(1), sellPrice: z.number().positive().optional(), addons: addonSelection.optional() }),
    z.object({ listingId: z.number().int().positive(), qty: z.number().int().min(1).max(5).default(1) }),
  ])).min(1).max(10),
  customer: z.object({ name: z.string().trim().min(2).max(120), phone: z.string().max(30), phone2: z.string().max(30).optional(), email: z.string().email().max(190).optional() }),
  delivery: z.object({ house: z.string().trim().max(100).optional(), street: z.string().trim().max(150).optional(), area: z.string().trim().min(2).max(150), landmark: z.string().trim().max(200).optional(), city: z.string().trim().min(2).max(100) }),
  /* TechnoX has NO cash on delivery (Faheem, 9 Nov 2026; brief round 1
     B2, 13 Nov 2026): the customer pays by bank transfer and sends the
     screenshot in the chat. The "cod" enum value was removed — a "cod"
     order now fails validation instead of being created with
     payment_status='not_required' + a cod_amount on the handover.
     Historic cod rows in the database are untouched (no live SQL). */
  payment: z.enum(["bank_transfer"]).default("bank_transfer"),
  /* Design v3.0 (§7): same-day delivery in Lahore, Rs 500. Valid
     only when the order city is Lahore AND the order is placed before
     2pm Pakistan time (checked in placeOrder); standard delivery
     stays free. */
  deliveryOption: z.enum(["standard", "same_day", "pickup"]).default("standard"),
  notes: z.string().trim().max(500).optional(),
  visitorId: z.string().max(40).optional(),
  resellerCode: z.string().max(16).optional(),   // order placed through a reseller's shared link
  usePoints: z.number().int().min(0).optional(),  // signed-in customers redeem reward Coins
  couponCode: z.string().trim().max(32).optional(), // coupon: buyer saves, the coupon's owner earns points
  /* Pay-first checkout (round 16, Faheem video 2): the payment proof is
     captured in step 1, BEFORE the order exists, and rides in with
     POST /orders. All three fields are OPTIONAL — a proof-less order is
     created exactly as today ("awaiting") and the screenshot is
     collected afterwards via the existing chat path (§3 of the design
     note). No new payment method: payment stays "bank_transfer" only.
     paymentProof.mediaType mirrors POST /media's kind values (image /
     video / file — a voice note is not payment proof). */
  paymentProof: z.object({
    mediaUrl: z.string().trim().min(1).max(500),
    mediaType: z.enum(["image", "video", "file"]).default("image"),
    fileName: z.string().trim().max(190).optional(),
  }).optional(),
  paymentReference: z.string().trim().min(1).max(100).optional(),
  transactionId: z.string().trim().min(1).max(100).optional(),
});

/* Pay-first (round 16): proof = a screenshot/receipt media URL attached
   to the order. A reference / transaction ID on its own is NOT proof —
   it is stored (staff can match the bank transfer with it) but the
   order stays "awaiting" until a screenshot arrives, exactly as today:
   only the attached screenshot flips the order to "submitted". Exported
   for tests. */
export function hasPaymentProof(input: { paymentProof?: { mediaUrl?: string; mediaType?: string } | null }): boolean {
  return Boolean(input.paymentProof?.mediaUrl?.trim());
}
export type PaymentProof = z.infer<typeof orderBody>["paymentProof"];

export async function placeOrder(input: z.infer<typeof orderBody>, account: AccountCtx | null = null, now: Date = new Date()) {
  const phone = normalizePhone(input.customer.phone);
  if (!phone) throw badRequest("Please enter a valid mobile number, e.g. 0300 1234567");
  const phone2 = input.customer.phone2 ? normalizePhone(input.customer.phone2) : null;
  /* Store pickup: the shop IS the delivery address — force it here so a
     tampered client can never turn a pickup order into a delivery order
     to another city. (The website sends the same values already.) */
  const d = input.deliveryOption === "pickup"
    ? { ...input.delivery, city: "Lahore", area: "Store pickup", house: undefined, street: undefined, landmark: undefined }
    : input.delivery;
  const address = formatAddress(d);
  /* Design v3.0 (§7): same-day delivery (Rs 500) is Lahore-only and
     only for orders placed before 2pm Pakistan time. `now` is
     injectable so tests can pin the clock; live it defaults to the
     current time. */
  const { deliveryOption, deliveryFee } = resolveDeliveryOption(input.deliveryOption, d.city, now);
  /* Pay-first (round 16): proof attached → the order is born
     "submitted" (the existing "screenshot received, under review"
     state — NO new status); no proof → "awaiting", exactly as today.
     The 24h reservation sweep only ever touches 'awaiting' rows, so a
     proof-attached order is protected from it, as the design requires. */
  const hasProof = hasPaymentProof(input);
  const paymentStatus: "submitted" | "awaiting" = hasProof ? "submitted" : "awaiting";

  const rsSet = await getSetting("reseller");
  const rwSet = await getSetting("rewards");
  const addonPrices = await getSetting("addons");
  let reseller: { account_id: number; code: string } | null = null;
  if (input.resellerCode) {
    const [r] = await q<any[]>(`SELECT account_id, code FROM tx_resellers WHERE company_id = ? AND code = ? AND status = 'active'`, [C(), input.resellerCode.toUpperCase()]);
    if (!r) throw badRequest("This reseller link is not active");
    reseller = r;
  }

  return tx(async (c) => {
    /* 1. price and availability come from the CRM, never from the browser */
    const lines: { productId: number | null; description: string; qty: number; price: number; base?: number; note?: string }[] = [];
    for (const it of input.items) {
      if ("productId" in it) {
        await c.query(`SELECT id FROM products WHERE id = ? AND company_id = ? FOR UPDATE`, [it.productId, C()]); // one buyer at a time per laptop
        const p = await one(c,
          `SELECT p.id, p.name, p.sale_price, ${AVAILABLE_SQL("p")} AS available
             FROM products p JOIN tx_product_web w ON w.product_id = p.id AND w.published = 1
            WHERE p.id = ? AND p.company_id = ? AND p.status = 'active'`, [it.productId, C()]);
        if (!p) throw notFound("One of the laptops is no longer available");
        if (Number(p.available) < it.qty) throw new HttpError(409, `Sorry, ${cleanProductName(p.name)} was just sold. Please pick another one.`, "sold_out");
        let price = Number(p.sale_price);
        const sel = it.addons;
        const wantsAddons = !!(sel && (sel.ram || sel.ssd || sel.warrantyMonths));
        if (reseller) {
          if (wantsAddons) throw badRequest("Add-ons can't be combined with reseller pricing — please order without the reseller link for upgrades or extended warranty");
          /* the reseller's own price: from their saved price list, between our price and the allowed margin */
          const saved = await one(c, `SELECT sell_price FROM tx_reseller_prices WHERE account_id = ? AND product_id = ?`, [reseller.account_id, p.id]);
          const sell = Number(it.sellPrice ?? saved?.sell_price ?? price);
          const max = Math.round(price * (1 + rsSet.maxMarginPercent / 100));
          if (sell < price || sell > max) throw badRequest(`Price for ${cleanProductName(p.name)} must be between Rs ${price.toLocaleString("en-PK")} and Rs ${max.toLocaleString("en-PK")}`);
          lines.push({ productId: p.id, description: cleanProductName(p.name), qty: it.qty, price: sell, base: price });
          continue;
        }
        lines.push({ productId: p.id, description: cleanProductName(p.name), qty: it.qty, price });
        if (wantsAddons) {
          /* Add-ons: validate the choices against this laptop's add-on
             row and price them here — the client's numbers never count.
             Each choice becomes its own order line (productId null, like
             partner-stock lines) so the CRM invoice shows it plainly.
             The Extensive Warranty is the flat settings price (B15),
             unless the CRM's Laptop setup gave this laptop its own
             price (warranty_custom = 1, 25 Nov 2026); the old percent
             columns stay ignored. warranty_enabled gates the offer. */
          const ad = await one(c, `SELECT * FROM tx_product_addons WHERE product_id = ?`, [p.id]);
          if (!ad) throw badRequest(`Add-ons are not available for ${cleanProductName(p.name)}`);
          if (sel!.ram || sel!.ssd) {
            const allowed = upgradeOptions(ad, addonPrices);
            if (!allowed) throw badRequest(`Upgrades are not available for ${cleanProductName(p.name)}`);
            if (sel!.ram) {
              const opt = allowed.ram.find((o) => o.size === sel!.ram);
              if (!opt) throw badRequest(`RAM upgrade ${sel!.ram} is not available for ${cleanProductName(p.name)}`);
              lines.push({ productId: null, description: `RAM upgrade to ${opt.size} — ${cleanProductName(p.name)}`, qty: it.qty, price: Number(opt.price) });
            }
            if (sel!.ssd) {
              const opt = allowed.ssd.find((o) => o.size === sel!.ssd);
              if (!opt) throw badRequest(`SSD upgrade ${sel!.ssd} is not available for ${cleanProductName(p.name)}`);
              lines.push({ productId: null, description: `SSD upgrade to ${opt.size} — ${cleanProductName(p.name)}`, qty: it.qty, price: Number(opt.price) });
            }
          }
          if (sel!.warrantyMonths) {
            if (!ad.warranty_enabled) throw badRequest(`Extensive Warranty is not available for ${cleanProductName(p.name)}`);
            const wPrice = productWarrantyPrice(sel!.warrantyMonths, addonPrices, ad, Number(p.sale_price));
            lines.push({ productId: null, description: `TechnoX Extensive Warranty — ${sel!.warrantyMonths} months — ${cleanProductName(p.name)}`, qty: it.qty, price: wPrice });
          }
        }
      } else {
        const l = await one(c, `SELECT * FROM tx_listings WHERE id = ? AND company_id = ? AND visible = 1 AND status <> 'closed' FOR UPDATE`, [it.listingId, C()]);
        if (!l || l.type !== "partner" || !l.buy_enabled || l.expected_price == null) throw badRequest("This listing can only be pre-booked, not bought yet");
        /* 2 Dec 2026: never sell more partner units than the partner has */
        const used = await one(c, `SELECT ${PARTNER_ORDERED_SQL("l")} AS n FROM tx_listings l WHERE l.id = ?`, [l.id]);
        const left = Math.max(0, Number(l.units) - Number(used?.n ?? 0));
        if (left < it.qty) throw badRequest(left > 0 ? `Only ${left} left of ${l.title}` : `${l.title} is sold out`);
        lines.push({ productId: null, description: `${l.title} (partner stock ${l.code})`, qty: it.qty, price: Number(l.expected_price),
          note: `Partner stock ${l.code}: ships from partner in ${l.ships_in_days ?? "?"} days` });
      }
    }
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const margin = lines.reduce((s, l) => s + (l.base != null ? (l.price - l.base) * l.qty : 0), 0);

    /* discounts for signed-in customers (not on reseller orders) */
    let discount = 0, pointsUsed = 0, firstOrder = false;
    if (account && !reseller) {
      const prev = await one(c, `SELECT COUNT(*) AS n FROM tx_online_orders WHERE company_id = ? AND (account_id = ? OR phone = ?)`, [C(), account.id, phone]);
      if (Number(prev.n) === 0 && (rwSet.firstOrderDiscount > 0 || (account.referredBy != null && rwSet.referralFriendDiscount > 0))) {
        firstOrder = true;
        /* Design v3.0 (§12): a referred friend's first laptop gets
           the referral discount (Rs 1,000) INSTEAD of the generic
           first-order discount (Rs 1,500 — the doc §7/§13 app
           first-purchase offer). This is a behaviour change for
           referred first orders only; the amount is team-editable
           (rewards.referralFriendDiscount). */
        const firstOff = account.referredBy != null && rwSet.referralFriendDiscount > 0 ? rwSet.referralFriendDiscount : rwSet.firstOrderDiscount;
        discount += Math.min(firstOff, total);
      }
      if (input.usePoints) {
        await c.query(`SELECT id FROM tx_accounts WHERE id = ? FOR UPDATE`, [account.id]);
        const bal = await pointsBalance(account.id);
        const cap = Math.floor(((total - discount) * rwSet.maxRedeemPercent) / 100 / rwSet.rupeesPerPoint);
        pointsUsed = Math.max(0, Math.min(input.usePoints, bal, cap));
        discount += pointsUsed * rwSet.rupeesPerPoint;
      }
    }

    /* coupon: buyer gets the discount now; the coupon's owner is
       credited loyalty points once the order exists (below) */
    let coupon: CouponRow | null = null, couponOff = 0;
    if (input.couponCode && !reseller) {
      const row = await one(c, `SELECT * FROM tx_coupons WHERE company_id = ? AND code = ? FOR UPDATE`, [C(), input.couponCode.toUpperCase()]);
      if (!row) throw badRequest("This coupon code is not valid");
      const problem = couponProblem(row, total);
      if (problem) throw badRequest(problem);
      couponOff = Math.min(couponDiscount(row, total), total - discount);
      if (couponOff > 0) { coupon = row; discount += couponOff; }
    }
    const payable = total - discount + deliveryFee;

    /* 2. customer: matched by phone like the CRM does, else created */
    let customer = await findCustomerByPhone(c, phone);
    if (!customer) {
      const code = await nextCustomerCode(c);
      const [res] = await c.query(
        `INSERT INTO customers
           (company_id, branch_id, customer_code, customer_type, name, email, phone, alternate_phone, whatsapp,
            billing_address, shipping_address, city, country, credit_limit, credit_days, opening_balance, balance_type,
            current_balance, currency_code, tax_exempt, default_tax_rate, status, notes, source, created_by, updated_by)
         VALUES (?, NULL, ?, 'individual', ?, ?, ?, ?, ?, ?, ?, ?, 'Pakistan', 0, 0, 0, 'debit', 0, 'PKR', 0, 0, 'active', ?, ?, NULL, NULL)`,
        [C(), code, input.customer.name, input.customer.email ?? null, phone, phone2, phone, address, address, d.city,
         `Signed up through the ${input.channel}`, input.channel]);
      customer = { id: (res as any).insertId, customer_code: code };
    } else {
      await c.query(`UPDATE customers SET shipping_address = ?, city = IFNULL(city, ?) WHERE id = ?`, [address, d.city, customer.id]);
    }

    /* 3. lead (won, online) so CRM lead reports count website/app sales */
    const leadNumber = await nextLeadNumber(c);
    const names = lines.map((l) => `${l.qty} x ${l.description}`).join(", ");
    const [first, ...rest] = input.customer.name.split(/\s+/);
    const [leadRes] = await c.query(
      `INSERT INTO crm_leads (company_id, lead_number, first_name, last_name, email, phone, alternate_phone, whatsapp, source, city,
         status, priority, estimated_value, address, description, requirement_note, sales_channel,
         delivery_name, delivery_phone, delivery_phone2, delivery_house, delivery_street, delivery_area, delivery_landmark, delivery_city)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'won', 'high', ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [C(), leadNumber, first, rest.join(" ") || null, input.customer.email ?? null, phone, phone2, phone, input.channel, d.city,
       total, address, `Ordered on the ${input.channel}: ${names}`, names.slice(0, 500),
       input.customer.name, phone, phone2, d.house ?? null, d.street ?? null, d.area, d.landmark ?? null, d.city]);
    const leadId = (leadRes as any).insertId as number;

    /* 4. sales order + items, same shape and notes as the CRM convert flow */
    let orderNumber = await nextDocNumber(c, "sales_orders", "order_number", "SO");
    const today = new Date(Date.now() + 5 * 3600000).toISOString().slice(0, 10);
    const partnerNotes = lines.filter((l) => l.note).map((l) => l.note);
    const notes = [
      `Online order from the ${input.channel} (lead ${leadNumber})`,
      `Deliver to: ${input.customer.name}, ${phone}${phone2 ? " / " + phone2 : ""}`,
      `Address: ${address}`,
      discount ? `Discount: Rs ${discount.toLocaleString("en-PK")}${firstOrder ? " (first app/website order)" : ""}${pointsUsed ? ` (${pointsUsed} reward Coins)` : ""}${coupon ? ` (coupon ${coupon.code})` : ""}` : null,
      deliveryFee ? `Delivery: Same-day delivery in Lahore (Rs ${deliveryFee.toLocaleString("en-PK")})` : null,
      reseller ? `Reseller ${reseller.code}: customer pays reseller price; reseller margin Rs ${margin.toLocaleString("en-PK")} + delivery bonus Rs ${rsSet.deliveryBonus.toLocaleString("en-PK")}` : null,
      hasProof
        ? `Payment: Rs ${payable.toLocaleString("en-PK")} by bank transfer — payment screenshot received WITH the order${input.paymentReference ? ` (ref ${input.paymentReference})` : ""}${input.transactionId && input.transactionId !== input.paymentReference ? ` (transaction ${input.transactionId})` : ""} — team to verify before dispatch (do not dispatch until staff confirm the payment)`
        : `Payment: Rs ${payable.toLocaleString("en-PK")} by bank transfer — AWAITING the customer's payment screenshot in chat (do not dispatch until staff confirm the payment)`,
      ...partnerNotes,
      input.notes ? `Customer note: ${input.notes}` : null,
    ].filter(Boolean).join("\n");
    /* P2-A5 belt-and-braces: the locked counter above should never
       hand out a duplicate, but if the number is ever taken (a CRM
       order created the same number through another path, or the CRM
       adds the unique key on order_number one day), retry with a
       fresh number instead of failing the checkout. A failed INSERT
       inside MySQL rolls back only that statement, so retrying in
       the same transaction is safe. */
    let salesOrderId: number | null = null;
    for (let attempt = 0; attempt < 5 && salesOrderId == null; attempt++) {
      try {
        const [soRes] = await c.query(
          `INSERT INTO sales_orders (company_id, branch_id, order_number, customer_id, quotation_id, order_date, delivery_date,
             status, subtotal, tax_total, discount_total, shipping_total, grand_total, notes, terms, created_by)
           VALUES (?, NULL, ?, ?, NULL, ?, NULL, 'confirmed', ?, 0, ?, ?, ?, ?, NULL, ?)`,
          [C(), orderNumber, customer.id, today, total, discount, deliveryFee, payable, notes, SYSTEM_USER]);
        salesOrderId = (soRes as any).insertId as number;
      } catch (e) {
        if ((e as { code?: string }).code === "ER_DUP_ENTRY" && attempt < 4) {
          orderNumber = await nextDocNumber(c, "sales_orders", "order_number", "SO");
          continue;
        }
        throw e;
      }
    }
    if (salesOrderId == null) throw new Error("Could not create the sales order");
    for (const l of lines) {
      const line = l.qty * l.price;
      await c.query(
        `INSERT INTO sales_order_items (sales_order_id, product_id, description, quantity, unit_price, tax_rate, discount_percent,
           line_subtotal, line_tax, line_discount, line_total) VALUES (?, ?, ?, ?, ?, 0, 0, ?, 0, 0, ?)`,
        [salesOrderId, l.productId, l.description, l.qty, l.price, line, line]);
    }

    /* 5. dispatch handover (pending) -> shows on the CRM Dispatch board.
       Bank-transfer orders carry no COD amount: the money lands in the
       bank first and staff record it as the advance when they confirm
       (B2: cod_amount is always 0 for new orders now). */
    const [hRes] = await c.query(
      `INSERT INTO crm_order_handovers (company_id, lead_id, customer_id, sales_order_id, status, total_amount,
         advance_amount, advance_method, cod_amount, specs_note, delivery_name, delivery_phone, delivery_phone2,
         delivery_house, delivery_street, delivery_area, delivery_landmark, delivery_city, dispatch_notes, created_by)
       VALUES (?, ?, ?, ?, 'pending', ?, 0, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [C(), leadId, customer.id, salesOrderId, payable, partnerNotes.join("; ") || null, input.customer.name, phone, phone2,
       d.house ?? null, d.street ?? null, d.area, d.landmark ?? null, d.city, input.notes ?? null, SYSTEM_USER]);
    const handoverId = (hRes as any).insertId as number;

    /* 6. our link + tracking code. PDF re-audit: the 24h reservation
       (migration 021) — placedAt + 24h, from the same injectable `now`
       the cutoff check uses, so tests can pin it. */
    const reservationExpiresAt = orderReservationExpiresAt(now);
    let code = trackingCode();
    for (let i = 0; i < 5 && (await one(c, `SELECT 1 AS x FROM tx_online_orders WHERE tracking_code = ?`, [code])); i++) code = trackingCode();
    /* Pay-first (round 16): the proof rides in on the order row itself
       (migration 031 columns, all nullable). On a stale DB without
       them (pre-031, e.g. a deploy-skew window) the INSERT degrades to
       the old shape instead of failing the checkout — the order is
       still created "submitted" and the proof still reaches staff via
       the linkOrderToChat message below, which carries the media. A
       failed INSERT inside MySQL rolls back only that statement, so
       retrying in the same transaction is safe (same pattern as the
       duplicate-order-number retry above). The new column names are
       NOT MariaDB reserved words (checked before writing migration
       031 — `transaction` alone is reserved, `transaction_id` is
       not), so the INSERT uses this file's plain-identifier style
       like every other statement here; the migration itself quotes
       every identifier with backticks. */
    const proofUrl = hasProof ? input.paymentProof!.mediaUrl : null;
    const proofType = hasProof ? input.paymentProof!.mediaType : null;
    const proofArgs = [C(), code, reseller ? "reseller" : input.channel, salesOrderId, handoverId, leadId, customer.id, account?.id ?? null, reseller?.account_id ?? null,
      phone, d.city, total, discount, pointsUsed, input.payment, paymentStatus, input.visitorId ?? null, deliveryOption, deliveryFee, reservationExpiresAt,
      proofUrl, proofType, input.paymentReference ?? null, input.transactionId ?? null];
    try {
      await c.query(
        `INSERT INTO tx_online_orders (company_id, tracking_code, channel, sales_order_id, handover_id, lead_id, customer_id, account_id, reseller_id, phone, city, total, discount, points_used, payment_method, payment_status, visitor_id, delivery_option, delivery_fee, reservation_expires_at, payment_proof_url, payment_proof_type, payment_reference, transaction_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        proofArgs);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      console.warn("[orders] pay-first columns missing (pre-031 DB); order placed without stored proof — proof still reaches staff via the order chat message");
      await c.query(
        `INSERT INTO tx_online_orders (company_id, tracking_code, channel, sales_order_id, handover_id, lead_id, customer_id, account_id, reseller_id, phone, city, total, discount, points_used, payment_method, payment_status, visitor_id, delivery_option, delivery_fee, reservation_expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        proofArgs.slice(0, 20));
    }
    /* C-18 (live test 15 Nov 2026): the CRM Dispatch board searches
       h.tracking_code (crm_order_handovers.tracking_code — the column
       exists so the board can be searched by website code) — but
       NOTHING ever wrote the code there: it lived only on
       tx_online_orders, so a tracking-code search always returned
       "No orders here" while the order number worked. Mirror the
       code onto the handover here, in the same transaction. The
       column is CRM-ensured (ensureHandoverTable auto-adds it); on
       a stale DB without it this degrades to a logged warning
       instead of failing the checkout — same pattern as the
       pre-015 / pre-021 guards elsewhere in this file. */
    try {
      await c.query(`UPDATE crm_order_handovers SET tracking_code = ? WHERE id = ?`, [code, handoverId]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      console.warn("[orders] handover tracking_code column missing; dispatch search by code will miss this order");
    }
    const onlineId = (await one(c, `SELECT id FROM tx_online_orders WHERE tracking_code = ?`, [code])).id;
    if (pointsUsed) await c.query(`INSERT INTO tx_points (company_id, account_id, points, reason, ref) VALUES (?, ?, ?, 'redeem', ?)`, [C(), account!.id, -pointsUsed, code]);
    if (coupon) {
      /* the coupon's owner earns loyalty points for bringing this sale
         (never for using their own code); uq_once on tx_points and
         uq_order on tx_coupon_uses keep a retry from double-counting */
      const owner = coupon.owner_account_id != null ? Number(coupon.owner_account_id) : null;
      const award = owner != null && owner !== account?.id ? Number(coupon.owner_points) : 0;
      await c.query(`INSERT INTO tx_coupon_uses (company_id, coupon_id, online_order_id, account_id, discount, points_awarded) VALUES (?, ?, ?, ?, ?, ?)`,
        [C(), coupon.id, onlineId, account?.id ?? null, couponOff, award]);
      /* D9 (QA-5): check-and-increment atomicity. The coupon row was
         already locked with SELECT ... FOR UPDATE at the top of this
         same transaction (orders.ts placeOrder), so the max_uses check
         in couponProblem() and this increment cannot interleave with
         another order. Belt-and-braces: the increment itself refuses
         to move past max_uses, and a 0-affected-rows result aborts the
         order (the transaction rolls back) instead of overselling the
         coupon. */
      const inc = await c.query(`UPDATE tx_coupons SET used_count = used_count + 1 WHERE id = ? AND (max_uses IS NULL OR used_count < max_uses)`, [coupon.id]);
      if (!Number((inc as { affectedRows?: number }).affectedRows)) throw badRequest("This coupon has reached its usage limit");
      if (award > 0) await c.query(`INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref) VALUES (?, ?, ?, 'coupon', ?)`, [C(), owner, award, code]);
    }
    if (reseller) await c.query(`INSERT INTO tx_reseller_earnings (company_id, account_id, online_order_id, margin, bonus) VALUES (?, ?, ?, ?, ?)`, [C(), reseller.account_id, onlineId, margin, rsSet.deliveryBonus]);
    if (account && !account.customerId) await c.query(`UPDATE tx_accounts SET customer_id = ? WHERE id = ?`, [customer.id, account.id]);
    if (input.visitorId) await c.query(`UPDATE tx_visitors SET phone = ? WHERE visitor_id = ?`, [phone, input.visitorId]);

    return {
      orderNumber, trackingCode: code, total, discount, payable, pointsUsed, firstOrderDiscount: firstOrder,
      payment: input.payment, deliveryOption, deliveryFee,
      /* PDF re-audit: delivery ETA (city-derived) + the 24h
         reservation deadline, so checkout can show both. */
      deliveryEta: deliveryEtaFor(d.city, deliveryOption), reservationExpiresAt,
      paymentStatus,
      /* Pay-first (round 16): echo the stored proof back so the client
         can show "screenshot received — awaiting verification" instead
         of prompting for one. Nulls when no proof was attached. */
      paymentProof: hasProof ? { mediaUrl: input.paymentProof!.mediaUrl, mediaType: input.paymentProof!.mediaType, fileName: input.paymentProof!.fileName ?? null } : null,
      paymentReference: input.paymentReference ?? null,
      transactionId: input.transactionId ?? null,
      coupon: coupon ? { code: coupon.code, discount: couponOff } : null,
      /* where to pay, for the checkout's next step (bank-transfer journey) */
      paymentDetails: await getSetting("payment"),
      items: lines.map((l) => ({ description: l.description, qty: l.qty, price: l.price })),
    };
  });
}

export async function orderRoutes(app: FastifyInstance) {
  app.post("/orders", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = orderBody.parse(req.body);
    const out = await placeOrder(body, await accountFromRequest(req));
    invalidateCatalogCache(); // tester #13: the sold laptop leaves /shop at once
    reply.status(201);
    /* Design v3.0 (§7) / checkout mockup: automatic order-linked chat
       message on Place Order. Runs AFTER the order commits and is
       best-effort — a chat failure must never fail a placed order
       (the B12 payment auto-post is the separate screenshot step). */
    if (body.visitorId) {
      try {
        await linkOrderToChat({
          channel: body.channel, visitorId: body.visitorId, name: body.customer.name, phone: normalizePhone(body.customer.phone),
          orderNumber: out.orderNumber, trackingCode: out.trackingCode, payable: out.payable,
          items: out.items.map((l) => `${l.qty} x ${l.description}`).join(", "),
          paymentProof: body.paymentProof, paymentReference: body.paymentReference, transactionId: body.transactionId,
        });
      } catch (e) { console.warn("[orders] order-linked chat message failed:", (e as Error).message); }
    }
    return out;
  });

  /* Tracking: code + the phone used on the order (so codes alone reveal nothing).
     QA-5 S11: rate-limited 60/min/IP — an unguarded lookup is a free
     oracle for guessing tracking codes. */
  /* 25 Nov 2026 (Faheem): when an order is dispatched the customer gets
     the courier, the tracking number and the bill in the order's own
     chat. The bill link carries a signed key (never the phone number),
     so only someone the link was sent to can open it. */
  const invoiceKey = (code: string) =>
    crypto.createHmac("sha256", config.JWT_SECRET).update(`invoice:${code.toUpperCase()}`).digest("hex").slice(0, 24);
  const siteUrl = () => config.WEBSITE_URL.replace(/\/+$/, "");

  app.get("/orders/track/:code/invoice", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const { code } = z.object({ code: z.string().max(12) }).parse(req.params);
    const { k, phone } = z.object({ k: z.string().max(64).optional(), phone: z.string().max(30).optional() }).parse(req.query);
    const tc = code.toUpperCase();
    const keyOk = !!k && k.length === 24 && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(invoiceKey(tc)));
    const [o] = await q<any[]>(
      `SELECT o.tracking_code, o.phone, c.name, o.city, o.sales_order_id, so.order_number, h.courier, h.tracking_no, h.shipped_at
         FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
         LEFT JOIN customers c ON c.id = o.customer_id
        WHERE o.tracking_code = ? AND o.company_id = ? LIMIT 1`, [tc, C()]);
    if (!o || (!keyOk && !(phone && normalizePhone(phone) === o.phone))) throw notFound("Invoice not found");
    const [inv] = await q<any[]>(
      `SELECT id, invoice_number, invoice_date, status, subtotal, tax_total, discount_total, shipping_total, grand_total, paid_amount, balance
         FROM invoices WHERE company_id = ? AND sales_order_id = ? AND LOWER(COALESCE(status, '')) <> 'cancelled' ORDER BY id DESC LIMIT 1`,
      [C(), o.sales_order_id]);
    if (!inv) throw notFound("The bill for this order is not ready yet");
    const lines = await q<any[]>(`SELECT description, quantity, unit_price, line_total FROM invoice_items WHERE invoice_id = ? ORDER BY id`, [inv.id]);
    const num = (v: unknown) => Number(v ?? 0);
    return {
      invoiceNumber: inv.invoice_number, invoiceDate: inv.invoice_date, orderNumber: o.order_number, trackingCode: o.tracking_code,
      customer: { name: o.name ?? null, city: o.city ?? null },
      items: lines.map((l) => ({ description: l.description, quantity: num(l.quantity), unitPrice: num(l.unit_price), total: num(l.line_total) })),
      subtotal: num(inv.subtotal), discount: num(inv.discount_total), tax: num(inv.tax_total), shipping: num(inv.shipping_total),
      total: num(inv.grand_total), paid: num(inv.paid_amount), balance: num(inv.balance),
      courier: o.courier ?? null, trackingNo: o.tracking_no ?? null, courierTrackUrl: courierTrackUrl(o.courier, o.tracking_no),
    };
  });

  app.post("/admin/orders/:code/dispatch-message", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    /* 25 Nov 2026: the CRM's Dispatch step permission sends it too */
    const a = await requirePerm(req, "orders.online", "dispatch.manage", "orders.dispatch");
    const { code } = z.object({ code: z.string().max(12) }).parse(req.params);
    const tc = code.toUpperCase();
    const [o] = await q<any[]>(
      `SELECT o.tracking_code, o.conversation_id, o.sales_order_id, so.order_number, h.courier, h.tracking_no
         FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
        WHERE o.tracking_code = ? AND o.company_id = ? LIMIT 1`, [tc, C()]);
    if (!o) throw notFound("Order not found");
    if (!o.conversation_id) return { posted: false, reason: "This order has no chat" };
    const [inv] = await q<any[]>(
      `SELECT invoice_number FROM invoices WHERE company_id = ? AND sales_order_id = ? AND LOWER(COALESCE(status, '')) <> 'cancelled' ORDER BY id DESC LIMIT 1`,
      [C(), o.sales_order_id]);
    const site = siteUrl();
    const body = [
      `Your order ${o.order_number} has been dispatched`,
      o.courier ? `Courier: ${o.courier}` : null,
      o.tracking_no ? `Tracking number: ${o.tracking_no}` : null,
      courierTrackUrl(o.courier, o.tracking_no) ? `Track with ${o.courier}: ${courierTrackUrl(o.courier, o.tracking_no)}` : null,
      `Track your order: ${site}/track?code=${encodeURIComponent(tc)}`,
      inv ? `Your bill ${inv.invoice_number}: ${site}/invoice/${encodeURIComponent(tc)}?k=${invoiceKey(tc)}` : null,
      "Thank you for shopping with TechnoX. Reply here if you need anything.",
    ].filter(Boolean).join("\n");
    const out = await addMessage(Number(o.conversation_id), "staff", { body }, a.userId, { runAgent: false });
    return { posted: true, messageId: out.message?.id ?? null };
  });

  app.get("/orders/track/:code", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { code } = z.object({ code: z.string().max(12) }).parse(req.params);
    const { phone } = z.object({ phone: z.string().max(30) }).parse(req.query);
    const norm = normalizePhone(phone);
    const o = (await q<any[]>(
      `SELECT o.tracking_code, o.channel, o.total, o.discount, o.delivery_option, o.delivery_fee, o.reservation_expires_at, o.created_at, o.payment_method, o.payment_status, so.order_number, so.status AS so_status, h.status, h.courier, h.tracking_no,
              h.shipped_at, h.delivered_at, h.delivery_city
         FROM tx_online_orders o
         JOIN sales_orders so ON so.id = o.sales_order_id
         JOIN crm_order_handovers h ON h.id = o.handover_id
        WHERE o.tracking_code = ? AND o.phone = ? AND o.company_id = ?`, [code.toUpperCase(), norm, C()]))[0];
    if (!o) throw notFound("No order found with this code and phone number");
    const items = await q<any[]>(`SELECT description, quantity, unit_price FROM sales_order_items WHERE sales_order_id = (SELECT sales_order_id FROM tx_online_orders WHERE tracking_code = ?)`, [o.tracking_code]);
    /* Canonical status (full-test P0, 12 Nov 2026): the CRM cancels an order by
       setting sales_orders.status = 'Cancelled' and never touches the dispatch
       handover, so h.status stays 'pending' and /track kept showing "Order
       confirmed" + a "Pay Rs …" block for a cancelled order (SO-2026-0010).
       Either side saying cancelled wins; so.status is compared case-insensitively
       because the CRM writes 'Cancelled' while the API writes 'cancelled'. */
    const isCancelled = o.status === "cancelled" || String(o.so_status ?? "").toLowerCase() === "cancelled";
    const status = isCancelled ? "cancelled" : o.status;
    const s = STATUS_TEXT[status] ?? { step: 1, text: status };
    /* Design v3.0 (§7): stage/stageText are ADDITIVE — step,
       statusText and paymentStatus above keep their exact old
       values (the website TrackView contract reads step +
       paymentStatus). Cancelled orders carry no payment fields. */
    const st = isCancelled ? { stage: 0, stageText: "Cancelled" } : orderStage(status, o.payment_status, o.delivery_option);
    const payText = isCancelled ? null
      : o.payment_method !== "bank_transfer" ? null
      : o.payment_status === "confirmed" ? "Payment confirmed"
      : o.payment_status === "submitted" ? "Payment screenshot received — our team is verifying it"
      : "Waiting for your bank transfer — send the payment screenshot in the chat";
    return {
      trackingCode: o.tracking_code, orderNumber: o.order_number, status, step: s.step,
      /* QA 21 Nov 2026 (BUG-14): a bank-transfer order waiting for its
         payment check is not "Order confirmed" yet. step is unchanged. */
      statusText: status === "pending" && o.payment_method === "bank_transfer" && o.payment_status !== "confirmed" ? "Awaiting payment confirmation" : s.text,
      stage: st.stage, stageText: st.stageText,
      /* Cancelled orders ask for no money: payment fields are null, and
         TrackView hides the payment block whenever status is cancelled. */
      paymentMethod: isCancelled ? null : o.payment_method, paymentStatus: isCancelled ? null : o.payment_status, paymentText: payText,
      /* Design v3.0 (§7): same-day delivery (Rs 500, Lahore only). The
         `total` stays the amount the customer owes (total - discount +
         delivery fee); deliveryFee is also exposed on its own so the
         website can show the breakdown. */
      deliveryOption: o.delivery_option ?? "standard", deliveryFee: Number(o.delivery_fee ?? 0),
      /* PDF re-audit: delivery ETA (Lahore within 24 hours, other cities
         2–3 days; same-day orders arrive today) + the 24h reservation
         deadline (null on pre-021 rows). */
      deliveryEta: deliveryEtaFor(o.delivery_city ?? "", o.delivery_option),
      reservationExpiresAt: o.reservation_expires_at ?? null,
      courier: o.courier, courierTracking: o.tracking_no, courierTrackUrl: courierTrackUrl(o.courier, o.tracking_no), city: o.delivery_city, total: Number(o.total) - Number(o.discount) + Number(o.delivery_fee ?? 0), discount: Number(o.discount),
      placedAt: o.created_at, shippedAt: o.shipped_at, deliveredAt: o.delivered_at,
      items: items.map((i) => ({ description: i.description, qty: Number(i.quantity), price: Number(i.unit_price) })),
    };
  });

  app.get("/admin/orders", async (req) => {
    await requirePerm(req, "orders.online");
    const f = z.object({ status: z.string().max(20).optional(), channel: z.enum(["website", "app", "reseller"]).optional() }).parse(req.query);
    const where = ["o.company_id = ?"]; const args: unknown[] = [C()];
    /* Same canonical status as /track (see above): a CRM cancellation sets
       sales_orders.status, not the handover, so filtering / listing by
       h.status alone would keep showing a cancelled order as confirmed. */
    if (f.status === "cancelled") { where.push("(h.status = ? OR LOWER(so.status) = 'cancelled')"); args.push("cancelled"); }
    else if (f.status) { where.push("h.status = ?"); args.push(f.status); }
    if (f.channel) { where.push("o.channel = ?"); args.push(f.channel); }
    const rows = await q<any[]>(
      `SELECT o.tracking_code, o.channel, o.total - o.discount + o.delivery_fee AS total, o.delivery_option, o.delivery_fee, o.city, o.created_at, o.payment_method, o.payment_status, so.order_number, so.status AS so_status, h.status, h.courier, h.tracking_no, c.name AS customer, o.phone
         FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id
         JOIN crm_order_handovers h ON h.id = o.handover_id JOIN customers c ON c.id = o.customer_id
        WHERE ${where.join(" AND ")} ORDER BY o.id DESC LIMIT 300`, args);
    return rows.map((r) => {
      const { so_status, ...rest } = r;
      const cancelled = r.status === "cancelled" || String(so_status ?? "").toLowerCase() === "cancelled";
      const status = cancelled ? "cancelled" : r.status;
      const st = cancelled ? { stage: 0, stageText: "Cancelled" } : orderStage(status, r.payment_status, r.delivery_option);
      return { ...rest, total: Number(r.total), deliveryOption: r.delivery_option ?? "standard", deliveryFee: Number(r.delivery_fee ?? 0), status, statusText: STATUS_TEXT[status]?.text ?? status, stage: st.stage, stageText: st.stageText };
    });
  });

  /* Staff verify the bank-transfer screenshot (it arrives in the chat
     labelled "Payment confirmation"): the order becomes a confirmed New
     Order and the money is recorded on the CRM handover as an advance,
     exactly like the CRM's own flow records a received payment. */
  app.post("/admin/orders/:code/confirm-payment", async (req) => {
    const a = await requirePerm(req, "orders.online", "dispatch.manage", "orders.payment"); // 25 Nov 2026: the CRM's Payment step permission
    const { code } = z.object({ code: z.string().max(12) }).parse(req.params);
    return tx(async (c) => {
      const o = await one(c, `SELECT o.*, so.order_number FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id WHERE o.tracking_code = ? AND o.company_id = ? FOR UPDATE`, [code.toUpperCase(), C()]);
      if (!o) throw notFound("Order not found");
      if (o.payment_method !== "bank_transfer") throw badRequest("This order was not paid by bank transfer");
      if (o.payment_status === "confirmed") return { ok: true, already: true, orderNumber: o.order_number, paymentStatus: "confirmed" };
      if (o.payment_status !== "submitted") throw badRequest("Wait for the customer's payment screenshot before confirming this payment");
      /* payable includes the same-day delivery fee (§7): total - discount + delivery_fee. */
      const payable = Number(o.total) - Number(o.discount) + Number(o.delivery_fee ?? 0);
      await c.query(`UPDATE tx_online_orders SET payment_status = 'confirmed', payment_confirmed_by = ?, payment_confirmed_at = NOW() WHERE id = ?`, [a.userId, o.id]);
      await c.query(`UPDATE crm_order_handovers SET advance_amount = ?, advance_method = 'bank_transfer', cod_amount = 0 WHERE id = ?`, [payable, o.handover_id]);
      await c.query(`UPDATE sales_orders SET notes = CONCAT(IFNULL(notes, ''), ?) WHERE id = ?`,
        [`\nPayment confirmed by ${a.name}: Rs ${payable.toLocaleString("en-PK")} received by bank transfer (screenshot verified in chat).`, o.sales_order_id]);
      /* the customer record already exists from checkout; make sure a
         signed-in buyer's account points at it */
      if (o.account_id) await c.query(`UPDATE tx_accounts SET customer_id = ? WHERE id = ? AND customer_id IS NULL`, [o.customer_id, o.account_id]);
      /* Fix round 2: audit trail — the CRM audit log showed only
         logins because nothing ever wrote a business action. Same
         transaction, so the entry rolls back with the action. */
      await logAudit({ userId: a.userId, action: "payment_confirm", entityType: "order", entityId: Number(o.id),
        oldValues: { paymentStatus: o.payment_status },
        newValues: { trackingCode: code.toUpperCase(), orderNumber: o.order_number, amount: payable, paymentMethod: "bank_transfer", paymentStatus: "confirmed" },
        ip: req.ip, userAgent: req.headers["user-agent"] }, c);
      return { ok: true, orderNumber: o.order_number, paymentStatus: "confirmed", amount: payable };
    });
  });
}
