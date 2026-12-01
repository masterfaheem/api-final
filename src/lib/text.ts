export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 180) || "item";
}

/* Pakistani mobile numbers to one shape: 03XXXXXXXXX. Returns null if not a mobile. */
export function normalizePhone(raw: string): string | null {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("0092")) d = d.slice(4);
  if (d.startsWith("92") && d.length === 12) d = d.slice(2);
  if (d.length === 10 && d.startsWith("3")) d = "0" + d;
  return /^03\d{9}$/.test(d) ? d : null;
}

/* Last-10-digits phone key (P2-A12, QA-3): the same rule orders.ts
   uses in findCustomerByPhone. Two spellings of the same number
   ("0300 1234567", "+92 300 1234567", "0300-1234567") share a key,
   so an exact-equality match never misses on formatting. Returns ""
   when fewer than 10 digits are present. */
export function phoneKey(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\D/g, "").slice(-10);
}

/* 1 Dec 2026 (Q3): catalog names imported from the old store carry an
   SEO tail — "Dell Latitude 5400 … – Price in Pakistan 2026". The tail
   belongs in the page <title>, not on cards, carts, orders or bills.
   This gives the plain product name; the SEO title adds it back. */
export function cleanProductName(name: string | null | undefined): string {
  const s = String(name ?? "").trim();
  const cut = s.replace(/\s*[–—|-]?\s*(laptop\s+)?price\s+in\s+pakistan(\s+\d{4})?\s*$/i, "").trim();
  return cut.length >= 4 ? cut : s;
}
/* 1 Dec 2026: the running year in Pakistan time (UTC+5), so on 1 Jan
   every title moves to the new year by itself — nothing to edit. */
export function currentYearPK(now: Date = new Date()): number {
  return new Date(now.getTime() + 5 * 3600 * 1000).getUTCFullYear();
}
/* A year written next to "Pakistan" in a saved SEO title or description
   ("Price in Pakistan 2026") is shown as the running year. Other years
   (a model year, a date) are left alone. */
export function withCurrentYear(text: string | null | undefined, now: Date = new Date()): string | null {
  if (text == null) return null;
  return String(text).replace(/(pakistan[\s,–—-]*)(20\d\d)\b/gi, (_m, pre: string) => `${pre}${currentYearPK(now)}`);
}
export function seoProductTitle(name: string | null | undefined, now: Date = new Date()): string {
  return `${cleanProductName(name)} – Price in Pakistan ${currentYearPK(now)} | TechnoX`;
}
