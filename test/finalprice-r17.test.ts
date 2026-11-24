/* Round 17 (SR-23) — final price at onsite inspection comes from the
   v3 valuation, not the legacy purchase-price deduction.
   SR-23 live (15 Nov 2026, request SR-23): v3 point Rs 38,000
   (resale 47,999, business, 8th gen, good 8/10, battery 85%,
   charger, keys_not_working + speaker_mic, trade-in bonus) — but
   "Set final price" returned Rs 28,000 = 40,000 × 0.7, the legacy
   30% deduction. v3FinalPrice() re-runs the §11 engine from the
   stored breakdown with only the onsite condition + battery swapped
   in; same onsite inputs must reproduce the stored point exactly.
   The DB is faked (sql-sniffing mock of q) — these are pure-function
   tests, no server, no live rows.
Run: JWT_SECRET=test-secret-16chars DB_PASSWORD=test APP_ENV=test npx vitest run test/finalprice-r17.test.ts
*/
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-16chars";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "technox-r17-test-"));

const { v3FinalPrice, v3InputsFromBreakdown } = await import("../src/routes/phase2.js");
const { valueTradeIn, DEFAULT_VALUATION_RULES: CURRENT_RULES } = await import("../src/lib/valuation.js");
/* SR-23 was priced under the rules live on 15 Nov (charger +1,500,
   trade-in bonus +3,000); the client set 1,000 / 2,000 on 22 Nov. These
   tests replay SR-23 under the rules it was actually priced with. */
const DEFAULT_VALUATION_RULES = { ...CURRENT_RULES, accessories: { ...CURRENT_RULES.accessories, charger: 1500 }, tradeInBonus: 3000 };

/* The SR-23 submission exactly as the live estimate stored it:
   Dell Latitude 7300, business, 8th gen, good (8/10), battery 85%,
   charger, keys_not_working + speaker_mic (Rs 0), trade-in bonus. */
function sr23Estimate() {
  return valueTradeIn({
    resalePrice: 47999, category: "business", generation: 8, condition: "good",
    conditionScore: 8, batteryPercent: 85,
    issues: ["keys_not_working", "speaker_mic"], accessories: ["charger"],
    isTradeIn: true, photosComplete: true,
  }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
}

const pics = JSON.stringify([1, 2, 3, 4].map(() => `/media/${"a".repeat(24)}.jpg`));
const sr23Row = { generation: 8, pictures: pics };

describe("Round 17 — v3FinalPrice (SR-23: final price from the v3 valuation)", () => {
  it("(a) the stored v3 estimate itself is point 38,000, range 34,000–41,000 — the live SR-23 figures", () => {
    const first = sr23Estimate();
    expect(first.point).toBe(38000);
    expect(first.low).toBe(34000);
    expect(first.high).toBe(41000);
    expect(first.breakdown.afterMargin).toBe(39359);
    expect(first.breakdown.afterCondition).toBe(37391);
    expect(first.breakdown.afterBattery).toBe(36643);
  });

  it("(a) same onsite inputs as submitted → final price equals the v3 point (38,000), NOT the legacy 28,000", () => {
    const first = sr23Estimate();
    expect(
      v3FinalPrice(first.breakdown, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)
    ).toBe(38000);
    expect(
      v3FinalPrice(first.breakdown, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)
    ).not.toBe(28000);
  });

  it("(b) worse onsite condition/battery → lower final price (7/10, 65% → 30,000)", () => {
    const first = sr23Estimate();
    const worse = v3FinalPrice(first.breakdown, sr23Row, { conditionScore: 7, batteryPercent: 65 }, DEFAULT_VALUATION_RULES);
    expect(worse).toBe(30000);
    expect(worse).toBeLessThan(first.point);
  });

  it("(b) better onsite condition/battery → higher final price, still from v3 (10/10, 95% → 41,000)", () => {
    const first = sr23Estimate();
    const better = v3FinalPrice(first.breakdown, sr23Row, { conditionScore: 10, batteryPercent: 95 }, DEFAULT_VALUATION_RULES);
    expect(better).toBe(41000);
    expect(better).toBeGreaterThan(first.point);
  });

  it("(c) no v3 estimate → null, so the caller keeps the legacy purchase-price deduction as the fallback", () => {
    expect(v3FinalPrice(null, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)).toBeNull();
    expect(v3FinalPrice({}, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)).toBeNull();
    expect(v3FinalPrice({ conditionGrade: "good", marginPercent: 99 }, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)).toBeNull();
    expect(v3FinalPrice({ ...sr23Estimate().breakdown, resalePrice: 0 }, sr23Row, { conditionScore: 8, batteryPercent: 85 }, DEFAULT_VALUATION_RULES)).toBeNull();
  });

  it("re-running the rebuilt inputs at the same resale price is lossless (the v3InputsFromBreakdown contract)", () => {
    const first = sr23Estimate();
    const inputs = v3InputsFromBreakdown(first.breakdown, sr23Row);
    const again = valueTradeIn({ resalePrice: 47999, ...inputs! }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
    expect(again.point).toBe(first.point);
  });
});
