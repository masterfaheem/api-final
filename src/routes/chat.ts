import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { accessFromRequest, requirePerm } from "../lib/auth.js";
import { canSeeConversation, DEPTS, deptOfType, routingType, visibleTypes, type Dept } from "../lib/teams.js";
import { addMessage, ChatActionError, forCustomer, createConversation, decorateMessages, deleteMessage, ensureLead, getConversation, getHandoffAt, handToStaff, handoffExpired, markDeliveredForConversation, markStaffSeenUpToLatestCustomer, publicMessage, reactToMessage, staffTakeOver, sweepFollowups, takeBackFromStaff } from "../lib/chat.js";
import { labelsOf, LEAD_STAGES, LEAD_TYPES } from "../lib/labels.js";
import { issueOpenToken, issuePendingToken, maskVisitorId, verifyOpenToken, verifyPendingToken } from "../lib/openToken.js";
import { getStaffPresence, getStaffPresenceLive } from "../lib/presence.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { normalizePhone } from "../lib/text.js";
import { accountFromRequest } from "../lib/accounts.js";
import { checkRateLimit, countWindowedEvent } from "../lib/rateLimitStore.js";
import { leadReservationExpiresAt, reservationShape } from "../lib/reservations.js";
import { parseRangeHeader } from "../lib/range.js";
import { AVAILABLE_SQL } from "../lib/stock.js";
import { contentMatchesType, DOC, DOCX, resolveUploadMime, resolveUploadMimeFromContent, XLS, XLSX } from "../lib/fileSniff.js";
import { buildInvoicePdf } from "../lib/invoicePdf.js";

/* 7 Dec 2026 (Faheem): a customer's chats belong to their NUMBER, not
   only to the device. Signed in on the app / website with the number
   the shop put on their bill, they see every chat on that number (any
   device, and one the shop opened for them), and chats this device
   started before signing in get the number too. */
const P10 = (col: string) => `RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(${col}, ''), '-', ''), ' ', ''), '+', ''), 10)`;
const digits10 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
async function signedInPhone(req: FastifyRequest): Promise<{ phone: string; p10: string } | null> {
  const acc = await accountFromRequest(req).catch(() => null);
  const p10 = digits10(acc?.phone);
  return acc && p10.length === 10 ? { phone: String(acc.phone), p10 } : null;
}

const C = () => config.COMPANY_ID;
export const UPLOAD_DIR = process.env.UPLOAD_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../data/uploads");

const MEDIA: Record<string, { kind: "image" | "voice" | "video" | "file"; ext: string }> = {
  "image/jpeg": { kind: "image", ext: "jpg" }, "image/png": { kind: "image", ext: "png" }, "image/webp": { kind: "image", ext: "webp" },
  "audio/ogg": { kind: "voice", ext: "ogg" }, "audio/mpeg": { kind: "voice", ext: "mp3" }, "audio/webm": { kind: "voice", ext: "webm" },
  "audio/mp4": { kind: "voice", ext: "m4a" }, "audio/aac": { kind: "voice", ext: "aac" }, "video/mp4": { kind: "video", ext: "mp4" },
  "application/pdf": { kind: "file", ext: "pdf" },
  /* 25 Nov 2026: iPhone / Samsung HEIC photos — most browsers cannot
     show them inline, so they are kept as a downloadable file */
  "image/heic": { kind: "file", ext: "heic" },
  /* 24 Nov 2026: Word and Excel documents too (content-checked in fileSniff) */
  [DOCX]: { kind: "file", ext: "docx" }, [XLSX]: { kind: "file", ext: "xlsx" },
  [DOC]: { kind: "file", ext: "doc" }, [XLS]: { kind: "file", ext: "xls" },
};
const OFFICE_EXT = new Set(["docx", "xlsx", "doc", "xls"]);
/* customer-facing name of each department's chat */
const DEPT_TITLE: Record<Dept, string> = { buy: "TechnoX Sales", sell: "TechnoX Buy-back · Sell", "trade-in": "TechnoX Buy-back · Trade-in", support: "TechnoX Support" };

/* "audio/webm;codecs=opus" -> "audio/webm", plus two common aliases. */
export function staffMime(raw: string): string {
  const base = String(raw || "").split(";")[0].trim().toLowerCase();
  if (base === "audio/x-m4a") return "audio/mp4";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

/* lenient optional fields — see the advisor note in msgBody */
const looseWorkload = z.preprocess((v) => {
  if (typeof v !== "string") return undefined;
  const t = v.trim().slice(0, 120);
  return t || undefined;
}, z.string().optional());
const looseBudget = z.preprocess((v) => {
  const n = typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100_000_000 ? Math.round(n) : undefined;
}, z.number().int().optional());

const msgBody = z.object({
  body: z.string().trim().max(4000).optional(),
  mediaUrl: z.string().max(500).regex(/^\/media\/[a-f0-9]{24}\.[a-z0-9]+$/, "Upload the file first").optional(),
  mediaType: z.enum(["image", "voice", "video", "file"]).optional(),
  /* the payment screenshot a customer sends after a bank transfer */
  label: z.enum(["payment_confirmation"]).optional(),
  /* Brief round 1 (B7): structured advisor data — the workload the
     customer picked and their max budget in Rs. The message text
     itself is unchanged; these fields are stored on the conversation
     (migration 012) and returned in thread + inbox responses so staff
     can see and filter by budget. Both fields optional inside the
     object so a client that only knows one of them still stores it. */
  /* Faheem / QA 21 Nov 2026: a blank workload or a budget sent as text
     ("75,000"), a decimal or null used to fail the WHOLE message with
     "Please check the details". These hints are optional extras: bad
     values are dropped, the message always goes through. */
  advisor: z.preprocess((v) => (v && typeof v === "object" ? v : undefined), z.object({
    workload: looseWorkload,
    budget: looseBudget,
  }).optional()),
  /* Checklist 3.8 (QA 21 Nov 2026): a per-message id from the website /
     app. A message typed offline is queued and re-sent when the network
     returns; if the first try actually reached us but the reply was
     lost, the retry carries the same clientId and gets the first
     result back instead of creating a duplicate. Ignored when malformed. */
  clientId: z.preprocess((v) => (typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined), z.string().optional()),
  /* WhatsApp-style reply (migration 036): the id of the message being
     answered. Optional extra — a bad value is dropped, never an error. */
  replyTo: z.preprocess((v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : undefined; }, z.number().int().positive().optional()),
}).refine((m) => m.body || m.mediaUrl, "Type a message or attach a file");

/* Reactions: a single emoji (or a short emoji sequence), never text. */
const reactBody = z.object({
  emoji: z.string().trim().min(1).max(16).refine((e) => !/[A-Za-z0-9<>]/.test(e), "Pick an emoji").nullable(),
});
/* ChatActionError -> the API's normal HttpError shape */
function actionError(e: unknown): never {
  if (e instanceof ChatActionError) throw new HttpError(e.status, e.message, e.code);
  throw e;
}

/* Recently accepted customer messages by conversation + clientId, kept
   10 minutes — long enough to cover any reconnect/retry. */
const SEEN_TTL_MS = 10 * 60_000;
const seenClientMsgs = new Map<string, { at: number; out: unknown }>();
export function rememberClientMsg(key: string, out: unknown, now = Date.now()) {
  seenClientMsgs.set(key, { at: now, out });
  if (seenClientMsgs.size > 5000) {
    for (const [k, v] of seenClientMsgs) { if (now - v.at > SEEN_TTL_MS) seenClientMsgs.delete(k); }
  }
}
export function recallClientMsg(key: string, now = Date.now()): unknown | null {
  const hit = seenClientMsgs.get(key);
  if (!hit) return null;
  if (now - hit.at > SEEN_TTL_MS) { seenClientMsgs.delete(key); return null; }
  return hit.out;
}

/* Brief round 1 (B7): the stored advisor fields, or null when the
   conversation has none. Budget is a number (max budget in Rs). */
function advisorOf(c: any) {
  const workload = c?.advisor_workload ?? null;
  const budget = c?.advisor_budget == null ? null : Number(c.advisor_budget);
  return workload == null && budget == null ? null : { workload, budget };
}

async function customerConv(req: FastifyRequest, id: number) {
  const token = req.headers["x-chat-token"];
  const conv = await getConversation(id);
  /* F-07 (QA-3): timingSafeEqual throws when the buffers differ in
     length — check BOTH sides' length first, so a short/long token
     404s instead of 500ing. (The stored token is always 32 chars;
     the length check on it is the defensive half.) */
  if (!conv || !conv.customer_token || typeof token !== "string" || token.length !== 32 || conv.customer_token.length !== 32 ||
      !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(conv.customer_token))) throw new HttpError(404, "Chat not found", "not_found");
  return conv;
}

/* The invoice / receipt PDF (24 Nov 2026, shared by "Send invoice PDF"
   in the inbox and "Send receipt" on the Orders board): built from the
   SAVED bill, stored like any chat document, returned as /media/<name>. */
export async function storeInvoicePdf(inv: any, fallback: { name: string | null; phone: string | null }, convId: number | null): Promise<{ url: string; bytes: number }> {
  const items = await q<any[]>(`SELECT description, quantity, unit_price, line_total FROM invoice_items WHERE invoice_id = ? ORDER BY id`, [inv.id]);
  const num = (v: unknown) => Number(v ?? 0) || 0;
  const pdf = await buildInvoicePdf({
    invoiceNumber: String(inv.invoice_number), invoiceDate: inv.invoice_date ?? inv.created_at ?? null, orderNumber: inv.order_number ?? null,
    customerName: inv.customer_name ?? fallback.name, customerPhone: inv.customer_phone ?? fallback.phone,
    items: items.map((r) => ({ description: String(r.description ?? "Item"), quantity: num(r.quantity) || 1, unitPrice: num(r.unit_price), lineTotal: num(r.line_total) })),
    subtotal: num(inv.subtotal), discount: num(inv.discount_total), tax: num(inv.tax_total), shipping: num(inv.shipping_total),
    total: num(inv.grand_total), paid: num(inv.paid_amount), balance: num(inv.balance),
    shop: { name: "Techno X Laptops", address: "Shop M-18, M-19, M-20, Siddiq Trade Center, Gulberg II, Lahore", phone: "0322-4350505" },
  });
  const fid = crypto.randomBytes(12).toString("hex");
  const name = `${fid}.pdf`;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, name), pdf);
  try {
    await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) VALUES (?, ?, 'file', 'application/pdf', ?, ?, ?)`, [fid, C(), pdf.length, name, convId]);
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
    await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, 'file', 'application/pdf', ?, ?)`, [fid, C(), pdf.length, name]);
  }
  return { url: `/media/${name}`, bytes: pdf.length };
}

export async function chatRoutes(app: FastifyInstance) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  /* ---------- media: photos, voice notes, videos ----------
     F-20 (QA-3): uploads used to be unauthenticated and unbound — anyone
     could fill storage with no thread attached. An upload must now be
     bound to a conversation by its `x-chat-token` (the same credential
     that opens the thread); the `x-conversation-id` header is only a
     consistency check when a valid token is also given (both must
     agree). F2 (FINAL QA, 13 Nov 2026): the old fallback that accepted
     a BARE `x-conversation-id` with no token is REMOVED — conversation
     ids are sequential and enumerable, so anyone could attach media to
     any thread with no credential. The website widget and the app both
     send the token on every upload, so they keep working. */
  app.post("/media", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = req.headers["x-chat-token"];
    const convIdHeader = req.headers["x-conversation-id"];
    const convId = typeof convIdHeader === "string" && /^\d+$/.test(convIdHeader) ? Number(convIdHeader) : null;
    let boundConvId: number | null = null;
    if (typeof token === "string" && token.length === 32) {
      const [c] = await q<any[]>(`SELECT id FROM tx_conversations WHERE company_id = ? AND customer_token = ?`, [C(), token]);
      if (!c) throw new HttpError(401, "Upload needs a valid chat token", "unauthorized");
      boundConvId = Number(c.id);
      if (convId !== null && convId !== boundConvId) throw badRequest("Chat token and conversation do not match");
    } else {
      throw new HttpError(401, "Upload needs a valid chat token", "unauthorized");
    }
    /* Brief round 1 (B12): an optional `label` form field. The parts are
       iterated (not req.file()) so a label sent AFTER the file part is
       still read — field order in a multipart body is the client's
       choice. Each file part is buffered INSIDE the loop: the parts
       iterator does not advance past a file until its stream is
       consumed, so deferring toBuffer() until after the loop hangs.
       Only the first file part is kept; extras are drained and ignored. */
    let label: string | null = null;
    let file: { mimetype: string; buf: Buffer; truncated: boolean } | null = null;
    for await (const part of req.parts({ limits: { fileSize: 16 * 1024 * 1024 } })) {
      if (part.type === "field" && part.fieldname === "label" && typeof part.value === "string") label = part.value;
      else if (part.type === "file") {
        const buf = await part.toBuffer();
        if (!file) file = { mimetype: resolveUploadMimeFromContent(part.mimetype, part.filename, buf), buf, truncated: part.file.truncated };
      }
    }
    if (!file) throw badRequest("No file");
    const type = MEDIA[file.mimetype];
    if (!type) throw badRequest("Only photos, voice notes, MP4 videos, PDF, Word and Excel files");
    const buf = file.buf;
    if (file.truncated) throw badRequest("File is larger than 16 MB");
    if (!contentMatchesType(file.mimetype, buf)) throw badRequest("This file does not look like the type it says it is. Please send a real photo, voice note, MP4 video, PDF, Word or Excel file.");
    const id = crypto.randomBytes(12).toString("hex");
    const name = `${id}.${type.ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    /* conversation_id comes from migration 010; pre-migration DBs do
       not have the column yet, so fall back to the old insert instead
       of failing the upload. */
    try {
      await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, C(), type.kind, file.mimetype, buf.length, name, boundConvId]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, ?, ?, ?, ?)`, [id, C(), type.kind, file.mimetype, buf.length, name]);
    }
    /* B12 server auto-post: label=payment_confirmation + a valid token
       means the server creates the chat message itself — through the
       same addMessage() path the widget used to call, so the server-side
       payment handling still fires (payment_status='submitted' + system
       note + handToStaff). The client must NOT send a second message
       for this upload. Any other label (or none) is a plain upload:
       message is null and the client sends the message itself as before. */
    let message = null;
    if (label === "payment_confirmation") {
      const posted = await addMessage(boundConvId, "customer",
        { mediaUrl: `/media/${name}`, mediaType: type.kind, label: "payment_confirmation" }, null);
      message = posted.message;
    }
    reply.status(201);
    return { url: `/media/${name}`, type: type.kind, bytes: buf.length, message };
  });

  app.get("/media/:name", async (req, reply) => {
    const { name } = z.object({ name: z.string().regex(/^[a-f0-9]{24}\.[a-z0-9]+$/) }).parse(req.params);
    const [m] = await q<any[]>(`SELECT mime FROM tx_media WHERE path = ?`, [name]);
    const f = path.join(UPLOAD_DIR, name);
    if (!m || !fs.existsSync(f)) throw notFound();
    const size = fs.statSync(f).size;
    reply.header("cache-control", "public, max-age=31536000, immutable")
      .header("accept-ranges", "bytes").type(m.mime);
    /* Word / Excel open in the phone's or PC's own app, never inline */
    if (OFFICE_EXT.has(name.split(".").pop() || "") || name.endsWith(".heic")) reply.header("content-disposition", `attachment; filename="${name}"`);
    /* C-4: <audio>/<video> players seek with Range requests — without
       Content-Length + 206 partial responses playback can fail outright. */
    const range = parseRangeHeader(req.headers.range, size);
    if (range === "invalid") {
      reply.code(416).header("content-range", `bytes */${size}`);
      return reply.send();
    }
    if (range) {
      reply.code(206)
        .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
        .header("content-length", String(range.end - range.start + 1));
      return reply.send(fs.createReadStream(f, { start: range.start, end: range.end }));
    }
    reply.header("content-length", String(size));
    return reply.send(fs.createReadStream(f));
  });

  /* ---------- customer side (website + app) ----------
     F-21 (QA-3): no CAPTCHA on conversation creation (a provider +
     keys is a team decision — do NOT invent one). Mitigation in code:
     the per-IP creation limit is tightened 20/min → 5/min, and a
     spike watch below logs when one IP creates far more threads than
     a human ever would, so abuse is visible before it fills the DB. */
  /* P2-A16 (QA-3): the spike watch lives in the DB now, not in
     per-process memory. The old `creationSpike` Map never fired
     under multi-process serving: 11 threads in 10 min spread over
     two processes looked like 6 + 5 to each. The counter is one row
     in tx_rate_limits (same atomic upsert as the rate-limit store),
     keyed per IP with a 10-minute window, so every process shares
     one count. Fail-open: a DB error only skips the warning, never
     the conversation. */
  async function watchCreationSpike(req: FastifyRequest, visitorId?: string) {
    const ip = req.ip ?? "unknown";
    try {
      const hits = await countWindowedEvent(`spike:chat-create:${ip}`, 10 * 60 * 1000);
      if (hits === 11) {
        console.warn(`[chat] conversation-creation spike: ${hits} threads in 10 min from one IP (visitor ${maskVisitorId(visitorId)}) — possible bot, check the inbox`);
      }
    } catch (err) {
      console.warn("[chat] creation-spike watch failed (fail-open, conversation continues):", err);
    }
  }

  /* P2-A7 (QA-3): the 5/min conversation-create budget is checked
     AFTER validation, by hand, instead of by the @fastify/rate-limit
     plugin — the plugin counts in onRequest, before the handler's
     Zod validation, so 400s (e.g. missing `channel`) consumed the
     cap and a client retrying after a 400 could lock itself out.
     The check uses the same MySQL counter the plugin would have
     (same key shape `POST:/chat/conversations:<ip>`, same 5/min),
     so the limit still bites exactly as before for valid requests —
     only invalid ones stop counting. */
  app.post("/chat/conversations", async (req, reply) => {
    const b = z.object({
      channel: z.enum(["website", "app"]), visitorId: z.string().max(40).optional(),
      name: z.string().trim().max(120).optional(), phone: z.string().max(30).optional(),
      context: z.object({ kind: z.enum(["product", "listing", "order"]), id: z.number().int().positive() }).optional(),
      /* P2-11 (QA 14 Nov 2026): lazy creation — defer:true creates NO
         row. The client holds the returned pendingToken and redeems it
         with the first real message (POST /chat/conversations/pending/
         messages). Opening the chat, browsing the list, or tapping a
         product's "Message us" must never leave an empty conversation
         in the staff inbox (live conv 154 was exactly that). */
      defer: z.boolean().optional().default(false),
      support: z.boolean().optional().default(false),
      /* 24 Nov 2026: which department's chat (one per department) */
      dept: z.enum(DEPTS).optional(),
    }).parse(req.body);
    const dept: Dept = b.dept ?? (b.support ? "support" : "buy");
    let phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) throw badRequest("Please enter a valid mobile number");
    /* signed in: the chat belongs to their number */
    if (!phone) {
      const me = await signedInPhone(req);
      if (me) phone = normalizePhone(me.phone) || null;
    }
    /* Fail-open like the plugin's skipOnError: a DB error must never
       500 public chat — only a real 429 (over the cap) is thrown. */
    try {
      await checkRateLimit(`POST:/chat/conversations:${req.ip ?? "unknown"}`, 5, 60 * 1000);
    } catch (e) {
      if (e instanceof HttpError && e.status === 429) throw e;
      console.warn("[chat] conversation-create rate-limit check failed (fail-open, creation continues):", e);
    }
    await watchCreationSpike(req, b.visitorId);
    /* the laptop the customer tapped Message on: title and price come from our data */
    let context = null;
    if (b.context?.kind === "product") {
      const [p] = await q<any[]>(`SELECT id, name, sale_price FROM products WHERE id = ? AND company_id = ?`, [b.context.id, C()]);
      if (p) context = { kind: "product", id: p.id, title: p.name, price: Number(p.sale_price) };
    } else if (b.context?.kind === "listing") {
      const [l] = await q<any[]>(`SELECT id, title, expected_price FROM tx_listings WHERE id = ? AND company_id = ?`, [b.context.id, C()]);
      if (l) context = { kind: "listing", id: l.id, title: `${l.title} (arriving / partner stock)`, price: l.expected_price };
    }
    /* P2-11: deferred — no row yet. When the visitor already HAS an
       open conversation, fall through to the normal path (dedupe:
       one open thread per visitor, context retargeted) instead of
       minting a pending token for a thread that already exists.
       Otherwise hand back only the signed pending token; the row is
       created when the first message redeems it. */
    if (b.defer && b.visitorId) {
      const open = await q<any[]>(
        `SELECT id, lead_type FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ? AND status <> 'closed' ORDER BY id DESC LIMIT 20`,
        [C(), b.channel, b.visitorId]);
      const existing = open.find((c) => deptOfType(c.lead_type) === dept);
      if (!existing) {
        return { deferred: true, conversationId: null, token: null, dept, pendingToken: issuePendingToken({ v: b.visitorId, ch: b.channel, n: b.name ?? null, ph: phone, ctx: context, support: dept === "support", d: b.dept ?? null }), context };
      }
    }
    const out = await createConversation({ channel: b.channel, visitorId: b.visitorId, name: b.name, phone, context, topic: dept === "support" ? "support" : undefined, dept: b.dept ?? (b.support ? "support" : null) });
    if (phone) await ensureLead(out.id);
    reply.status(201);
    return { conversationId: out.id, token: out.token, context, dept };
  });

  /* P2-11: redeem a pending token with the first real message. This is
     the ONLY moment a deferred conversation becomes a row — and it
     arrives WITH its first customer message, so the staff inbox never
     sees an empty thread. Same message validation + AI reply path as
     POST /chat/conversations/:id/messages (advisor data stored the
     same way); the response additionally carries the new
     conversationId + token so the client can use the normal endpoints
     from here on. A spent/expired/forged token is a 404 (same as an
     unknown conversation — the token carries no id to leak). Media
     cannot be sent on a pending token: uploads need a real
     conversation's x-chat-token, so the first message must be text
     (or an advisor Ask); photos follow once the thread exists. */
  app.post("/chat/conversations/pending/messages", { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } }, async (req, reply) => {
    const raw = z.object({ pendingToken: z.string().min(1).max(2000) }).parse(req.body);
    const pending = verifyPendingToken(raw.pendingToken);
    if (!pending) throw new HttpError(404, "Chat not found", "not_found");
    const b = msgBody.parse(req.body);
    /* checklist 3.8: a retried first message must not open a second chat */
    const pendKey = b.clientId ? `p:${pending.v}:${b.clientId}` : null;
    if (pendKey) {
      const prior = recallClientMsg(pendKey);
      if (prior) { reply.status(200); return prior; }
    }
    const pendDept = (DEPTS as readonly string[]).includes(String(pending.d)) ? (pending.d as Dept) : (pending.support ? "support" : null);
    const out = await createConversation({ channel: pending.ch, visitorId: pending.v, name: pending.n ?? undefined, phone: pending.ph, context: pending.ctx, topic: pending.support ? "support" : undefined, dept: pendDept });
    const id = out.id;
    if (pending.ph) await ensureLead(id);
    if (b.advisor) {
      try {
        await q(`UPDATE tx_conversations SET advisor_workload = COALESCE(?, advisor_workload), advisor_budget = COALESCE(?, advisor_budget) WHERE id = ?`,
          [b.advisor.workload ?? null, b.advisor.budget ?? null, id]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      }
    }
    const sent = await addMessage(id, "customer", { body: b.body, mediaUrl: b.mediaUrl, mediaType: b.mediaType, label: b.label, replyToId: b.replyTo ?? null }, null, { advisor: b.advisor });
    reply.status(201);
    const result = { conversationId: id, token: out.token, ...sent, replies: forCustomer(sent.replies), advisor: advisorOf((await getConversation(id)) ?? { advisor_workload: b.advisor?.workload ?? null, advisor_budget: b.advisor?.budget ?? null }) };
    if (pendKey) rememberClientMsg(pendKey, result);
    return result;
  });

  /* Conversation list (WhatsApp parity F8/B4) — MUST be registered before
     GET /chat/conversations/:id or ":id" would swallow "conversations".
     M-P1-3 (QA-3 F-05 = QA-5 S5, §4 contract): the list NO LONGER returns
     the row's customer_token — that credential opened the thread to
     anyone who knew the visitorId. Each row now carries an `openToken`:
     opaque, HMAC-signed, 10-minute expiry, scoped to that conversation
     id + this visitorId. The widget exchanges it for the real token via
     POST /chat/conversations/:id/open (below) when it has none stored
     locally. `customer_token` must never appear in this response again.
     visitorId itself is only ever used as a query scope, never logged
     in full (see maskVisitorId). Rate-limited 60/min like other reads. */
  app.get("/chat/conversations", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { visitorId } = z.object({ visitorId: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9_-]+$/) }).parse(req.query);
    const me = await signedInPhone(req);
    if (me) {
      /* this device's earlier chats now carry the number … */
      await q(`UPDATE tx_conversations SET phone = ? WHERE company_id = ? AND visitor_id = ? AND (phone IS NULL OR phone = '') AND channel IN ('app', 'website') AND status <> 'closed'`,
        [me.phone, C(), visitorId]).catch(() => undefined);
      /* … and a chat the shop opened for this number (no device yet) joins this device */
      await q(`UPDATE tx_conversations SET visitor_id = ? WHERE company_id = ? AND (visitor_id IS NULL OR visitor_id = '') AND channel IN ('app', 'website') AND ${P10("phone")} = ?`,
        [visitorId, C(), me.p10]).catch(() => undefined);
    }
    const who = me ? `(c.visitor_id = ? OR (c.channel IN ('app', 'website') AND c.status <> 'closed' AND ${P10("c.phone")} = ?))` : "c.visitor_id = ?";
    const whoArgs = me ? [visitorId, me.p10] : [visitorId];
    /* Defensive fallback (v5, 12 Nov 2026): the primary query reads the
       008 columns (staff_seen_id / customer_seen_id). If they do not exist
       yet — migration not applied — MySQL throws ER_BAD_FIELD_ERROR and
       the list must NOT 500. Retry without those columns: staffSeenId 0
       and unread counts every non-customer message (an over-count until
       008 runs, but the list always renders). Any other error (DB down,
       …) still throws, as it should. */
    let rows: any[];
    try {
      rows = await q<any[]>(
        `SELECT c.id, c.channel, c.context_title, c.last_message, c.last_message_at, c.status, c.handled_by, c.staff_seen_id, c.lead_type, c.topic, c.context_kind,
                c.advisor_workload, c.advisor_budget,
                (SELECT m.sender FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender <> 'system' ORDER BY m.id DESC LIMIT 1) AS last_sender,
                (SELECT COUNT(*) FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender IN ('ai', 'staff') AND m.id > COALESCE(c.customer_seen_id, 0)) AS unread
           FROM tx_conversations c WHERE c.company_id = ? AND ${who} ORDER BY c.last_message_at DESC LIMIT 50`,
        [C(), ...whoArgs]);
    } catch (err) {
      if ((err as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw err;
      console.warn("[chat] list: 008 columns missing, using migration-free fallback query");
      rows = await q<any[]>(
        `SELECT c.id, c.channel, c.context_title, c.last_message, c.last_message_at, c.status, c.handled_by, c.topic, c.context_kind,
                (SELECT m.sender FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender <> 'system' ORDER BY m.id DESC LIMIT 1) AS last_sender,
                (SELECT COUNT(*) FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender IN ('ai', 'staff')) AS unread
           FROM tx_conversations c WHERE c.company_id = ? AND ${who} ORDER BY c.last_message_at DESC LIMIT 50`,
        [C(), ...whoArgs]);
    }
    return {
      conversations: rows.map((c) => ({
        id: Number(c.id), channel: c.channel, title: c.context_title ?? DEPT_TITLE[deptOfType(c.lead_type)],
        dept: deptOfType(c.lead_type),
        lastMessage: c.last_message ?? null, lastAt: c.last_message_at ? new Date(c.last_message_at).toISOString() : null,
        lastSender: c.last_sender ?? null,
        unread: Number(c.unread ?? 0), status: c.status, handledBy: c.handled_by, staffSeenId: Number(c.staff_seen_id ?? 0),
        /* client 22 Nov: the same Buy/Sell/Trade-in/Order/Support type the CRM shows */
        type: labelsOf({ lead_type: c.lead_type, topic: c.topic, context_kind: c.context_kind, advisor_workload: c.advisor_workload, advisor_budget: c.advisor_budget, last_message: c.last_message }).type,
        /* B7: structured advisor data (migration 012); null on threads
           that never sent it, and on pre-migration DBs (fallback query
           above selects no advisor columns, so these read undefined). */
        advisor: advisorOf(c),
        /* M-P1-3: an open token for this row only — the widget exchanges
           it for the real thread token at /:id/open. Never the token
           itself, never customer_token. */
        openToken: issueOpenToken(Number(c.id), visitorId),
      })),
    };
  });

  /* Open a listed conversation (M-P1-3, §4 contract): exchanges a row's
     openToken for the thread's real customer_token. Validates the
     signature + 10-minute expiry + that the conversation belongs to
     this visitor; a failure of any check is a plain 404 so an attacker
     learns nothing about which check failed. Rate-limited 20/min. */
  app.post("/chat/conversations/:id/open", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ visitorId: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9_-]+$/), openToken: z.string().min(1).max(500) }).parse(req.body);
    if (!verifyOpenToken(b.openToken, id, b.visitorId)) throw new HttpError(404, "Chat not found", "not_found");
    let [conv] = await q<any[]>(`SELECT customer_token FROM tx_conversations WHERE id = ? AND company_id = ? AND visitor_id = ?`, [id, C(), b.visitorId]);
    if (!conv) {
      /* 7 Dec 2026: a chat on the signed-in customer's own number (another device / opened by the shop) */
      const me = await signedInPhone(req);
      if (me) {
        const [row] = await q<any[]>(`SELECT customer_token, phone FROM tx_conversations WHERE id = ? AND company_id = ? AND status <> 'closed'`, [id, C()]);
        if (row && digits10(row.phone) === me.p10) conv = row;
      }
    }
    const token = conv?.customer_token;
    if (typeof token !== "string" || token.length !== 32) throw new HttpError(404, "Chat not found", "not_found");
    return { token };
  });

  /* Staff presence for the hero badge + widget header (v6): public — the
     same "online / last seen" WhatsApp shows for a business. No auth:
     it reveals only whether any staff socket is connected and when the
     last one left. Registered before /:id so the id route never swallows
     it. Rate-limited 60/min like other reads. */
  app.get("/chat/presence", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async () => getStaffPresenceLive());

  app.get("/chat/conversations/:id", async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    let conv = await customerConv(req, id);
    const { after } = z.object({ after: z.coerce.number().int().default(0) }).parse(req.query);
    /* Handoff expiry on load (fix/fullflow-partials, 12 Nov 2026): one
       of the two lazy expiry triggers (the other is a new customer
       message in addMessage). A customer reopening a thread whose
       handoff expired with an unanswered message gets the AI's answer
       in this very response — the take-back runs BEFORE the message
       select below, so the reply is already in `messages`. conv is
       re-read after the take-back so the returned status is the live
       one, not the stale waiting_staff. handoffAt is returned so the
       widget can say honestly when the thread went to the team. */
    let handoffAt: Date | null = null;
    if (conv.status === "waiting_staff") {
      handoffAt = await getHandoffAt(id);
      if (handoffExpired(handoffAt)) {
        await takeBackFromStaff(id, "expired");
        conv = (await getConversation(id)) ?? conv;
      }
    }
    /* Delivery state (B2): the customer has this conversation open, so
       every 'sent' ai/staff message in it has reached them — mark
       delivered BEFORE selecting, so the returned messages already show
       the delivered state (and one "delivered" event goes out). */
    await markDeliveredForConversation(id, ["ai", "staff"]);
    const rows = await q<any[]>(`SELECT m.*, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.conversation_id = ? AND m.id > ? ORDER BY m.id LIMIT 500`, [id, after]);
    /* Read receipts (WhatsApp parity, 12 Nov 2026): the widget reads these
       for its double ticks + "online / last seen …" line. staffSeenId is
       the persisted high-water mark (migration 008); staffOnline/lastSeen
       come from live staff socket presence (see lib/presence.ts). All three
       degrade to 0/false/null when the migration has not run yet. */
    const presence = getStaffPresence();
    const staffLastSeen = presence.lastSeen ?? (conv.staff_last_seen_at ? new Date(conv.staff_last_seen_at).toISOString() : null);
    return {
      id: conv.id, status: conv.status, handledBy: conv.handled_by,
      context: conv.context_title ? { kind: conv.context_kind, id: conv.context_id, title: conv.context_title, price: conv.context_price == null ? null : Number(conv.context_price) } : null,
      advisor: advisorOf(conv),
      messages: forCustomer((await decorateMessages(rows)).map(publicMessage)),
      dept: deptOfType(conv.lead_type),
      staffSeenId: Number(conv.staff_seen_id ?? 0), staffOnline: presence.online ? 1 : 0, staffLastSeen,
      /* Handoff expiry (fix/fullflow-partials): when this thread last
         went to the team, or null when it is not waiting for staff. */
      handoffAt: handoffAt ? handoffAt.toISOString() : null,
    };
  });

  app.post("/chat/conversations/:id/messages", { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const conv = await customerConv(req, id);
    const b = msgBody.parse(req.body);
    const seenKey = b.clientId ? `${id}:${b.clientId}` : null;
    if (seenKey) {
      const prior = recallClientMsg(seenKey);
      if (prior) { reply.status(200); return prior; }
    }
    /* B7: store structured advisor data on the conversation. COALESCE
       keeps a field the client did not send this time; pre-migration
       DBs have no advisor columns, so a missing-column error is
       swallowed (the message itself still sends) instead of 500ing. */
    if (b.advisor) {
      try {
        await q(`UPDATE tx_conversations SET advisor_workload = COALESCE(?, advisor_workload), advisor_budget = COALESCE(?, advisor_budget) WHERE id = ?`,
          [b.advisor.workload ?? null, b.advisor.budget ?? null, id]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
        console.warn("[chat] advisor: 012 columns missing, advisor data not stored");
      }
    }
    if (conv.status === "closed") await q(`UPDATE tx_conversations SET status = 'open', handled_by = 'ai' WHERE id = ?`, [id]);
    const out = await addMessage(id, "customer", { body: b.body, mediaUrl: b.mediaUrl, mediaType: b.mediaType, label: b.label, replyToId: b.replyTo ?? null }, null, { advisor: b.advisor });
    reply.status(201);
    const result = { ...out, replies: forCustomer(out.replies), advisor: advisorOf((await getConversation(id)) ?? conv) };
    if (seenKey) rememberClientMsg(seenKey, result);
    return result;
  });

  /* Customer pulls the AI back into a staff-handoff thread
     (fix/fullflow-partials, 12 Nov 2026): the "AI se jawab lein" button
     in the widget's waiting state. Only valid while the conversation is
     waiting_staff — otherwise the AI (or staff) is already handling it.
     Skips the 2-minute expiry: the customer asked, so the AI answers
     now. Same take-back as the expiry path (one honest system note, one
     real agent reply to the latest unanswered message, never a faked
     answer). 409 when the AI cannot take it back (bot off, or the
     latest message was already answered). Rate-limited 10/min: it is a
     deliberate action, not a send. */
  app.post("/chat/conversations/:id/ask-ai", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const conv = await customerConv(req, id);
    if (conv.status !== "waiting_staff") throw new HttpError(409, "The assistant is already handling this chat", "not_waiting_staff");
    const replies = await takeBackFromStaff(id, "asked");
    if (!replies.length) {
      const fresh = await getConversation(id);
      if (fresh?.status === "waiting_staff") throw new HttpError(409, "The AI assistant can't reply right now — your chat is still with the team", "ai_unavailable");
    }
    return { ok: true, tookBack: replies.length > 0, replies: forCustomer(replies) };
  });

  /* Star / unstar a message (WhatsApp parity F9 backend). Same customer
     token auth as the other customer routes; a customer may star any
     message in their own conversation. Needs the `starred` column from
     migration 009 — unlike delivery, starring has no graceful fallback,
     so this errors until 009 is applied. Rate-limited 40/min like sends. */
  app.post("/chat/conversations/:id/messages/:mid/star", { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } }, async (req) => {
    const { id, mid } = z.object({ id: z.coerce.number().int(), mid: z.coerce.number().int() }).parse(req.params);
    await customerConv(req, id);
    const b = z.object({ starred: z.boolean() }).parse(req.body);
    /* Existence check first: an UPDATE that changes nothing reports 0
       affected rows, which must not be mistaken for "not found". */
    const [m] = await q<any[]>(`SELECT id FROM tx_messages WHERE id = ? AND conversation_id = ?`, [mid, id]);
    if (!m) throw notFound("Message not found");
    await q(`UPDATE tx_messages SET starred = ? WHERE id = ?`, [b.starred ? 1 : 0, mid]);
    return { ok: true, starred: b.starred };
  });

  /* WhatsApp-style reaction from the customer (migration 036) — the
     website widget's emoji row already calls this. emoji null removes
     the customer's reaction. */
  app.post("/chat/conversations/:id/messages/:mid/react", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { id, mid } = z.object({ id: z.coerce.number().int(), mid: z.coerce.number().int() }).parse(req.params);
    await customerConv(req, id);
    const b = reactBody.parse(req.body ?? {});
    try { return await reactToMessage(id, mid, { who: "customer" }, b.emoji); } catch (e) { actionError(e); }
  });

  /* "Delete for everyone" by the customer: their own messages only,
     within 2 days (see deleteMessage in lib/chat.ts). */
  app.delete("/chat/conversations/:id/messages/:mid", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const { id, mid } = z.object({ id: z.coerce.number().int(), mid: z.coerce.number().int() }).parse(req.params);
    await customerConv(req, id);
    try { return await deleteMessage(id, mid, { who: "customer" }); } catch (e) { actionError(e); }
  });

  /* Customer leaves a phone number in chat -> CRM lead */
  app.post("/chat/conversations/:id/contact", async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    await customerConv(req, id);
    const b = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().max(30) }).parse(req.body);
    const phone = normalizePhone(b.phone);
    if (!phone) throw badRequest("Please enter a valid mobile number");
    await q(`UPDATE tx_conversations SET customer_name = ?, phone = ? WHERE id = ?`, [b.name, phone, id]);
    return { ok: true, leadId: await ensureLead(id) };
  });

  /* ---------- staff inbox ---------- */
  /* 24 Nov 2026 — chat teams: a staff member who is in a team can open
     and act on only their teams' chat types (lib/teams.ts). Checked once
     here for every /admin/inbox/:id… route; sign-in and permission
     checks stay in each route as before. */
  app.addHook("preHandler", async (req) => {
    const url = req.routeOptions?.url ?? "";
    if (!url.startsWith("/admin/inbox/:id")) return;
    const id = Number((req.params as { id?: string })?.id);
    if (!Number.isFinite(id)) return;
    const a = await accessFromRequest(req);
    if (!a) return;
    const conv = await getConversation(id);
    if (conv && !(await canSeeConversation(a, conv))) throw new HttpError(403, "This chat belongs to another team", "forbidden");
  });
  app.get("/admin/inbox", async (req) => {
    await requirePerm(req, "inbox.reply");
    const f = z.object({
      status: z.enum(["all", "open", "waiting_staff", "closed", "mine"]).default("all"),
      channel: z.enum(["website", "app", "whatsapp", "instagram", "messenger"]).optional(),
      search: z.string().max(80).optional(),
      /* B7: filter by the customer's advisor budget (migration 012). */
      minBudget: z.coerce.number().int().min(0).optional(),
      maxBudget: z.coerce.number().int().min(0).optional(),
      /* Design v3.0 (§9): filter by CRM label. Labels are partly
         derived (see lib/labels.ts), so the filter runs in JS on the
         effective labels after the DB fetch, not in SQL. */
      type: z.enum(LEAD_TYPES).optional(),
      stage: z.enum(LEAD_STAGES).optional(),
    }).parse(req.query);
    const a = await requirePerm(req, "inbox.reply");
    const where = ["c.company_id = ?"]; const args: unknown[] = [C()];
    if (f.status === "mine") { where.push("c.assigned_to = ?"); args.push(a.userId); }
    else if (f.status !== "all") { where.push("c.status = ?"); args.push(f.status); }
    else where.push("c.status <> 'closed'");
    if (f.channel) { where.push("c.channel = ?"); args.push(f.channel); }
    if (f.search) { where.push("(c.customer_name LIKE ? OR c.phone LIKE ? OR c.context_title LIKE ?)"); const s = `%${f.search}%`; args.push(s, s, s); }
    if (f.minBudget != null) { where.push("c.advisor_budget >= ?"); args.push(f.minBudget); }
    if (f.maxBudget != null) { where.push("c.advisor_budget <= ?"); args.push(f.maxBudget); }
    const rows = await q<any[]>(
      `SELECT c.*, u.name AS assigned_name,
              (SELECT MAX(m.created_at) FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer') AS last_customer_at,
              EXISTS (SELECT 1 FROM tx_messages m WHERE m.conversation_id = c.id AND m.sender = 'customer'
                       AND m.id > (SELECT MIN(m2.id) FROM tx_messages m2 WHERE m2.conversation_id = c.id AND m2.sender = 'ai')) AS customer_replied,
              (c.phone IS NOT NULL AND EXISTS (SELECT 1 FROM tx_tradeins t WHERE t.company_id = c.company_id
                 AND RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(t.phone, ''), '+', ''), ' ', ''), '-', ''), 10)
                   = RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(c.phone, ''), '+', ''), ' ', ''), '-', ''), 10)
                 AND JSON_LENGTH(t.pictures) >= 4)) AS sell_ready
         FROM tx_conversations c LEFT JOIN users u ON u.id = c.assigned_to
        WHERE ${where.join(" AND ")} ORDER BY c.status = 'waiting_staff' DESC, c.last_message_at DESC LIMIT 200`, args);
    const teamTypes = await visibleTypes(a);
    const rowType = new Map(rows.map((r) => [Number(r.id), r.lead_type as string | null]));
    const [counts] = await q<any[]>(
      `SELECT SUM(status = 'waiting_staff') AS waiting, SUM(status <> 'closed' AND handled_by = 'ai') AS ai, SUM(status <> 'closed') AS open
         FROM tx_conversations WHERE company_id = ?`, [C()]);
    return {
      counts: { waitingStaff: Number(counts.waiting ?? 0), aiHandling: Number(counts.ai ?? 0), open: Number(counts.open ?? 0) },
      conversations: rows.map((c) => ({
        id: c.id, channel: c.channel, name: c.customer_name || c.phone || `Visitor ${c.id}`, phone: c.phone,
        about: c.context_title, topic: c.topic, status: c.status, handledBy: c.handled_by, assignedTo: c.assigned_name,
        unread: c.unread_staff, last: c.last_message, at: c.last_message_at, leadId: c.lead_id,
        advisor: advisorOf(c),
        /* Design v3.0 (§9): CRM labels — staff-set when present,
           otherwise auto-derived (labels.auto tells which). The
           reply signals come from the subqueries above (see
           lib/labels.ts deriveStage); a row without them derives
           with the signals missing, never guessed. */
        labels: labelsOf({ ...c, customerReplied: c.customer_replied === 1 || c.customer_replied === true,
          sellReady: c.sell_ready === 1 || c.sell_ready === true, lastCustomerAt: c.last_customer_at ?? null }),
      })).filter((c) => (f.type == null || c.labels.type === f.type) && (f.stage == null || c.labels.stage === f.stage))
        /* 24 Nov 2026: a team member sees only their teams' chat types */
        .filter((c) => !teamTypes || teamTypes.has(routingType(rowType.get(Number(c.id))))),
    };
  });

  app.get("/admin/inbox/:id", async (req) => {
    await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const conv = await getConversation(id);
    if (!conv) throw notFound("Chat not found");
    /* Inbox visibility (fix/admin-inbox-visibility, 13 Nov 2026): a thread
       handed to staff must stay flagged until staff actually REPLIES.
       Opening it just to look used to zero unread_staff, so an unanswered
       waiting_staff thread lost its unread badge the moment any staff
       member peeked at it and then sat invisible as urgent for hours
       (Visitor 40, live 12 Nov). Only reset the badge when the thread is
       NOT waiting for staff; staffTakeOver already zeroes it on reply.
       Marking the customer's messages seen (ticks) below is unaffected. */
    if (conv.status !== "waiting_staff") await q(`UPDATE tx_conversations SET unread_staff = 0 WHERE id = ?`, [id]);
    /* Staff have now read this conversation: mark the customer's messages
       seen so their ticks turn double (server-side proxy — see
       markStaffSeenUpToLatestCustomer in lib/chat.ts; no staff client
       emits "seen" yet). Best-effort: never break the inbox. */
    try { await markStaffSeenUpToLatestCustomer(id); } catch { /* receipt missed; ticks stay single until the next read */ }
    const msgs = await q<any[]>(`SELECT m.*, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.conversation_id = ? ORDER BY m.id LIMIT 1000`, [id]);
    const [lead] = conv.lead_id ? await q<any[]>(`SELECT id, lead_number, status FROM crm_leads WHERE id = ?`, [conv.lead_id]) : [];
    /* Same reply signals as the inbox list (see lib/labels.ts):
       computed here with three small queries instead of subqueries.
       Best-effort — a failure leaves the signals missing and the
       derivation falls through, never guessed. */
    let labelSignals: { customerReplied?: boolean; sellReady?: boolean; lastCustomerAt?: string | null } = {};
    try {
      const [lc] = await q<any[]>(`SELECT MAX(created_at) AS at FROM tx_messages WHERE conversation_id = ? AND sender = 'customer'`, [id]);
      const [cr] = await q<any[]>(`SELECT EXISTS (SELECT 1 FROM tx_messages m WHERE m.conversation_id = ? AND m.sender = 'customer' AND m.id > (SELECT MIN(m2.id) FROM tx_messages m2 WHERE m2.conversation_id = ? AND m2.sender = 'ai')) AS yes`, [id, id]);
      const [sr] = conv.phone ? await q<any[]>(`SELECT EXISTS (SELECT 1 FROM tx_tradeins t WHERE t.company_id = ? AND RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(t.phone, ''), '+', ''), ' ', ''), '-', ''), 10) = ? AND JSON_LENGTH(t.pictures) >= 4) AS yes`,
        [conv.company_id, String(conv.phone).replace(/\D/g, "").slice(-10)]) : [{}];
      labelSignals = { lastCustomerAt: lc?.at ?? null, customerReplied: Number(cr?.yes ?? 0) === 1, sellReady: Number(sr?.yes ?? 0) === 1 };
    } catch { /* signals stay missing; derivation falls through */ }
    const orders = conv.phone ? await q<any[]>(
      `SELECT so.order_number, o.tracking_code, o.total, h.status FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id WHERE o.phone = ? ORDER BY o.id DESC LIMIT 5`, [conv.phone]) : [];
    return {
      id: conv.id, channel: conv.channel, name: conv.customer_name, phone: conv.phone, status: conv.status, handledBy: conv.handled_by,
      context: conv.context_title ? { kind: conv.context_kind, id: conv.context_id, title: conv.context_title, price: conv.context_price == null ? null : Number(conv.context_price) } : null,
      advisor: advisorOf(conv),
      /* Design v3.0 (§9): CRM labels (staff-set or auto-derived). */
      labels: labelsOf({ ...conv, ...labelSignals }),
      lead: lead ? { id: lead.id, number: lead.lead_number, status: lead.status } : null,
      orders: orders.map((o) => ({ ...o, total: Number(o.total) })),
      messages: (await decorateMessages(msgs)).map(publicMessage),
      customerSeenId: Number(conv.customer_seen_id ?? 0),
    };
  });

  app.post("/admin/inbox/:id/messages", async (req, reply) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    if (!(await getConversation(id))) throw notFound("Chat not found");
    const b = msgBody.parse(req.body);
    await staffTakeOver(id, a.userId);
    const out = await addMessage(id, "staff", { body: b.body, mediaUrl: b.mediaUrl, mediaType: b.mediaType, replyToId: b.replyTo ?? null }, a.userId);
    /* Replying means staff have read everything up to now — same proxy
       as the inbox open above, so the customer's ticks advance. */
    try { await markStaffSeenUpToLatestCustomer(id); } catch { /* best-effort */ }
    reply.status(201);
    return out.message;
  });

  /* Staff react to a message from the CRM inbox (migration 036). One
     reaction per team member per message; emoji null removes it. */
  app.post("/admin/inbox/:id/messages/:mid/react", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id, mid } = z.object({ id: z.coerce.number().int(), mid: z.coerce.number().int() }).parse(req.params);
    const b = reactBody.parse(req.body ?? {});
    try { return await reactToMessage(id, mid, { who: "staff", staffUserId: a.userId }, b.emoji); } catch (e) { actionError(e); }
  });

  /* Staff "delete for everyone": messages sent by the team only (never
     the customer's or the AI's), within 2 days. */
  app.delete("/admin/inbox/:id/messages/:mid", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id, mid } = z.object({ id: z.coerce.number().int(), mid: z.coerce.number().int() }).parse(req.params);
    try { return await deleteMessage(id, mid, { who: "staff", staffUserId: a.userId }); } catch (e) { actionError(e); }
  });

  /* QA Round 3 follow-up (P1-15, 13 Nov 2026): staff send media from
     the admin inbox. POST /admin/inbox/:id/media — same Bearer auth +
     inbox.reply permission as the reply route above. Multipart `file`,
     image/* only, max 16 MB. Stores a tx_media row bound to the
     conversation and returns 201 { url, type, bytes } — exactly the
     contract the admin panel's attach button already expects (it
     uploads first, then sends the message itself via /messages with
     mediaUrl/mediaType, so this endpoint posts NO message). Same
     storage + serving as the customer /media route: the file lands in
     UPLOAD_DIR under a random 24-hex name and is served by
     GET /media/:name. */
  /* WhatsApp-style staff messages (18 Nov 2026): staff can now send
     everything a customer can — photos, recorded voice notes, MP4
     videos and PDFs — using the same MEDIA table as POST /media.
     Browsers label a recorded voice note "audio/webm;codecs=opus"
     (Chrome) or "audio/mp4" (Safari); the codec part is dropped
     before the lookup and the plain type is what gets stored, so
     GET /media/:name serves a Content-Type every player accepts. */
  app.post("/admin/inbox/:id/media", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    if (!(await getConversation(id))) throw notFound("Chat not found");
    let file: { mimetype: string; buf: Buffer; truncated: boolean } | null = null;
    for await (const part of req.parts({ limits: { fileSize: 16 * 1024 * 1024 } })) {
      if (part.type === "file") {
        const buf = await part.toBuffer();
        if (!file) file = { mimetype: resolveUploadMimeFromContent(staffMime(part.mimetype), part.filename, buf), buf, truncated: part.file.truncated };
      }
    }
    if (!file) throw badRequest("No file");
    const mime = staffMime(file.mimetype);
    const type = MEDIA[mime];
    if (!type) throw badRequest("Only photos, voice notes, MP4 videos, PDF, Word and Excel files");
    if (file.truncated) throw badRequest("File is larger than 16 MB");
    if (!contentMatchesType(mime, file.buf)) throw badRequest("This file does not look like the type it says it is. Please send a real photo, voice note, MP4 video, PDF, Word or Excel file.");
    const fid = crypto.randomBytes(12).toString("hex");
    const name = `${fid}.${type.ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), file.buf);
    /* conversation_id comes from migration 010; pre-migration DBs do
       not have the column yet, so fall back to the old insert instead
       of failing the upload (same fallback as POST /media). */
    try {
      await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)`, [fid, C(), type.kind, mime, file.buf.length, name, id]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, ?, ?, ?, ?)`, [fid, C(), type.kind, mime, file.buf.length, name]);
    }
    reply.status(201);
    return { url: `/media/${name}`, type: type.kind, bytes: file.buf.length };
  });

  /* Client 22 Nov 2026: "Bill lazmi, invoice bane aur PDF chat mein share
     ho". Staff press "Send invoice PDF" in the inbox: the API builds the
     PDF from the CRM invoice (the given invoiceId, or this customer's
     latest invoice matched by phone), stores it like any chat document
     and posts it into the thread as a staff message. Never invents an
     invoice: no bill yet → a clear 404 asking staff to bill in POS. */
  /* 7 Dec 2026 (Faheem): the shop opens (or finds) the customer's own app
     chat on their number — e.g. to send a POS bill to a customer who never
     chatted. When they sign in on the app / website with that number the
     chat is theirs (see GET /chat/conversations). */
  app.post("/admin/inbox/start", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    await requirePerm(req, "inbox.reply");
    const b = z.object({ phone: z.string().max(30), name: z.string().trim().max(120).optional() }).parse(req.body ?? {});
    const phone = normalizePhone(b.phone);
    const p10 = digits10(phone);
    if (!phone || p10.length !== 10) throw badRequest("Please enter a valid mobile number");
    const [found] = await q<any[]>(
      `SELECT id FROM tx_conversations WHERE company_id = ? AND channel IN ('app', 'website') AND status <> 'closed' AND ${P10("phone")} = ?
        ORDER BY (channel = 'app') DESC, last_message_at DESC LIMIT 1`,
      [C(), p10]);
    if (found) return { conversationId: Number(found.id), created: false };
    const out = await createConversation({ channel: "app", visitorId: null, name: b.name ?? null, phone, dept: "support", forceNew: true });
    reply.status(201);
    return { conversationId: out.id, created: true };
  });

  app.post("/admin/inbox/:id/send-invoice", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ invoiceId: z.coerce.number().int().positive().optional() }).parse(req.body ?? {});
    const conv = await getConversation(id);
    if (!conv) throw notFound("Chat not found");
    const digits = String(conv.phone ?? "").replace(/\D/g, "").slice(-10);
    let inv: any;
    if (b.invoiceId) {
      [inv] = await q<any[]>(`SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, so.order_number FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN sales_orders so ON so.id = i.sales_order_id WHERE i.id = ? AND i.company_id = ?`, [b.invoiceId, C()]);
    } else {
      /* 24 Nov 2026: an order chat sends THAT order's bill first */
      try {
        [inv] = await q<any[]>(
          `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, so.order_number FROM tx_online_orders o
             JOIN crm_order_handovers h ON h.id = o.handover_id JOIN invoices i ON i.id = h.invoice_id
             LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN sales_orders so ON so.id = i.sales_order_id
            WHERE o.conversation_id = ? AND o.company_id = ? AND COALESCE(i.status, '') <> 'cancelled' ORDER BY o.id DESC LIMIT 1`, [id, C()]);
      } catch { /* pre-037 */ }
    }
    if (!inv && !b.invoiceId) {
      if (digits.length < 10) throw badRequest("This chat has no phone number to find the customer's bill. Pick the invoice in the CRM instead.");
      [inv] = await q<any[]>(
        `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, so.order_number FROM invoices i
           JOIN customers c ON c.id = i.customer_id LEFT JOIN sales_orders so ON so.id = i.sales_order_id
          WHERE i.company_id = ? AND RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(c.phone, '-', ''), ' ', ''), '+', ''), '(', ''), 10) = ?
            AND COALESCE(i.status, '') <> 'cancelled'
          ORDER BY i.id DESC LIMIT 1`, [C(), digits]);
    }
    if (!inv) throw notFound("No bill found for this customer yet. Make the bill in POS first, then send the invoice.");
    const { url } = await storeInvoicePdf(inv, { name: conv.customer_name ?? null, phone: conv.phone ?? null }, id);
    const name = url.slice("/media/".length);
    const out = await addMessage(id, "staff", { body: `Invoice ${inv.invoice_number}`, mediaType: "file", mediaUrl: `/media/${name}`, label: "invoice" }, a.userId, { runAgent: false });
    reply.status(201);
    return { ok: true, invoiceNumber: inv.invoice_number, url: `/media/${name}`, message: out.message };
  });

  /* 24 Nov 2026 (owner): the final receipt of a website / app order.
     The bill comes from POS (handover.invoice_id); the PDF goes into the
     ORDER's own chat (tx_online_orders.conversation_id, migration 037)
     so it can only reach the person who placed the order. Older orders
     without the link use that visitor's own order chat, never a phone
     guess. send=false only builds the PDF (download / WhatsApp / email
     from the CRM). */
  app.post("/admin/orders/:code/receipt", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const a = await requirePerm(req, "orders.online", "dispatch.manage", "orders.bill", "sales.payments", "inbox.reply");
    const { code } = z.object({ code: z.string().max(12) }).parse(req.params);
    const b = z.object({ send: z.boolean().default(true) }).parse(req.body ?? {});
    const [o] = await q<any[]>(
      `SELECT o.*, so.order_number, h.invoice_id, c.name AS customer_name FROM tx_online_orders o
         JOIN sales_orders so ON so.id = o.sales_order_id JOIN crm_order_handovers h ON h.id = o.handover_id
         LEFT JOIN customers c ON c.id = o.customer_id
        WHERE o.tracking_code = ? AND o.company_id = ?`, [code.toUpperCase(), C()]);
    if (!o) throw notFound("Order not found");
    if (!o.invoice_id) throw notFound("No bill yet. Make the bill in POS first, then send the receipt.");
    const [inv] = await q<any[]>(`SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, so.order_number FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN sales_orders so ON so.id = i.sales_order_id WHERE i.id = ? AND i.company_id = ?`, [o.invoice_id, C()]);
    if (!inv || String(inv.status ?? "") === "cancelled") throw notFound("The bill for this order is cancelled. Make a new bill in POS first.");
    let convId: number | null = o.conversation_id != null ? Number(o.conversation_id) : null;
    if (!convId && o.visitor_id) {
      const [c] = await q<any[]>(
        `SELECT id FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ? AND (context_title = ? OR context_title = ?) ORDER BY id DESC LIMIT 1`,
        [C(), o.channel === "reseller" ? "website" : o.channel, o.visitor_id, o.order_number, `Order ${o.order_number}`]);
      if (c) convId = Number(c.id);
    }
    if (b.send && !convId) throw notFound("This order has no chat on the website or app. Send the receipt by WhatsApp or email instead.");
    const { url } = await storeInvoicePdf(inv, { name: o.customer_name ?? null, phone: o.phone ?? null }, convId);
    let message = null;
    if (b.send && convId) {
      const body = `Receipt ${inv.invoice_number} for order ${o.order_number}. Thank you for shopping with Techno X. Your warranty starts today, keep this receipt.`;
      const out = await addMessage(convId, "staff", { body, mediaType: "file", mediaUrl: url, label: "invoice" }, a.userId, { runAgent: false });
      message = out.message;
      try { await q(`UPDATE tx_online_orders SET receipt_sent_at = NOW() WHERE id = ?`, [o.id]); } catch { /* pre-037 */ }
    }
    reply.status(201);
    return { ok: true, invoiceNumber: inv.invoice_number, orderNumber: o.order_number, url, conversationId: convId, sent: !!message, message };
  });

  /* Design v3.0 (§9): staff set the CRM labels on a thread.
     Type Buy/Sell/Trade-in/Order/Support, stage New / AI-qualified /
     Mature / Hot / Follow-up / Won / Lost. Won/Lost are staff-only
     (the auto rules never set them). At least one of type/stage is
     required; either may be cleared with null. Pre-015 DBs have no
     lead_type/lead_stage columns — the update fails soft (the
     labels keep working auto-derived) instead of 500ing. */
  app.post("/admin/inbox/:id/labels", async (req) => {
    await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ type: z.enum(LEAD_TYPES).nullable().optional(), stage: z.enum(LEAD_STAGES).nullable().optional() }).parse(req.body);
    if (b.type === undefined && b.stage === undefined) throw badRequest("Nothing to change");
    if (!(await getConversation(id))) throw notFound("Chat not found");
    const sets: string[] = []; const args: unknown[] = [];
    if (b.type !== undefined) { sets.push("lead_type = ?"); args.push(b.type); }
    if (b.stage !== undefined) { sets.push("lead_stage = ?"); args.push(b.stage); }
    try {
      await q(`UPDATE tx_conversations SET ${sets.join(", ")} WHERE id = ?`, [...args, id]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      console.warn("[chat] labels: 015 columns missing, labels not stored");
      return { ok: false, stored: false, reason: "labels columns not on this database yet — run migration 015" };
    }
    const conv = await getConversation(id);
    /* Merge the just-saved values into the row before labelling, so
       the response reflects the new labels even if the re-read lags. */
    const merged = { ...(conv ?? {}),
      ...(b.type !== undefined ? { lead_type: b.type } : {}),
      ...(b.stage !== undefined ? { lead_stage: b.stage } : {}) };
    return { ok: true, stored: true, labels: labelsOf(merged) };
  });

  app.post("/admin/inbox/:id/action", async (req) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ action: z.enum(["take", "handback", "close", "reopen", "assign", "escalate"]), userId: z.number().int().optional() }).parse(req.body);
    if (!(await getConversation(id))) throw notFound("Chat not found");
    if (b.action === "take") await staffTakeOver(id, a.userId);
    if (b.action === "handback") { await q(`UPDATE tx_conversations SET handled_by = 'ai', status = 'open' WHERE id = ?`, [id]); await addMessage(id, "system", { body: "Handed back to the AI assistant" }, a.userId); }
    if (b.action === "close") await q(`UPDATE tx_conversations SET status = 'closed' WHERE id = ?`, [id]);
    if (b.action === "reopen") await q(`UPDATE tx_conversations SET status = 'open' WHERE id = ?`, [id]);
    if (b.action === "assign") await q(`UPDATE tx_conversations SET assigned_to = ? WHERE id = ?`, [b.userId ?? a.userId, id]);
    if (b.action === "escalate") await handToStaff(id, "human");
    return { ok: true };
  });

  /* PDF §9 / G10-4 (fix round 14): 24-hour no-reply follow-up sweep.
     Flags open conversations whose customer has not replied for 24
     hours (somebody from the shop has spoken since), sets their
     stored stage to 'follow-up' and creates one agent reminder each
     (tx_followup_reminders, migration 029). ?dry=1 previews the
     candidates without writing anything. Idempotent — a second run
     flags nothing new — so it can run on a schedule; the scheduling
     itself is a deployment question (see scripts/sweep-followup.ts,
     `npm run sweep:followup`). */
  app.post("/admin/sweeps/followup", async (req) => {
    await requirePerm(req, "inbox.reply");
    const f = z.object({ dry: z.coerce.number().int().optional() }).parse(req.query);
    const out = await sweepFollowups(Date.now(), { dry: f.dry === 1 });
    return { ok: true, ...out };
  });

  /* PDF re-audit (§9): "Reserve unit" — the inbox button was disabled
     because no endpoint existed. Staff reserve ONE unit of a product
     for this thread's lead: the row records the reservation on the
     lead (crm_leads id, when the conversation has one) as well as
     the conversation, and the hold is real — RESERVED_SQL counts
     ACTIVE, unexpired rows, so the website cannot sell the reserved
     unit while the hold stands. 24h expiry, matching the
     order-reservation rule; the sweep (lib/reservations.ts) expires
     lapsed rows. One active reservation per conversation + product.
     Pre-023 DBs get a clear 400 instead of a 500. */
  app.post("/admin/inbox/:id/reserve", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const a = await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ productId: z.number().int().positive() }).parse(req.body);
    const conv = await getConversation(id);
    if (!conv) throw notFound("Chat not found");
    const [p] = await q<any[]>(
      `SELECT p.id, p.name, ${AVAILABLE_SQL("p")} AS available FROM products p WHERE p.id = ? AND p.company_id = ? AND p.status = 'active'`,
      [b.productId, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    if (Number(p.available) <= 0) throw new HttpError(409, `Sorry, ${p.name} is out of stock right now — there is nothing left to reserve.`, "sold_out");
    const [existing] = await q<any[]>(
      `SELECT id FROM tx_lead_reservations WHERE company_id = ? AND conversation_id = ? AND product_id = ? AND status = 'active' AND expires_at > NOW()`,
      [C(), id, b.productId]);
    if (existing) throw badRequest("This laptop is already reserved for this chat");
    const expiresAt = leadReservationExpiresAt();
    let res: any;
    try {
      res = await q<any>(
        `INSERT INTO tx_lead_reservations (company_id, conversation_id, lead_id, product_id, reserved_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [C(), id, conv.lead_id ?? null, b.productId, a.userId, expiresAt]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_NO_SUCH_TABLE") throw e;
      throw badRequest("Reservations are not set up on this database yet — run migration 023");
    }
    const [row] = await q<any[]>(`SELECT * FROM tx_lead_reservations WHERE id = ?`, [res.insertId]);
    reply.status(201);
    return { reservation: reservationShape(row) };
  });

  /* Release a hold: one reservation by id, or every active hold on
     this thread when no id is given. The unit is sellable again the
     moment the status flips (RESERVED_SQL only counts 'active'). */
  app.post("/admin/inbox/:id/release", async (req) => {
    await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ reservationId: z.number().int().positive().optional() }).parse(req.body ?? {});
    if (!(await getConversation(id))) throw notFound("Chat not found");
    const res = await q<any>(
      b.reservationId
        ? `UPDATE tx_lead_reservations SET status = 'released', released_at = NOW() WHERE id = ? AND conversation_id = ? AND company_id = ? AND status = 'active'`
        : `UPDATE tx_lead_reservations SET status = 'released', released_at = NOW() WHERE conversation_id = ? AND company_id = ? AND status = 'active'`,
      b.reservationId ? [b.reservationId, id, C()] : [id, C()]);
    return { ok: true, released: Number(res.affectedRows ?? 0) };
  });

  /* Holds on this thread, latest first — the CRM inbox reads this to
     show the reservation and its expiry next to the Reserve button. */
  app.get("/admin/inbox/:id/reservations", async (req) => {
    await requirePerm(req, "inbox.reply");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    if (!(await getConversation(id))) throw notFound("Chat not found");
    const rows = await q<any[]>(`SELECT * FROM tx_lead_reservations WHERE company_id = ? AND conversation_id = ? ORDER BY id DESC LIMIT 50`, [C(), id]);
    return rows.map(reservationShape);
  });
}
