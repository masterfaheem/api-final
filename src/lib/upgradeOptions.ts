/* 4 Dec 2026: per-laptop upgrade limits set in the CRM's Laptop setup.
   tx_product_addons may carry ram_upgrade / ssd_upgrade / ram_max_gb /
   ssd_sizes (added by the CRM); older rows without them fall back to
   upgrades_enabled and the full price list. Used by the product page
   and by checkout, so both offer and accept exactly the same choices. */
type Opt = { size: string; price: number };
const gb = (s: string) => {
  const m = /^(\d+)\s*(GB|TB)$/i.exec(String(s).trim());
  return m ? Number(m[1]) * (m[2].toUpperCase() === "TB" ? 1024 : 1) : NaN;
};
/* 7 Dec 2026 (Faheem): the price list is the price of the RAM stick / SSD
   itself (8GB Rs 8,000, 16GB Rs 15,000) — the same price the CRM bills the
   part at. An upgrade REPLACES the laptop's own part, which comes back to
   our stock, so the customer pays the difference: new part − current part.
   base = the laptop's default parts from the CRM's Laptop setup. */
export type BaseParts = { ramGb: number | null; ramValue: number; ssdGb: number | null; ssdValue: number };
export async function baseParts(rows: (sql: string, params: unknown[]) => Promise<any[]>, productId: number): Promise<BaseParts | null> {
  try {
    const r = (await rows(
      `SELECT b.ram_qty, b.onboard_ram_gb, rs.size_gb AS ram_gb, rp.sale_price AS ram_price, ss.size_gb AS ssd_gb, sp.sale_price AS ssd_price,
              b.ram_product_id, b.ssd_product_id
         FROM crm_product_bundles b
         LEFT JOIN products rp ON rp.id = b.ram_product_id LEFT JOIN crm_product_specs rs ON rs.product_id = b.ram_product_id
         LEFT JOIN products sp ON sp.id = b.ssd_product_id LEFT JOIN crm_product_specs ss ON ss.product_id = b.ssd_product_id
        WHERE b.product_id = ? LIMIT 1`,
      [productId]
    ))[0];
    if (!r) return null;
    const qty = Math.max(1, Number(r.ram_qty) || 1);
    return {
      ramGb: r.ram_product_id || Number(r.onboard_ram_gb) ? (Number(r.onboard_ram_gb) || 0) + (Number(r.ram_gb) || 0) * (r.ram_product_id ? qty : 0) : null,
      ramValue: r.ram_product_id ? (Number(r.ram_price) || 0) * qty : 0,
      ssdGb: r.ssd_product_id ? Number(r.ssd_gb) || null : null,
      ssdValue: r.ssd_product_id ? Number(r.ssd_price) || 0 : 0,
    };
  } catch {
    return null; /* no CRM laptop setup tables on this database */
  }
}
export function upgradeOptions(ad: any, prices: { ram: Opt[]; ssd: Opt[] }, base: BaseParts | null = null): { ram: Opt[]; ssd: Opt[] } | null {
  if (!ad) return null;
  const on = !!Number(ad.upgrades_enabled);
  const ramOn = ad.ram_upgrade === undefined || ad.ram_upgrade === null ? on : !!Number(ad.ram_upgrade);
  const ssdOn = ad.ssd_upgrade === undefined || ad.ssd_upgrade === null ? on : !!Number(ad.ssd_upgrade);
  const ramMax = Number(ad.ram_max_gb) || null;
  const ssdSizes = ad.ssd_sizes ? String(ad.ssd_sizes).split(",").map((x) => x.trim().toUpperCase()).filter(Boolean) : null;
  /* only bigger than what the laptop has, priced as the difference */
  const net = (list: Opt[], haveGb: number | null, haveValue: number) =>
    list
      .filter((o) => haveGb == null || gb(o.size) > haveGb)
      .map((o) => ({ size: o.size, price: Math.max(0, Math.round(Number(o.price) - haveValue)) }))
      .filter((o) => o.price > 0);
  const ram = ramOn ? net(prices.ram.filter((o) => !ramMax || gb(o.size) <= ramMax), base?.ramGb ?? null, base?.ramValue ?? 0) : [];
  const ssd = ssdOn ? net(prices.ssd.filter((o) => !ssdSizes || ssdSizes.includes(String(o.size).trim().toUpperCase())), base?.ssdGb ?? null, base?.ssdValue ?? 0) : [];
  return ram.length || ssd.length ? { ram, ssd } : null;
}
