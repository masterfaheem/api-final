import type { PoolConnection } from "mysql2/promise";
import { config } from "../config.js";
import { q } from "../db.js";

/* ============================================================
   Business-action audit trail (fix round 2, 15 Nov 2026).
   The CRM's Settings > Audit log page reads `audit_logs` through
   its own /api/audit-logs route — but until now NOTHING in the
   API ever wrote a row there, and the CRM's own dispatch /
   sales-order routes don't write one either, so the live log
   showed only Login entries (39, all Faheem). This helper is the
   API side of the fix: every staff action below writes one row
   (same table + columns the CRM reads, so the new event types
   appear in the CRM page + its action filter with no CRM change):
     payment_confirm — POST /admin/orders/:code/confirm-payment
     review_approve / review_reject — POST /admin/reviews/:id
     tradein_match / tradein_reject — POST /admin/trade-ins/:id/match
       (reject when the match leaves the trade-in "rejected")
     tradein_final — POST /admin/trade-ins/:id/final (staff approve
       with a final price) · tradein_payout — .../payout
     tradein_photos — POST /trade-ins/:id/photos (customer upload)
     settings_change — PUT /admin/settings/:key (incl. rewards tier
       thresholds) · cms_settings_change — PUT /admin/cms/settings/:key
       (this is the store-hours change: key "shop_hours")
     cms_site_change — PUT /admin/cms/site
   NOT covered here, because the action never touches the API:
   void / ship / deliver / complete — staff do those on the CRM
   Dispatch board (src/app/api/dispatch/[id]/route.ts), which
   writes no audit row. That is a CRM-side gap for the CRM worker.
   Best-effort by design: a missing table or a failed insert must
   never fail the business action — it only warns. Pass a
   transaction connection when the caller runs inside tx() so the
   entry rolls back with the action.
============================================================ */

export interface AuditEntry {
  userId?: number | null;
  action: string;
  entityType?: string | null;
  entityId?: number | null;
  oldValues?: unknown;
  newValues?: unknown;
  ip?: string | null;
  userAgent?: string | null;
}

export async function logAudit(e: AuditEntry, conn?: PoolConnection): Promise<void> {
  try {
    const sql = `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, old_values, new_values, ip_address, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const args: unknown[] = [
      config.COMPANY_ID, e.userId ?? null, e.action, e.entityType ?? null, e.entityId ?? null,
      e.oldValues != null ? JSON.stringify(e.oldValues) : null,
      e.newValues != null ? JSON.stringify(e.newValues) : null,
      e.ip ?? null, e.userAgent ? String(e.userAgent).slice(0, 500) : null,
    ];
    if (conn) await conn.query(sql, args);
    else await q(sql, args);
  } catch (err) {
    console.warn("[audit] entry not recorded:", (err as Error).message);
  }
}
