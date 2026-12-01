import crypto from "node:crypto";
import type { Server as IOServer } from "socket.io";
import { config } from "../config.js";
import { q, tx } from "../db.js";
import { advisorReply, agentReply, AGENT_DEFERRAL, takebackReply, isNonAnswerReply, parseBudget, parseWorkload, type AgentReply } from "./agent.js";
import { getSetting } from "./settings.js";
import { FOLLOW_UP_AFTER_MS, deriveType } from "./labels.js";
import { phoneKey } from "./text.js";
import { type Dept, deptOfType } from "./teams.js";

/* ============================================================
   Chat core used by every channel (website, app, WhatsApp,
   Instagram, Messenger). Stores messages, runs the AI agent,
   hands over to staff, creates CRM leads and pushes live
   updates to the customer and the staff inbox.
============================================================ */
const C = () => config.COMPANY_ID;
let io: IOServer | null = null;
export function setIO(s: IOServer | null) { io = s; }

/* Outbound hook for Meta channels: set by the WhatsApp/Instagram module */
type Outbound = (conv: any, msg: { body: string | null; media_type: string | null; media_url: string | null }) => Promise<string | null>;
const outbound: Record<string, Outbound> = {};
export function registerOutbound(channel: string, fn: Outbound) { outbound[channel] = fn; }

export interface MessageIn { body?: string | null; mediaType?: "image" | "voice" | "video" | "file" | null; mediaUrl?: string | null; externalId?: string | null; label?: string | null; replyToId?: number | null }

/* Team-only notes (24 Nov 2026): system lines written FOR THE TEAM —
   "Passed to staff: AI was not sure", "Customer is asking about: …",
   "Handed back to the AI assistant", "Marked lost — …" — stay in the
   CRM and never reach the customer's website / app chat. Customer-facing
   system lines (order placed, payment received, the AI taking the chat
   back) still show. Matched by kind (handoff:*, internal) or by the
   fixed wording of older rows, so past notes are hidden too. */
const INTERNAL_NOTE = /^(Passed to staff:|Customer is asking about:|Handed back to the AI assistant|Marked lost|Moved to the .+ team by )/;
export function isInternalNote(m: { sender?: string; kind?: string | null; body?: string | null }): boolean {
  if (m.sender !== "system") return false;
  const kind = String(m.kind ?? "");
  return kind.startsWith("handoff:") || kind === "internal" || INTERNAL_NOTE.test(String(m.body ?? ""));
}
/* what a customer-facing response may carry */
export function forCustomer<T extends { internal?: boolean } | null>(list: T[]): T[] {
  return list.filter((m) => m && !m.internal);
}

export function publicMessage(m: any) {
  /* Timezone (v7, 12 Nov 2026): `at` used to be returned raw, so it kept
     whatever the driver gave back, while deliveredAt/readAt were already
     normalised to UTC ISO here. Live QA showed Sent 13:57 vs Delivered
     18:57 for the SAME message — the raw value was 5h behind true UTC
     (see db.ts: the driver parsed the server's UTC wall-clock strings as
     PKT). Normalise `at` the same way, so Sent/Delivered/Read in Message
     info always agree and the widget's PKT formatting is correct. */
  return {
    id: Number(m.id), sender: m.sender, staffName: m.staff_name ?? null, body: m.body, mediaType: m.media_type, mediaUrl: m.media_url, label: m.label ?? null,
    at: m.created_at ? new Date(m.created_at).toISOString() : null, delivery: m.delivery ?? null,
    /* Delivery state (WhatsApp parity, B2; needs migration 009 for the
       *_at/starred columns — all degrade to null/0 until it is applied). */
    deliveredAt: m.delivered_at ? new Date(m.delivered_at).toISOString() : null,
    readAt: m.read_at ? new Date(m.read_at).toISOString() : null,
    starred: Number(m.starred ?? 0),
    /* WhatsApp-style actions (migration 036). A deleted message keeps
       its row for the business record, but its content never leaves the
       API again: every client shows "This message was deleted". replyTo
       and reactions are attached by decorateMessages() below; on a row
       that was not decorated (or a pre-036 DB) they are null / []. */
    ...(m.deleted_at ? { body: null, mediaType: null, mediaUrl: null, label: null } : {}),
    deleted: !!m.deleted_at,
    internal: isInternalNote(m),
    replyTo: (m._replyTo ?? null) as ReplyQuote | null,
    reactions: (m._reactions ?? []) as { who: string; emoji: string }[],
  };
}

/* Long dashes (— –) and spaced slashes (" / ") read as machine-written.
   Between two words or numbers with no spaces ("Mon–Sat", "2–3") the
   dash becomes a plain hyphen; anywhere else it becomes a comma.
   URLs and dates ("1/2", "https://…") have no spaces, so they are kept. */
export function plainPunctuation(s: string): string {
  return s
    /* a range of numbers or times reads "to": "11:00 AM – 11:00 PM" */
    .replace(/(\d(?:\s?(?:AM|PM|am|pm))?)[ \t]+[\u2014\u2013][ \t]+(\d)/g, "$1 to $2")
    .replace(/(\S)[\u2014\u2013](\S)/g, "$1-$2")
    .replace(/[ \t]*[\u2014\u2013][ \t]*/g, ", ")
    .replace(/[ \t]+\/[ \t]+/g, ", ")
    .replace(/,\s*,/g, ",")
    .replace(/\s+,/g, ",")
    .replace(/^,\s*/gm, "");
}

/* Chat-list preview for a message, WhatsApp-style: the text, or what
   kind of attachment it is ("🎤 Voice message", "📷 Photo", …). A
   document shows its name (its body), a captioned photo its caption. */
export function mediaPreview(mediaType: string | null, body: string | null): string {
  const text = (body ?? "").trim();
  if (mediaType === "voice" || mediaType === "audio") return "🎤 Voice message";
  if (mediaType === "image") return text ? `📷 ${text}` : "📷 Photo";
  if (mediaType === "video") return text ? `🎥 ${text}` : "🎥 Video";
  if (mediaType === "file") return `📄 ${text || "Document"}`;
  return text;
}

export interface ReplyQuote { id: number; sender: string; staffName: string | null; body: string; deleted: boolean }

/* The short text shown in a reply quote: the message text, or what
   kind of attachment it was. */
function quoteText(m: any): string {
  if (m.deleted_at) return "This message was deleted";
  if (m.body) return String(m.body).slice(0, 200);
  const kind = m.media_type as string | null;
  return kind === "image" ? "Photo" : kind === "voice" ? "Voice message" : kind === "video" ? "Video" : kind === "file" ? "Document" : "Message";
}

/* Attach reply quotes and reactions to message rows (migration 036).
   Two small batched queries for the whole list. Best-effort: on a
   pre-036 database (no reply_to_id column / no reactions table) the
   rows go out exactly as before. Mutates and returns the same rows. */
export async function decorateMessages<T extends Record<string, any>>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const replyIds = [...new Set(rows.map((r) => Number(r.reply_to_id ?? 0)).filter((n) => n > 0))];
  if (replyIds.length) {
    try {
      const ph = replyIds.map(() => "?").join(",");
      const targets = await q<any[]>(`SELECT m.id, m.sender, m.body, m.media_type, m.deleted_at, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.id IN (${ph})`, replyIds);
      const byId = new Map(targets.map((t) => [Number(t.id), t]));
      for (const r of rows) {
        const t = byId.get(Number(r.reply_to_id ?? 0));
        if (t) (r as any)._replyTo = { id: Number(t.id), sender: t.sender, staffName: t.staff_name ?? null, body: quoteText(t), deleted: !!t.deleted_at } satisfies ReplyQuote;
      }
    } catch { /* quotes are an extra — never break the thread */ }
  }
  try {
    const ids = rows.map((r) => Number(r.id));
    const ph = ids.map(() => "?").join(",");
    const reacts = await q<any[]>(`SELECT message_id, who, emoji FROM tx_message_reactions WHERE message_id IN (${ph}) ORDER BY created_at`, ids);
    const byMsg = new Map<number, { who: string; emoji: string }[]>();
    for (const x of reacts) {
      const k = Number(x.message_id);
      if (!byMsg.has(k)) byMsg.set(k, []);
      byMsg.get(k)!.push({ who: x.who, emoji: x.emoji });
    }
    for (const r of rows) (r as any)._reactions = byMsg.get(Number(r.id)) ?? [];
  } catch { /* pre-036: no reactions table yet */ }
  return rows;
}

/* "Delete for everyone" window, as in WhatsApp: about two days. */
export const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;
/* Reactions / delete work on website and app chats. WhatsApp,
   Instagram and Messenger threads go through Meta, which this
   build does not send reactions or deletions to — so they are
   refused there instead of changing only our copy. */
const ACTION_CHANNELS = new Set(["website", "app"]);

async function reactionsOf(messageId: number): Promise<{ who: string; emoji: string }[]> {
  const rows = await q<any[]>(`SELECT who, emoji FROM tx_message_reactions WHERE message_id = ? ORDER BY created_at`, [messageId]);
  return rows.map((r) => ({ who: r.who, emoji: r.emoji }));
}

function notSetUp(e: unknown): boolean {
  const code = (e as { code?: string }).code;
  return code === "ER_NO_SUCH_TABLE" || code === "ER_BAD_FIELD_ERROR";
}

/* Plain fields, not constructor parameter properties: the live server runs
   TypeScript through Node's type stripping, which rejects
   `constructor(public x)` (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). */
export class ChatActionError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/* Add, change (same person reacts again) or remove (emoji = null) a
   reaction. One emoji per person per message. Emits "reaction" with the
   message's full reaction list to the customer's chat and the staff room. */
export async function reactToMessage(convId: number, messageId: number, actor: { who: "customer" | "staff"; staffUserId?: number | null }, emoji: string | null) {
  const conv = await getConversation(convId);
  if (!conv) throw new ChatActionError(404, "Chat not found", "not_found");
  if (!ACTION_CHANNELS.has(conv.channel)) throw new ChatActionError(400, "Reactions work on website and app chats only", "channel_unsupported");
  const [m] = await q<any[]>(`SELECT * FROM tx_messages WHERE id = ? AND conversation_id = ?`, [messageId, convId]);
  if (!m) throw new ChatActionError(404, "Message not found", "not_found");
  if (m.sender === "system") throw new ChatActionError(400, "You can't react to this message", "system_message");
  if (m.deleted_at) throw new ChatActionError(400, "This message was deleted", "deleted");
  const key = actor.who === "customer" ? "customer" : `staff:${actor.staffUserId ?? 0}`;
  try {
    if (emoji) {
      await q(`INSERT INTO tx_message_reactions (message_id, actor, who, emoji) VALUES (?, ?, ?, ?)
               ON DUPLICATE KEY UPDATE emoji = VALUES(emoji), created_at = CURRENT_TIMESTAMP(3)`, [messageId, key, actor.who, emoji]);
    } else {
      await q(`DELETE FROM tx_message_reactions WHERE message_id = ? AND actor = ?`, [messageId, key]);
    }
    const reactions = await reactionsOf(messageId);
    emit(convId, "reaction", { messageId, reactions });
    return { ok: true, messageId, reactions };
  } catch (e) {
    if (notSetUp(e)) throw new ChatActionError(503, "Reactions are not set up on this server yet (migration 036)", "not_migrated");
    throw e;
  }
}

/* "Delete for everyone": customers delete their own messages, staff
   delete messages sent by the team (staff). Within DELETE_WINDOW_MS of
   sending. The content is hidden from every client but kept in the
   database. Emits "deleted" to the customer's chat and the staff room. */
export async function deleteMessage(convId: number, messageId: number, actor: { who: "customer" | "staff"; staffUserId?: number | null }) {
  const conv = await getConversation(convId);
  if (!conv) throw new ChatActionError(404, "Chat not found", "not_found");
  if (!ACTION_CHANNELS.has(conv.channel)) throw new ChatActionError(400, "Deleting works on website and app chats only", "channel_unsupported");
  const [m] = await q<any[]>(`SELECT * FROM tx_messages WHERE id = ? AND conversation_id = ?`, [messageId, convId]);
  if (!m) throw new ChatActionError(404, "Message not found", "not_found");
  if (m.deleted_at) return { ok: true, messageId };
  const allowed = actor.who === "customer" ? m.sender === "customer" : m.sender === "staff";
  if (!allowed) throw new ChatActionError(403, actor.who === "customer" ? "You can only delete your own messages" : "Only messages sent by the team can be deleted", "not_yours");
  const sentAt = m.created_at ? new Date(m.created_at).getTime() : 0;
  if (!sentAt || Date.now() - sentAt > DELETE_WINDOW_MS) throw new ChatActionError(400, "Messages can be deleted for everyone within 2 days of sending", "too_old");
  const by = actor.who === "customer" ? "customer" : `staff:${actor.staffUserId ?? 0}`;
  try {
    await q(`UPDATE tx_messages SET deleted_at = NOW(3), deleted_by = ? WHERE id = ? AND deleted_at IS NULL`, [by, messageId]);
  } catch (e) {
    if (notSetUp(e)) throw new ChatActionError(503, "Deleting messages is not set up on this server yet (migration 036)", "not_migrated");
    throw e;
  }
  /* the chat list preview must not keep showing what was deleted */
  try {
    const [last] = await q<any[]>(`SELECT id FROM tx_messages WHERE conversation_id = ? AND sender <> 'system' ORDER BY id DESC LIMIT 1`, [convId]);
    if (last && Number(last.id) === messageId) await q(`UPDATE tx_conversations SET last_message = ? WHERE id = ?`, ["This message was deleted", convId]);
  } catch { /* best-effort */ }
  emit(convId, "deleted", { messageId });
  return { ok: true, messageId };
}

export async function getConversation(id: number) {
  return (await q<any[]>(`SELECT * FROM tx_conversations WHERE id = ? AND company_id = ?`, [id, C()]))[0] ?? null;
}

export async function createConversation(input: {
  channel: string; externalId?: string | null; visitorId?: string | null; name?: string | null; phone?: string | null;
  topic?: string | null;
  context?: { kind: string; id: number; title: string; price?: number | null } | null;
  /* 24 Nov 2026: the department this chat is for (Buy / Sell /
     Trade-in / Support). One open chat per visitor PER DEPARTMENT. */
  dept?: Dept | null;
  /* 1 Dec 2026: always open a new thread (a sell / trade-in request
     gets its own chat, never the visitor's order or buy chat) */
  forceNew?: boolean;
}) {
  const dept: Dept = input.dept ?? (input.topic === "support" ? "support" : "buy");
  /* Conversation identity (v7, 12 Nov 2026): one open conversation per
     visitor per channel. Before this, every product "Message us" click
     created a SECOND chat entry for the same visitor — the list filled
     with duplicates, the hero preview pointed at the wrong thread, and
     the widget (which kept one token) opened the wrong history. WhatsApp
     has one thread per business; the laptop being asked about is context
     inside that thread, not a new thread. Reuse the visitor's most recent
     open conversation, retarget its context when a different laptop is
     tapped (with a system note so staff see the trail), and only create
     when there is no open one. Closed conversations are never reused. */
  if (!input.forceNew && (input.channel === "website" || input.channel === "app") && input.visitorId) {
    /* the visitor's newest open chat OF THIS DEPARTMENT (see lib/teams.ts) */
    const open = await q<any[]>(
      `SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ? AND status <> 'closed' ORDER BY id DESC LIMIT 20`,
      [C(), input.channel, input.visitorId]);
    const existing = open.find((c) => deptOfType(c.lead_type) === dept);
    if (existing) {
      let token = existing.customer_token as string | null;
      if (!token || token.length !== 32) {
        token = crypto.randomBytes(16).toString("hex");
        await q(`UPDATE tx_conversations SET customer_token = ? WHERE id = ?`, [token, existing.id]);
      }
      if (input.context && dept === "buy") {
        const sameContext = existing.context_kind === input.context.kind && Number(existing.context_id) === input.context.id;
        if (!sameContext) {
          /* C-3: an order thread (topic/context_kind 'order', set by
             linkOrderToChat) must stay an order thread — retargeting
             it to the tapped laptop would silently un-link the order
             (the payment screenshot for it still lands here) and the
             thread would stop typing as Order. The new interest is
             still recorded below as a system note for staff. */
          const isOrderThread = existing.topic === "order" || existing.context_kind === "order";
          if (!isOrderThread) {
            await q(
              `UPDATE tx_conversations SET context_kind = ?, context_id = ?, context_title = ?, context_price = ?, topic = 'buying' WHERE id = ?`,
              [input.context.kind, input.context.id, input.context.title, input.context.price ?? null, existing.id]);
          }
          await addMessage(existing.id, "system", { body: `Customer is asking about: ${input.context.title}${input.context.price ? ` (Rs ${Number(input.context.price).toLocaleString("en-PK")})` : ""}` }, null, { runAgent: false });
        }
      }
      return { id: Number(existing.id), token };
    }
  }
  const token = ["website", "app"].includes(input.channel) ? crypto.randomBytes(16).toString("hex") : null;
  const res = await q<any>(
    `INSERT INTO tx_conversations (company_id, channel, external_id, customer_token, visitor_id, customer_name, phone, context_kind, context_id, context_title, context_price, topic)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [C(), input.channel, input.externalId ?? null, token, input.visitorId ?? null, input.name ?? null, input.phone ?? null,
     input.context?.kind ?? null, input.context?.id ?? null, input.context?.title ?? null, input.context?.price ?? null,
     input.topic ?? (input.context ? "buying" : null)]);
  const id = res.insertId as number;
  /* client 22 Nov: a chat opened from Support is a Support chat in every tab.
     24 Nov: every department chat is typed at birth (Buy only when the
     department was asked for explicitly, so an untyped legacy start keeps
     the old auto-typing from its first message). */
  if (dept !== "buy" || input.dept === "buy") {
    try { await q(`UPDATE tx_conversations SET lead_type = ? WHERE id = ?`, [dept, id]); } catch { /* pre-015 DB */ }
  }
  if (input.context && input.context.kind !== "tradein") {
    await addMessage(id, "system", { body: `Customer is asking about: ${input.context.title}${input.context.price ? ` (Rs ${Number(input.context.price).toLocaleString("en-PK")})` : ""}` }, null, { runAgent: false });
  }
  return { id, token };
}

/* Find or open the conversation for an outside channel user (WhatsApp number etc.) */
export async function conversationForExternal(channel: string, externalId: string, name?: string | null, phone?: string | null) {
  const [c] = await q<any[]>(`SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND external_id = ?`, [C(), channel, externalId]);
  if (c) {
    if (c.status === "closed") await q(`UPDATE tx_conversations SET status = 'open', handled_by = 'ai' WHERE id = ?`, [c.id]);
    return c.id as number;
  }
  return (await createConversation({ channel, externalId, name, phone })).id;
}

/* Design v3.0 (§7) / checkout mockup: "automatic order linked chat
   message" on Place Order. There was NO order-placed message before
   this — the B12 auto-post only fires when the customer sends the
   payment screenshot. This links the order to the visitor's chat:
   reuses their open website/app conversation (or opens one, with
   the order as its context), retargets it to the order (topic
   'order', so the thread auto-labels as Order), and posts the
   confirmation note. A system message does NOT refresh the thread's
   last_message by itself (addMessage skips it), so the helper sets
   the preview explicitly — otherwise the order note would sit
   invisible in the inbox list. Returns the conversation id, or
   null when there is no visitor to link to. The caller (POST
   /orders) runs this best-effort AFTER the order commits — it must
   never fail a placed order. */
export async function linkOrderToChat(input: {
  channel: string; visitorId: string | null; name?: string | null; phone?: string | null;
  orderNumber: string; trackingCode: string; payable: number; items?: string | null;
  /* Pay-first (round 16): the proof captured at checkout, if any. */
  paymentProof?: { mediaUrl: string; mediaType?: "image" | "video" | "file"; fileName?: string } | null;
  paymentReference?: string | null;
  transactionId?: string | null;
}): Promise<number | null> {
  if (!input.visitorId || !["website", "app"].includes(input.channel)) return null;
  /* 24 Nov 2026 (owner): every order opens its OWN new chat for the
     customer who placed it ("Order SO-…"), whether or not they chatted
     before; only a chat already opened for this same order is reused
     (a retried request). Support / sell / other chats are never used.
     The order row remembers its chat (migration 037), so the
     screenshot, the team's confirmation and the final receipt always
     reach the same person, never another thread. */
  const open = await q<any[]>(
    `SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ? AND status <> 'closed'
        AND (context_title = ? OR context_title = ?) ORDER BY id DESC LIMIT 1`,
    [C(), input.channel, input.visitorId, input.orderNumber, `Order ${input.orderNumber}`]);
  const target: any = open[0] ?? null;
  let convId: number;
  if (target) {
    convId = Number(target.id);
  } else {
    const token = crypto.randomBytes(16).toString("hex");
    const res = await q<any>(
      `INSERT INTO tx_conversations (company_id, channel, external_id, customer_token, visitor_id, customer_name, phone, context_kind, context_id, context_title, context_price, topic)
       VALUES (?, ?, NULL, ?, ?, ?, ?, 'order', NULL, ?, ?, 'order')`,
      [C(), input.channel, token, input.visitorId, input.name ?? null, input.phone ?? null, `Order ${input.orderNumber}`, input.payable]);
    convId = res.insertId as number;
  }
  await q(`UPDATE tx_conversations SET context_kind = 'order', context_id = NULL, context_title = ?, context_price = ?, topic = 'order',
             customer_name = COALESCE(NULLIF(customer_name, ''), ?), phone = COALESCE(NULLIF(phone, ''), ?) WHERE id = ?`,
    [`Order ${input.orderNumber}`, input.payable, input.name ?? null, input.phone ?? null, convId]);
  /* the Buy team owns order chats (Order is in the Buy department) */
  try { await q(`UPDATE tx_conversations SET lead_type = 'order' WHERE id = ?`, [convId]); } catch { /* pre-015 DB */ }
  let orderId: number | null = null;
  try {
    const [o] = await q<any[]>(`SELECT id, lead_id FROM tx_online_orders WHERE tracking_code = ? AND company_id = ?`, [input.trackingCode, C()]);
    if (o) {
      orderId = Number(o.id);
      try { await q(`UPDATE tx_online_orders SET conversation_id = ? WHERE id = ?`, [convId, orderId]); } catch { /* pre-037 */ }
      if (o.lead_id) await q(`UPDATE tx_conversations SET lead_id = COALESCE(lead_id, ?) WHERE id = ?`, [o.lead_id, convId]);
    }
  } catch { /* the chat still gets the message */ }

  const items = (input.items ?? "").trim().slice(0, 200);
  const hasProof = Boolean(input.paymentProof?.mediaUrl?.trim());
  const ref = input.paymentReference?.trim() || null;
  const txn = input.transactionId?.trim() || null;
  const refPart = ref ? `, ref ${ref}` : "";
  const txnPart = txn && txn !== ref ? ` (transaction ${txn})` : "";
  const amount = `Rs ${Number(input.payable).toLocaleString("en-PK")}`;
  if (hasProof) {
    /* The screenshot arrives as the CUSTOMER's own message (it is their
       payment), labelled "Payment confirmation". addMessage's payment
       handling then finds THIS order through the chat link, posts the
       "received, team will verify" note and hands the chat to the Buy
       team, which rings the team alert. If the same file is already in
       this chat (an older app build posts it during checkout) it is not
       attached twice. */
    let already = false;
    try {
      const [d] = await q<any[]>(`SELECT id FROM tx_messages WHERE conversation_id = ? AND media_url = ? LIMIT 1`, [convId, input.paymentProof!.mediaUrl]);
      already = !!d;
    } catch { /* attach it */ }
    const body = `Order ${input.orderNumber}${items ? `: ${items}` : ""}. Payment ${amount} by bank transfer${refPart}${txnPart}.`;
    await addMessage(convId, "customer",
      already ? { body } : { body, mediaType: input.paymentProof!.mediaType ?? "image", mediaUrl: input.paymentProof!.mediaUrl, label: "payment_confirmation" },
      null, { runAgent: false });
    if (already) await handToStaff(convId, "payment");
    await addMessage(convId, "system",
      { body: `Order ${input.orderNumber} placed. Your laptop is reserved for 24 hours while the team verifies the payment. Tracking code: ${input.trackingCode}.` },
      null, { runAgent: false });
  } else {
    const body = `Order ${input.orderNumber} place ho gaya hai${items ? `: ${items}` : ""}. `
      + `${amount} bank transfer se pay karna hai, payment ki screenshot is chat mein bhej dein, team confirm karke dispatch kar degi. `
      + `Tracking code: ${input.trackingCode}.`;
    await addMessage(convId, "system", { body }, null, { runAgent: false });
    await q(`UPDATE tx_conversations SET last_message = ?, last_message_at = NOW(3) WHERE id = ?`, [body.slice(0, 300), convId]);
  }
  return convId;
}

/* CRM lead for a chat, once we know the phone. Reuses an open lead with the same number. */
export async function ensureLead(convId: number) {
  const conv = await getConversation(convId);
  if (!conv || conv.lead_id || !conv.phone) return conv?.lead_id ?? null;
  const key = String(conv.phone).replace(/\D/g, "").slice(-10);
  return tx(async (c) => {
    const [[open]] = (await c.query(
      `SELECT id FROM crm_leads WHERE company_id = ? AND status NOT IN ('won','lost')
         AND RIGHT(REPLACE(REPLACE(IFNULL(phone,''),'-',''),' ',''), 10) = ? ORDER BY id DESC LIMIT 1`, [C(), key])) as any;
    let leadId = open?.id as number | undefined;
    if (!leadId) {
      const [[mx]] = (await c.query(`SELECT MAX(CAST(SUBSTRING(lead_number, 6) AS UNSIGNED)) AS mx FROM crm_leads WHERE company_id = ? FOR UPDATE`, [C()])) as any;
      const leadNumber = `LEAD-${String(Number(mx?.mx || 0) + 1).padStart(4, "0")}`;
      const [first, ...rest] = String(conv.customer_name || "Chat customer").split(/\s+/);
      const [r] = await c.query(
        `INSERT INTO crm_leads (company_id, lead_number, first_name, last_name, phone, whatsapp, source, status, priority, estimated_value, description, requirement_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'new', 'medium', ?, ?, ?)`,
        [C(), leadNumber, first, rest.join(" ") || null, conv.phone, conv.channel === "whatsapp" ? conv.phone : null, conv.channel,
         conv.context_price ?? 0, `From ${conv.channel} chat #${conv.id}`, conv.context_title ?? conv.last_message ?? null]);
      leadId = (r as any).insertId;
    }
    await c.query(`UPDATE tx_conversations SET lead_id = ? WHERE id = ?`, [leadId, convId]);
    return leadId!;
  });
}

function emit(convId: number, event: string, payload: unknown) {
  io?.to(`conv:${convId}`).emit(event, payload);
  io?.to("staff").emit(event, { conversationId: convId, ...(payload as object) });
}

/* ============================================================
   Delivery state (WhatsApp parity, B2, 12 Nov 2026).
   sent -> delivered -> read, tracked per message in tx_messages
   (delivery + delivered_at / read_at; migration 009). Every helper
   here is best-effort and never throws: until migration 009 is
   applied the delivered_at/read_at columns do not exist, and a missed
   delivery transition must never break sending or reading chat.
   A "delivered" socket event carries the affected ids in one emit —
   the conv room gets {messageIds} and the staff room gets
   {conversationId, messageIds} (via emit() above).
============================================================ */
/* Flip 'sent' messages to 'delivered' and emit one "delivered" event.
   The ids are collected BEFORE the update (MySQL has no RETURNING),
   so only messages that actually transitioned are announced. */
async function markMessagesDelivered(ids: number[], convId: number): Promise<number[]> {
  if (!ids.length) return [];
  try {
    const ph = ids.map(() => "?").join(",");
    const rows = await q<any[]>(`SELECT id FROM tx_messages WHERE id IN (${ph}) AND delivery = 'sent'`, ids);
    const todo = rows.map((r) => Number(r.id));
    if (!todo.length) return [];
    const ph2 = todo.map(() => "?").join(",");
    await q(`UPDATE tx_messages SET delivery = 'delivered', delivered_at = NOW(3) WHERE id IN (${ph2}) AND delivery = 'sent'`, todo);
    /* v6: the "delivered" event carries the timestamp, so the widget's
       Message info shows a real delivered time instead of "Delivered —"
       (the DB row has it, but the widget's local copy never did). */
    emit(convId, "delivered", { messageIds: todo, deliveredAt: new Date().toISOString() });
    return todo;
  } catch { return []; }
}

/* Mark every 'sent' message from the given senders in one conversation
   delivered — used when the customer loads the conversation (they have
   received those messages). Best-effort; returns the transitioned ids. */
export async function markDeliveredForConversation(convId: number, senders: ("ai" | "staff" | "customer")[]): Promise<number[]> {
  if (!senders.length) return [];
  try {
    const ph = senders.map(() => "?").join(",");
    const rows = await q<any[]>(`SELECT id FROM tx_messages WHERE conversation_id = ? AND sender IN (${ph}) AND delivery = 'sent'`, [convId, ...senders]);
    return await markMessagesDelivered(rows.map((r) => Number(r.id)), convId);
  } catch { return []; }
}

/* A staff socket just joined the staff room: every 'sent' customer
   message in every open conversation of this company has now reached
   staff. One UPDATE, then one "delivered" event per conversation. */
export async function markDeliveredOnStaffJoin(): Promise<number> {
  try {
    const rows = await q<any[]>(
      `SELECT m.id, m.conversation_id FROM tx_messages m JOIN tx_conversations c ON c.id = m.conversation_id
        WHERE c.company_id = ? AND c.status <> 'closed' AND m.sender = 'customer' AND m.delivery = 'sent'`, [C()]);
    if (!rows.length) return 0;
    const ids = rows.map((r) => Number(r.id));
    const ph = ids.map(() => "?").join(",");
    await q(`UPDATE tx_messages SET delivery = 'delivered', delivered_at = NOW(3) WHERE id IN (${ph}) AND delivery = 'sent'`, ids);
    const at = new Date().toISOString();
    const byConv = new Map<number, number[]>();
    for (const r of rows) {
      const list = byConv.get(Number(r.conversation_id)) ?? [];
      list.push(Number(r.id));
      byConv.set(Number(r.conversation_id), list);
    }
    for (const [convId, mids] of byConv) emit(convId, "delivered", { messageIds: mids, deliveredAt: at });
    return ids.length;
  } catch { return 0; }
}

/* ============================================================
   Staff-handoff expiry (fix/fullflow-partials, 12 Nov 2026).
   Root cause of the live full-flow PARTIAL (21:56–22:04 PKT, 12 Nov
   2026): once handToStaff() set a conversation to waiting_staff, the
   AI gate in addMessage() stayed silent BY DESIGN and the only
   response to a new customer message was a needs_staff socket ping.
   When no staff member was watching the inbox, the customer waited
   forever — the 9:58 pm test message sat Delivered with no reply,
   under a banner promising "Team jald jawab degi". There was no
   handoff timestamp, no expiry, no recovery and no way for the
   customer to get an answer.
   Fix: a handoff expires after HANDOFF_TAKEBACK_MS (2 minutes) with
   no staff reply. The AI then takes the conversation back and answers
   the customer's latest unanswered message — a real agent reply, never
   a faked one. Staff replies still win while staff are actually
   active: a staff reply flips the conversation to open/staff via
   staffTakeOver, so an expired handoff only ever fires for a thread
   staff have left waiting. The customer can also pull the AI back
   early with POST /chat/conversations/:id/ask-ai (the "AI se jawab
   lein" button in the widget).
   Expiry is checked lazily, on the only two moments that prove the
   customer is still waiting: (1) when they send a new message
   (addMessage), (2) when they (re)load the conversation (GET
   /chat/conversations/:id) — and, since fix/handoff-expiry-sweep
   (13 Nov 2026), by the server-side sweep below
   (sweepExpiredHandoffs, every HANDOFF_SWEEP_MS from server.ts), so
   a thread nobody opens and nobody messages in is still taken back
   on its own. Before the sweep, a waiting customer who sent no
   further message waited forever despite the banner's promise
   ("Team 2 minute mein jawab na de to assistant khud jawab de
   dega") — live re-test 13 Nov 2026 00:23–00:36 PKT waited 7
   minutes with no takeover, because the lazy triggers never fired.
   After a take-back the agent may hand the chat off again ONLY for a
   genuine escalation (human / negotiation / repair / payment): a plain
   "unclear" result is answered substantively instead, under the loop
   guard (TAKEBACK_COOLDOWN_MS / UNCLEAR_HANDOFF_CAP — see
   unclearHandoffGuarded below). The take-back guarantees an answer,
   not permanent AI ownership, and staff get re-pinged when a genuine
   escalation hands off, so they get another chance.
   No schema change: the handoff time is derived from the "Passed to
   staff: …" system message handToStaff() always writes, so this works
   on databases where no new migration has run.
   ============================================================ */
export const HANDOFF_TAKEBACK_MS = 2 * 60 * 1000;

/* Loop guard (fix/chat-handoff-loop, 12 Nov 2026). The expiry above
   fixed the silence — but live re-test 22:44–22:54 PKT showed the
   take-back replying with agent.ts's "unclear" deferral ("Main yeh
   hamari team se confirm kar ke batata hoon…") and runAgentReply
   handing the thread straight back to staff, so the cycle repeated
   every ~2 minutes and the customer never got a substantive answer.
   Guard: after a take-back, a plain "unclear" result NEVER hands off
   again — the AI answers substantively instead (takebackReply in
   agent.ts). Only genuine escalation triggers (human, negotiation,
   repair, payment) still hand off. The guard is enforced server-side
   in runAgentReply, so no client can trigger the loop, and it holds
   in three ways: (a) the take-back turn itself (afterTakeback),
   (b) a 10-minute cooldown after any take-back (TAKEBACK_COOLDOWN_MS),
   (c) a cap — once two "unclear" handoffs have happened with no staff
   reply in between, further "unclear" handoffs are suppressed until
   staff engage. All three are derived from tx_messages, keyed to the
   structured `kind` column since migration 013 (P2-A14, QA-3) — the
   pre-migration text match survives only as a fallback for rows
   written before the migration. */
export const TAKEBACK_COOLDOWN_MS = 10 * 60 * 1000;
const UNCLEAR_HANDOFF_CAP = 2;

/* When this conversation was last taken back from staff: the
   created_at of the latest take-back system note, keyed to the
   structured `kind` column (P2-A14, QA-3 — migration 013), NOT to
   the user-visible wording. The text fallback only covers rows
   written before the migration (kind IS NULL); new rows always
   carry kind='takeback'. null = never taken back. */
export async function getLastTakebackAt(convId: number): Promise<Date | null> {
  try {
    const [row] = await q<any[]>(`SELECT created_at FROM tx_messages WHERE conversation_id = ? AND sender = 'system' AND (kind = 'takeback' OR (kind IS NULL AND body LIKE '%wapas le li hai%')) ORDER BY id DESC LIMIT 1`, [convId]);
    return row?.created_at ? new Date(row.created_at) : null;
  } catch { return null; }
}

/* How many "unclear" handoffs have happened since the last staff
   message (newest first; other system notes are skipped, a staff
   message stops the count). Keyed to kind='handoff:unclear'
   (P2-A14, QA-3) with the same pre-migration text fallback as
   getLastTakebackAt above. 0 when staff last spoke. The scan is
   capped at 40 rows: each handoff writes exactly one such system
   note, so 40 rows cover far more consecutive unclear handoffs
   than the cap of 2 could ever need — the bound only stops a
   pathological thread (hundreds of system notes, no staff message)
   from scanning the whole history on every AI turn. Under-counting
   would need 2+ unclear handoffs buried deeper than 40 staff/system
   rows with no staff reply in between, which cannot happen while
   the cap is 2. */
export async function countConsecutiveUnclearHandoffs(convId: number): Promise<number> {
  try {
    const rows = await q<any[]>(`SELECT sender, body, kind FROM tx_messages WHERE conversation_id = ? AND sender IN ('system', 'staff') ORDER BY id DESC LIMIT 40`, [convId]);
    let n = 0;
    for (const m of rows) {
      if (m.sender === "staff") break;
      if (m.kind === "handoff:unclear" || (m.kind == null && m.body === "Passed to staff: AI was not sure")) n++;
    }
    return n;
  } catch { return 0; }
}

/* True when a plain "unclear" result must be answered instead of
   handed off: the take-back turn itself, inside the post-take-back
   cooldown, or once the unclear-handoff cap is hit. Genuine
   escalations are NOT affected — runAgentReply only applies this to
   "unclear" results. */
export async function unclearHandoffGuarded(convId: number, afterTakeback: boolean): Promise<boolean> {
  if (afterTakeback) return true;
  try {
    const at = await getLastTakebackAt(convId);
    if (at && Date.now() - at.getTime() < TAKEBACK_COOLDOWN_MS) return true;
    return (await countConsecutiveUnclearHandoffs(convId)) >= UNCLEAR_HANDOFF_CAP;
  } catch (err) {
    /* QA-2 review note (12 Nov 2026): this catch is a deliberate
       fail-OPEN — a DB error must never block the AI from answering —
       but it used to fail silently, so a broken guard looked exactly
       like a working one. Log it loudly; the loop can recur while the
       DB is down, and that must be visible in the logs, not hidden. */
    console.warn("[chat] unclear-handoff guard DB error — failing OPEN (an 'unclear' result may hand off again):", err);
    return false;
  }
}

/* When this conversation was last handed to staff: the created_at of
   the latest handoff system message, keyed to kind LIKE 'handoff:%'
   (P2-A14, QA-3) with the pre-migration text fallback. null = no
   handoff record (stale data): treated as expired, so a thread stuck
   in waiting_staff with no record is answered rather than left silent. */
export async function getHandoffAt(convId: number): Promise<Date | null> {
  try {
    const [row] = await q<any[]>(`SELECT created_at FROM tx_messages WHERE conversation_id = ? AND sender = 'system' AND (kind LIKE 'handoff:%' OR (kind IS NULL AND body LIKE 'Passed to staff:%')) ORDER BY id DESC LIMIT 1`, [convId]);
    return row?.created_at ? new Date(row.created_at) : null;
  } catch { return null; }
}

export function handoffExpired(at: Date | null, now = Date.now()): boolean {
  if (!at) return true;
  return now - at.getTime() >= HANDOFF_TAKEBACK_MS;
}

export const DEFAULT_ASK_TEXT = "Assalam o alaikum! Laptop kis kaam ke liye chahiye, aur budget kitna hai? Bata dein, hamari team aap ko best option dikha degi.";
export const DEFAULT_QUALIFIED_TEXT = "Shukriya! Hamari team aap ke kaam aur budget ke hisaab se best laptops check kar ke abhi bhejti hai.";

/* qualify mode: collect workload + budget (from the Ask card, the
   conversation, or the message itself), ask for what is missing in one
   short line, and once both are known hand the chat to Sales. */
async function qualifyReply(conv: any, text: string | null, advisor: { workload?: string | null; budget?: number | null } | null,
  bot: { askText?: string; qualifiedText?: string }): Promise<AgentReply> {
  const workload = (advisor?.workload || conv.advisor_workload || (text ? parseWorkload(text) : null)) ?? null;
  const budget = advisor?.budget ?? (conv.advisor_budget != null ? Number(conv.advisor_budget) : null) ?? (text ? parseBudget(text) : null);
  try {
    await q(`UPDATE tx_conversations SET advisor_workload = COALESCE(advisor_workload, ?), advisor_budget = COALESCE(advisor_budget, ?) WHERE id = ?`, [workload, budget, conv.id]);
  } catch { /* pre-012 DB: nothing stored, the reply still works */ }
  if (workload && budget) return { body: bot.qualifiedText?.trim() || DEFAULT_QUALIFIED_TEXT, handoff: "qualified", topic: "buying" };
  if (workload) return { body: "Theek hai. Aap ka budget kitna hai?", topic: "buying" };
  if (budget) return { body: "Theek hai. Laptop kis kaam ke liye chahiye? Office, study, coding, design ya gaming?", topic: "buying" };
  return { body: bot.askText?.trim() || DEFAULT_ASK_TEXT, topic: "buying" };
}

/* One AI turn: the typing event, the human-like pause, the agent's
   answer (or the canned receipt for a media-only message), the topic
   update and the handoff when the agent says it cannot answer. Used by
   the normal customer-message path and by the handoff take-back, so
   both answer exactly the same way. Returns the AI replies ([]) when
   the bot is switched off in settings. */
async function runAgentReply(conv: any, text: string | null, mediaType: string | null, opts: { afterTakeback?: boolean; advisor?: { workload?: string | null; budget?: number | null } } = {}): Promise<ReturnType<typeof publicMessage>[]> {
  const bot = await getSetting("bot");
  if (!bot.enabled) return [];
  /* WhatsApp parity: the customer sees "TechnoX Assistant is typing…"
     while the human-like pause + agentReply run (up to ~10 s), instead
     of a dead screen. The widget clears it when the reply arrives. */
  emit(conv.id, "typing", { who: "ai" });
  if (bot.delayMs > 0) await new Promise((r) => setTimeout(r, Math.min(bot.delayMs, 10_000)));
  const t = text?.trim() || (mediaType === "voice" ? "voice note" : mediaType ? "photo" : "");
  /* Loop guard (fix/chat-handoff-loop): after a take-back, inside the
     post-take-back cooldown, or once the unclear-handoff cap is hit, a
     plain "unclear" result is answered substantively (takebackReply)
     instead of deferring + re-handing off. Genuine escalations still
     hand off — takebackReply passes human / negotiation / repair
     through unchanged. The guard is server-side: no client can loop
     the handoff, and ask-ai uses this same path. */
  const guarded = await unclearHandoffGuarded(conv.id, opts.afterTakeback === true);
  /* F-16 / M-P2-media (QA-2 F2 = QA-3 F-16): a media-only message used
     to get a canned receipt + an immediate "unclear" handoff, every
     time — a photo with no caption is not a question for staff. Route
     it through the guarded answer path (takebackReply acknowledges the
     media and asks what it is about, with NO handoff); only a genuine
     trigger inside a later reply hands off. */
  const r = opts.advisor && (opts.advisor.workload || opts.advisor.budget != null)
    /* Ask-card (advisor) messages — fix/askcard-offtopic, 13 Nov 2026:
       the message carries structured advisor {workload, budget}, so it
       goes to the recommendation path FIRST, before agentReply's
       keyword matching (whose "cod" substring once hijacked the
       "Coding & business" label into a payment answer). The advisor
       opts only ever come from the live send path (addMessage); the
       take-back / sweep paths pass none, so they are unaffected. */
    ? await advisorReply(conv, opts.advisor)
    : mediaType && !text?.trim()
    ? await takebackReply(conv, null, mediaType)
    : guarded
      ? await takebackReply(conv, t, mediaType)
      : await agentReply(conv, t, { askText: bot.showList === false ? (bot.askText || DEFAULT_ASK_TEXT) : bot.askText, faqs: bot.faqs });
  /* 24 Nov 2026 — "qualify" mode (bot.showList = false, set by the owner
     in the CRM): in a Buy chat the assistant does not list laptops; it
     asks the customer's workload and budget, then hands the chat to the
     Sales team, who share the best options. */
  const isLaptopAnswer = r.topic === "buying" && (/available hain:/.test(r.body) || /stock mein nahi/.test(r.body));
  if (bot.showList === false && deptOfType(conv.lead_type) === "buy" && (isLaptopAnswer || (opts.advisor && (opts.advisor.workload || opts.advisor.budget != null)))) {
    Object.assign(r, await qualifyReply(conv, text, opts.advisor ?? null, bot), {});
  }
  /* M-P1-2 (QA-2 F4 = QA-3 F-04): the team's bot.instructions replace
     ONLY the plain deferral ("Main yeh hamari team se confirm kar ke
     batata hoon…", AGENT_DEFERRAL) — never a substantive answer. The
     old condition (handoff === "unclear") also fired when the agent
     had answered substantively in the body while still flagging
     unclear, silently discarding real help for the custom wording. */
  const body = r.handoff === "unclear" && r.body === AGENT_DEFERRAL && bot.instructions.trim() ? bot.instructions.trim() : r.body;
  const out = await addMessage(conv.id, "ai", { body }, null);
  /* C-3: never let an AI reply overwrite an order thread's topic.
     The agent's topic for a payment-screenshot ack / small-talk is
     "general" — writing that over topic='order' (plus a last_message
     with no TX code) un-labels the order thread, so the CRM inbox
     "Order" chip finds nothing. context_kind='order' still saves
     the derivation (labels.ts), but the topic itself stays honest. */
  await q(`UPDATE tx_conversations SET topic = CASE WHEN topic IN ('order', 'support') THEN topic ELSE COALESCE(?, topic) END WHERE id = ?`, [r.topic, conv.id]);
  if (r.handoff) await handToStaff(conv.id, r.handoff);
  return out.message ? [out.message] : [];
}

/* Take a waiting_staff conversation back for the AI and answer the
   customer's latest unanswered message. `reason` is "expired" (2 min
   of staff silence) or "asked" (the customer tapped "AI se jawab
   lein"). Returns the AI replies — [] when there was nothing to take
   back (not waiting_staff, bot off, already answered, or nothing to
   answer), in which case the caller should keep pinging staff instead.
   "Already answered" means a substantive AI reply or any staff reply:
   a bare deferral / canned media receipt does NOT count (see below) —
   that is the thread ask-ai exists to rescue.
   The status flip is conditional (… AND status = 'waiting_staff'):
   two triggers firing at once (a send and a load) cannot both take it
   back and double-reply — only the winner (affectedRows 1) answers.
   A system note records the take-back in the thread, honestly, so the
   customer sees why the assistant is suddenly answering. */
export async function takeBackFromStaff(convId: number, reason: "expired" | "asked"): Promise<ReturnType<typeof publicMessage>[]> {
  const conv = await getConversation(convId);
  if (!conv || conv.status !== "waiting_staff") return [];
  const bot = await getSetting("bot");
  if (!bot.enabled) return []; // taking back to a switched-off AI would leave the thread with nobody
  const [last] = await q<any[]>(`SELECT * FROM tx_messages WHERE conversation_id = ? AND sender = 'customer' ORDER BY id DESC LIMIT 1`, [convId]);
  if (!last) return []; // handed off before the customer ever wrote — nothing to answer
  /* A follow-up counts as a real answer ONLY if it is substantive.
     (fix/ask-ai-dead-button, 13 Nov 2026): the old check treated ANY
     ai/staff message after the last customer message as "answered" —
     including the plain deferral (AGENT_DEFERRAL) and the canned
     media-only receipts. That made "AI se jawab lein" 409 with
     ai_unavailable on exactly the threads it exists to rescue: the
     customer asked, the AI only deferred / acked the media and handed
     off, staff never replied — yet the button could never succeed
     until the customer sent yet another message. So look at the
     LATEST follow-up only: a staff reply always counts as answered,
     and a substantive AI reply counts; a bare deferral / media receipt
     does not — the thread is still waiting for a real answer, and the
     take-back below answers it through the guarded path. */
  const [followUp] = await q<any[]>(`SELECT sender, body FROM tx_messages WHERE conversation_id = ? AND id > ? AND sender IN ('ai', 'staff') ORDER BY id DESC LIMIT 1`, [convId, last.id]);
  if (followUp && (followUp.sender === "staff" || !isNonAnswerReply(followUp.body, bot.instructions ?? ""))) return []; // somebody already answered the latest message
  const res = await q<any>(`UPDATE tx_conversations SET status = 'open', handled_by = 'ai' WHERE id = ? AND status = 'waiting_staff'`, [convId]);
  if (Number((res as { affectedRows?: number } | null)?.affectedRows ?? 1) !== 1) return [];
  await addMessage(convId, "system", { body: reason === "expired" ? "Team 2 minute mein jawab nahi de saki — assistant ne chat wapas le li hai." : "Aap ne AI se jawab manga — assistant ne chat wapas le li hai." }, null, { runAgent: false, kind: "takeback" });
  const fresh = (await getConversation(convId)) ?? conv;
  if (fresh.status !== "open" || fresh.handled_by !== "ai") return []; // staff grabbed it in the meantime
  return runAgentReply(fresh, last.body?.trim() ? String(last.body) : null, last.media_type ?? null, { afterTakeback: true });
}

/* How often the server-side handoff sweep runs (fix/handoff-expiry-sweep,
   13 Nov 2026). The handoff expires after HANDOFF_TAKEBACK_MS (2 min),
   so a 30 s sweep takes a thread back at most ~2½ min after the handoff
   — close enough to the banner's "2 minute" promise without hammering
   the database (one small query per tick plus a few per waiting thread). */
export const HANDOFF_SWEEP_MS = 30 * 1000;

/* True while one sweep tick is still running. A tick can outlive its
   interval when several expired threads each need a full AI turn
   (human-like pause + agent reply), so the next tick skips instead of
   piling a second sweep onto the same threads. Cross-process safety
   does NOT rely on this flag: takeBackFromStaff's conditional status
   flip (… AND status = 'waiting_staff', affectedRows must be 1) means
   two API processes sweeping the same conversation still produce
   exactly one take-back — the loser gets affectedRows 0 and answers
   nothing. */
let sweepRunning = false;

/* Server-side sweep (fix/handoff-expiry-sweep, 13 Nov 2026): take back
   expired staff handoffs on their own, with no customer message and
   no thread load. Runs every HANDOFF_SWEEP_MS from server.ts.
   For each waiting_staff conversation it reuses the exact same
   derivation as the lazy path (getHandoffAt + handoffExpired) and the
   exact same guarded take-back (takeBackFromStaff + takebackReply) —
   cooldown, unclear-handoff cap and the substantive-answer rule all
   apply unchanged; the sweep adds no new way to answer a customer.
   A conversation is skipped when a human has it: any staff message
   after the handoff means staff are actively handling the thread, so
   the AI must not grab it back. takeBackFromStaff's own checks still
   apply on top (bot off, already answered, nothing to answer), so a
   genuine escalation waiting for staff is left alone — the sweep only
   ever fires where the lazy path would have fired on the next customer
   message. Returns { checked, tookBack } for logging; never throws
   (a DB error lists nothing, a per-thread error skips that thread). */
export async function sweepExpiredHandoffs(now = Date.now()): Promise<{ checked: number; tookBack: number }> {
  if (sweepRunning) return { checked: 0, tookBack: 0 };
  sweepRunning = true;
  try {
    let rows: any[];
    try {
      /* 24 Nov 2026: an order chat (payment screenshot waiting for the
         team) is never taken back by the bot: it cannot verify a
         payment, and the customer must hear it from the team */
      rows = await q<any[]>(`SELECT id FROM tx_conversations WHERE company_id = ? AND status = 'waiting_staff'
                               AND NOT (COALESCE(topic, '') = 'order' OR COALESCE(context_kind, '') = 'order')`, [C()]);
    } catch (err) {
      console.warn("[chat] handoff sweep: could not list waiting threads:", err);
      return { checked: 0, tookBack: 0 };
    }
    let checked = 0;
    let tookBack = 0;
    for (const row of rows) {
      const convId = Number((row as { id: number }).id);
      try {
        const at = await getHandoffAt(convId);
        if (!handoffExpired(at, now)) continue;
        checked++;
        /* A human has it: any staff reply after the handoff means the
           thread is being handled — never take it back. (Staff replies
           normally flip the status to open via staffTakeOver, so this
           is defence-in-depth for staff messages that arrive through
           any other path. With no handoff record at all, any staff
           message counts — the sweep stays conservative and the lazy
           path still rescues the thread on the next customer message.) */
        const [staff] = await q<any[]>(
          `SELECT id FROM tx_messages WHERE conversation_id = ? AND sender = 'staff' AND created_at > ? ORDER BY id ASC LIMIT 1`,
          [convId, at ?? new Date(0)]);
        if (staff) continue;
        const replies = await takeBackFromStaff(convId, "expired");
        if (replies.length) tookBack++;
      } catch (err) {
        console.warn(`[chat] handoff sweep: conversation ${convId} failed:`, err);
      }
    }
    if (tookBack > 0) console.info(`[chat] handoff sweep: took back ${tookBack} expired waiting thread(s)`);
    return { checked, tookBack };
  } finally {
    sweepRunning = false;
  }
}

/* ============================================================
   24-hour no-reply follow-up sweep (PDF §9, fix round 14,
   15 Nov 2026 — G10-4). Follow-up = "no reply for 24 hours —
   agent reminder created". A conversation qualifies when the
   customer's last message is older than 24 hours AND somebody
   (AI or staff) has spoken since — i.e. the team is waiting on
   the customer, not the other way round. A thread where the
   customer's message is still unanswered is NOT a follow-up;
   it is a staff-response failure (the handoff sweep above owns
   that case). Closed / won / lost threads are never flagged.
   The sweep sets the stored lead_stage to 'follow-up' (stored
   labels win over the derived ones in labels.ts, so the stage
   sticks) and creates one row in tx_followup_reminders
   (migration 029) — the agent reminder. No reminder store
   existed before this: the table is new, minimal on purpose
   (an open reminder is a row with done_at NULL; staff resolve
   it by setting done_at when they act on it).
   Idempotent and safe to re-run: a conversation with an open
   reminder is skipped, and a second run over the same threads
   flags nothing new. Scheduling is a deployment question — the
   sweep runs on demand via POST /admin/sweeps/followup (with
   ?dry=1 for a preview) or `npm run sweep:followup`; it is
   deliberately NOT wired to an automatic interval in server.ts.
   Never throws (a DB error lists nothing, a per-thread error
   skips that thread, a missing 029 table returns a reason).
   ============================================================ */
export interface FollowupCandidate { id: number; phone: string | null; lastCustomerAt: string | null }
export async function sweepFollowups(now = Date.now(), opts: { dry?: boolean } = {}): Promise<{
  checked: number; flagged: number; remindersCreated: number; dry: boolean;
  conversations: FollowupCandidate[]; reason?: string;
}> {
  const dry = opts.dry === true;
  const cutoff = new Date(now - FOLLOW_UP_AFTER_MS);
  let rows: any[];
  try {
    rows = await q<any[]>(
      `SELECT c.id, c.phone, lc.last_customer_at
         FROM tx_conversations c
         JOIN (SELECT conversation_id, MAX(created_at) AS last_customer_at
                 FROM tx_messages WHERE sender = 'customer' GROUP BY conversation_id) lc
           ON lc.conversation_id = c.id
        WHERE c.company_id = ? AND c.status <> 'closed' AND (c.lead_stage IS NULL OR c.lead_stage NOT IN ('won', 'lost'))
          AND lc.last_customer_at < ?
          AND EXISTS (SELECT 1 FROM tx_messages m2 WHERE m2.conversation_id = c.id
                       AND m2.sender IN ('ai', 'staff') AND m2.created_at > lc.last_customer_at)`,
      [C(), cutoff]);
  } catch (err) {
    console.warn("[chat] follow-up sweep: could not list candidates:", err);
    return { checked: 0, flagged: 0, remindersCreated: 0, dry, conversations: [] };
  }
  const candidates: FollowupCandidate[] = rows.map((r) => ({
    id: Number(r.id), phone: r.phone ?? null,
    lastCustomerAt: r.last_customer_at ? new Date(r.last_customer_at).toISOString() : null,
  }));
  if (dry) return { checked: candidates.length, flagged: candidates.length, remindersCreated: 0, dry, conversations: candidates };
  let flagged = 0;
  let remindersCreated = 0;
  for (const cand of candidates) {
    try {
      const [open] = await q<any[]>(
        `SELECT id FROM tx_followup_reminders WHERE company_id = ? AND conversation_id = ? AND done_at IS NULL LIMIT 1`,
        [C(), cand.id]);
      if (open) continue; // already reminded and not yet resolved — idempotent
      await q(`UPDATE tx_conversations SET lead_stage = 'follow-up' WHERE id = ?`, [cand.id]);
      await q(`INSERT INTO tx_followup_reminders (company_id, conversation_id) VALUES (?, ?)`, [C(), cand.id]);
      flagged++;
      remindersCreated++;
    } catch (err) {
      if ((err as { code?: string }).code === "ER_NO_SUCH_TABLE" || (err as { code?: string }).code === "ER_BAD_FIELD_ERROR") {
        return { checked: candidates.length, flagged, remindersCreated, dry, conversations: candidates,
          reason: "follow-up reminders table / lead_stage column not on this database yet — run migration 029" };
      }
      console.warn(`[chat] follow-up sweep: conversation ${cand.id} failed:`, err);
    }
  }
  if (flagged > 0) console.info(`[chat] follow-up sweep: flagged ${flagged} conversation(s) with no customer reply for 24h`);
  return { checked: candidates.length, flagged, remindersCreated, dry, conversations: candidates };
}

/* Which order a "Payment confirmation" screenshot in this chat is for
   (24 Nov 2026). 1) the order linked to this chat (migration 037);
   2) fallback: the newest UNPAID order with this phone that no other
   chat owns. P2-A12: the phone is compared on its last 10 digits. */
export async function matchPaymentOrder(convId: number, phone: string | null): Promise<{ id: number; order_number: string } | null> {
  let linked = true;
  try {
    const [o] = await q<any[]>(
      `SELECT o.id, so.order_number FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id
        WHERE o.company_id = ? AND o.conversation_id = ? AND o.payment_method = 'bank_transfer' AND o.payment_status IN ('awaiting', 'submitted')
        ORDER BY o.id DESC LIMIT 1`, [C(), convId]);
    if (o) return o;
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
    linked = false;
  }
  if (!phone) return null;
  const key = phoneKey(phone);
  const [o] = await q<any[]>(
    `SELECT o.id, so.order_number FROM tx_online_orders o JOIN sales_orders so ON so.id = o.sales_order_id
      WHERE o.company_id = ? AND o.payment_method = 'bank_transfer' AND o.payment_status = 'awaiting'
        AND RIGHT(REPLACE(REPLACE(REPLACE(IFNULL(o.phone,''),' ',''),'-',''),'+',''), 10) = ?
        ${linked ? "AND (o.conversation_id IS NULL OR o.conversation_id = ?)" : ""}
      ORDER BY o.id DESC LIMIT 1`, linked ? [C(), key, convId] : [C(), key]);
  return o ?? null;
}

export async function addMessage(
  convId: number, sender: "customer" | "ai" | "staff" | "system", m: MessageIn, staffUserId: number | null,
  opts: { runAgent?: boolean; sendOut?: boolean; advisor?: { workload?: string | null; budget?: number | null }; kind?: string | null } = {}
) {
  if (m.externalId) {
    const [dup] = await q<any[]>(`SELECT id FROM tx_messages WHERE external_id = ?`, [m.externalId]);
    if (dup) return { message: null, replies: [] }; // Meta retries the same webhook
  }
  /* P2-A14 (QA-3): the structured `kind` (migration 013) is what the
     handoff guard reads — handToStaff writes 'handoff:<reason>',
     takeBackFromStaff writes 'takeback'. Pre-migration DBs have no
     kind column, so a missing-column error retries without it instead
     of failing the message (same pattern as the tx_media
     conversation_id fallback). */
  /* 24 Nov 2026 (owner): no long dashes or spaced slashes in anything
     the assistant or the system writes into a chat */
  if ((sender === "ai" || sender === "system") && typeof m.body === "string") m = { ...m, body: plainPunctuation(m.body) };
  const msgParams = [convId, sender, staffUserId, m.body ?? null, m.mediaType ?? null, m.mediaUrl ?? null, m.label ?? null, m.externalId ?? null, opts.kind ?? null];
  /* Reply (migration 036): only to a message in this same chat. An
     unknown id is dropped (the message still sends, just unquoted). */
  let replyToId: number | null = null;
  if (m.replyToId && m.replyToId > 0) {
    const [t] = await q<any[]>(`SELECT id FROM tx_messages WHERE id = ? AND conversation_id = ? AND sender <> 'system'`, [m.replyToId, convId]);
    if (t) replyToId = Number(t.id);
  }
  let res: any;
  try {
    res = await q<any>(
      `INSERT INTO tx_messages (conversation_id, sender, staff_user_id, body, media_type, media_url, label, external_id, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      msgParams);
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
    res = await q<any>(
      `INSERT INTO tx_messages (conversation_id, sender, staff_user_id, body, media_type, media_url, label, external_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      msgParams.slice(0, 8));
  }
  /* WhatsApp-style chat-list preview (24 Nov 2026) */
  const preview = mediaPreview(m.mediaType ?? null, m.body ?? null).slice(0, 300);
  if (sender !== "system") {
    await q(`UPDATE tx_conversations SET last_message = ?, last_message_at = NOW(3), unread_staff = unread_staff + ? WHERE id = ?`,
      [preview, sender === "customer" ? 1 : 0, convId]);
  }
  /* Client 22 Nov 2026: chat type is sticky. The first customer message
     (or the support/sell entry point) that clearly says sell, trade-in
     or support stores lead_type, so the thread stays in that tab in the
     CRM and on the website instead of moving with every new message.
     Staff can still change it in the CRM. Best-effort. */
  if (sender === "customer" && m.body) {
    const t = deriveType({ last_message: m.body });
    if (t === "sell" || t === "trade-in" || t === "support") {
      try { await q(`UPDATE tx_conversations SET lead_type = ? WHERE id = ? AND (lead_type IS NULL OR lead_type = '')`, [t, convId]); } catch { /* pre-015 DB */ }
    }
  }
  const conv = await getConversation(convId);
  /* Delivery state (B2): website/app messages start at 'sent' — Meta
     channels keep their existing outbound behaviour below (sent/failed
     set by the outbound send), so they are left alone here. Wrapped so
     a missing delivery column (pre-migration) never breaks the insert. */
  if (conv && (conv.channel === "website" || conv.channel === "app")) {
    try { await q(`UPDATE tx_messages SET delivery = 'sent' WHERE id = ? AND delivery IS NULL`, [res.insertId]); } catch { /* best-effort */ }
  }
  if (replyToId) {
    try { await q(`UPDATE tx_messages SET reply_to_id = ? WHERE id = ?`, [replyToId, res.insertId]); } catch { /* pre-036: sent without the quote */ }
  }
  const [row] = await q<any[]>(`SELECT m.*, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.id = ?`, [res.insertId]);
  if (replyToId) await decorateMessages([row]);
  const message = publicMessage(row);
  /* a team-only note goes to the CRM only, never to the customer's chat */
  /* the staff room also gets who the chat belongs to, so the CRM can
     alert the right team (team alerts, 24 Nov 2026); the customer's
     room gets the message only */
  const staffInfo = { leadType: conv?.lead_type ?? null, assignedTo: conv?.assigned_to ?? null, customerName: conv?.customer_name ?? null, channel: conv?.channel ?? null };
  if (!message.internal) io?.to(`conv:${convId}`).emit("message", message);
  io?.to("staff").emit("message", { conversationId: convId, ...message, ...staffInfo });

  /* staff / AI replies go out to WhatsApp, Instagram or Messenger */
  if (conv && (sender === "staff" || sender === "ai") && opts.sendOut !== false && outbound[conv.channel]) {
    try {
      const ext = await outbound[conv.channel](conv, row);
      await q(`UPDATE tx_messages SET delivery = ?, external_id = COALESCE(?, external_id) WHERE id = ?`, [ext ? "sent" : "failed", ext, row.id]);
    } catch { await q(`UPDATE tx_messages SET delivery = 'failed' WHERE id = ?`, [row.id]); }
  }

  /* Delivery state (B2): 'sent' -> 'delivered' as soon as the other side
     demonstrably has it. Website/app channels only — Meta channels keep
     their own outbound delivery semantics (sent/failed set by the
     outbound send), so an inbound WhatsApp/Instagram message must never
     be flipped to 'delivered' here. Customer message: any staff socket
     is in the staff room, or the AI is handling the chat (it receives it
     at once). AI/staff message: the customer's socket is in the conv
     room. Runs after the outbound block above so a Meta send cannot
     clobber the transition back to 'sent'. Best-effort; the returned
     message object is patched so the POST response already shows the
     delivered state. */
  if (conv && sender !== "system" && (conv.channel === "website" || conv.channel === "app")) {
    try {
      let delivered: number[] = [];
      if (sender === "customer") {
        const staffOnline = (io?.sockets.adapter.rooms.get("staff")?.size ?? 0) > 0;
        if (staffOnline || conv.handled_by === "ai") delivered = await markMessagesDelivered([row.id], convId);
      } else {
        const inRoom = (io?.sockets.adapter.rooms.get(`conv:${convId}`)?.size ?? 0) >= 1;
        if (inRoom) delivered = await markMessagesDelivered([row.id], convId);
      }
      if (delivered.includes(Number(row.id))) { message.delivery = "delivered"; message.deliveredAt = new Date().toISOString(); }
    } catch { /* delivery is best-effort */ }
  }

  /* Reply implies read (WhatsApp parity, v6, 12 Nov 2026): when the shop
     answers — an AI agentReply or a staff inbox reply — the customer's
     earlier messages have been read, so their ticks must turn blue. The
     AI path never did this (only the inbox open/reply proxy did), which
     is why ticks stayed grey ✓✓ forever even after the assistant
     replied (QA 12 Nov 2026). Idempotent: same high-water mark and
     events as the inbox proxy, so staff replies mark twice harmlessly. */
  if (sender === "ai" || sender === "staff") {
    try { await markStaffSeenUpToLatestCustomer(convId); } catch { /* receipt missed; ticks stay until the next read */ }
  }

  const replies: ReturnType<typeof publicMessage>[] = [];
  if (sender === "customer") {
    if (conv.phone && !conv.lead_id) await ensureLead(convId);

    /* Payment journey: the customer paid by bank transfer and sent the
       screenshot, labelled "Payment confirmation". Mark their order as
       screenshot-received and put the chat in front of the team, whose
       confirmation (admin orders) turns it into a confirmed New Order. */
    let paymentHandled = false;
    if (m.label === "payment_confirmation") {
      /* F-15 (QA-3): a screenshot with no matching order used to be
         silently ignored — the customer got no reply at all. Always
         acknowledge. Brief round 2, B29 (verified live 13 Nov 2026,
         Visitor 139): the unmatched branches used to call handToStaff
         too, so the thread showed "Passed to staff: payment
         confirmation to verify" while its header still honestly read
         "AI is answering" — no handoff had actually happened. Now only
         a matched order hands off (and gets the "Passed to staff"
         note); an unmatched screenshot gets an honest awaiting-match
         note and the AI keeps answering. Staff still see the thread:
         the customer message already bumped unread_staff above. */
      paymentHandled = true;
      /* 24 Nov 2026: the order this chat belongs to comes first
         (migration 037 link); the phone match is only a fallback, and
         only for an unpaid order that no other chat owns, so a
         screenshot can never mark someone else's or an older order. */
      const ord = await matchPaymentOrder(convId, conv.phone ?? null);
      if (ord) {
        await q(`UPDATE tx_online_orders SET payment_status = 'submitted' WHERE id = ? AND payment_status = 'awaiting'`, [ord.id]);
        await addMessage(convId, "system", { body: `Payment confirmation received for order ${ord.order_number}. The team will verify it and confirm your order.` }, null, { runAgent: false });
        await handToStaff(convId, "payment");
      } else if (conv.phone) {
        await addMessage(convId, "system", { body: "Payment screenshot received, awaiting order match. No order was found for this number yet, please share your order number (TX…) so we can match and confirm your payment." }, null, { runAgent: false });
      } else {
        await addMessage(convId, "system", { body: "Payment screenshot received, awaiting order match. Please share your order number (TX…) and the mobile number used on the order so we can match and confirm your payment." }, null, { runAgent: false });
      }
    }

    /* The AI assistant's behaviour is the team's own setting (admin >
       settings > bot): on/off, the ~1 second "human" pause before it
       answers, and the words it uses when it cannot answer itself. */
    const bot = await getSetting("bot");
    if (!paymentHandled && bot.enabled && opts.runAgent !== false && conv.handled_by === "ai" && conv.status !== "waiting_staff") {
      /* a document's body is its file name — not a question for the AI */
      replies.push(...await runAgentReply(conv, m.mediaType !== "file" && m.body?.trim() ? m.body : null, m.mediaType ?? null, { advisor: opts.advisor }));
    } else if (!paymentHandled && conv.status === "waiting_staff") {
      /* Waiting for staff — silent only inside the handoff grace window
         (fix/fullflow-partials, 12 Nov 2026; see takeBackFromStaff
         above). The v7 behaviour was silence BY DESIGN with no expiry,
         so a customer message in a thread no staff member was watching
         sat unanswered forever (live test 12 Nov 9:58 pm). Now the
         handoff expires after HANDOFF_TAKEBACK_MS and the AI takes the
         chat back and answers; inside the window the message still
         just re-pings staff (unread_staff already incremented above)
         and the widget shows the honest waiting state with an
         "AI se jawab lein" button. The staff ping fires regardless of
         runAgent (it is a notification, not an AI reply); only the
         take-back itself — an AI turn — respects opts.runAgent. A staff
         reply un-blocks the flow via staffTakeOver (status back to
         open, handled_by staff). Not sent when the message was a
         payment confirmation — handToStaff already pinged staff for
         that one. */
      const at = await getHandoffAt(convId);
      const tookBack = handoffExpired(at) && opts.runAgent !== false ? await takeBackFromStaff(convId, "expired") : [];
      if (tookBack.length) replies.push(...tookBack);
      else io?.to("staff").emit("needs_staff", { conversationId: convId, reason: "customer_reply", leadType: conv?.lead_type ?? null, assignedTo: conv?.assigned_to ?? null, customerName: conv?.customer_name ?? null });
    }
  }
  return { message, replies };
}

const HANDOFF_TEXT: Record<string, string> = { negotiation: "price question", repair: "repair or warranty", human: "customer asked for a person", unclear: "AI was not sure", payment: "payment confirmation to verify", qualified: "workload and budget shared, ready for options" };
export async function handToStaff(convId: number, reason: string) {
  await q(`UPDATE tx_conversations SET status = 'waiting_staff' WHERE id = ?`, [convId]);
  /* P2-A14: kind='handoff:<reason>' is the stable signal the
     anti-loop guard reads; the body text stays human-readable and
     may change without disabling the guard. */
  await addMessage(convId, "system", { body: `Passed to staff: ${HANDOFF_TEXT[reason] ?? reason}` }, null, { kind: `handoff:${reason}` });
  const hc = await getConversation(convId).catch(() => null);
  io?.to("staff").emit("needs_staff", { conversationId: convId, reason, leadType: hc?.lead_type ?? null, assignedTo: hc?.assigned_to ?? null, customerName: hc?.customer_name ?? null });
}

export async function staffTakeOver(convId: number, userId: number) {
  await q(`UPDATE tx_conversations SET handled_by = 'staff', status = 'open', assigned_to = COALESCE(assigned_to, ?), unread_staff = 0 WHERE id = ?`, [userId, convId]);
}

/* ============================================================
   Read receipts (WhatsApp parity, 12 Nov 2026).
   Needs migration 008_chat_seen.sql (staff_seen_id,
   customer_seen_id, staff_last_seen_at on tx_conversations).
   The high-water mark only ever moves forward (GREATEST), so a
   late duplicate "seen" can never un-read a message.
============================================================ */
export async function markSeen(convId: number, who: "staff" | "customer", upTo: number) {
  if (!Number.isFinite(upTo) || upTo <= 0) return 0;
  if (who === "staff") {
    await q(`UPDATE tx_conversations SET staff_seen_id = GREATEST(COALESCE(staff_seen_id, 0), ?), staff_last_seen_at = NOW(3) WHERE id = ?`, [upTo, convId]);
  } else {
    await q(`UPDATE tx_conversations SET customer_seen_id = GREATEST(COALESCE(customer_seen_id, 0), ?) WHERE id = ?`, [upTo, convId]);
  }
  /* Read implies delivered (B2): every message up to the high-water mark
     from the other side becomes 'read' with read_at set, so the
     per-message delivery column stays consistent with the mark. Staff
     reading marks customer messages; the customer reading marks ai/staff
     messages. Runs in its own try/catch — until migration 009 is applied
     the read_at column does not exist, and the 008 high-water mark above
     must still have been updated. One "delivered" event per transition:
     ids are collected before the update and only unread ones are
     announced (already-read rows have read_at set and are skipped). */
  try {
    const senderFilter = who === "staff" ? `sender = 'customer'` : `sender IN ('ai', 'staff')`;
    const rows = await q<any[]>(
      `SELECT id FROM tx_messages WHERE conversation_id = ? AND ${senderFilter} AND id <= ? AND read_at IS NULL`, [convId, upTo]);
    const ids = rows.map((r) => Number(r.id));
    if (ids.length) {
      const ph = ids.map(() => "?").join(",");
      await q(`UPDATE tx_messages SET delivery = 'read', read_at = NOW(3) WHERE id IN (${ph}) AND read_at IS NULL`, ids);
      /* v6: the event carries both times, so the widget can show them in
         Message info live (before, it only learned the ids and left
         deliveredAt/readAt null until a reload). */
      const now = new Date().toISOString();
      emit(convId, "delivered", { messageIds: ids, deliveredAt: now, readAt: now });
    }
  } catch { /* migration 009 not applied yet; the mark above still stands */ }
  return upTo;
}

/* Staff-side read-receipt PROXY.
   The admin inbox website (admin-technox) is NOT in this repo and no
   staff client currently emits a "seen" socket event, so the server
   marks the customer's messages as seen itself whenever staff actually
   open a conversation (GET /admin/inbox/:id) or reply in it
   (POST /admin/inbox/:id/messages), and pushes the "seen" event to the
   customer so their ticks turn double. If a staff client later starts
   emitting "seen" itself (socket.on("seen") in realtime.ts), this proxy
   becomes redundant but harmless — same high-water mark, same event.
   Callers must wrap this in try/catch: until migration 008 is applied
   the UPDATE fails, and a missed receipt must never break the inbox. */
export async function markStaffSeenUpToLatestCustomer(convId: number) {
  const [row] = await q<any[]>(`SELECT MAX(id) AS mx FROM tx_messages WHERE conversation_id = ? AND sender = 'customer'`, [convId]);
  const upTo = Number(row?.mx ?? 0);
  if (upTo > 0) {
    await markSeen(convId, "staff", upTo);
    emit(convId, "seen", { who: "staff", upTo });
  }
  return upTo;
}

/* 1 Dec 2026 (Faheem): every sell / trade-in request has its own chat
   thread (context_kind 'tradein', context_id = the request id), and
   each step — range approved, visit booked, final price, accepted,
   paid — is posted there so the customer sees it in the same chat.
   Finds the thread, or opens one for the request's phone when the
   request came without a visitor (older requests). Best-effort. */
export async function tradeinChatNote(tradeinId: number, body: string): Promise<number | null> {
  try {
    const [c] = await q<any[]>(
      `SELECT id FROM tx_conversations WHERE company_id = ? AND context_kind = 'tradein' AND context_id = ? ORDER BY id DESC LIMIT 1`,
      [C(), tradeinId]);
    let convId = c ? Number(c.id) : null;
    if (!convId) return null;
    await addMessage(convId, "ai", { body }, null, { runAgent: false });
    return convId;
  } catch (e) {
    console.warn("[tradein chat note]", (e as Error).message);
    return null;
  }
}
