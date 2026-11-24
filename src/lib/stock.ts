/* ============================================================
   Stock formulas copied from the CRM so both always agree:
   total = opening_stock + SUM(crm_stock_moves.qty)   (ledger.ts STOCK_SQL)
   non-ready buckets from crm_stock_status_moves       (stockStatus.ts BUCKET_SQL)
   ready (sellable) = total - all non-ready buckets
============================================================ */
export const NON_READY = ["not_ready", "returned", "damaged", "at_repair", "at_vendor"] as const;

export const TOTAL_SQL = (p = "p") =>
  `(COALESCE(${p}.opening_stock, 0) + COALESCE((SELECT SUM(m.qty) FROM crm_stock_moves m WHERE m.product_id = ${p}.id AND m.company_id = ${p}.company_id), 0))`;

export const BUCKETS_SQL = (p = "p") =>
  `COALESCE((SELECT SUM(CASE WHEN sm.to_status IN (${NON_READY.map((s) => `'${s}'`).join(",")}) THEN sm.qty ELSE 0 END)
                  - SUM(CASE WHEN sm.from_status IN (${NON_READY.map((s) => `'${s}'`).join(",")}) THEN sm.qty ELSE 0 END)
       FROM crm_stock_status_moves sm WHERE sm.company_id = ${p}.company_id AND sm.product_id = ${p}.id), 0)`;

export const READY_SQL = (p = "p") => `GREATEST(${TOTAL_SQL(p)} - ${BUCKETS_SQL(p)}, 0)`;

/* Units already promised to online orders that the CRM has not invoiced yet
   (dispatch handover still 'pending'). The CRM takes stock out at invoice time,
   so these are held back from the website to stop selling one laptop twice.
   PDF re-audit: an ACTIVE lead reservation (tx_lead_reservations,
   migration 023 — staff "Reserve unit" from the inbox, 24h expiry)
   holds one unit the same way, so a reserved laptop cannot be sold
   online while the hold stands. Expired rows never hold: the
   expires_at > NOW() check, not just the sweep, is the guard. */
export const RESERVED_SQL = (p = "p") =>
  `(COALESCE((SELECT SUM(soi.quantity) FROM sales_order_items soi
       JOIN crm_order_handovers h ON h.sales_order_id = soi.sales_order_id AND h.status = 'pending'
       JOIN tx_online_orders o ON o.sales_order_id = soi.sales_order_id
      WHERE soi.product_id = ${p}.id AND h.company_id = ${p}.company_id), 0)
   + COALESCE((SELECT COUNT(*) FROM tx_lead_reservations r
      WHERE r.product_id = ${p}.id AND r.company_id = ${p}.company_id
        AND r.status = 'active' AND r.expires_at > NOW()), 0))`;

export const AVAILABLE_SQL = (p = "p") => `GREATEST(${READY_SQL(p)} - ${RESERVED_SQL(p)}, 0)`;
