/* ============================================================
   Design v3.0 (§11) trade-in valuation engine — REPLACES the old
   tradein.ts 15%/30% deduction defaults (kept for the old
   purchase-price flow; this engine prices off the MARKET RESALE
   price instead).

   Offer = Resale × (1 − margin) × condition × battery × stock
           × demand + accessories − issues
           → rounded to the nearest Rs 500 → range ±8%.

   The range bounds are floored to the nearest Rs 1,000: that is
   what reproduces the doc's worked example exactly (point 64,500
   → 59,000–69,000; nearest-500 rounding would give 59,500–69,500).
   The customer sees ONLY the range + "final price after a quick
   check"; the breakdown below is for the CRM (audit / training).

   Rules are team-editable: they live in the `valuation` settings
   key (lib/settings.ts) and POST /trade-ins/estimate reads them
   via getSetting("valuation"). Change history: setSetting logs
   every valuation change to tx_settings_history (migration 015).
============================================================ */

export type ValuationCategory = "business" | "macbook" | "gaming" | "workstation" | "other";
export type ConditionGrade = "mint" | "excellent" | "good" | "fair" | "rough";
export type ValuationIssue = "screen_spots" | "keys_not_working" | "loose_hinge" | "battery_not_charging" | "speaker_mic" | "other";
export type ValuationAccessory = "charger";

export interface ValuationRules {
  margins: { default: number; macbook: number; gamingWorkstation: number; olderThan8thGen: number };
  condition: Record<ConditionGrade, number>;
  battery: { band80: number; band70: number; below70Deduction: number };
  stock: { band3: number; band6: number; band11: number };
  demand: { fast: number; slow: number; verySlow: number };
  issues: Record<ValuationIssue, number>;
  accessories: Record<ValuationAccessory, number>;
  /* nnlaptops (Faheem-studied Lahore competitor, video 2): the total
     accessory bonus is capped at Rs 8,000. */
  accessoriesCap: number;
  tradeInBonus: number;
  rangePercent: number;
  validDays: number;
  autoApproveBelow: number;
  managerAbove: number;
  priceStaleDays: number;
  /* 25 Nov 2026 (Faheem): the offer is a discount off a BASIS price.
     stock  = we have this model: our purchase price, minus best..worst %
     market = we don't: the lowest market sale price, minus best..worst %
     Mint condition gets the best (smallest) discount, rough the worst;
     the grades in between are spread evenly. Team-editable in the CRM. */
  basisDiscount: { stock: { best: number; worst: number }; market: { best: number; worst: number } };
}

export const DEFAULT_VALUATION_RULES: ValuationRules = {  margins: { default: 18, macbook: 14, gamingWorkstation: 22, olderThan8thGen: 25 },
  condition: { mint: 1.0, excellent: 0.98, good: 0.95, fair: 0.88, rough: 0.78 },
  battery: { band80: 0.98, band70: 0.97, below70Deduction: 6000 },
  stock: { band3: 0.97, band6: 0.93, band11: 0.88 },
  demand: { fast: 1.03, slow: 0.98, verySlow: 0.90 },
  issues: { screen_spots: 8000, keys_not_working: 3000, loose_hinge: 2500, battery_not_charging: 6000, other: 0,
    /* Round 15 (sell-flow follow-up, 15 Nov 2026): "Speaker/mic issue"
       is recorded for staff info only — it is NOT in the PDF §11
       issues list, so its deduction is explicitly 0 and it never
       changes the estimate. */
    speaker_mic: 0 },
  /* Doc §10 is primary and ONLY: charger +1,500, box +1,000, bag
     +500, receipt +1,000. The nnlaptops extras from video 2 (extra
     battery +3,500, carrying case +800) are NOT in the PDF, so they
     were removed (fix round 2, 14 Nov 2026) — the CRM valuation
     table was aligned to the same four values. */
  accessories: { charger: 1000 }, // client 22 Nov 2026
  accessoriesCap: 8000,
  tradeInBonus: 2000, // client 22 Nov 2026
  rangePercent: 8,
  validDays: 7,
  autoApproveBelow: 60000,
  managerAbove: 150000,
  priceStaleDays: 30,
  basisDiscount: { stock: { best: 10, worst: 25 }, market: { best: 30, worst: 40 } },
};

/* Doc §10 grades carry a 10–6/10 score (Mint 10, Excellent 9,
   Good 8, Fair 7, Rough 6 or below). A grade string wins when both
   are given. */
export function gradeFromScore(score: number): ConditionGrade {
  if (score >= 10) return "mint";
  if (score >= 9) return "excellent";
  if (score >= 8) return "good";
  if (score >= 7) return "fair";
  return "rough";
}

export interface ValuationInput {
  resalePrice: number;
  /* When the market price was checked — prices older than
     priceStaleDays are flagged (doc §11: "flagged if older than
     30 days"). Null = date not given. */
  resalePriceAsOf?: string | null;
  category?: ValuationCategory;
  generation?: number | null;
  condition?: ConditionGrade;
  conditionScore?: number | null;
  batteryPercent?: number | null;
  stockCount?: number | null;
  daysToSell?: number | null;
  issues?: ValuationIssue[];
  accessories?: ValuationAccessory[];
  isTradeIn?: boolean;
  photosComplete?: boolean;
  /* 25 Nov 2026: what resalePrice is. "stock" = our purchase price of
     this model, "market" = lowest market sale price. Absent = the
     older v3 margin formula (kept for old stored estimates). */
  basis?: ValuationBasis | null;
  /* staff-only note on where the basis came from (product, source) */
  basisNote?: string | null;
}
export type ValuationBasis = "stock" | "market";

/* discount % for a grade inside a basis band: mint = best, rough = worst */
const GRADE_POS: Record<ConditionGrade, number> = { mint: 0, excellent: 0.25, good: 0.5, fair: 0.75, rough: 1 };
export function basisDiscountPercent(basis: ValuationBasis, grade: ConditionGrade, rules: ValuationRules): number {
  const band = rules.basisDiscount[basis];
  return Math.round((band.best + GRADE_POS[grade] * (band.worst - band.best)) * 100) / 100;
}

export interface ValuationResult {
  point: number;
  low: number;
  high: number;
  validUntil: string;
  approval: "auto" | "team" | "manager";
  priceStale: boolean;
  priceAgeDays: number | null;
  warnings: string[];
  /* "Why this price?" (nnlaptops pattern, video 2): one plain-language
     line per step, so the website can render the explainer straight
     from this response without re-deriving the maths. */
  explanation: string[];
  breakdown: {
    resalePrice: number; marginPercent: number; marginAmount: number; afterMargin: number;
    conditionGrade: ConditionGrade; conditionFactor: number; afterCondition: number;
    batteryPercent: number | null; batteryFactor: number; batteryDeduction: number; afterBattery: number;
    stockCount: number | null; stockFactor: number; afterStock: number;
    daysToSell: number | null; demandFactor: number; afterDemand: number;
    accessories: { key: ValuationAccessory; amount: number }[]; accessoriesTotal: number; accessoriesCap: number; accessoriesCapped: boolean;
    issues: { key: ValuationIssue; amount: number }[]; issuesTotal: number;
    tradeInBonus: number; subtotal: number;
    point: number; low: number; high: number; rangePercent: number; validDays: number;
    /* present only on basis-priced estimates (25 Nov 2026) */
    basis?: ValuationBasis; basisPercent?: number; basisNote?: string | null;
  };
}

const round500 = (n: number) => Math.round(n / 500) * 500;
/* Range bounds: floored to the nearest Rs 1,000 (see header — this
   is what makes the doc's worked example come out 59,000–69,000). */
const rangeLow = (point: number, pct: number) => Math.floor((point * (1 - pct / 100)) / 1000) * 1000;
const rangeHigh = (point: number, pct: number) => Math.floor((point * (1 + pct / 100)) / 1000) * 1000;

/* The customer-facing range around a point estimate, using the same
   ±rangePercent / floor-to-Rs-1,000 convention as the v3 range.
   Used by the old purchase-price flow's customer shape (phase2.ts):
   customers see only the range, never the point or the deduction. */
export function valuationRange(point: number, pct: number = DEFAULT_VALUATION_RULES.rangePercent): { low: number; high: number } {
  return { low: rangeLow(point, pct), high: rangeHigh(point, pct) };
}

export function valueTradeIn(input: ValuationInput, rules: ValuationRules = DEFAULT_VALUATION_RULES, now = new Date()): ValuationResult {
  if (!Number.isFinite(input.resalePrice) || input.resalePrice <= 0) throw new RangeError("resalePrice must be a positive number");
  const warnings: string[] = [];

  /* Margin: older than 8th gen wins over category (age is the
     bigger risk); otherwise MacBook 14%, gaming/workstation 22%,
     business/other 18% (the default). With a basis (25 Nov 2026) the
     condition-based basis discount replaces margin + condition, and
     stock / demand do not move the price. */
  const gen = input.generation ?? null;
  const category = input.category ?? "other";
  const basis: ValuationBasis | null = input.basis === "stock" || input.basis === "market" ? input.basis : null;
  const basisGrade = input.condition ?? (input.conditionScore != null ? gradeFromScore(input.conditionScore) : "good");
  const basisPercent = basis ? basisDiscountPercent(basis, basisGrade, rules) : null;
  const marginPercent = basisPercent != null ? basisPercent : gen != null && gen < 8
    ? rules.margins.olderThan8thGen
    : category === "macbook" ? rules.margins.macbook
    : category === "gaming" || category === "workstation" ? rules.margins.gamingWorkstation
    : rules.margins.default;

  const grade = basisGrade;
  const conditionFactor = basis ? 1 : rules.condition[grade];

  const battery = input.batteryPercent ?? null;
  let batteryFactor = 1, batteryDeduction = 0;
  if (battery == null) warnings.push("Battery health not given — no battery adjustment applied; confirm on inspection.");
  else if (battery >= 90) batteryFactor = 1;
  else if (battery >= 80) batteryFactor = rules.battery.band80;
  else if (battery >= 70) batteryFactor = rules.battery.band70;
  else { batteryDeduction = rules.battery.below70Deduction; warnings.push(`Battery health ${battery}% is below 70% — Rs ${batteryDeduction.toLocaleString("en-PK")} deducted.`); }

  const stock = input.stockCount ?? null;
  /* Doc bands: 0–2 ×1.00, 3–5 ×0.97, 6–10 ×0.93, 10+ ×0.88.
     "10+" is read as 11+, so exactly 10 units sit in the 6–10 band. */
  const stockFactor = basis || stock == null ? 1 : stock <= 2 ? 1 : stock <= 5 ? rules.stock.band3 : stock <= 10 ? rules.stock.band6 : rules.stock.band11;

  const days = input.daysToSell ?? null;
  /* Doc bands: <7 days ×1.03, 21–45 ×0.98, 45+ ×0.90. The 7–20 day
     gap is not in the doc — neutral ×1.00. 45+ starts at 45. */
  const demandFactor = basis || days == null ? 1 : days < 7 ? rules.demand.fast : days < 21 ? 1 : days < 45 ? rules.demand.slow : rules.demand.verySlow;

  const issues = [...new Set(input.issues ?? [])];
  const accessories = [...new Set(input.accessories ?? [])];
  const issuesList = issues.map((key) => ({ key, amount: rules.issues[key] }));
  const accessoriesList = accessories.map((key) => ({ key, amount: rules.accessories[key] }));
  const issuesTotal = issuesList.reduce((s, i) => s + i.amount, 0);
  /* Accessory bonus is capped (nnlaptops: Rs 8,000 total). */
  const accessoriesUncapped = accessoriesList.reduce((s, a) => s + a.amount, 0);
  const accessoriesCapped = accessoriesUncapped > rules.accessoriesCap;
  const accessoriesTotal = Math.min(accessoriesUncapped, rules.accessoriesCap);
  if (accessoriesCapped) warnings.push(`Accessory bonus capped at Rs ${rules.accessoriesCap.toLocaleString("en-PK")} (Rs ${accessoriesUncapped.toLocaleString("en-PK")} of accessories listed).`);
  const tradeInBonus = input.isTradeIn ? rules.tradeInBonus : 0;

  /* Each step rounds to whole rupees, matching the doc's worked
     example intermediates (69,700 → 66,215 → 64,229 → 62,944). */
  const afterMargin = Math.round(input.resalePrice * (1 - marginPercent / 100));
  const afterCondition = Math.round(afterMargin * conditionFactor);
  const afterBattery = Math.round(afterCondition * batteryFactor) - batteryDeduction;
  const afterStock = Math.round(afterBattery * stockFactor);
  const afterDemand = Math.round(afterStock * demandFactor);
  const subtotal = afterDemand + accessoriesTotal - issuesTotal + tradeInBonus;
  let point = round500(Math.max(0, subtotal));
  if (subtotal < 0) warnings.push("Deductions exceeded the adjusted value — offer floored at Rs 0.");
  if (point === 0 && subtotal > 0) point = 500; // a non-zero subtotal never rounds to a Rs 0 offer

  const low = rangeLow(point, rules.rangePercent);
  const high = rangeHigh(point, rules.rangePercent);

  /* Price freshness (doc §11: market prices from own sales +
     market checks; flagged if older than 30 days). */
  let priceAgeDays: number | null = null, priceStale = false;
  /* our own purchase price is not a market price: no freshness check */
  if (basis === "stock") { /* nothing to check */ }
  else if (input.resalePriceAsOf) {
    const asOf = new Date(input.resalePriceAsOf);
    if (!Number.isNaN(asOf.getTime())) {
      priceAgeDays = Math.max(0, Math.floor((now.getTime() - asOf.getTime()) / 86400000));
      priceStale = priceAgeDays > rules.priceStaleDays;
      if (priceStale) warnings.push(`Market price is ${priceAgeDays} days old — re-check it before confirming this range.`);
    } else warnings.push("Resale price date could not be read — confirm the market price is current.");
  } else warnings.push("No market-price date given — confirm the market price is current.");

  /* Auto-approve: photos complete AND point < 60,000. Manager
     approval above 150,000. Everything else: team review. */
  const approval = input.photosComplete && point < rules.autoApproveBelow ? "auto"
    : point > rules.managerAbove ? "manager" : "team";

  const validUntil = new Date(now.getTime() + rules.validDays * 86400000).toISOString();

  /* "Why this price?" explainer lines (nnlaptops pattern, video 2).
     Each line states the step and its rupee effect, in the order the
     maths runs — the website renders these verbatim. */
  const rs = (n: number) => `Rs ${Math.abs(n).toLocaleString("en-PK")}`;
  const marginLabel = gen != null && gen < 8 ? "older than 8th gen"
    : category === "macbook" ? "MacBook" : category === "gaming" ? "gaming laptop"
    : category === "workstation" ? "workstation" : "business laptop";
  const batteryLabel = battery == null ? "Battery health not given — no adjustment"
    : battery < 70 ? `Battery ${battery}% is below 70% — ${rs(batteryDeduction)} deducted`
    : `Battery ${battery}% (×${batteryFactor})`;
  const stockLabel = stock == null ? "Stock level not given — no adjustment" : `Stock: ${stock} similar laptop${stock === 1 ? "" : "s"} (×${stockFactor})`;
  const demandLabel = days == null ? "Demand not given — no adjustment"
    : days < 7 ? `Sells in under 7 days (×${demandFactor})` : days < 21 ? `Sells in 7–20 days (×${demandFactor})`
    : days < 45 ? `Sells in 21–45 days (×${demandFactor})` : `Sells in 45+ days (×${demandFactor})`;
  const accessoryLabel: Record<ValuationAccessory, string> = { charger: "Original charger" };
  const issueLabel: Record<ValuationIssue, string> = { screen_spots: "Screen spots", keys_not_working: "Keys not working", loose_hinge: "Loose hinge", battery_not_charging: "Battery not charging", speaker_mic: "Speaker/mic issue", other: "Other issue" };
  const step = (from: number, to: number) => (to === from ? "no change" : to < from ? `−${rs(from - to)}` : `+${rs(to - from)}`);
  const basisLabel = basis === "stock" ? "our purchase price of this model" : "lowest market sale price";
  const bandOf = basis ? rules.basisDiscount[basis] : null;
  const explanation = [
    ...(basis ? [
      `Basis: ${basisLabel}: ${rs(input.resalePrice)}${input.basisNote ? ` (${input.basisNote})` : ""}`,
      `${grade[0].toUpperCase()}${grade.slice(1)} condition, ${basis === "stock" ? "in-stock" : "market"} rule ${bandOf!.best}% to ${bandOf!.worst}%: ${marginPercent}% off, ${step(input.resalePrice, afterMargin)}`,
    ] : [
      `Resale price: ${rs(input.resalePrice)}`,
      `Margin ${marginPercent}% (${marginLabel}): ${step(input.resalePrice, afterMargin)}`,
      `${grade[0].toUpperCase()}${grade.slice(1)} condition (×${conditionFactor}): ${step(afterMargin, afterCondition)}`,
    ]),
    `${batteryLabel}: ${step(afterCondition, afterBattery)}`,
    ...(basis ? [] : [
      `${stockLabel}: ${step(afterBattery, afterStock)}`,
      `${demandLabel}: ${step(afterStock, afterDemand)}`,
    ]),
    ...accessoriesList.map((a) => `${accessoryLabel[a.key]} included: +${rs(a.amount)}`),
    ...(accessoriesCapped ? [`Accessory bonus capped at ${rs(rules.accessoriesCap)}`] : []),
    ...issuesList.map((i) => `${issueLabel[i.key]}: −${rs(i.amount)}`),
    ...(tradeInBonus ? [`Trade-in bonus: +${rs(tradeInBonus)}`] : []),
    `Offer: ${rs(point)} — range ${rs(low)}–${rs(high)}, valid ${rules.validDays} days (final price after a quick check)`,
  ];

  return {
    point, low, high, validUntil, approval, priceStale, priceAgeDays, warnings, explanation,
    breakdown: {
      resalePrice: input.resalePrice, marginPercent, marginAmount: input.resalePrice - afterMargin, afterMargin,
      conditionGrade: grade, conditionFactor, afterCondition,
      batteryPercent: battery, batteryFactor, batteryDeduction, afterBattery,
      stockCount: stock, stockFactor, afterStock,
      daysToSell: days, demandFactor, afterDemand,
      accessories: accessoriesList, accessoriesTotal, accessoriesCap: rules.accessoriesCap, accessoriesCapped,
      issues: issuesList, issuesTotal,
      tradeInBonus, subtotal, point, low, high,
      rangePercent: rules.rangePercent, validDays: rules.validDays,
      ...(basis ? { basis, basisPercent: basisPercent!, basisNote: input.basisNote ?? null } : {}),
    },
  };
}

/* getSetting() merges stored settings SHALLOWLY (top-level keys
   only), so a stored valuation row with a partial `margins`
   object would wipe the other margins. Deep-merge each
   sub-object over the defaults before valuing. */
export function resolveValuationRules(stored: Partial<ValuationRules>): ValuationRules {
  const d = DEFAULT_VALUATION_RULES;
  return {
    ...d, ...stored,
    margins: { ...d.margins, ...(stored.margins ?? {}) },
    condition: { ...d.condition, ...(stored.condition ?? {}) },
    battery: { ...d.battery, ...(stored.battery ?? {}) },
    stock: { ...d.stock, ...(stored.stock ?? {}) },
    demand: { ...d.demand, ...(stored.demand ?? {}) },
    issues: { ...d.issues, ...(stored.issues ?? {}) },
    accessories: { ...d.accessories, ...(stored.accessories ?? {}) },
    basisDiscount: {
      stock: { ...d.basisDiscount.stock, ...(stored.basisDiscount?.stock ?? {}) },
      market: { ...d.basisDiscount.market, ...(stored.basisDiscount?.market ?? {}) },
    },
  };
}
