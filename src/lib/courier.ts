/* ============================================================
   Courier tracking links — 21 Dec 2026 (Faheem: TCS, CN number +
   tracking link, no booking API). A known courier + CN gives the
   courier's own tracking page; otherwise null.
============================================================ */
export function courierTrackUrl(courier: string | null | undefined, cn: string | null | undefined): string | null {
  const c = String(courier || "").trim().toLowerCase();
  const n = String(cn || "").trim();
  if (!n || /^pickup-/i.test(n)) return null;
  if (c === "tcs" || c.startsWith("tcs ")) return `https://www.tcsexpress.com/track/${encodeURIComponent(n)}`;
  return null;
}
