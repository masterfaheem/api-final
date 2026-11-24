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
