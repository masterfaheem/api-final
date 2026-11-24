import crypto from "node:crypto";
import { config } from "../config.js";

/* ============================================================
   Chat open tokens (M-P1-3, QA-3 F-05 = QA-5 S5, 12 Nov 2026).
   GET /chat/conversations used to return each row's customer_token
   (the 32-char credential that opens the thread) to anyone who knew
   the visitorId. Contract (§4 of the merged fix list — the website
   implements the client side in parallel, do not invent another):
   - the list returns a per-row `openToken` INSTEAD of `token`;
   - `openToken` is opaque, HMAC-signed with the server secret
     (JWT_SECRET — no new env, no new credential to manage), expires
     10 minutes after issue, and is scoped to one conversation id +
     one visitorId;
   - POST /chat/conversations/:id/open exchanges { visitorId,
     openToken } for the real { token } after validating signature +
     expiry + ownership.
   Format: base64url(JSON payload) "." base64url(HMAC-SHA256(payload)).
   Never log the token itself; the payload carries no secret.
============================================================ */
export const OPEN_TOKEN_TTL_MS = 10 * 60 * 1000;

const b64 = (b: Buffer) => b.toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url");

export function issueOpenToken(conversationId: number, visitorId: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ c: conversationId, v: visitorId, exp: now + OPEN_TOKEN_TTL_MS }), "utf8");
  const sig = crypto.createHmac("sha256", config.JWT_SECRET).update(payload).digest();
  return `${b64(payload)}.${b64(sig)}`;
}

export function verifyOpenToken(openToken: unknown, conversationId: number, visitorId: string, now = Date.now()): boolean {
  try {
    if (typeof openToken !== "string") return false;
    const [p, s] = openToken.split(".");
    if (!p || !s) return false;
    const payload = unb64(p);
    const sig = unb64(s);
    const expected = crypto.createHmac("sha256", config.JWT_SECRET).update(payload).digest();
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return false;
    const data = JSON.parse(payload.toString("utf8")) as { c?: unknown; v?: unknown; exp?: unknown };
    return data.c === conversationId && data.v === visitorId && typeof data.exp === "number" && now < data.exp;
  } catch { return false; }
}

/* Visitor ids are per-browser identifiers, not secrets, but they are
   the list credential — never log one in full. Same 6-char mask as
   GET /admin/analytics/live. */
export const maskVisitorId = (v: string | null | undefined): string => (v ? `${String(v).slice(0, 6)}…` : "—");

/* ============================================================
   Deferred-conversation (pending) tokens — P2-11 (QA 14 Nov 2026).
   Chat kholte hi conversation NA bane: the client asks for a
   pending token instead (POST /chat/conversations { defer: true }),
   and NO tx_conversations row is created — so the staff inbox sees
   no empty thread. The token is HMAC-signed with JWT_SECRET (same
   scheme as open tokens above), carries the would-be conversation's
   channel / visitorId / name / phone / context, and expires after
   24 hours. The first real message redeems it at
   POST /chat/conversations/pending/messages, which creates the
   conversation (same dedupe as createConversation) and posts the
   message in one step. A pending token can never open, list or
   message an existing conversation — it only ever creates one, on
   first use. Media cannot be uploaded on a pending token (uploads
   need a real conversation's x-chat-token); the first message must
   be text (or an advisor Ask), photos follow once the thread exists.
============================================================ */
export const PENDING_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingConversation {
  v: string; ch: string; n?: string | null; ph?: string | null;
  support?: boolean;
  /* 24 Nov 2026: department of the chat to create (buy / sell / trade-in / support) */
  d?: string | null;
  ctx?: { kind: string; id: number; title: string; price?: number | null } | null;
}

export function issuePendingToken(p: PendingConversation, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ ...p, exp: now + PENDING_TOKEN_TTL_MS }), "utf8");
  const sig = crypto.createHmac("sha256", config.JWT_SECRET).update(payload).digest();
  return `${b64(payload)}.${b64(sig)}`;
}

export function verifyPendingToken(token: unknown, now = Date.now()): PendingConversation | null {
  try {
    if (typeof token !== "string") return null;
    const [p, s] = token.split(".");
    if (!p || !s) return null;
    const payload = unb64(p);
    const sig = unb64(s);
    const expected = crypto.createHmac("sha256", config.JWT_SECRET).update(payload).digest();
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
    const data = JSON.parse(payload.toString("utf8")) as PendingConversation & { exp?: unknown };
    if (typeof data.exp !== "number" || now >= data.exp) return null;
    if (typeof data.v !== "string" || !data.v || typeof data.ch !== "string" || !data.ch) return null;
    return { v: data.v, ch: data.ch, n: data.n ?? null, ph: data.ph ?? null, support: data.support === true, ctx: data.ctx ?? null };
  } catch { return null; }
}
