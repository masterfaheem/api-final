import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { config, corsOrigins } from "../config.js";
import { q } from "../db.js";
import { loadAccess, can } from "./auth.js";
import { setIO, markDeliveredOnStaffJoin, markSeen } from "./chat.js";
import { staffConnected, staffDisconnected, getStaffPresence } from "./presence.js";
import { attachCalls } from "./calls.js";

/* Live updates. Customers join their own chat with its token; staff
   (CRM login with inbox.reply) join the shared "staff" room. */
export function attachRealtime(app: FastifyInstance) {
  const io = new Server(app.server, { cors: { origin: corsOrigins(), credentials: true }, path: "/socket.io" });
  setIO(io);
  io.on("connection", (socket) => {
    /* voice / video call setup for this socket; which calls it may
       start or answer depends on the rooms it joins below */
    attachCalls(io, socket);
    socket.on("join_chat", async (p: { conversationId: number; token: string }, ack?: (r: unknown) => void) => {
      const [c] = await q<any[]>(`SELECT customer_token FROM tx_conversations WHERE id = ?`, [Number(p?.conversationId)]);
      /* F-07 (QA-3): timingSafeEqual throws on unequal buffer lengths —
         check both sides first so a malformed token just fails the join. */
      const ok = !!c?.customer_token && typeof p.token === "string" && p.token.length === 32 && String(c.customer_token).length === 32 &&
        crypto.timingSafeEqual(Buffer.from(p.token), Buffer.from(c.customer_token));
      if (ok) socket.join(`conv:${p.conversationId}`);
      ack?.({ ok });
    });
    /* CRM sign-in screen: hears that a customer call is ringing and when
       it stops (see calls.ts) — no names, no chats, no way to answer. */
    socket.on("join_ring", (_p: unknown, ack?: (r: unknown) => void) => { socket.join("ring"); ack?.({ ok: true }); });
    socket.on("join_staff", async (p: { token: string }, ack?: (r: unknown) => void) => {
      let ok = false;
      /* kept outside the try so the call code below can record who
         answered a call on this socket */
      let userId: number | null = null;
      try {
        const d = jwt.verify(p.token, config.JWT_SECRET) as { userId: number };
        const live = await q<any[]>(`SELECT 1 FROM sessions WHERE user_id = ? AND token = ? AND (expires_at IS NULL OR expires_at > NOW())`, [d.userId, p.token]);
        const a = live.length ? await loadAccess(d.userId) : null;
        ok = can(a, "inbox.reply");
        if (ok) userId = d.userId;
      } catch { ok = false; }
      if (ok) {
        socket.join("staff"); socket.data.isStaff = true; socket.data.userId = userId; staffConnected(socket.id);
        /* v6: presence is live now — the website header/hero read it as
           "online / last seen …" (the widget listened for this event all
           along, but nothing ever emitted it, so the header never moved). */
        io.emit("shop_presence", getStaffPresence());
        /* Delivery state (B2): staff are now here, so every 'sent' customer
           message in every open conversation has reached them — flip them
           to 'delivered' (one event per conversation). Fire-and-forget:
           the helper never throws and a missed transition must not delay
           the join ack. */
        void markDeliveredOnStaffJoin();
      }
      ack?.({ ok });
    });
    socket.on("typing", (p: { conversationId: number; who: string }) => {
      if (socket.rooms.has(`conv:${p.conversationId}`) || socket.rooms.has("staff")) socket.to(`conv:${p.conversationId}`).to("staff").emit("typing", p);
    });
    /* Read receipts (WhatsApp parity, 12 Nov 2026): whoever has read up to
       message N says so, the server persists the high-water mark and tells
       the other side so their ticks advance. Who you are comes from the
       room you joined, not from the payload — a customer socket can only
       mark its own conversation seen, a staff socket any conversation.
       A missed receipt (DB down, migration 008 not applied yet) must
       never break the socket, so every failure is swallowed here. */
    socket.on("seen", async (p: { conversationId: number; upTo: number }) => {
      try {
        const convId = Number(p?.conversationId);
        const upTo = Number(p?.upTo);
        if (!Number.isFinite(convId) || !Number.isFinite(upTo) || upTo <= 0) return;
        const isCustomer = socket.rooms.has(`conv:${convId}`);
        const isStaff = socket.rooms.has("staff");
        if (!isCustomer && !isStaff) return;
        const who = isStaff && !isCustomer ? "staff" : "customer";
        await markSeen(convId, who, upTo);
        io.to(`conv:${convId}`).emit("seen", { who, upTo });
        io.to("staff").emit("seen", { conversationId: convId, who, upTo });
      } catch { /* read receipts are best-effort; the chat itself must keep working */ }
    });
    socket.on("disconnect", () => {
      if (socket.data.isStaff) {
        staffDisconnected(socket.id);
        io.emit("shop_presence", getStaffPresence());
      }
    });
  });
  app.addHook("onClose", async () => { setIO(null); await new Promise<void>((r) => io.close(() => r())); });
  return io;
}
