import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { q } from "../db.js";

/* ============================================================
   Meta Graph API helpers: WhatsApp Cloud API (works alongside
   the WhatsApp Business app on the same number: "coexistence"),
   Instagram and Messenger. Credentials: env first, else the CRM's
   own whatsapp_settings row, so the number connected in the CRM
   is the one used here.
============================================================ */
const G = () => `https://graph.facebook.com/${config.GRAPH_VERSION}`;

export async function waCreds() {
  if (config.WA_PHONE_NUMBER_ID && config.WA_ACCESS_TOKEN) return { phoneNumberId: config.WA_PHONE_NUMBER_ID, token: config.WA_ACCESS_TOKEN };
  try {
    const [r] = await q<any[]>(`SELECT phone_number_id, access_token FROM whatsapp_settings ORDER BY id DESC LIMIT 1`);
    if (r?.phone_number_id && r?.access_token) return { phoneNumberId: String(r.phone_number_id), token: String(r.access_token) };
  } catch { /* table missing */ }
  return null;
}

export function verifySignature(raw: Buffer | string | undefined, header: unknown): boolean {
  /* M-P0-2 (QA-3 F-01 = QA-5 S4, 12 Nov 2026): FAIL CLOSED when the
     secret is unset — an unsigned webhook was accepted whenever
     APP_ENV !== "production" (live runs development with no secret).
     The secret value comes from Meta (team action); until it is set,
     every POST /webhooks/meta is rejected. When set, verify HMAC-SHA256
     with a constant-time compare. */
  if (!config.META_APP_SECRET) return false;
  if (typeof header !== "string" || !raw) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", config.META_APP_SECRET).update(raw).digest("hex");
  return expected.length === header.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header));
}

/* "923001234567" -> "03001234567" */
export const waToLocal = (n: string) => (n.startsWith("92") && n.length === 12 ? "0" + n.slice(2) : n);
export const localToWa = (n: string) => (n.startsWith("0") ? "92" + n.slice(1) : n);

/* Meta's error body is the only diagnostic when a send fails — 14 Nov
   2026 the OTP send failed with Meta error #10 and the API logged
   nothing (sendWhatsAppOtp returned r.ok only), so the cause was only
   found by reproducing the call in Graph Explorer. Log the HTTP status
   + Meta's error body on every failed send. The body is Meta's own
   error JSON — it carries no token, no OTP code and no request body,
   so it is safe for the server log; the line is capped at 1,000 chars.
   Never log the access token, the OTP code or the request body. */
async function logMetaFailure(label: string, r: Response): Promise<void> {
  let body = "";
  try { body = await r.text(); } catch { /* body unreadable */ }
  console.error(`[meta] ${label} failed: HTTP ${r.status} ${body}`.slice(0, 1000));
}

export async function sendWhatsApp(to: string, msg: { body?: string | null; mediaType?: string | null; mediaUrl?: string | null }) {
  const c = await waCreds();
  if (!c) return null;
  const type = msg.mediaUrl ? (msg.mediaType === "voice" ? "audio" : msg.mediaType === "file" ? "document" : msg.mediaType ?? "image") : "text";
  const payload: Record<string, unknown> = { messaging_product: "whatsapp", to: localToWa(to), type };
  if (type === "text") payload.text = { body: msg.body ?? "", preview_url: true };
  else payload[type] = { link: config.PUBLIC_BASE_URL + msg.mediaUrl, ...(msg.body && type !== "audio" ? { caption: msg.body } : {}) };
  const r = await fetch(`${G()}/${c.phoneNumberId}/messages`, { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
  if (!r.ok) { await logMetaFailure("sendWhatsApp", r); return null; }
  const d = (await r.json()) as { messages?: { id: string }[] };
  return d.messages?.[0]?.id ?? null;
}

/* One-time sign-in code through an approved WhatsApp "authentication" template */
export async function sendWhatsAppOtp(phone: string, code: string) {
  const c = await waCreds();
  if (!c || !config.WA_OTP_TEMPLATE) return false;
  const r = await fetch(`${G()}/${c.phoneNumberId}/messages`, {
    method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: localToWa(phone), type: "template", template: { name: config.WA_OTP_TEMPLATE, language: { code: "en" },
      components: [{ type: "body", parameters: [{ type: "text", text: code }] }, { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] }] } }),
  });
  if (!r.ok) { await logMetaFailure("sendWhatsAppOtp", r); return false; }
  return true;
}

export async function sendMessengerOrInstagram(recipientId: string, msg: { body?: string | null; mediaType?: string | null; mediaUrl?: string | null }) {
  if (!config.META_PAGE_TOKEN) return null;
  const message = msg.mediaUrl
    ? { attachment: { type: msg.mediaType === "voice" ? "audio" : msg.mediaType === "video" ? "video" : msg.mediaType === "file" ? "file" : "image", payload: { url: config.PUBLIC_BASE_URL + msg.mediaUrl, is_reusable: false } } }
    : { text: msg.body ?? "" };
  const r = await fetch(`${G()}/me/messages?access_token=${encodeURIComponent(config.META_PAGE_TOKEN)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ recipient: { id: recipientId }, message, messaging_type: "RESPONSE" }),
  });
  if (!r.ok) return null;
  return ((await r.json()) as { message_id?: string }).message_id ?? null;
}

const EXT: Record<string, [string, string]> = {
  "image/jpeg": ["jpg", "image"], "image/png": ["png", "image"], "image/webp": ["webp", "image"], "audio/ogg": ["ogg", "voice"],
  "audio/mpeg": ["mp3", "voice"], "audio/mp4": ["m4a", "voice"], "audio/aac": ["aac", "voice"], "video/mp4": ["mp4", "video"], "application/pdf": ["pdf", "file"],
};

/* WhatsApp sends a media id; we download it once and keep our own copy */
export async function downloadWhatsAppMedia(mediaId: string, uploadDir: string): Promise<{ url: string; type: string } | null> {
  const c = await waCreds();
  if (!c) return null;
  const meta = await fetch(`${G()}/${mediaId}`, { headers: { authorization: `Bearer ${c.token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!meta || !meta.ok) return null;
  const { url, mime_type } = (await meta.json()) as { url: string; mime_type: string };
  const mime = mime_type?.split(";")[0] ?? "";
  if (!EXT[mime]) return null;
  return saveRemoteMedia(url, uploadDir, { authorization: `Bearer ${c.token}` }, mime);
}

/* F-13 (QA-3, 12 Nov 2026): only Meta's own CDNs may be fetched here.
   Attachment URLs arrive from Meta webhooks, but the value is
   attacker-influenced (a crafted message could point at an internal
   host); an allowlist + a fetch timeout stops SSRF and hangs. */
const META_MEDIA_HOSTS = ["graph.facebook.com", "lookaside.facebook.com"];
const META_MEDIA_SUFFIXES = [".fbcdn.net", ".cdninstagram.com", ".facebook.com"];
export function isMetaMediaHost(host: string): boolean {
  const h = host.toLowerCase();
  return META_MEDIA_HOSTS.includes(h) || META_MEDIA_SUFFIXES.some((s) => h.endsWith(s));
}

/* Download a file (WhatsApp media URL, Instagram/Messenger attachment) into our storage */
export async function saveRemoteMedia(url: string, uploadDir: string, headers: Record<string, string> = {}, knownMime?: string): Promise<{ url: string; type: string } | null> {
  let host: string;
  try { host = new URL(url).hostname; } catch { return null; }
  if (!isMetaMediaHost(host)) return null; // F-13: reject non-Meta hosts
  let file: Response;
  try {
    file = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  } catch { return null; }
  if (!file.ok) return null;
  const mime = (knownMime ?? file.headers.get("content-type") ?? "").split(";")[0];
  const ext = EXT[mime];
  if (!ext) return null;
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > 16 * 1024 * 1024) return null;
  const id = crypto.randomBytes(12).toString("hex");
  fs.writeFileSync(path.join(uploadDir, `${id}.${ext[0]}`), buf);
  await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, ?, ?, ?, ?)`, [id, config.COMPANY_ID, ext[1], mime, buf.length, `${id}.${ext[0]}`]);
  return { url: `/media/${id}.${ext[0]}`, type: ext[1] };
}
