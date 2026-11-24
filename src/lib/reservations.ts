import { config } from "../config.js";
import { q } from "../db.js";

/* ============================================================
   Lead reservations (PDF re-audit, 14 Nov 2026): the CRM inbox
   "Reserve unit" action (PDF §9). One row holds one unit of one
   product for one lead/conversation, for 24h — the same TTL as the
   order reservation (migration 021). The hold is real, not just a
   note: RESERVED_SQL (lib/stock.ts) counts ACTIVE, unexpired rows,
   so the website cannot sell the reserved unit while the hold
   stands. Releasing flips status to 'released'; the sweep flips
   lapsed rows to 'expired'. Both paths are idempotent, and the
   expiry guard in RESERVED_SQL (expires_at > NOW()) means a row
   the sweep has not reached yet still stops holding stock.
============================================================ */
const C = () => config.COMPANY_ID;

/* 24h hold, matching the order-reservation rule. */
export const LEAD_RESERVATION_TTL_HOURS = 24;
export const leadReservationExpiresAt = (from = new Date()): Date =>
  new Date(from.getTime() + LEAD_RESERVATION_TTL_HOURS * 3600 * 1000);

export const reservationShape = (r: any) => ({
  id: r.id, conversationId: r.conversation_id ?? null, leadId: r.lead_id ?? null,
  productId: r.product_id, reservedBy: r.reserved_by ?? null,
  reservedAt: r.reserved_at, expiresAt: r.expires_at, releasedAt: r.released_at ?? null,
  status: r.status,
});

/* Server-side sweep (model: sweepExpiredHandoffs in lib/chat.ts —
   a periodic interval in server.ts, idempotent, safe under
   multi-process operation: the status-conditional UPDATE lets
   exactly one process win per row). Expires ACTIVE rows whose
   deadline has passed. Pre-023 DBs have no table yet: the sweep
   logs and returns 0 instead of failing the boot interval. */
let sweepRunning = false;
export async function sweepExpiredLeadReservations(now = Date.now()): Promise<{ checked: number; expired: number }> {
  if (sweepRunning) return { checked: 0, expired: 0 };
  sweepRunning = true;
  try {
    let rows: any[];
    try {
      rows = await q<any[]>(`SELECT id FROM tx_lead_reservations WHERE company_id = ? AND status = 'active' AND expires_at <= ?`, [C(), new Date(now)]);
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") return { checked: 0, expired: 0 };
      throw e;
    }
    let expired = 0;
    for (const r of rows) {
      const res = await q<any>(`UPDATE tx_lead_reservations SET status = 'expired' WHERE id = ? AND status = 'active'`, [r.id]);
      if (Number(res.affectedRows)) expired++;
    }
    if (expired > 0) console.info(`[reservations] lead-reservation sweep: expired ${expired} lapsed hold(s)`);
    return { checked: rows.length, expired };
  } finally {
    sweepRunning = false;
  }
}
