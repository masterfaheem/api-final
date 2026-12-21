import { courierTrackUrl } from "../lib/courier.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { consumeOtp, pointsBalance, requestOtp, requireAccount, revokeAccountTokens, verifyOtp } from "../lib/accounts.js";
import { logAudit } from "../lib/audit.js";
import { badRequest, HttpError } from "../lib/errors.js";
import { settle } from "../lib/settle.js";
import { nextTier, tierFor } from "../lib/rewards.js";
import { safeJson } from "../lib/safeJson.js";
import { getSetting, type Settings } from "../lib/settings.js";
import { orderStage, deliveryEtaFor } from "./orders.js";

const C = () => config.COMPANY_ID;
const STATUS: Record<string, string> = { pending: "Order confirmed", invoiced: "Being tested", shipped: "On the way", delivered: "Delivered", completed: "Completed", cancelled: "Cancelled",
  /* 24 Nov 2026: the CRM pipeline's own stages, in the customer's words */
  confirmed: "Order confirmed", operations: "Being tested", ready: "Quality check passed", packed: "Packed, ready to dispatch" };

/* Design v3.0 (§12) tiers — shared by /account/me and
   /account/rewards so both carry the same tier. Lifetime Coins
   EARNED (positive tx_points rows only) decide Silver/Gold
   against the team-editable thresholds (rewards.tierSilverAt /
   tierGoldAt, defaults 1,000 / 5,000 — placeholders, NOT from
   the doc: the doc names the tiers but sets NO thresholds, so
   confirm them with the user/Faheem. Until then a customer with
   579 lifetime Coins (e.g. Ali, live) has tier null — below
   Silver — and nextTier says how far Silver is. */
export async function accountTier(accountId: number, rw: Settings["rewards"]) {
  const [life] = await q<any[]>(`SELECT COALESCE(SUM(CASE WHEN points > 0 THEN points ELSE 0 END), 0) AS earned FROM tx_points WHERE account_id = ?`, [accountId]);
  const lifetimeEarned = Number(life?.earned ?? 0);
  const thresholds = { silverAt: rw.tierSilverAt, goldAt: rw.tierGoldAt };
  return { tier: tierFor(lifetimeEarned, thresholds), lifetimeEarned, nextTier: nextTier(lifetimeEarned, thresholds) };
}

/* PDF re-audit: the 100-day warranty runs from the DELIVERY date.
   Never guessed — delivered_at comes from the dispatch handover. */
export const WARRANTY_DAYS = 100;

export async function accountRoutes(app: FastifyInstance) {
  app.post("/account/otp", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = z.object({ phone: z.string().max(30) }).parse(req.body);
    const r = await requestOtp(b.phone, req.ip);
    /* Tester #36 (22 Nov 2026): a failed send was HTTP 200, and the app's
       sign-in screen (which only checks for an error) went on to "enter
       the code" for a code that never left. A failed send is now HTTP
       503 with the same JSON body, so every client shows the error. */
    if (!r.sent) reply.status(503);
    /* P2-12 (QA 14 Nov 2026): ok is HONEST now — ok:true only when a
       code was actually sent. When nothing was sent (no Meta WhatsApp
       credentials — P1-6, owner ka kaam) the reply is still HTTP 200
       with ok:false + sentBy:"pending" + a clear error, and NO devCode
       is ever leaked. Website contract: SignIn.tsx already reads
       sentBy ("pending" → honest "couldn't send" message, stays on the
       phone step) and never reads `ok`, so this change cannot break
       its flow — it only stops any other client from treating a
       never-sent code as sent. */
    return {
      ok: r.sent, phone: r.phone, sentBy: r.sent ? "whatsapp" : "pending", devCode: r.devCode,
      ...(r.sent ? {} : { error: "We couldn't send the code on WhatsApp right now. Please try again in a bit, or contact us on 0322-4350505." }),
    };
  });

  app.post("/account/verify", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const b = z.object({ phone: z.string().max(30), code: z.string().regex(/^\d{6}$/), name: z.string().trim().max(120).optional(),
      city: z.string().trim().max(100).optional(), referralCode: z.string().max(16).optional() }).parse(req.body);
    return verifyOtp(b.phone, b.code, b);
  });

  /* Sign out (QA 21 Nov 2026, BUG-04): cancels every token issued to
     this account so far — on this phone and any other device. */
  app.post("/account/logout", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await requireAccount(req);
    await revokeAccountTokens(a.id);
    return { ok: true };
  });

  /* Delete my account (QA 21 Nov 2026, BUG-03 — required by Google Play
     and the App Store). Two steps, like sign-in: POST /account/otp sends
     a code to the account's own phone, then this call with that code.
     What goes (as /p/delete-account promises): name, phone, city,
     reward points, saved finder answers, chat history and the chats'
     access tokens. What stays: orders and invoices (tax, accounting and
     warranty records) — they keep no app login. Every token is cancelled,
     so the app and website are signed out everywhere. */
  app.post("/account/delete", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    const a = await requireAccount(req);
    const b = z.object({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code we sent you") }).parse(req.body);
    await consumeOtp(a.phone, b.code);
    const phone10 = String(a.phone).replace(/\D/g, "").slice(-10);
    /* chats on this number: messages removed, guest access closed */
    const convs = await q<any[]>(
      `SELECT id FROM tx_conversations WHERE company_id = ? AND RIGHT(REPLACE(REPLACE(IFNULL(phone,''),'-',''),' ',''), 10) = ?`, [C(), phone10]);
    const convIds = convs.map((c) => Number(c.id));
    if (convIds.length) {
      const marks = convIds.map(() => "?").join(",");
      await q(`DELETE FROM tx_messages WHERE conversation_id IN (${marks})`, convIds);
      await q(`UPDATE tx_conversations SET customer_name = NULL, phone = NULL, customer_token = NULL, status = 'closed' WHERE id IN (${marks})`, convIds);
    }
    await q(`DELETE FROM tx_points WHERE account_id = ?`, [a.id]);
    await q(`DELETE FROM tx_finder_answers WHERE account_id = ?`, [a.id]).catch(() => undefined);
    await revokeAccountTokens(a.id);
    /* the unique phone slot is freed so the number can sign up again later */
    const r = await q<any>(`UPDATE tx_accounts SET status = 'deleted', name = NULL, city = NULL, phone = ? WHERE id = ? AND company_id = ?`, [`del-${a.id}`, a.id, C()]);
    if (!r?.affectedRows) throw new HttpError(500, "Could not delete the account — please contact us on 0322-4350505", "delete_failed");
    await logAudit({ action: "account_delete", entityType: "account", entityId: a.id,
      oldValues: { phoneLast4: phone10.slice(-4) }, newValues: { status: "deleted", chatsCleared: convIds.length },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return { ok: true };
  });

  app.get("/account/me", async (req) => {
    const a = await requireAccount(req);
    /* (24, live test 15 Nov 2026): settle on read — the hourly timer
       alone left a delivered order showing 0 Coins for up to an hour
       (and a process restart resets the timer, so on the live host it
       could lag indefinitely). settle() is idempotent (INSERT IGNORE
       / uq_once), so concurrent reads double-run safely; a settle
       failure must never break the read itself. */
    await settle().catch((e) => console.warn("[account] settle on read failed:", (e as Error).message));
    const [r] = await q<any[]>(`SELECT r.code, r.status FROM tx_resellers r WHERE r.account_id = ?`, [a.id]);
    const rw = await getSetting("rewards");
    const [prev] = await q<any[]>(`SELECT COUNT(*) AS n FROM tx_online_orders WHERE account_id = ? OR phone = ?`, [a.id, a.phone]);
    /* Design v3.0 (§12): a referred friend's first laptop gets the
       referral discount (Rs 1,000) instead of the generic first-order
       discount (Rs 1,500) — same rule as checkout (orders.ts). */
    const firstOff = a.referredBy != null && rw.referralFriendDiscount > 0 ? rw.referralFriendDiscount : rw.firstOrderDiscount;
    return {
      id: a.id, phone: a.phone, name: a.name, referralCode: a.referralCode, points: await pointsBalance(a.id),
      /* Fix round 2: tier used to live ONLY on /account/rewards,
         so the /more account card (which reads /account/me) could
         never show it — "579 Coins" with no tier. Same values as
         /account/rewards, from the same helper. */
      ...(await accountTier(a.id, rw)),
      firstOrderDiscount: Number(prev.n) === 0 ? firstOff : 0,
      reseller: r ? { code: r.code, status: r.status } : null,
    };
  });

  app.patch("/account/me", async (req) => {
    const a = await requireAccount(req);
    const b = z.object({ name: z.string().trim().min(2).max(120).optional(), city: z.string().trim().max(100).optional() }).parse(req.body);
    await q(`UPDATE tx_accounts SET name = COALESCE(?, name), city = COALESCE(?, city) WHERE id = ?`, [b.name ?? null, b.city ?? null, a.id]);
    return { ok: true };
  });

  app.get("/account/orders", async (req) => {
    const a = await requireAccount(req);
    const rows = await q<any[]>(
      `SELECT o.tracking_code, o.total - o.discount + o.delivery_fee AS total, o.delivery_option, o.delivery_fee, o.reservation_expires_at, o.city, o.created_at, o.payment_status, so.order_number, so.status AS so_status, h.status, h.courier, h.tracking_no, i.invoice_number,
              (SELECT GROUP_CONCAT(description SEPARATOR ', ') FROM sales_order_items WHERE sales_order_id = o.sales_order_id) AS items
         FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
         LEFT JOIN invoices i ON i.sales_order_id = o.sales_order_id AND i.company_id = o.company_id
        WHERE o.company_id = ? AND (o.account_id = ? OR o.phone = ?) AND o.reseller_id IS NULL ORDER BY o.id DESC LIMIT 50`, [C(), a.id, a.phone]);
    /* Same canonical status as /orders/track (full-test P0, 12 Nov 2026):
       a CRM cancellation sets sales_orders.status, not the handover, so
       h.status alone kept showing a cancelled order as confirmed. */
    return rows.map((r) => { const status = r.status === "cancelled" || String(r.so_status ?? "").toLowerCase() === "cancelled" ? "cancelled" : r.status;
      /* Design v3.0 (§7): stage/stageText added; status/statusText
         keep their old values. */
      const st = status === "cancelled" ? { stage: 0, stageText: "Cancelled" } : orderStage(status, r.payment_status, r.delivery_option);
      return { trackingCode: r.tracking_code, orderNumber: r.order_number, invoiceNumber: r.invoice_number ?? null, total: Number(r.total), placedAt: r.created_at,
      /* PDF re-audit: the total above is total − discount + delivery_fee
         (it used to omit the Rs 500 same-day fee, understating the
         amount owed); deliveryEta + reservationExpiresAt match /track. */
      deliveryOption: r.delivery_option ?? "standard", deliveryFee: Number(r.delivery_fee ?? 0),
      deliveryEta: deliveryEtaFor(r.city ?? "", r.delivery_option), reservationExpiresAt: r.reservation_expires_at ?? null,
      status,
        /* QA 21 Nov 2026 (BUG-14): an unpaid order is not "confirmed" yet */
        statusText: status === "pending" && r.payment_status !== "confirmed" && r.payment_status != null ? "Awaiting payment confirmation" : (STATUS[status] ?? status),
        stage: st.stage, stageText: st.stageText, courier: r.courier, courierTracking: r.tracking_no, courierTrackUrl: courierTrackUrl(r.courier, r.tracking_no), items: r.items }; });
  });

  /* PDF re-audit: My devices — the laptops this customer actually
     owns, derived from their DELIVERED orders (never from a wishlist
     or a guess). Warranty is 100 days from the delivery date recorded
     on the dispatch handover; days left is computed from that date,
     clamped at 0 once expired. Serial is returned ONLY if the CRM
     stores one — no serial column exists anywhere in the API/CRM
     schema today, so serial is always null until the CRM records it. */
  app.get("/account/devices", async (req) => {
    const a = await requireAccount(req);
    const rows = await q<any[]>(
      `SELECT o.tracking_code, o.city, so.order_number, h.delivered_at,
              (SELECT MIN(i.invoice_date) FROM invoices i WHERE i.sales_order_id = o.sales_order_id AND i.status <> 'cancelled') AS billed_at,
              (SELECT GROUP_CONCAT(description SEPARATOR ', ') FROM sales_order_items WHERE sales_order_id = o.sales_order_id) AS items
         FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
        WHERE o.company_id = ? AND (o.account_id = ? OR o.phone = ?) AND o.reseller_id IS NULL
          AND (h.status IN ('delivered', 'completed') OR LOWER(so.status) IN ('delivered', 'completed'))
        ORDER BY h.delivered_at DESC, o.id DESC LIMIT 50`, [C(), a.id, a.phone]);
    const now = Date.now();
    /* client 22 Nov: approved invoice claims are devices too */
    let claimed: any[] = [];
    try {
      claimed = await q<any[]>(
        `SELECT c.id AS claim_id, i.invoice_number, i.invoice_date,
                (SELECT GROUP_CONCAT(description SEPARATOR ', ') FROM invoice_items WHERE invoice_id = i.id) AS items
           FROM tx_device_claims c JOIN invoices i ON i.id = c.invoice_id
          WHERE c.account_id = ? AND c.status = 'approved' ORDER BY i.invoice_date DESC LIMIT 20`, [a.id]);
    } catch (e) { if ((e as { code?: string }).code !== "ER_NO_SUCH_TABLE") throw e; }
    const fromClaims = claimed.map((r) => ({ tracking_code: `CLAIM-${r.claim_id}`, order_number: r.invoice_number, delivered_at: r.invoice_date, items: r.items, claimed: true }));
    /* 25 Nov 2026 (Faheem): a walk-in (POS) bill made on the customer's
       phone number shows up here on its own once they sign in with that
       same number (the sign-in code proves the number is theirs). Bills
       of online orders are already listed above, cancelled bills and
       bills already added through a claim are left out. Warranty runs
       from the bill date. Matched on the last 10 digits, so 0300-…,
       +92 300 … and 0300… are the same number. */
    let fromPos: any[] = [];
    const key = String(a.phone ?? "").replace(/\D/g, "").slice(-10);
    if (key.length === 10) {
      const claimedNums = new Set(claimed.map((r) => String(r.invoice_number)));
      const digits = (col: string) => `RIGHT(REGEXP_REPLACE(COALESCE(${col}, ''), '[^0-9]', ''), 10)`;
      const pos = await q<any[]>(
        `SELECT i.id, i.invoice_number, i.invoice_date,
                (SELECT GROUP_CONCAT(description SEPARATOR ', ') FROM invoice_items WHERE invoice_id = i.id) AS items
           FROM invoices i JOIN customers c ON c.id = i.customer_id
          WHERE i.company_id = ? AND LOWER(COALESCE(i.status, '')) NOT IN ('cancelled', 'void', 'draft')
            AND (${digits("c.phone")} = ? OR ${digits("c.whatsapp")} = ? OR ${digits("c.alternate_phone")} = ?)
            AND NOT EXISTS (SELECT 1 FROM tx_online_orders o WHERE o.company_id = i.company_id AND o.sales_order_id = i.sales_order_id AND i.sales_order_id IS NOT NULL)
          ORDER BY i.invoice_date DESC, i.id DESC LIMIT 50`, [C(), key, key, key]).catch((e) => {
        if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") return [];
        throw e;
      });
      fromPos = pos.filter((r) => !claimedNums.has(String(r.invoice_number)))
        .map((r) => ({ tracking_code: `BILL-${r.id}`, order_number: r.invoice_number, delivered_at: r.invoice_date, items: r.items, claimed: false, shop: true }));
    }
    return [...rows, ...fromClaims, ...fromPos].map((r) => {
      const deliveredAt = r.delivered_at ? new Date(r.delivered_at) : null;
      /* Faheem, 9 Dec 2026: from the BILL date; extended warranty (6 / 12
         months) is the whole cover from that date, the 100 days inside it */
      const startAt = r.billed_at ? new Date(r.billed_at) : deliveredAt;
      let warrantyExpiresAt = startAt ? new Date(startAt.getTime() + WARRANTY_DAYS * 86400000) : null;
      const ext = /warrant[^0-9]*(\d+)\s*month/i.exec(String(r.items ?? ""));
      if (startAt && warrantyExpiresAt && ext) {
        const extEnd = new Date(startAt.getTime());
        extEnd.setUTCMonth(extEnd.getUTCMonth() + Number(ext[1]));
        if (extEnd > warrantyExpiresAt) warrantyExpiresAt = extEnd;
      }
      const warrantyDaysLeft = warrantyExpiresAt ? Math.max(0, Math.ceil((warrantyExpiresAt.getTime() - now) / 86400000)) : null;
      return {
        orderNumber: r.order_number, trackingCode: r.tracking_code, description: r.items ?? null,
        deliveredAt: r.delivered_at ?? null, warrantyExpiresAt, warrantyDaysLeft,
        warrantyActive: warrantyDaysLeft == null ? null : warrantyDaysLeft > 0,
        serial: null,
        claimed: r.claimed === true,
        /* bought at the shop (POS bill on this phone number) */
        shop: r.shop === true,
      };
    });
  });

  /* Client 22 Nov 2026: add an earlier purchase to My Devices by invoice
     number (last 100 days). It goes to the team for approval; approved
     claims are listed by /account/devices below. */
  const CLAIM_WINDOW_DAYS = 100;
  app.post("/account/devices/claim", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (req, reply) => {
    const a = await requireAccount(req);
    const b = z.object({ invoiceNumber: z.string().trim().min(3).max(60), note: z.string().trim().max(300).optional() }).parse(req.body);
    const num = b.invoiceNumber.toUpperCase();
    const [inv] = await q<any[]>(`SELECT id, invoice_date, status FROM invoices WHERE company_id = ? AND UPPER(invoice_number) = ? LIMIT 1`, [C(), num]);
    if (!inv || String(inv.status ?? "").toLowerCase() === "cancelled") throw badRequest("We could not find that invoice number. Check it on your bill (for example TX-INV-000123), or ask us in chat.");
    const ageDays = (Date.now() - new Date(inv.invoice_date).getTime()) / 86400000;
    if (ageDays > CLAIM_WINDOW_DAYS) throw badRequest(`This invoice is older than ${CLAIM_WINDOW_DAYS} days, so it can't be added here. Ask us in chat and we will help.`);
    const [dup] = await q<any[]>(`SELECT id, status FROM tx_device_claims WHERE company_id = ? AND invoice_id = ? AND status IN ('pending', 'approved') LIMIT 1`, [C(), inv.id]);
    if (dup) return { ok: true, id: Number(dup.id), status: dup.status, already: true };
    const r = await q<any>(`INSERT INTO tx_device_claims (company_id, account_id, phone, invoice_number, invoice_id, note) VALUES (?, ?, ?, ?, ?, ?)`,
      [C(), a.id, a.phone ?? null, num, inv.id, b.note ?? null]);
    reply.status(201);
    return { ok: true, id: Number(r.insertId), status: "pending" };
  });
  app.get("/account/devices/claims", async (req) => {
    const a = await requireAccount(req);
    try {
      const rows = await q<any[]>(`SELECT id, invoice_number, status, reject_reason, created_at FROM tx_device_claims WHERE account_id = ? ORDER BY id DESC LIMIT 20`, [a.id]);
      return rows.map((r) => ({ id: Number(r.id), invoiceNumber: r.invoice_number, status: r.status, rejectReason: r.reject_reason ?? null, createdAt: r.created_at }));
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") return [];
      throw e;
    }
  });

  app.get("/account/rewards", async (req) => {
    const a = await requireAccount(req);
    /* (24): settle on read — same reason as /account/me above: the
       Coins shown here must reflect a delivery that just happened,
       not the next hourly tick. Idempotent; failures never break the read. */
    await settle().catch((e) => console.warn("[account] settle on read failed:", (e as Error).message));
    const rw = await getSetting("rewards");
    const hist = await q<any[]>(`SELECT points, reason, ref, created_at FROM tx_points WHERE account_id = ? ORDER BY id DESC LIMIT 50`, [a.id]);
    const label: Record<string, string> = { order: "Laptop delivered", referral: "Friend's first order", redeem: "Used on an order", refund: "Coins returned (order cancelled)", review: "Review", bonus: "Bonus", sell: "Laptop sold to TechnoX", coupon: "Coupon shared" };
    /* Design v3.0 (§12) tiers: lifetime Coins EARNED (positive rows
       only) decide Silver/Gold; the "Coins" user-facing label is
       unchanged (D12). Shared helper with /account/me. */
    const bal = await pointsBalance(a.id);
    return {
      points: bal, worth: bal * rw.rupeesPerPoint, referralCode: a.referralCode,
      ...(await accountTier(a.id, rw)),
      rules: { pointsPer100: rw.pointsPer100, referralPoints: rw.referralPoints, firstOrderDiscount: rw.firstOrderDiscount, maxRedeemPercent: rw.maxRedeemPercent,
        sellPoints: rw.sellPoints, reviewPoints: rw.reviewPoints, referralFriendDiscount: rw.referralFriendDiscount, rupeesPerPoint: rw.rupeesPerPoint },
      history: hist.map((h) => ({ points: h.points, label: label[h.reason] ?? h.reason, ref: h.ref, at: h.created_at })),
    };
  });

  /* Design v3.0 (§4): Finder answers saved to profile — the AI
     Finder (workload multi-select + budget slider/presets +
     optional priorities) saves what the customer picked, plus the
     matched product ids it showed, so recommendations, follow-ups
     and price-drop alerts can use them. One saved set per account;
     re-saving overwrites (UNIQUE KEY on account_id, migration 016).
     Auth is x-account-token via requireAccount, same as the other
     /account/* routes above. Budget accepts a plain max number (the
     /advisor/matches shape) or a { min, max } range object. */
  const finderBudget = z.union([
    z.number().int().min(0).max(100_000_000),
    z.object({ min: z.number().int().min(0).max(100_000_000).optional(), max: z.number().int().min(0).max(100_000_000).optional() })
      .refine((b) => b.min != null || b.max != null, { message: "Budget needs a min or a max" })
      .refine((b) => b.min == null || b.max == null || b.min <= b.max, { message: "Budget min must not be more than max" }),
  ]);
  const finderAnswersBody = z.object({
    workloads: z.union([
      z.array(z.string().trim().min(1).max(120)).min(1).max(10),
      z.string().trim().min(1).max(120).transform((s) => [s]),
    ]),
    budget: finderBudget,
    priorities: z.array(z.string().trim().min(1).max(40)).max(6).optional().default([]),
    matchedProductIds: z.array(z.number().int().positive()).max(50).optional().default([]),
  });
  const finderAnswersShape = (r: any) => ({
    workloads: safeJson<string[]>(r.workloads, [], r.id),
    budget: safeJson<number | { min?: number; max?: number } | null>(r.budget, null, r.id),
    priorities: safeJson<string[]>(r.priorities, [], r.id),
    matchedProductIds: safeJson<number[]>(r.matched_product_ids, [], r.id),
    updatedAt: r.updated_at,
  });

  app.post("/account/finder-answers", async (req) => {
    const a = await requireAccount(req);
    const b = finderAnswersBody.parse(req.body);
    await q(`INSERT INTO tx_finder_answers (company_id, account_id, workloads, budget, priorities, matched_product_ids)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE workloads = VALUES(workloads), budget = VALUES(budget), priorities = VALUES(priorities), matched_product_ids = VALUES(matched_product_ids)`,
      [C(), a.id, JSON.stringify(b.workloads), JSON.stringify(b.budget), JSON.stringify(b.priorities), JSON.stringify(b.matchedProductIds)]);
    const [row] = await q<any[]>(`SELECT * FROM tx_finder_answers WHERE account_id = ?`, [a.id]);
    return finderAnswersShape(row);
  });

  app.get("/account/finder-answers", async (req) => {
    const a = await requireAccount(req);
    const [row] = await q<any[]>(`SELECT * FROM tx_finder_answers WHERE account_id = ?`, [a.id]);
    return row ? finderAnswersShape(row) : null;
  });
}
