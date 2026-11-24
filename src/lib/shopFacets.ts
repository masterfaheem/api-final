/* ============================================================
   Shop facet counts — GET /catalog/products `facets`.
   20e (live test 15 Nov 2026): /shop showed "Core i5 (3)" while 4
   i5 laptops were listed. There is NO facet-count query in the API:
   the website's ShopFilterPanel counts from its OWN second fetch of
   /catalog/products?size=50 (a different Next.js fetch-cache entry,
   revalidate 15s, from the list fetch) — so any stock change inside
   that window (the 02:02 void restored the 7300) leaves the count
   disagreeing with the list. The fix is to return the counts in the
   SAME response as the list, computed over the SAME filtered row set
   (same WHERE + available > 0, no LIMIT), so count and list can
   never disagree. The website panel must use these instead of its
   second fetch (website worker's change — same response, no new call).
   The bucket parsers below mirror website/lib/shop.ts EXACTLY
   (cpuFamily / cpuGenNum / ramSize / storageSize / storageType /
   screenSize) so the API buckets match the website's list filter
   (postFilter uses the same functions) bucket for bucket.
============================================================ */

export const cpuFamily = (s: string | null): string | null => {
  const m = /Core\s+(i\d)/i.exec(s ?? "");
  if (m) return `Core ${m[1]}`;
  if (/Ryzen/i.test(s ?? "")) return "AMD Ryzen";
  return null;
};
export const cpuGenNum = (s: string | null): string | null => {
  const m = /(\d+)(?:st|nd|rd|th)\s*Gen/i.exec(s ?? "");
  return m ? m[1] : null;
};
export const ramSize = (s: string | null): string | null => {
  const m = /^(\d+)\s*GB/i.exec(s ?? "");
  return m ? m[1] : null;
};
export const storageSize = (s: string | null): string | null => {
  const m = /^(\d+)\s*(GB|TB)/i.exec(s ?? "");
  return m ? `${m[1]}${m[2].toUpperCase()}` : null;
};
export const storageType = (s: string | null): string | null => {
  if (/NVMe/i.test(s ?? "")) return "nvme";
  if (/SSD/i.test(s ?? "")) return "ssd";
  if (/HDD/i.test(s ?? "")) return "hdd";
  return null;
};
export const screenSize = (s: string | null): string | null => {
  const m = /^([\d.]+)/.exec(s ?? "");
  return m ? m[1] : null;
};

export interface ShopFacets {
  brand: Record<string, number>;
  cpu: Record<string, number>;
  gen: Record<string, number>;
  ram: Record<string, number>;
  storage: Record<string, number>;
  storageType: Record<string, number>;
  screen: Record<string, number>;
}

export interface FacetRow {
  brand?: string | null;
  cpu?: string | null;
  ram?: string | null;
  storage?: string | null;
  screen?: string | null;
}

/* Counts over exactly the rows given — the caller passes the same
   filtered set the list comes from, so every bucket is consistent
   with the listed items by construction. Values that parse to null
   (e.g. a CPU string with no "Core iX"/Ryzen) are not counted in
   that dimension — the same as the website panel, which never shows
   them as an option. */
export function facetCounts(rows: FacetRow[]): ShopFacets {
  const facets: ShopFacets = { brand: {}, cpu: {}, gen: {}, ram: {}, storage: {}, storageType: {}, screen: {} };
  const bump = (dim: keyof ShopFacets, key: string | null) => {
    if (key == null || key === "") return;
    facets[dim][key] = (facets[dim][key] ?? 0) + 1;
  };
  for (const r of rows) {
    bump("brand", r.brand ?? null);
    bump("cpu", cpuFamily(r.cpu ?? null));
    bump("gen", cpuGenNum(r.cpu ?? null));
    bump("ram", ramSize(r.ram ?? null));
    bump("storage", storageSize(r.storage ?? null));
    bump("storageType", storageType(r.storage ?? null));
    bump("screen", screenSize(r.screen ?? null));
  }
  return facets;
}
