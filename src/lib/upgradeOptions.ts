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
export function upgradeOptions(ad: any, prices: { ram: Opt[]; ssd: Opt[] }): { ram: Opt[]; ssd: Opt[] } | null {
  if (!ad) return null;
  const on = !!Number(ad.upgrades_enabled);
  const ramOn = ad.ram_upgrade === undefined || ad.ram_upgrade === null ? on : !!Number(ad.ram_upgrade);
  const ssdOn = ad.ssd_upgrade === undefined || ad.ssd_upgrade === null ? on : !!Number(ad.ssd_upgrade);
  const ramMax = Number(ad.ram_max_gb) || null;
  const ssdSizes = ad.ssd_sizes ? String(ad.ssd_sizes).split(",").map((x) => x.trim().toUpperCase()).filter(Boolean) : null;
  const ram = ramOn ? prices.ram.filter((o) => !ramMax || gb(o.size) <= ramMax) : [];
  const ssd = ssdOn ? prices.ssd.filter((o) => !ssdSizes || ssdSizes.includes(String(o.size).trim().toUpperCase())) : [];
  return ram.length || ssd.length ? { ram, ssd } : null;
}
