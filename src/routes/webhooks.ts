import type { FastifyInstance, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { q } from "../db.js";
import { can, loadAccess } from "../lib/auth.js";
import { setOtpSender } from "../lib/accounts.js";
import { addMessage, conversationForExternal, registerOutbound } from "../lib/chat.js";
import { askGpt, dailySummary } from "../lib/gpt.js";
import { downloadWhatsAppMedia, saveRemoteMedia, sendMessengerOrInstagram, sendWhatsApp, sendWhatsAppOtp, verifySignature, waToLocal } from "../lib/meta.js";
import { getSetting } from "../lib/settings.js";
import { UPLOAD_DIR } from "./chat.js";

/* ============================================================
   One webhook for WhatsApp, Instagram and Messenger. Customer
   messages land in the unified inbox; AI or staff replies go
   back out on the same channel. With WhatsApp coexistence, what
   staff type in the WhatsApp Business app on the phone arrives
   as "echoes" and is shown in the inbox too.
   Messages from the owner's number go to TechnoX GPT instead.
============================================================ */
type Raw = FastifyRequest & { rawBody?: Buffer };

async function ownerAccess(localPhone: string) {
  const g = await getSetting("gpt");
  if (!g.ownerNumbers.includes(localPhone)) return null;
  const [u] = await q<any[]>(`SELECT id FROM users WHERE company_id = ? AND status = 'active' AND RIGHT(REPLACE(REPLACE(IFNULL(phone,''),'-',''),' ',''), 10) = ? LIMIT 1`, [config.COMPANY_ID, localPhone.slice(-10)]);
  const a = u ? await loadAccess(u.id) : null;
  return can(a, "gpt.reports") ? a : null;
}

async function handleWhatsApp(value: any) {
  const names = new Map<string, string>((value.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
  for (const m of value.messages ?? []) {
    const phone = waToLocal(String(m.from));
    const owner = m.type === "text" ? await ownerAccess(phone) : null;
    if (owner) {
      const text = String(m.text?.body ?? "");
      const answer = /^(summary|report|khulasa)\b/i.test(text.trim()) ? await dailySummary(owner) : (await askGpt(text, owner)).answer;
      await sendWhatsApp(phone, { body: answer });
      continue;
    }
    const convId = await conversationForExternal("whatsapp", String(m.from), names.get(m.from) ?? null, phone);
    let body: string | null = null, media: { url: string; type: string } | null = null;
    if (m.type === "text") body = m.text?.body ?? "";
    else if (["image", "audio", "video", "document", "sticker"].includes(m.type)) {
      const part = m[m.type];
      body = part?.caption ?? null;
      media = await downloadWhatsAppMedia(part?.id, UPLOAD_DIR);
      if (!media) body = body ?? `[${m.type} received]`;
    } else if (m.type === "button" || m.type === "interactive") body = m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "";
    else if (m.type === "location") body = `Location: ${m.location?.latitude}, ${m.location?.longitude}`;
    else body = `[${m.type}]`;
    await addMessage(convId, "customer", { body, mediaType: (media?.type as any) ?? null, mediaUrl: media?.url ?? null, externalId: m.id }, null);
  }
  for (const s of value.statuses ?? []) {
    await q(`UPDATE tx_messages SET delivery = ? WHERE external_id = ?`, [s.status, s.id]);
  }
  /* coexistence: messages staff sent from the WhatsApp Business app on the phone */
  for (const e of value.message_echoes ?? []) {
    const convId = await conversationForExternal("whatsapp", String(e.to), null, waToLocal(String(e.to)));
    await addMessage(convId, "staff", { body: e.text?.body ?? `[${e.type}]`, externalId: e.id }, null, { sendOut: false });
    await q(`UPDATE tx_conversations SET handled_by = 'staff', status = 'open' WHERE id = ?`, [convId]);
  }
}

async function handleMessaging(channel: "instagram" | "messenger", entry: any) {
  for (const ev of entry.messaging ?? []) {
    const msg = ev.message;
    if (!msg) continue;
    const userId = String(msg.is_echo ? ev.recipient.id : ev.sender.id);
    const convId = await conversationForExternal(channel, userId, null, null);
    const att = msg.attachments?.[0];
    const media = att?.payload?.url ? await saveRemoteMedia(att.payload.url, UPLOAD_DIR).catch(() => null) : null;
    if (msg.is_echo) {
      /* replies typed in Instagram / Messenger directly; our own sends are already stored */
      await addMessage(convId, "staff", { body: msg.text ?? null, externalId: msg.mid }, null, { sendOut: false });
      continue;
    }
    await addMessage(convId, "customer", { body: msg.text ?? (media ? null : att ? `[${att.type}]` : "[message]"), mediaType: (media?.type as any) ?? null, mediaUrl: media?.url ?? null, externalId: msg.mid }, null);
  }
}

export async function webhookRoutes(app: FastifyInstance) {
  registerOutbound("whatsapp", (conv, m) => sendWhatsApp(conv.phone ?? waToLocal(conv.external_id), { body: m.body, mediaType: m.media_type, mediaUrl: m.media_url }));
  registerOutbound("instagram", (conv, m) => sendMessengerOrInstagram(conv.external_id, { body: m.body, mediaType: m.media_type, mediaUrl: m.media_url }));
  registerOutbound("messenger", (conv, m) => sendMessengerOrInstagram(conv.external_id, { body: m.body, mediaType: m.media_type, mediaUrl: m.media_url }));
  setOtpSender(sendWhatsAppOtp);

  await app.register(async (sub) => {
    sub.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
      (req as Raw).rawBody = body as Buffer;
      try { done(null, JSON.parse((body as Buffer).toString("utf8") || "{}")); } catch (e) { done(e as Error); }
    });

    /* Meta checks the webhook once when it is connected */
    sub.get("/webhooks/meta", async (req, reply) => {
      const p = req.query as Record<string, string>;
      if (p["hub.mode"] === "subscribe" && config.META_VERIFY_TOKEN && p["hub.verify_token"] === config.META_VERIFY_TOKEN) return reply.type("text/plain").send(p["hub.challenge"]);
      /* P2-A13 (QA-3): the 403 used to be plain-text "forbidden" with
         no code — now the consistent JSON error shape. The Meta
         verification semantics are unchanged: still 403, and the
         success path above still returns the plain-text challenge. */
      return reply.status(403).send({ error: "forbidden", code: "forbidden" });
    });

    sub.post("/webhooks/meta", async (req, reply) => {
      /* P2-A13 (QA-3): the 401 used to be {error:"bad signature"}
         with NO code — now the consistent JSON error shape. */
      if (!verifySignature((req as Raw).rawBody, req.headers["x-hub-signature-256"])) return reply.status(401).send({ error: "bad signature", code: "bad_signature" });
      const b = req.body as any;
      try {
        if (b.object === "whatsapp_business_account") {
          for (const e of b.entry ?? []) for (const ch of e.changes ?? []) await handleWhatsApp(ch.value ?? {});
        } else if (b.object === "instagram" || b.object === "page") {
          for (const e of b.entry ?? []) await handleMessaging(b.object === "instagram" ? "instagram" : "messenger", e);
        }
      } catch (e) { req.log.error(e); }
      return reply.status(200).send("EVENT_RECEIVED"); // always 200 so Meta doesn't retry forever
    });
  });
}
