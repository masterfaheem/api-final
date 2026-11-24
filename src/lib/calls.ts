import type { Server, Socket } from "socket.io";
import { config } from "../config.js";
import { q } from "../db.js";

/* ============================================================
   VOICE / VIDEO CALLS

   The customer presses call in the website widget or the phone
   app; every signed-in CRM screen rings; whoever answers first
   gets the call and the rest stop ringing.

   This server only carries the setup — who is calling, the SDP
   offer and answer, and the ICE candidates. The audio and video
   go straight from one device to the other over WebRTC and never
   pass through here, so a call costs no bandwidth on this box
   and nothing is recorded.

   The protocol is the one the website's CallClient (and so the
   phone app, which runs that same page in a WebView) already
   speaks — this is the other half of it:

     in   call:start   {conversationId, kind}  -> {ok, callId, iceServers}
     in   call:accept  {callId}                -> {ok, iceServers}
     in   call:decline {callId}
     in   call:end     {callId, failed}
     in   call:signal  {callId, data}
     out  call:incoming {callId, conversationId, kind, from, name}
     out  call:accepted {callId}
     out  call:signal   {callId, data}
     out  call:ended    {callId, reason}
     out  call:taken    {callId}   (to the staff who did not answer)
     out  call:over     {callId}   (stop ringing, no message)
============================================================ */

const RING_SECONDS = 45;

export type CallKind = "voice" | "video";

interface Live {
  id: number;
  conversationId: number;
  kind: CallKind;
  /* the socket that started the call, and the one that answered */
  caller: string;
  callee: string | null;
  startedBy: "customer" | "staff";
  answeredAt: number | null;
  ringTimer: ReturnType<typeof setTimeout> | null;
  /* Tester #18: signals sent before the answer are held here and
     delivered the moment someone answers (was: silently dropped,
     so a caller that offered early sat on "Calling…"). */
  early: unknown[];
  /* Tester #20: a dropped socket (Wi-Fi ↔ mobile switch) gets a grace
     window to come back with call:rejoin before the call ends. */
  graceTimer: ReturnType<typeof setTimeout> | null;
}
const REJOIN_GRACE_MS = 20_000;
const MAX_EARLY_SIGNALS = 60;

/* calls that are ringing or connected right now, by call id */
const live = new Map<number, Live>();

/* What the browsers should use to find a path to each other.

   STUN alone works for most people. Roughly a quarter of mobile
   networks in Pakistan sit behind a carrier NAT that STUN cannot
   get through, and those calls need a TURN server to relay the
   media — set TURN_URL / TURN_USER / TURN_PASS and they connect
   too. Without TURN those particular calls simply fail to
   connect rather than connecting badly. */
export function iceServers(): { urls: string | string[]; username?: string; credential?: string }[] {
  const list: { urls: string | string[]; username?: string; credential?: string }[] = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  const url = (config.TURN_URL || "").trim();
  if (url) {
    list.push({
      urls: url.split(",").map((u) => u.trim()).filter(Boolean),
      username: (config.TURN_USER || "").trim() || undefined,
      credential: (config.TURN_PASS || "").trim() || undefined,
    });
  }
  return list;
}

async function setStatus(id: number, status: string, extra: Record<string, unknown> = {}) {
  const sets = ["status = ?"];
  const vals: unknown[] = [status];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); vals.push(v); }
  vals.push(id);
  if (id < 0) return;   // this call was never written down
  try {
    await q(`UPDATE tx_calls SET ${sets.join(", ")} WHERE id = ?`, vals);
  } catch (e) {
    /* history is worth having but never worth dropping a live call
       for: an un-migrated or unreachable database just means the
       call does not appear in the log */
    console.error("call: could not update the call record", (e as Error)?.message);
  }
}

function clearRing(c: Live) {
  if (c.ringTimer) { clearTimeout(c.ringTimer); c.ringTimer = null; }
  if (c.graceTimer) { clearTimeout(c.graceTimer); c.graceTimer = null; }
}

/* Ends a call wherever it got to, tells both sides once, and
   forgets it. Safe to call twice. */
async function finish(io: Server, id: number, reason: string, status: string) {
  const c = live.get(id);
  if (!c) return;
  live.delete(id);
  clearRing(c);
  const seconds = c.answeredAt ? Math.max(0, Math.round((Date.now() - c.answeredAt) / 1000)) : 0;
  io.to(c.caller).emit("call:ended", { callId: id, reason });
  if (c.callee) io.to(c.callee).emit("call:ended", { callId: id, reason });
  /* whoever was still ringing should stop, with no "call ended"
     notice — from their side nothing happened */
  if (c.startedBy === "customer") { io.to("staff").emit("call:over", { callId: id }); io.to("ring").emit("call:ring_stop", { callId: id }); }
  else io.to(`conv:${c.conversationId}`).emit("call:over", { callId: id });
  await setStatus(id, status, { ended_at: new Date(), seconds });
}

/* The name the person answering sees while it rings. */
async function callerName(conversationId: number): Promise<string> {
  try {
    const rows = await q<{ name: string | null; phone: string | null }[]>(
      `SELECT customer_name AS name, customer_phone AS phone
         FROM tx_conversations WHERE id = ? LIMIT 1`,
      [conversationId]
    );
    const r = rows[0];
    return (r?.name || "").trim() || (r?.phone || "").trim() || "Website visitor";
  } catch {
    return "Website visitor";
  }
}

export function attachCalls(io: Server, socket: Socket) {
  const isStaff = () => socket.rooms.has("staff");
  const inConv = (conversationId: number) => socket.rooms.has(`conv:${conversationId}`);

  /* ---------- start ---------- */
  socket.on("call:start", async (p: { conversationId: number; kind: CallKind }, ack?: (r: unknown) => void) => {
    try {
      const conversationId = Number(p?.conversationId);
      const kind: CallKind = p?.kind === "video" ? "video" : "voice";
      const staff = isStaff();
      /* you may only call from a chat you are in: the customer from
         their own conversation, staff from the staff room */
      if (!Number.isFinite(conversationId) || conversationId <= 0 || (!staff && !inConv(conversationId))) {
        ack?.({ ok: false, error: "This chat cannot start a call." });
        return;
      }
      /* one call at a time per conversation */
      for (const c of live.values()) {
        if (c.conversationId === conversationId) {
          ack?.({ ok: false, error: "A call is already running in this chat." });
          return;
        }
      }

      /* The call itself needs nothing from the database — the two
         devices talk directly. The row is for the history, so a
         database that is missing the table, or simply down, must
         not stop a customer reaching the shop. Negative ids never
         clash with real rows. */
      let id = 0;
      try {
        const res = await q<{ insertId: number }>(
          `INSERT INTO tx_calls (conversation_id, kind, started_by, status) VALUES (?, ?, ?, 'ringing')`,
          [conversationId, kind, staff ? "staff" : "customer"]
        );
        id = Number((res as unknown as { insertId: number }).insertId) || 0;
      } catch (e) {
        console.error("call: could not record the call, carrying on without history", (e as Error)?.message);
        id = 0;
      }
      if (!id) id = -Date.now();

      const rec: Live = {
        id, conversationId, kind,
        caller: socket.id, callee: null,
        startedBy: staff ? "staff" : "customer",
        answeredAt: null, ringTimer: null, early: [], graceTimer: null,
      };
      live.set(id, rec);

      const name = staff ? "Techno X" : await callerName(conversationId);
      const payload = { callId: id, conversationId, kind, from: staff ? "staff" : "customer", name };
      /* ring the other side: every signed-in CRM screen, or the
         customer's own chat */
      if (staff) io.to(`conv:${conversationId}`).emit("call:incoming", payload);
      else {
        io.to("staff").emit("call:incoming", payload);
        /* 18 Nov 2026: the CRM sign-in screen rings too. The "ring" room
           needs no login, so it gets only that a call is ringing and its
           kind — never the customer's name, number or chat. */
        io.to("ring").emit("call:ring", { callId: id, kind });
      }

      rec.ringTimer = setTimeout(() => { void finish(io, id, "missed", "missed"); }, RING_SECONDS * 1000);
      ack?.({ ok: true, callId: id, iceServers: iceServers() });
    } catch {
      ack?.({ ok: false, error: "Could not start the call." });
    }
  });

  /* ---------- answer (first one wins) ---------- */
  socket.on("call:accept", async (p: { callId: number }, ack?: (r: unknown) => void) => {
    const id = Number(p?.callId);
    const c = live.get(id);
    if (!c) { ack?.({ ok: false, error: "That call has ended." }); return; }
    if (c.callee) { ack?.({ ok: false, error: "A colleague answered this call." }); return; }
    /* only the side being rung may answer */
    const allowed = c.startedBy === "customer" ? isStaff() : inConv(c.conversationId);
    if (!allowed) { ack?.({ ok: false, error: "This screen cannot answer that call." }); return; }

    c.callee = socket.id;
    c.answeredAt = Date.now();
    clearRing(c);

    /* everyone else stops ringing and is told why */
    if (c.startedBy === "customer") { socket.to("staff").emit("call:taken", { callId: id }); io.to("ring").emit("call:ring_stop", { callId: id }); }

    io.to(c.caller).emit("call:accepted", { callId: id });
    /* hand over anything the caller sent while it was ringing */
    for (const data of c.early.splice(0)) io.to(socket.id).emit("call:signal", { callId: id, data });
    const userId = Number((socket.data as { userId?: number })?.userId) || null;
    await setStatus(id, "live", { answered_at: new Date(), answered_by: userId });
    ack?.({ ok: true, iceServers: iceServers() });
  });

  /* ---------- the setup messages the two browsers exchange ---------- */
  socket.on("call:signal", (p: { callId: number; data: unknown }, ack?: (r: unknown) => void) => {
    const c = live.get(Number(p?.callId));
    if (!c) { ack?.({ ok: false, error: "That call has ended." }); return; }
    /* a signal only ever goes to the other end of this call, never
       into a room: nobody else is part of the conversation */
    if (socket.id === c.caller && !c.callee) {
      if (c.early.length < MAX_EARLY_SIGNALS) c.early.push(p?.data);
      ack?.({ ok: true, queued: true });
      return;
    }
    const other = socket.id === c.caller ? c.callee : socket.id === c.callee ? c.caller : null;
    if (!other) { ack?.({ ok: false, error: "You are not part of this call." }); return; }
    io.to(other).emit("call:signal", { callId: c.id, data: p?.data });
    ack?.({ ok: true });
  });

  /* Tester #20: after a network switch the phone reconnects with a new
     socket id. It asks to rejoin its call; the same permission rule as
     answering applies (staff side: a staff socket; customer side: a
     socket in that conversation). The other end is told so it can
     restart ICE. */
  socket.on("call:rejoin", (p: { callId: number }, ack?: (r: unknown) => void) => {
    const c = live.get(Number(p?.callId));
    if (!c || !c.answeredAt) { ack?.({ ok: false, error: "That call has ended." }); return; }
    const staffSide = (c.startedBy === "staff") ? "caller" : "callee";
    const mySide: "caller" | "callee" | null = isStaff() ? staffSide : inConv(c.conversationId) ? (staffSide === "caller" ? "callee" : "caller") : null;
    if (!mySide) { ack?.({ ok: false, error: "This screen cannot rejoin that call." }); return; }
    if (c.graceTimer) { clearTimeout(c.graceTimer); c.graceTimer = null; }
    if (mySide === "caller") c.caller = socket.id; else c.callee = socket.id;
    const other = mySide === "caller" ? c.callee : c.caller;
    if (other) io.to(other).emit("call:peer_rejoined", { callId: c.id });
    ack?.({ ok: true, iceServers: iceServers(), role: mySide });
  });

  /* ---------- hang up ---------- */
  socket.on("call:decline", async (p: { callId: number }) => {
    const c = live.get(Number(p?.callId));
    if (!c || c.callee) return;      // already answered somewhere else
    const allowed = c.startedBy === "customer" ? isStaff() : inConv(c.conversationId);
    if (!allowed) return;
    await finish(io, c.id, "declined", "declined");
  });

  socket.on("call:end", async (p: { callId: number; failed?: boolean }) => {
    const c = live.get(Number(p?.callId));
    if (!c) return;
    if (socket.id !== c.caller && socket.id !== c.callee) return;
    const failed = !!p?.failed;
    await finish(io, c.id, failed ? "failed" : "ended", failed ? "failed" : c.answeredAt ? "ended" : "missed");
  });

  /* A closed tab, a dead network or a locked phone ends the call the
     same way hanging up does — otherwise the other side sits there
     listening to silence. */
  socket.on("disconnect", () => {
    for (const c of [...live.values()]) {
      if (c.caller === socket.id || c.callee === socket.id) {
        /* a connected call gets REJOIN_GRACE_MS to come back (network
           switch); a ringing one ends at once as before */
        if (c.answeredAt) {
          if (c.graceTimer) continue;
          const who = c.caller === socket.id ? "caller" : "callee";
          const other = who === "caller" ? c.callee : c.caller;
          if (other) io.to(other).emit("call:peer_reconnecting", { callId: c.id });
          c.graceTimer = setTimeout(() => {
            const cur = live.get(c.id);
            if (cur && (who === "caller" ? cur.caller : cur.callee) === socket.id) void finish(io, c.id, "ended", "ended");
          }, REJOIN_GRACE_MS);
        } else {
          void finish(io, c.id, "missed", "missed");
        }
      }
    }
  });
}

/* for tests */
export function _liveCalls() { return live; }
