import { config } from "../config.js";
import { q } from "../db.js";
import { getSetting } from "./settings.js";

/* ============================================================
   Follows the CRM dispatch status and settles what depends on it:
   - reseller earnings: available N days after delivery, cancelled with the order
   - reward points: earned on delivery, referral bonus on a friend's first
     delivered order, used points refunded if the order is cancelled
   Safe to run any time (idempotent); runs on wallet/reward reads and hourly.
============================================================ */
const C = () => config.COMPANY_ID;

export async function settle() {
  const rs = await getSetting("reseller");
  const rw = await getSetting("rewards");
  await q(
    `UPDATE tx_reseller_earnings e JOIN tx_online_orders o ON o.id = e.online_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
        SET e.available_at = COALESCE(e.available_at, h.delivered_at + INTERVAL ? DAY)
      WHERE e.company_id = ? AND e.status = 'pending' AND h.status IN ('delivered','completed') AND h.delivered_at IS NOT NULL`, [rs.holdDays, C()]);
  await q(`UPDATE tx_reseller_earnings SET status = 'available' WHERE company_id = ? AND status = 'pending' AND available_at IS NOT NULL AND available_at <= NOW()`, [C()]);
  await q(
    `UPDATE tx_reseller_earnings e JOIN tx_online_orders o ON o.id = e.online_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
        SET e.status = 'cancelled' WHERE e.company_id = ? AND e.status IN ('pending','available') AND h.status = 'cancelled'`, [C()]);

  /* points for delivered orders.
     (24, live test 15 Nov 2026): the old query credited ONLY rows
     with o.account_id set — a guest order that the account later
     claims by phone (the /account/orders + /account/devices reads
     match by account_id OR phone) earned NOTHING, forever. The
     earning account is now COALESCE(o.account_id, the tx_accounts
     row with the same normalized phone) — both sides are written
     through normalizePhone, so the join is exact. uq_once on
     (account_id, reason, ref) + INSERT IGNORE keep a re-run from
     double-awarding; ref is the stable tracking code. */
  await q(
    `INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref)
     SELECT o.company_id, COALESCE(o.account_id, a.id), FLOOR((o.total - o.discount) / 100 * ?), 'order', o.tracking_code
       FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id
       LEFT JOIN tx_accounts a ON a.company_id = o.company_id AND a.phone = o.phone
      WHERE o.company_id = ? AND COALESCE(o.account_id, a.id) IS NOT NULL AND o.reseller_id IS NULL AND h.status IN ('delivered','completed')`, [rw.pointsPer100, C()]);
  /* referral: friend's first delivered order — same phone-link fix:
     a friend who ordered as guest and signed in later by the same
     phone still counts as the referrer's delivered first order. */
  await q(
    `INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref)
     SELECT a.company_id, a.referred_by, ?, 'referral', CONCAT('acc-', a.id)
       FROM tx_accounts a
      WHERE a.company_id = ? AND a.referred_by IS NOT NULL AND EXISTS (
        SELECT 1 FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id
         WHERE o.company_id = a.company_id AND (o.account_id = a.id OR o.phone = a.phone) AND h.status IN ('delivered','completed'))`, [rw.referralPoints, C()]);
  /* Design v3.0 (§12): write a review — 100 Coins.
     (24, live test 15 Nov 2026): the ONLY review credit lived in
     POST /admin/reviews/:id — it pays when staff approve a
     CUSTOMER-submitted tx_reviews row (ref `review-<id>`). A review
     entered by staff in the CRM ("Add Review" on the dispatch board)
     never touches tx_reviews: it lands on the handover
     (review_rating / review_comment / review_at) and completes the
     order — so SO-2026-0017's 5-star CRM review paid 0 Coins. This
     settles CRM-entered reviews the same way: handover has a rating
     and the order is delivered/completed. Ref `review-handover-<id>`
     is a different namespace from `review-<id>`, so the two channels
     never collide on uq_once; a re-run re-issues the same INSERT
     IGNORE and pays 0 twice. NOTE: a customer website review
     (approved → 100) AND a staff CRM review on the same order are
     two review records, so they pay 100 each — the doc pays per
     review, and there is no rule clawing one back. */
  await q(
    `INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref)
     SELECT o.company_id, COALESCE(o.account_id, a.id), ?, 'review', CONCAT('review-handover-', h.id)
       FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id
       LEFT JOIN tx_accounts a ON a.company_id = o.company_id AND a.phone = o.phone
      WHERE o.company_id = ? AND COALESCE(o.account_id, a.id) IS NOT NULL AND o.reseller_id IS NULL
        AND h.status IN ('delivered','completed') AND h.review_rating IS NOT NULL`, [rw.reviewPoints, C()]);
  /* refund points used on cancelled orders (same phone-link fix) */
  await q(
    `INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref)
     SELECT o.company_id, COALESCE(o.account_id, a.id), o.points_used, 'refund', o.tracking_code
       FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id
       LEFT JOIN tx_accounts a ON a.company_id = o.company_id AND a.phone = o.phone
      WHERE o.company_id = ? AND o.points_used > 0 AND COALESCE(o.account_id, a.id) IS NOT NULL AND h.status = 'cancelled'`, [C()]);
  /* Design v3.0 (§12): sell a laptop — 500 Coins when the trade-in
     is final (staff set the final price). uq_once on (account,
     reason, ref) keeps a re-run from double-awarding. */
  await q(
    `INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref)
     SELECT company_id, account_id, ?, 'sell', CONCAT('tradein-', id)
       FROM tx_tradeins WHERE company_id = ? AND account_id IS NOT NULL AND status = 'final' AND final_price IS NOT NULL`,
    [rw.sellPoints, C()]);
}
