import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { safeJson } from "../lib/safeJson.js";
import { normalizePhone } from "../lib/text.js";

/* ============================================================
   Generic website requests: one inbox for the website's
   RequestForm (back-in-stock alerts, support, trade-in and
   corporate enquiries) plus the customer-facing tracker.
   The table is ensured lazily so this module can be dropped
   into a running deployment without a separate migration.
============================================================ */
const C = () => config.COMPANY_ID;

let ensured: Promise<void> | null = null;
function ensureTable() {
  if (!ensured) {
    ensured = q(
      `CREATE TABLE IF NOT EXISTS tx_web_requests (
         id INT UNSIGNED NOT NULL AUTO_INCREMENT,
         company_id INT UNSIGNED NOT NULL,
         code VARCHAR(24) NOT NULL,
         kind VARCHAR(20) NOT NULL,
         name VARCHAR(150) NOT NULL,
         phone VARCHAR(30) NULL,
         product_id INT UNSIGNED NULL,
         details JSON NULL,
         status VARCHAR(20) NOT NULL DEFAULT 'new',
         created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
         updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         crm_sync_status VARCHAR(20) NOT NULL DEFAULT 'pending',
         crm_synced_at TIMESTAMP NULL,
         crm_sync_error VARCHAR(500) NULL,
         PRIMARY KEY (id),
         UNIQUE KEY uq_web_requests_code (code),
         KEY ix_web_requests_company (company_id, kind, status)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    ).then(() => undefined);
  }
  return ensured;
}

/* P1-9 (QA 14 Nov 2026): "suggestion" + "complaint" kinds. The DB
   column is VARCHAR(20), NOT a MySQL ENUM — only the zod enums below
   gated them, so no migration is needed. Prefixes SUG / CMP feed the
   CRM feedback page (v3 CRM reads these rows by kind).
   PDF re-audit: "warranty" kind — warranty claims get their own path
   (prefix WAR) with CRM ticket sync, following the support kind. */
export const WEB_REQUEST_KINDS = ["alert", "support", "tradein", "b2b", "suggestion", "complaint", "warranty"] as const;
const KIND_ENUM = z.enum(WEB_REQUEST_KINDS);

const PREFIX: Record<string, string> = { support: "SUP", tradein: "TRD", b2b: "B2B", alert: "ALT", suggestion: "SUG", complaint: "CMP", warranty: "WAR" };
const newCode = (kind: string) =>
  `${PREFIX[kind] ?? "REQ"}-${crypto.randomBytes(4).toString("hex").toUpperCase().slice(0, 6)}`;

/* Brief round 2, B29 — support → CRM sync (forward side), extended
   PDF re-audit to the "warranty" kind. The API and the CRM share one
   MySQL database, so a support / warranty request is also written as
   a row in the CRM `tickets` table (DDL in the CRM's
   src/lib/masterData.ts) with ticket_code = the SUP/WAR reference the
   customer received, so staff can find it by that code. A live check
   13 Nov 2026 proved the gap: SUP-32C021 was stored on the website
   but CRM Tickets showed 0 tickets. Best-effort by design: the
   request itself is already saved, so a ticket failure must never
   fail the 201 — it is logged and a backfill covers the missed row.
   tickets.category is VARCHAR(100) in the CRM, so 'warranty' needs
   no CRM change. */
function ticketDescription(d: Record<string, unknown>, phone: string | null, code: string): string {
  const problem = String(d.issue ?? d.problem ?? "").trim();
  const lines: string[] = [];
  if (problem) lines.push(problem);
  const labelled: [string, unknown][] = [
    ["Laptop", d.model],
    ["Invoice/order", d.invoice],
    ["Purchase date", d.purchaseDate ?? d.purchase_date],
    ["Phone", phone],
    ["Reference code", code],
  ];
  for (const [label, v] of labelled) {
    const s = String(v ?? "").trim();
    if (s) lines.push(`${label}: ${s}`);
  }
  return lines.join("\n");
}

async function syncTicketToCrm(code: string, name: string, phone: string | null, details: Record<string, unknown>, kind: "support" | "warranty") {
  /* P2-A10 (QA-3): the sync result is now RECORDED on the web-request
     row (migration 013: crm_sync_status / crm_synced_at /
     crm_sync_error), so a failed sync is visible in the admin list
     instead of looking identical to success. The CRM backfill stays
     the retry path. Best-effort by design: the request itself is
     already saved, so a ticket failure must never fail the 201. */
  const category = kind;
  const subject = kind === "warranty"
    ? (String(details.model ?? "").trim() ? `Warranty claim — ${String(details.model).trim()}` : "Warranty claim — Laptop warranty")
    : (String(details.model ?? "").trim() ? `Support request — ${String(details.model).trim()}` : "Support request — Laptop support");
  try {
    /* category is inlined, not bound: it is this function's own
       "support" | "warranty" enum, never user input — and the
       brief-r2 test asserts the literal is in the SQL. */
    await q(
      `INSERT INTO tickets (company_id, ticket_code, ticket_type, subject, description, customer_name, customer_phone, category, priority, status, source)
       VALUES (?, ?, 'general', ?, ?, ?, ?, '${category}', 'medium', 'open', 'website')`,
      [C(), code, subject, ticketDescription(details, phone, code), name, phone]);
    try {
      await q(`UPDATE tx_web_requests SET crm_sync_status = 'synced', crm_synced_at = NOW(), crm_sync_error = NULL WHERE code = ?`, [code]);
    } catch (e) {
      /* pre-migration DBs have no sync columns yet: the ticket itself
         synced, only the flag write failed — log, don't fail. */
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      console.warn("[webrequests] ticket sync flag write skipped (013 columns missing) for", code);
    }
  } catch (e) {
    console.error("[webrequests] ticket sync failed for", code, e);
    try {
      await q(`UPDATE tx_web_requests SET crm_sync_status = 'failed', crm_sync_error = ? WHERE code = ?`,
        [String((e as Error)?.message ?? e).slice(0, 500), code]);
    } catch (flagErr) {
      if ((flagErr as { code?: string }).code !== "ER_BAD_FIELD_ERROR") {
        console.error("[webrequests] could not record CRM sync failure for", code, flagErr);
      }
    }
  }
}

/* Brief round 2, B29 — invoice validation at submission. A non-empty
   details.invoice must match a real sales_orders.order_number or
   invoices.invoice_number in this company; anything else is a 400 so
   staff never chase a mistyped reference. Empty stays allowed.
   P2-A11 (QA-3): the match is case-insensitive and trimmed on both
   sides — a customer typing "so-2026-0009" in lowercase used to get
   a 400. Exported for tests. */
export async function validateInvoiceReference(invoice: string) {
  const ref = invoice.trim().toUpperCase();
  const [found] = await q<any[]>(
    `SELECT 1 AS found FROM sales_orders WHERE company_id = ? AND UPPER(order_number) = ?
     UNION ALL SELECT 1 FROM invoices WHERE company_id = ? AND UPPER(invoice_number) = ? LIMIT 1`,
    [C(), ref, C(), ref]);
  if (!found) {
    throw new HttpError(400, "We could not find that invoice or order number. Please check it, or leave it blank.", "invoice_not_found");
  }
}

/* F-06: safe JSON.parse (see lib/safeJson.ts) — a corrupt details column
   used to 500 the request endpoint. Falls back to {} and logs the row id. */
const shape = (r: any) => ({
  id: r.id, code: r.code, kind: r.kind, name: r.name, phone: r.phone,
  productId: r.product_id ?? null,
  details: safeJson<Record<string, unknown>>(r.details, {}, r.id),
  status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
  /* P2-A10: CRM sync state (migration 013) — nulls on pre-migration
     rows, where the columns do not exist yet. */
  crmSyncStatus: r.crm_sync_status ?? null, crmSyncedAt: r.crm_synced_at ?? null, crmSyncError: r.crm_sync_error ?? null,
});

export async function webRequestRoutes(app: FastifyInstance) {
  /* a customer submits one of the website forms */
  app.post("/web/requests", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    await ensureTable();
    const b = z.object({
      kind: KIND_ENUM,
      name: z.string().trim().min(2).max(150),
      phone: z.string().trim().max(30).optional().default(""),
      productId: z.number().int().positive().optional(),
      details: z.record(z.string(), z.string()).optional().default({}),
    }).parse(req.body);
    const phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) throw badRequest("Please enter a valid mobile number, e.g. 0300 1234567");
    const invoice = String(b.details.invoice ?? "").trim();
    if (invoice) await validateInvoiceReference(invoice);
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newCode(b.kind);
      try {
        /* P2-A10: kinds that sync to the CRM (support + warranty) sit
           in 'pending' until the sync below marks them; every other
           kind is 'not_applicable' from birth. Pre-migration DBs have
           no sync columns: the insert below would fail, so fall back
           to the old column list. */
        const syncsToCrm = b.kind === "support" || b.kind === "warranty";
        try {
          await q(
            `INSERT INTO tx_web_requests (company_id, code, kind, name, phone, product_id, details, crm_sync_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [C(), code, b.kind, b.name, phone, b.productId ?? null, JSON.stringify(b.details), syncsToCrm ? "pending" : "not_applicable"]
          );
        } catch (e) {
          if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
          await q(
            `INSERT INTO tx_web_requests (company_id, code, kind, name, phone, product_id, details)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [C(), code, b.kind, b.name, phone, b.productId ?? null, JSON.stringify(b.details)]
          );
        }
        if (syncsToCrm) await syncTicketToCrm(code, b.name, phone, b.details, b.kind as "support" | "warranty");
        reply.status(201);
        return { code, kind: b.kind, status: "new" };
      } catch (e: any) {
        if (e?.code !== "ER_DUP_ENTRY") throw e;
      }
    }
    throw badRequest("Could not save your request. Please try again.");
  });

  /* a customer tracks a request by its reference code */
  app.get("/web/requests/:code", async (req) => {
    await ensureTable();
    const { code } = z.object({ code: z.string().trim().max(24) }).parse(req.params);
    const [r] = await q<any[]>(
      `SELECT * FROM tx_web_requests WHERE company_id = ? AND code = ?`, [C(), code.toUpperCase()]);
    if (!r) throw notFound("We could not find that reference.");
    const s = shape(r);
    return { code: s.code, kind: s.kind, status: s.status, createdAt: s.createdAt };
  });

  /* ================= admin: the requests inbox ================= */
  app.get("/admin/requests", async (req) => {
    await requirePerm(req, "inbox.reply");
    await ensureTable();
    const query = z.object({
      kind: KIND_ENUM.optional(),
      status: z.enum(["new", "in_progress", "done"]).optional(),
    }).parse(req.query ?? {});
    const where = ["company_id = ?"];
    const args: any[] = [C()];
    if (query.kind) { where.push("kind = ?"); args.push(query.kind); }
    if (query.status) { where.push("status = ?"); args.push(query.status); }
    const rows = await q<any[]>(
      `SELECT * FROM tx_web_requests WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 200`, args);
    return rows.map(shape);
  });

  app.patch("/admin/requests/:id", async (req) => {
    await requirePerm(req, "inbox.reply");
    await ensureTable();
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const b = z.object({ status: z.enum(["new", "in_progress", "done"]) }).parse(req.body);
    await q(`UPDATE tx_web_requests SET status = ? WHERE company_id = ? AND id = ?`, [b.status, C(), id]);
    const [r] = await q<any[]>(`SELECT * FROM tx_web_requests WHERE company_id = ? AND id = ?`, [C(), id]);
    if (!r) throw notFound("Request not found");
    return shape(r);
  });
}
