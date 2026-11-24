/* ============================================================
   Trade-in / upgrade valuation (Faheem Round 2, section N).
   Rules: minimum 6th generation, condition at least 8/10,
   battery at least 70%, and the laptop must not be repaired,
   damaged or faulty. The estimate starts from the BACKEND
   purchase price of the matched product and deducts a percent:
   a perfect laptop loses bestPercent (15%), an 8/10 with a weak
   battery loses worstPercent (30%). The team sets both numbers.
============================================================ */
export interface TradeinDevice {
  generation?: number | null; condition: number; batteryPercent?: number | null;
  isRepaired?: boolean; isDamaged?: boolean; isFaulty?: boolean;
}
export interface TradeinRules { bestPercent: number; worstPercent: number; weakBatteryBelow: number }

export function assessEligibility(d: TradeinDevice): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (d.generation != null && d.generation < 6) reasons.push("Laptop is older than 6th generation");
  if (d.condition < 8) reasons.push("Condition is below 8/10");
  if (d.batteryPercent != null && d.batteryPercent < 70) reasons.push("Battery health is below 70%");
  if (d.isRepaired) reasons.push("Laptop has been repaired");
  if (d.isDamaged) reasons.push("Laptop is damaged");
  if (d.isFaulty) reasons.push("Laptop is faulty");
  return { eligible: reasons.length === 0, reasons };
}

/* % of the purchase price deducted, interpolated between the two
   anchor points the team sets, with a weak battery pushing the
   deduction up towards the worst case. */
export function deductionPercent(condition: number, batteryPercent: number | null, rules: TradeinRules): number {
  const { bestPercent: best, worstPercent: worst, weakBatteryBelow } = rules;
  const c = Math.max(8, Math.min(10, condition));
  let pct = worst - ((c - 8) / 2) * (worst - best);
  if (batteryPercent != null && batteryPercent < weakBatteryBelow) {
    pct += (weakBatteryBelow - batteryPercent) * 0.25;
  }
  return Math.round(Math.max(best, Math.min(worst, pct)) * 100) / 100;
}

/* The four deduction factors Faheem wants SHOWN to the customer,
   as shares of the total deduction. */
export const DEDUCTION_FACTORS = [
  { key: "local_used", label: "Local used market", share: 30 },
  { key: "depreciation", label: "Depreciation", share: 30 },
  { key: "warranty_risk", label: "Warranty risk", share: 15 },
  { key: "condition", label: "Condition", share: 25 },
] as const;

export function estimateBreakdown(purchasePrice: number, percent: number) {
  const deduction = Math.round((purchasePrice * percent) / 100);
  return {
    purchasePrice, percent, deduction,
    estimate: purchasePrice - deduction,
    factors: DEDUCTION_FACTORS.map((f) => ({ key: f.key, label: f.label, amount: Math.round((deduction * f.share) / 100) })),
  };
}
