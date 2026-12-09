import { config } from "../config.js";
import { q } from "../db.js";
import { safeJson } from "./safeJson.js";
import { DEFAULT_VALUATION_RULES, type ValuationRules } from "./valuation.js";

/* Owner-editable business rules (admin > settings). Defaults until changed. */
export const DEFAULTS = {
  reseller: { deliveryBonus: 1000, maxMarginPercent: 20, holdDays: 7, minPayout: 2000 },
  /* Design v3.0 (§12) rewards. OLD values, 13 Nov 2026: pointsPer100 1,
     rupeesPerPoint 1, referralPoints 1000, firstOrderDiscount 1500,
     maxRedeemPercent 50 — pointsPer100, rupeesPerPoint and
     referralPoints ALREADY matched the doc (1 pt per Rs 100 spent,
     1 pt = Rs 1 off, 1,000 pts per successful referral). NEW in
     v3: sellPoints 500 (sell a laptop), reviewPoints 100 (write a
     review), referralFriendDiscount 1000 (friend gets Rs 1,000 off
     their first laptop — separate from firstOrderDiscount 1500,
     which is the doc §7/§13 app first-purchase offer), and the
     Silver/Gold tier thresholds (the doc names the tiers but sets
     NO thresholds — 1,000 / 5,000 lifetime Coins are placeholders
     for the team to confirm). */
  rewards: { pointsPer100: 1, rupeesPerPoint: 1, firstOrderDiscount: 1500, referralPoints: 1000, maxRedeemPercent: 50,
    sellPoints: 500, reviewPoints: 100, referralFriendDiscount: 1000, tierSilverAt: 1000, tierGoldAt: 5000 },
  gpt: { ownerNumbers: [] as string[] },
  /* Bank details shown at checkout and in chat (Faheem, 9 Nov 2026).
     There is NO cash on delivery: customers pay here, then send the
     payment screenshot in the chat. */
  payment: {
    bankName: "Bank Alfalah", accountTitle: "TECHNO X LAPTOPS & SMART DEVICES",
    accountNumber: "01611009271845", iban: "PK75ALFH0161001009271845",
  },
  /* RAM / SSD upgrade price list (global; per-laptop extensive-warranty
     prices live in tx_product_addons). Team-editable from the dashboard. */
  addons: {
    ram: [{ size: "8GB", price: 8000 }, { size: "16GB", price: 15000 }, { size: "32GB", price: 30000 }] as { size: string; price: number }[],
    ssd: [{ size: "512GB", price: 8000 }, { size: "1TB", price: 24000 }] as { size: string; price: number }[],
    /* Brief round 1 (B15, 13 Nov 2026): the TechnoX Extensive Warranty is
       a FLAT price for every laptop — 6 months Rs 2,999, 12 months
       Rs 5,999 — regardless of any per-product price/percent stored in
       tx_product_addons (live rows still carry 6%/12% percents, e.g.
       HP 840 G7 Rs 4,500/9,000, Dell 5550 Rs 9,420/18,840). The team
       changes these two numbers in the dashboard (admin settings >
       addons); per-product warranty_enabled on/off still gates the offer. */
    warranty6m: 2999,
    warranty12m: 5999,
    /* 9 Dec 2026 (Faheem): by default the warranty is a PERCENT of the
       laptop's sale price — 6 months 5%, 12 months 10% — so a costlier
       laptop pays more for longer cover. "flat" = the two prices above.
       Team-editable in the CRM (Products > Pricing & Offers). */
    warrantyMode: "percent" as "percent" | "flat",
    warranty6mPct: 5,
    warranty12mPct: 10,
  },
  /* Trade-in estimate: % deducted from the backend purchase price.
     A perfect laptop loses bestPercent; an 8/10 with a weak battery
     loses worstPercent. Team can set both in the dashboard.
     NOTE: the Design v3.0 valuation engine (lib/valuation.ts,
     `valuation` key below) prices off the MARKET RESALE price and
     is the doc §11 replacement for this rule set. This old key is
     kept because POST /trade-ins and the admin match/final flow
     still run on it — do not remove until that flow is migrated. */
  tradein: { bestPercent: 15, worstPercent: 30, weakBatteryBelow: 80,
    /* PDF re-audit (§10): trade-in review SLA — review within 2h,
       10am–8pm. review_due_at on submission is submitted + this many
       hours; the hours are staff display (no enforcement sweep). */
    reviewSlaHours: 2, reviewHoursStart: "10:00", reviewHoursEnd: "20:00" },
  /* PDF re-audit: admin-managed warranty rules (CRM Warranty Rules
     module). Coverage text is the standing promise (100-day warranty
     on every laptop, from delivery); claimSlaHours is NULL until the
     team sets it — no SLA hours are published anywhere, so none is
     invented here. claimFormFields mirrors the fields the support /
     warranty claim already collects (model, invoice, purchase date,
     issue). Per-model exceptions are free-text overrides. */
  warranty: {
    coverageText: "Every laptop carries a 100-day warranty from delivery. If it fails within 100 days, we repair or replace it free.",
    claimSlaHours: null as number | null,
    claimFormFields: ["invoice", "model", "purchaseDate", "issue"] as string[],
    exceptions: [] as { model: string; note: string }[],
  },
  /* Design v3.0 (§11) valuation rules — the team-editable rule
     table for the valuation engine. A stored row REPLACES each
     sub-object wholesale (getSetting merges top-level keys only),
     so the dashboard must send complete sub-objects. Every change
     is logged to tx_settings_history (migration 015) via
     setSetting below. */
  valuation: DEFAULT_VALUATION_RULES as ValuationRules,
  /* Design v3.0 (§10) inspection visit slots. DEFAULTS ARE THE
     DOC'S EXAMPLE — the "Book shop visit" screen shows Day Sat 14 /
     Sun 15 / Mon 16 / Tue 17 and Time 12:00 pm / 2:00 pm / 3:30 pm /
     5:00 pm / 6:30 pm / 8:00 pm. Those example slots are NOT
     confirmed shop hours. The team must confirm real hours before
     customers book (admin settings > inspection key). */
  /* 25 Nov 2026 (Faheem): visits only inside shop hours —
     Mon–Sat 11:00 AM–11:00 PM, Sunday 2:00–7:00 PM. Every day is
     open; phase2.ts drops any time outside that day's hours. */
  inspection: { days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], times: ["11:00", "12:30", "14:00", "15:30", "17:00", "18:30", "20:00", "21:30"] },
  /* AI assistant behaviour. The team controls it: on/off, how long it
     waits before replying (~1s feels human), and the exact words it
     uses when it cannot answer and hands the chat to staff. */
  bot: {
    enabled: true, delayMs: 1000, instructions: "",
    /* 24 Nov 2026 — the owner "trains" the assistant from the CRM
       (Settings > AI & chat):
       - showList: true = the assistant lists matching laptops itself
         (old behaviour); false = it asks the customer's workload and
         budget, then hands the chat to the Sales team to share the
         best options (qualifiedText).
       - askText / qualifiedText: the exact words for those two steps
         (empty = built-in wording).
       - faqs: the owner's own answers — when a customer message
         contains any of the keywords, the assistant replies with the
         answer (checked before the built-in answers). */
    showList: true, askText: "", qualifiedText: "",
    faqs: [] as { keywords: string; answer: string }[],
  },
  site: {
    announcement: "100-day warranty on every laptop · Pay by bank transfer, delivery all over Pakistan",
    phone: "0322-4350505", whatsapp: "03224350505",
    address: "Shop M-18, M-19, M-20, Siddiq Trade Center, Gulberg II, Lahore",
    menu: [{ label: "Laptops", href: "/shop" }, { label: "Arriving soon", href: "/arriving" }, { label: "Sell or exchange", href: "/p/trade-in" }, { label: "Repairs", href: "/p/repairs" }, { label: "Become a reseller", href: "/resellers" }] as { label: string; href: string }[],
    banners: [{ title: "Tested laptops. Real warranty.", subtitle: "Every unit checked by our technicians, with photos of the exact laptop", href: "/shop", image: "" }] as { title: string; subtitle?: string; href: string; image?: string }[],
  },
};
export type Settings = typeof DEFAULTS;

/* Brief round 1 (B15): the flat Extensive Warranty prices (see DEFAULTS
   above). A stored settings row that predates these keys still merges
   with the defaults in getSetting(), so the flat prices always apply. */
export function warrantyPrice(months: 6 | 12, addons: Settings["addons"], laptopPrice?: number | null): number {
  const base = Number(laptopPrice);
  if ((addons.warrantyMode ?? "percent") !== "flat" && Number.isFinite(base) && base > 0) {
    const pct = Number(months === 6 ? addons.warranty6mPct ?? 5 : addons.warranty12mPct ?? 10);
    if (Number.isFinite(pct) && pct >= 0) return Math.round((base * pct) / 100 / 10) * 10; /* to the nearest Rs 10 */
  }
  return months === 6 ? Number(addons.warranty6m ?? 2999) : Number(addons.warranty12m ?? 5999);
}

/* 25 Nov 2026 (client): a laptop can have its OWN extended-warranty
   price, set in the CRM's Laptop setup page. Used only when that row
   says so (tx_product_addons.warranty_custom = 1, a column the CRM adds);
   a blank price, an older row or a database without the column keeps
   the shop's flat price above — so nothing changes until the team sets it. */
export function productWarrantyPrice(months: 6 | 12, addons: Settings["addons"], row: Record<string, unknown> | null | undefined, laptopPrice?: number | null): number {
  if (row && Number(row.warranty_custom) === 1) {
    const own = months === 6 ? row.warranty_6m_price : row.warranty_12m_price;
    if (own != null && Number.isFinite(Number(own)) && Number(own) >= 0) return Number(own);
  }
  return warrantyPrice(months, addons, laptopPrice);
}

export async function getSetting<K extends keyof Settings>(key: K): Promise<Settings[K]> {
  const [r] = await q<any[]>(`SELECT value FROM tx_settings WHERE company_id = ? AND skey = ?`, [config.COMPANY_ID, key]);
  /* F-06, same class: a corrupt settings row used to throw here and
     500 every endpoint that reads settings. Fall back to defaults. */
  const v = r ? safeJson<Record<string, unknown>>(r.value, {}, key) : {};
  return { ...DEFAULTS[key], ...v };
}
export async function setSetting<K extends keyof Settings>(key: K, value: Partial<Settings[K]>, by?: number | null) {
  const before = await getSetting(key);
  const merged = { ...before, ...value };
  await q(`INSERT INTO tx_settings (company_id, skey, value) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`, [config.COMPANY_ID, key, JSON.stringify(merged)]);
  /* Design v3.0 (§11) + PDF re-audit: valuation AND warranty rule
     changes carry history. Best-effort — a missing
     tx_settings_history table (pre-015 DB) must never fail a
     settings save. */
  if (key === "valuation" || key === "warranty") {
    try {
      await q(`INSERT INTO tx_settings_history (company_id, skey, old_value, new_value, changed_by) VALUES (?, ?, ?, ?, ?)`,
        [config.COMPANY_ID, key, JSON.stringify(before), JSON.stringify(merged), by ?? null]);
    } catch (e) { console.warn("[settings] valuation history not recorded:", (e as Error).message); }
  }
  return merged;
}
