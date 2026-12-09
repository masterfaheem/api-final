import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { requirePerm } from "../lib/auth.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { safeJson } from "../lib/safeJson.js";
import { normalizePhone } from "../lib/text.js";
import { accountFromRequest } from "../lib/accounts.js";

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
    ["Serial", d.serial],
    ["Invoice/order", d.invoice],
    ["Purchase date", d.purchaseDate ?? d.purchase_date],
    /* 1 Dec 2026: warranty claim fields (customer side) */
    ["Warranty", d.warrantyStatus],
    ["Battery cover", d.batteryCover],
    ["Issue type", d.issueType],
    ["Since", d.since],
    ["Battery backup now", d.batteryBackup],
    ["Service", d.serviceMode],
    ["Pickup address", d.address],
    ["Photos / video", d.media],
    ["Phone", phone],
    ["Reference code", code],
    /* team side, worked out at submission */
    ["Labels", d.labels],
    ["Earlier claims", d.earlierClaims],
    ["Source", d.source],
  ];
  for (const [label, v] of labelled) {
    const s = String(v ?? "").trim();
    if (s) lines.push(`${label}: ${s}`);
  }
  return lines.join("\n");
}

async function syncTicketToCrm(code: string, name: string, phone: string | null, details: Record<string, unknown>, kind: "support" | "warranty") {
  // eslint-disable-next-line no-param-reassign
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
    /* 1 Dec 2026 (Faheem): a warranty claim arrives already sorted for
       the team — labels (in / out of warranty, repeat issue, repeat
       customer, source), priority and the reply-by time. */
    let priority = "medium";
    let tags: string | null = null;
    let slaHours: number | null = null;
    if (kind === "warranty") {
      const t = await warrantyTriage(phone, details);
      priority = t.priority; tags = t.tags; slaHours = t.slaHours;
      details = { ...details, labels: t.labelText, earlierClaims: t.earlier, source: String(details.source ?? "") || "Website" };
    }
    try {
      await q(
        `INSERT INTO tickets (company_id, ticket_code, ticket_type, subject, description, customer_name, customer_phone, category, priority, status, source, tags, sla_hours, due_date)
         VALUES (?, ?, '${kind === "warranty" ? "warranty" : "general"}', ?, ?, ?, ?, '${category}', ?, 'open', 'website', ?, ?, ${slaHours ? "DATE(UTC_TIMESTAMP() + INTERVAL 5 HOUR + INTERVAL ? HOUR)" : "NULL"})`,
        [C(), code, subject, ticketDescription(details, phone, code), name, phone, priority, tags, slaHours, ...(slaHours ? [slaHours] : [])]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      await q(
        `INSERT INTO tickets (company_id, ticket_code, ticket_type, subject, description, customer_name, customer_phone, category, priority, status, source)
         VALUES (?, ?, 'general', ?, ?, ?, ?, '${category}', ?, 'open', 'website')`,
        [C(), code, subject, ticketDescription(details, phone, code), name, phone, priority]);
    }
    /* 1 Dec 2026: a warranty claim also fills the CRM's warranty
       sheet (ticket_warranty_details) with what the customer gave, so
       the team continues it there: diagnosis, root cause, service
       steps, solution. */
    if (kind === "warranty") {
      try {
        const [t] = await q<any[]>(`SELECT id FROM tickets WHERE company_id = ? AND ticket_code = ? LIMIT 1`, [C(), code]);
        if (t) {
          const ISSUE_MAP: Record<string, string> = { battery: "Battery", screen: "Display", keyboard: "Keyboard", charging: "Charging", power: "Motherboard", heating: "Heating", software: "Software", other: "Other" };
          const issueKey = String(details.issueKey ?? "").toLowerCase();
          const purchase = String(details.purchaseIso ?? "").slice(0, 10);
          await q(
            `INSERT INTO ticket_warranty_details (ticket_id, warranty_source, model, serial_no, purchase_date, warranty_status, issue_types, issue_type_other, issue_description, repeat_issue, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [t.id, String(details.source ?? "Website").slice(0, 100), String(details.model ?? "").slice(0, 150) || null,
             String(details.serial ?? "").slice(0, 100) || null, /^\d{4}-\d{2}-\d{2}$/.test(purchase) ? purchase : null,
             /^active/i.test(String(details.warrantyStatus ?? "")) ? "in_warranty" : String(details.verified ?? "") === "yes" ? "out_of_warranty" : null,
             JSON.stringify([ISSUE_MAP[issueKey] ?? "Other"]), ISSUE_MAP[issueKey] ? null : String(details.issueType ?? "").slice(0, 255) || null,
             String(details.issue ?? "").slice(0, 5000) || null,
             /repeat issue/i.test(String(details.labels ?? "")) ? 1 : 0,
             [details.labels, details.serviceMode ? `Service: ${details.serviceMode}` : "", details.media ? `Media: ${details.media}` : ""].filter(Boolean).join("\n").slice(0, 2000) || null]);
        }
      } catch (e) {
        console.warn("[webrequests] warranty sheet not filled for", code, (e as Error).message);
      }
    }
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


/* ============================================================
   WARRANTY CLAIMS (1 Dec 2026, Faheem)
   Customer side: find the laptop by phone + invoice / order /
   serial (or the signed-in account), its details come filled in.
   Team side: the ticket arrives with labels, priority and a
   reply-by time worked out from the record.
============================================================ */
const DAY_MS = 86400000;
const BATTERY_COVER_DAYS = 100;
const fmtDay = (d: Date) => `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const last10 = (p: string | null | undefined) => String(p ?? "").replace(/\D/g, "").slice(-10);

export type WarrantyDevice = {
  invoice: string; order: string | null; model: string; serial: string | null; customerName: string | null;
  purchasedOn: string; startsOn: string; endsOn: string; active: boolean; daysLeft: number;
  batteryCoverEndsOn: string; batteryCoverActive: boolean; extendedMonths: number;
};

const cleanName = (s: string) => s.replace(/\s*[–—|-]?\s*(laptop\s+)?price\s+in\s+pakistan(\s+\d{4})?\s*$/i, "").trim() || s;

export async function findWarrantyDevices(phone: string | null, ref: string | null): Promise<WarrantyDevice[]> {
  const p10 = last10(phone);
  if (p10.length !== 10) return [];
  const r = String(ref ?? "").trim().toUpperCase();
  const rows = await q<any[]>(
    `SELECT i.id, i.invoice_number, i.invoice_date, so.order_number, c.name AS customer_name,
            (SELECT MAX(h.delivered_at) FROM crm_order_handovers h WHERE h.invoice_id = i.id) AS delivered_at
       FROM invoices i
       JOIN customers c ON c.id = i.customer_id
       LEFT JOIN sales_orders so ON so.id = i.sales_order_id
      WHERE i.company_id = ? AND i.status <> 'cancelled'
        AND RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(c.phone,''),'-',''),' ',''),'+',''), 10) = ?
      ORDER BY i.id DESC LIMIT 20`,
    [C(), p10]).catch(async (e) => {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR" && (e as { code?: string }).code !== "ER_NO_SUCH_TABLE") throw e;
      return q<any[]>(
        `SELECT i.id, i.invoice_number, i.invoice_date, NULL AS order_number, NULL AS delivered_at, c.name AS customer_name
           FROM invoices i JOIN customers c ON c.id = i.customer_id
          WHERE i.company_id = ? AND i.status <> 'cancelled'
            AND RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(c.phone,''),'-',''),' ',''),'+',''), 10) = ?
          ORDER BY i.id DESC LIMIT 20`, [C(), p10]);
    });
  const out: WarrantyDevice[] = [];
  for (const inv of rows) {
    const items = await q<any[]>(
      `SELECT ii.description, ii.product_id, p.name AS product_name, COALESCE(w.warranty_days, 100) AS wdays,
              (SELECT GROUP_CONCAT(u.serial SEPARATOR ', ') FROM crm_units u WHERE u.invoice_id = ii.invoice_id AND u.product_id = ii.product_id) AS unit_serials
         FROM invoice_items ii
         LEFT JOIN products p ON p.id = ii.product_id
         LEFT JOIN tx_product_web w ON w.product_id = ii.product_id
        WHERE ii.invoice_id = ?`, [inv.id]).catch(() => [] as any[]);
    let serialCol: Record<string, string> = {};
    try {
      const sr = await q<any[]>(`SELECT description, serial FROM invoice_items WHERE invoice_id = ? AND serial IS NOT NULL`, [inv.id]);
      serialCol = Object.fromEntries(sr.map((x) => [String(x.description), String(x.serial)]));
    } catch { /* column not added yet */ }
    const extended = items.reduce((m, it) => {
      /* 9 Dec 2026: POS writes the line as "Warranty 6 months · <serial>"
         (product "Extended warranty — 6 months"), so match either wording */
      const hit = /warrant[^0-9]*(\d+)\s*month/i.exec(String(it.description ?? "")) || /warrant[^0-9]*(\d+)\s*month/i.exec(String(it.product_name ?? ""));
      return hit ? Math.max(m, Number(hit[1])) : m;
    }, 0);
    for (const it of items) {
      const name = String(it.product_name ?? it.description ?? "");
      if (!it.product_id || /warranty|upgrade|ram|ssd|charger|bag|mouse/i.test(String(it.description ?? "")) && !/latitude|elitebook|thinkpad|probook|precision|zbook|laptop|notebook|macbook|xps|vostro|inspiron|ideapad|yoga|surface/i.test(name)) continue;
      const purchased = new Date(inv.invoice_date);
      /* Faheem, 9 Dec 2026: warranty runs from the BILL date (delivery can
         move), and extended warranty is the WHOLE cover — 6 / 12 months
         from the bill, the standard days inside it, not added on top */
      const start = purchased;
      const base = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
      const end = new Date(base.getTime() + Number(it.wdays || 100) * DAY_MS);
      if (extended) {
        const extEnd = new Date(base.getTime());
        extEnd.setUTCMonth(extEnd.getUTCMonth() + extended);
        if (extEnd > end) end.setTime(extEnd.getTime());
      }
      const battEnd = new Date(base.getTime() + BATTERY_COVER_DAYS * DAY_MS);
      const now = Date.now();
      out.push({
        invoice: String(inv.invoice_number), order: inv.order_number ? String(inv.order_number) : null,
        customerName: inv.customer_name ? String(inv.customer_name) : null,
        model: cleanName(name).slice(0, 150),
        serial: serialCol[String(it.description)] || (it.unit_serials ? String(it.unit_serials) : null),
        purchasedOn: fmtDay(purchased), startsOn: fmtDay(base), endsOn: fmtDay(end),
        active: now < end.getTime(), daysLeft: Math.max(0, Math.ceil((end.getTime() - now) / DAY_MS)),
        batteryCoverEndsOn: fmtDay(battEnd), batteryCoverActive: now < battEnd.getTime(), extendedMonths: extended,
      });
    }
  }
  if (!r) return out;
  return out.filter((d) => d.invoice.toUpperCase() === r || (d.order ?? "").toUpperCase() === r || (d.serial ?? "").toUpperCase().split(/,\s*/).includes(r));
}

export async function warrantyTriage(phone: string | null, d: Record<string, unknown>) {
  const p10 = last10(phone);
  const serial = String(d.serial ?? "").trim();
  const invoice = String(d.invoice ?? "").trim();
  let earlierCustomer = 0;
  let sameDevice: string[] = [];
  try {
    if (p10.length === 10) {
      const r = await q<any[]>(`SELECT COUNT(*) AS n FROM tickets WHERE company_id = ? AND RIGHT(REPLACE(REPLACE(IFNULL(customer_phone,''),'-',''),' ',''), 10) = ?`, [C(), p10]);
      earlierCustomer = Number(r[0]?.n) || 0;
    }
    if (serial || invoice) {
      const conds: string[] = []; const args: unknown[] = [C()];
      if (serial) { conds.push("description LIKE ?"); args.push(`%Serial: ${serial}%`); }
      if (invoice) { conds.push("description LIKE ?"); args.push(`%Invoice/order: ${invoice}%`); }
      const r = await q<any[]>(`SELECT ticket_code FROM tickets WHERE company_id = ? AND category = 'warranty' AND (${conds.join(" OR ")}) ORDER BY id DESC LIMIT 5`, args);
      sameDevice = r.map((x) => String(x.ticket_code));
    }
  } catch (e) {
    console.warn("[warranty triage]", (e as Error).message);
  }
  const inWarranty = /^active/i.test(String(d.warrantyStatus ?? ""));
  const verified = String(d.verified ?? "") === "yes";
  const urgent = /turn on|power|dead|no display|not starting/i.test(String(d.issueType ?? ""));
  const labels: string[] = [];
  labels.push(verified ? (inWarranty ? "In warranty" : "Warranty ended") : "Not verified (typed by customer)");
  if (sameDevice.length) labels.push("Repeat issue");
  if (earlierCustomer > 0) labels.push("Repeat customer");
  labels.push(String(d.source ?? "") || "Website");
  const priority = urgent || sameDevice.length ? "high" : inWarranty ? "medium" : "low";
  const slaHours = priority === "high" ? 24 : priority === "medium" ? 48 : 72;
  return {
    priority, slaHours,
    tags: labels.map((l) => l.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).join(",").slice(0, 255),
    labelText: labels.join(" · "),
    earlier: [sameDevice.length ? `same laptop: ${sameDevice.join(", ")}` : "", earlierCustomer ? `${earlierCustomer} earlier ticket${earlierCustomer === 1 ? "" : "s"} from this number` : ""].filter(Boolean).join(" · ") || "none",
  };
}

export async function webRequestRoutes(app: FastifyInstance) {
  /* customer: find my laptop for a warranty claim — phone + invoice /
     order / serial, or the signed-in account's phone */
  app.get("/warranty/lookup", { config: { rateLimit: { max: 20, timeWindow: "10 minutes" } } }, async (req) => {
    const qs = z.object({ phone: z.string().trim().max(30).optional(), ref: z.string().trim().max(60).optional() }).parse(req.query ?? {});
    const account = await accountFromRequest(req).catch(() => null);
    const phone = account?.phone ?? (qs.phone ? normalizePhone(qs.phone) : null);
    if (!phone) throw badRequest("Please enter the mobile number used on the purchase");
    if (!account && !qs.ref) throw badRequest("Please enter your invoice / order number or the laptop's serial number");
    const devices = await findWarrantyDevices(phone, account && !qs.ref ? null : qs.ref ?? null);
    return { devices, signedIn: !!account };
  });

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
