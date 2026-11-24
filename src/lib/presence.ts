import { q } from "../db.js";

/* Staff presence, kept in memory on this process: how many staff sockets
   are connected right now, and when the last one left. The website widget
   reads it as "online / last seen …" (GET /chat/conversations/:id).
   NOTE: this is per-process state. The live API runs as a single lsnode
   process, so one copy is the truth; if the API ever runs behind a
   multi-process balancer, presence must move to a shared store.

   FIX ROUND 3 (14 Nov 2026): the "last seen" stamp used to live ONLY
   in memory, so an API restart wiped it and the CRM pill showed bare
   "Team offline" with no time until a staff socket connected AND
   disconnected again. It is now persisted in tx_staff_presence
   (migration 026, one row, id = 1): every last-staff disconnect writes
   it through, and the value is hydrated into memory at boot. The public
   GET /chat/presence route reads lastSeen from the DB on each request
   (getStaffPresenceLive) with the in-memory stamp as fallback, so a
   fresh process answers with the pre-restart last-seen instead of
   null. getStaffPresence() stays synchronous — the socket emits and
   the v7 test need a sync snapshot — and returns the (hydrated)
   in-memory value. Every DB touch here is best-effort: a missing table
   (pre-026 DB) or a DB hiccup degrades to memory, never a 500 and
   never a broken socket. */
const staffSockets = new Set<string>();
let lastStaffSeenAt: string | null = null;

/* UTC "YYYY-MM-DD HH:MM:SS" for a DATETIME column (the DB session is
   UTC — see src/db.ts — so a UTC wall-clock string round-trips
   exactly, the same convention as the rest of the API). */
function utcDatetime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/* Persist the stamp. Async helper that never throws to its caller: the
   disconnect path must never break because the DB write failed, and a
   bare `q(...).catch(...)` would throw synchronously when q is a mock
   returning undefined (see test/chat-v7.test.ts). */
async function persistLastSeen(at: Date): Promise<void> {
  try {
    await q(`INSERT INTO tx_staff_presence (id, last_seen_at) VALUES (1, ?) ON DUPLICATE KEY UPDATE last_seen_at = VALUES(last_seen_at)`, [utcDatetime(at)]);
  } catch { /* presence is best-effort; the in-memory stamp still answers this process */ }
}

/* Boot hydration: fill the in-memory stamp from the persisted row so
   the sync snapshot (socket emits, conversation route) is truthful
   from the first request after a restart. Runs once at import. */
async function hydrateLastSeen(): Promise<void> {
  try {
    const [r] = await q<any[]>(`SELECT last_seen_at FROM tx_staff_presence WHERE id = 1`);
    if (r?.last_seen_at) lastStaffSeenAt = new Date(r.last_seen_at).toISOString();
  } catch { /* table missing (pre-026 DB) or DB down — memory stays null, the route falls back the same way */ }
}
void hydrateLastSeen();

export function staffConnected(socketId: string) {
  staffSockets.add(socketId);
}

export function staffDisconnected(socketId: string) {
  if (staffSockets.delete(socketId) && staffSockets.size === 0) {
    const at = new Date();
    lastStaffSeenAt = at.toISOString();
    void persistLastSeen(at);
  }
}

export function getStaffPresence(): { online: boolean; lastSeen: string | null } {
  return { online: staffSockets.size > 0, lastSeen: lastStaffSeenAt };
}

/* The DB-backed read for the public route: the persisted stamp, or the
   in-memory stamp when the DB has no row yet / the table is missing /
   the read fails. */
async function getPersistedLastSeen(): Promise<string | null> {
  try {
    const [r] = await q<any[]>(`SELECT last_seen_at FROM tx_staff_presence WHERE id = 1`);
    if (r?.last_seen_at) return new Date(r.last_seen_at).toISOString();
  } catch { /* fall through to memory */ }
  return lastStaffSeenAt;
}

export async function getStaffPresenceLive(): Promise<{ online: boolean; lastSeen: string | null }> {
  return { online: staffSockets.size > 0, lastSeen: await getPersistedLastSeen() };
}
