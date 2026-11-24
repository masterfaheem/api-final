/* Design v3.0 API build (14 Nov 2026) — pure-function tests.
   Valuation engine (§11), rewards tiers (§12), chat labels (§9),
   order stages (§7), finder match scoring (§4).
Run: JWT_SECRET=<redacted> npx vitest run test/designv3.test.ts */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import { gradeFromScore, resolveValuationRules, valueTradeIn, DEFAULT_VALUATION_RULES } from "../src/lib/valuation.js";
import { nextTier, tierFor } from "../src/lib/rewards.js";
import { deriveStage, deriveType, labelsOf } from "../src/lib/labels.js";
import { orderStage } from "../src/routes/orders.js";
import { scoreMatch } from "../src/lib/agent.js";
import { q } from "../src/db.js";
import { linkOrderToChat } from "../src/lib/chat.js";

const NOW = new Date("2026-11-14T09:00:00.000Z");

describe("valuation engine — doc §11 worked example", () => {
  it("doc §11 example with the client figures (charger +1,000): 85,000 → point 64,000 → range 58,000–69,000", () => {
    const out = valueTradeIn({
      resalePrice: 85000, category: "business", condition: "good", batteryPercent: 78,
      stockCount: 2, daysToSell: 30, accessories: ["charger"],
    }, DEFAULT_VALUATION_RULES, NOW);
    expect(out.breakdown.afterMargin).toBe(69700);
    expect(out.breakdown.afterCondition).toBe(66215);
    expect(out.breakdown.afterBattery).toBe(64229);
    expect(out.breakdown.afterDemand).toBe(62944);
    expect(out.point).toBe(64000);
    expect(out.low).toBe(58000);
    expect(out.high).toBe(69000);
    expect(out.validUntil).toBe(new Date("2026-11-21T09:00:00.000Z").toISOString());
    expect(out.approval).toBe("team");
    expect(out.priceStale).toBe(false);
    expect(out.priceAgeDays).toBeNull();
  });

  it("rounds the point to the nearest 500", () => {
    const out = valueTradeIn({ resalePrice: 50000, condition: "mint" }, DEFAULT_VALUATION_RULES, NOW);
    expect(out.point % 500).toBe(0);
    expect(out.point).toBe(41000); // 50000 × 0.82 = 41000
  });

  it("margins: MacBook 14%, gaming/workstation 22%, older than 8th gen 25%, default/business 18%", () => {
    const base = { resalePrice: 100000, condition: "mint" as const };
    expect(valueTradeIn({ ...base, category: "macbook" }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(14);
    expect(valueTradeIn({ ...base, category: "gaming" }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(22);
    expect(valueTradeIn({ ...base, category: "workstation" }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(22);
    expect(valueTradeIn({ ...base, category: "business" }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(18);
    expect(valueTradeIn({ ...base, category: "other" }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(18);
    expect(valueTradeIn({ ...base, category: "macbook", generation: 7 }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(25);
    expect(valueTradeIn({ ...base, category: "business", generation: 8 }, DEFAULT_VALUATION_RULES, NOW).breakdown.marginPercent).toBe(18);
  });

  it("condition factors: Mint 1.00, Excellent 0.98, Good 0.95, Fair 0.88, Rough 0.78", () => {
    for (const [grade, factor] of [["mint", 1], ["excellent", 0.98], ["good", 0.95], ["fair", 0.88], ["rough", 0.78]] as const) {
      const out = valueTradeIn({ resalePrice: 100000, condition: grade }, DEFAULT_VALUATION_RULES, NOW);
      expect(out.breakdown.conditionFactor).toBe(factor);
    }
    expect(gradeFromScore(10)).toBe("mint");
    expect(gradeFromScore(9)).toBe("excellent");
    expect(gradeFromScore(8)).toBe("good");
    expect(gradeFromScore(7)).toBe("fair");
    expect(gradeFromScore(6)).toBe("rough");
    expect(valueTradeIn({ resalePrice: 100000, conditionScore: 9 }, DEFAULT_VALUATION_RULES, NOW).breakdown.conditionGrade).toBe("excellent");
  });

  it("battery bands: 90+ ×1.00, 80–89 ×0.98, 70–79 ×0.97, below 70 −6,000 flat", () => {
    const at = (b: number) => valueTradeIn({ resalePrice: 100000, condition: "mint", batteryPercent: b }, DEFAULT_VALUATION_RULES, NOW).breakdown;
    expect(at(95).batteryFactor).toBe(1);
    expect(at(85).batteryFactor).toBe(0.98);
    expect(at(75).batteryFactor).toBe(0.97);
    expect(at(69).batteryDeduction).toBe(6000);
    expect(at(69).batteryFactor).toBe(1);
    expect(at(69).afterBattery).toBe(82000 - 6000);
    expect(valueTradeIn({ resalePrice: 100000, condition: "mint" }, DEFAULT_VALUATION_RULES, NOW).warnings.join(" ")).toMatch(/Battery health not given/);
  });

  it("stock bands: 0–2 ×1.00, 3–5 ×0.97, 6–10 ×0.93, 11+ ×0.88", () => {
    const at = (s: number) => valueTradeIn({ resalePrice: 100000, condition: "mint", stockCount: s }, DEFAULT_VALUATION_RULES, NOW).breakdown.stockFactor;
    expect(at(0)).toBe(1); expect(at(2)).toBe(1); expect(at(3)).toBe(0.97);
    expect(at(5)).toBe(0.97); expect(at(6)).toBe(0.93); expect(at(10)).toBe(0.93); expect(at(11)).toBe(0.88);
  });

  it("demand bands: <7d ×1.03, 7–20d ×1.00 (doc gap), 21–44d ×0.98, 45+d ×0.90", () => {
    const at = (d: number) => valueTradeIn({ resalePrice: 100000, condition: "mint", daysToSell: d }, DEFAULT_VALUATION_RULES, NOW).breakdown.demandFactor;
    expect(at(3)).toBe(1.03); expect(at(10)).toBe(1); expect(at(21)).toBe(0.98);
    expect(at(44)).toBe(0.98); expect(at(45)).toBe(0.9); expect(at(90)).toBe(0.9);
  });

  it("issues, accessories and the +3,000 trade-in bonus", () => {
    const out = valueTradeIn({
      resalePrice: 100000, condition: "mint",
      issues: ["screen_spots", "keys_not_working", "loose_hinge", "battery_not_charging"],
      accessories: ["charger"], isTradeIn: true,
    }, DEFAULT_VALUATION_RULES, NOW);
    expect(out.breakdown.issuesTotal).toBe(8000 + 3000 + 2500 + 6000);
    expect(out.breakdown.accessoriesTotal).toBe(1000);
    expect(out.breakdown.accessoriesCapped).toBe(false);
    expect(out.breakdown.tradeInBonus).toBe(2000);
    expect(out.breakdown.subtotal).toBe(82000 + 1000 - 19500 + 2000);
    expect(out.point).toBe(65500); // 82,000 + 1,000 − 19,500 + 2,000 = 65,500 (client figures)
    const noBonus = valueTradeIn({ resalePrice: 100000, condition: "mint" }, DEFAULT_VALUATION_RULES, NOW);
    expect(noBonus.breakdown.tradeInBonus).toBe(0);
  });

  it("speaker_mic is recorded for staff info only — Rs 0 deduction, estimate unchanged (round 15)", () => {
    const base = { resalePrice: 100000, condition: "mint" as const };
    const plain = valueTradeIn(base, DEFAULT_VALUATION_RULES, NOW);
    const withMic = valueTradeIn({ ...base, issues: ["speaker_mic"] }, DEFAULT_VALUATION_RULES, NOW);
    expect(DEFAULT_VALUATION_RULES.issues.speaker_mic).toBe(0);
    expect(withMic.breakdown.issues).toEqual([{ key: "speaker_mic", amount: 0 }]);
    expect(withMic.breakdown.issuesTotal).toBe(0);
    expect(withMic.point).toBe(plain.point);
    expect(withMic.low).toBe(plain.low);
    expect(withMic.high).toBe(plain.high);
    expect(withMic.explanation.join(" ")).toMatch(/Speaker\/mic issue: −Rs 0/);
  });

  it("caps the total accessory bonus at Rs 8,000 (nnlaptops, video 2)", () => {
    const rich = resolveValuationRules({ accessories: { charger: 9000 } as never });
    const out = valueTradeIn({ resalePrice: 100000, condition: "mint", accessories: ["charger"] }, rich, NOW);
    expect(out.breakdown.accessoriesTotal).toBe(8000);
    expect(out.breakdown.accessoriesCapped).toBe(true);
    expect(out.warnings.join(" ")).toMatch(/capped at Rs 8,000/);
    expect(out.explanation.join(" ")).toMatch(/capped at Rs 8,000/);
  });

  it("explains 'Why this price?' line by line for the worked example", () => {
    const out = valueTradeIn({
      resalePrice: 85000, category: "business", condition: "good", batteryPercent: 78,
      stockCount: 2, daysToSell: 30, accessories: ["charger"],
    }, DEFAULT_VALUATION_RULES, NOW);
    const text = out.explanation.join("\n");
    expect(text).toMatch(/Resale price: Rs 85,000/);
    expect(text).toMatch(/Margin 18% \(business laptop\): −Rs 15,300/);
    expect(text).toMatch(/Good condition \(×0\.95\): −Rs 3,485/);
    expect(text).toMatch(/Battery 78% \(×0\.97\): −Rs 1,986/);
    expect(text).toMatch(/Original charger included: \+Rs 1,000/);
    expect(text).toMatch(/Offer: Rs 64,000 — range Rs 58,000–Rs 69,000, valid 7 days/);
  });

  it("approval: auto below 60,000 with complete photos, manager above 150,000, else team", () => {
    const cheap = valueTradeIn({ resalePrice: 50000, condition: "mint", photosComplete: true }, DEFAULT_VALUATION_RULES, NOW);
    expect(cheap.point).toBe(41000);
    expect(cheap.approval).toBe("auto");
    expect(valueTradeIn({ resalePrice: 50000, condition: "mint", photosComplete: false }, DEFAULT_VALUATION_RULES, NOW).approval).toBe("team");
    expect(valueTradeIn({ resalePrice: 200000, condition: "mint" }, DEFAULT_VALUATION_RULES, NOW).approval).toBe("manager");
    expect(valueTradeIn({ resalePrice: 200000, condition: "mint" }, DEFAULT_VALUATION_RULES, NOW).point).toBe(164000);
  });

  it("flags market prices older than 30 days", () => {
    const stale = valueTradeIn({ resalePrice: 85000, condition: "good", resalePriceAsOf: "2026-10-01T00:00:00.000Z" }, DEFAULT_VALUATION_RULES, NOW);
    expect(stale.priceAgeDays).toBe(44);
    expect(stale.priceStale).toBe(true);
    expect(stale.warnings.join(" ")).toMatch(/44 days old/);
    const fresh = valueTradeIn({ resalePrice: 85000, condition: "good", resalePriceAsOf: "2026-11-01T00:00:00.000Z" }, DEFAULT_VALUATION_RULES, NOW);
    expect(fresh.priceAgeDays).toBe(13);
    expect(fresh.priceStale).toBe(false);
  });

  it("rejects a non-positive resale price and deep-merges stored rule patches", () => {
    expect(() => valueTradeIn({ resalePrice: 0, condition: "good" }, DEFAULT_VALUATION_RULES, NOW)).toThrow(RangeError);
    const merged = resolveValuationRules({ margins: { default: 20 } as never });
    expect(merged.margins.default).toBe(20);
    expect(merged.margins.macbook).toBe(14);
    expect(merged.condition.good).toBe(0.95);
  });
});

describe("rewards tiers — doc §12", () => {
  it("Silver at 1,000 lifetime Coins, Gold at 5,000", () => {
    expect(tierFor(0, { silverAt: 1000, goldAt: 5000 })).toBeNull();
    expect(tierFor(999, { silverAt: 1000, goldAt: 5000 })).toBeNull();
    expect(tierFor(1000, { silverAt: 1000, goldAt: 5000 })).toBe("Silver");
    expect(tierFor(4999, { silverAt: 1000, goldAt: 5000 })).toBe("Silver");
    expect(tierFor(5000, { silverAt: 1000, goldAt: 5000 })).toBe("Gold");
    expect(nextTier(0, { silverAt: 1000, goldAt: 5000 })).toEqual({ tier: "Silver", pointsToGo: 1000 });
    expect(nextTier(3000, { silverAt: 1000, goldAt: 5000 })).toEqual({ tier: "Gold", pointsToGo: 2000 });
    expect(nextTier(5000, { silverAt: 1000, goldAt: 5000 })).toBeNull();
  });
});

describe("chat labels — doc §9", () => {
  it("derives type from topic/context/message, stage from state", () => {
    expect(deriveType({ topic: "buying" })).toBe("buy");
    expect(deriveType({ topic: "order" })).toBe("order");
    expect(deriveType({ topic: "repair" })).toBe("support");
    expect(deriveType({ topic: "support" })).toBe("support");
    expect(deriveType({ last_message: "I need support with my laptop" })).toBe("support");
    expect(deriveType({ last_message: "mera laptop bechna hai" })).toBe("sell");
    expect(deriveType({ last_message: "trade-in karna hai, upgrade chahiye" })).toBe("trade-in");
    expect(deriveType({ last_message: "order TXAB23CD45 ka status?" })).toBe("order");
    expect(deriveType({ advisor_workload: "gaming" })).toBe("buy");
    expect(deriveType({})).toBeNull();
    expect(deriveStage({})).toBe("new");
    /* Fix round 14 (PDF §9): the old derivation was shifted one step
       — workload known used to mean AI-qualified, staff takeover
       Mature, waiting_staff Follow-up. The PDF's definitions:
       AI-qualified = form submitted + customer replied to the
       assistant; Mature = workload AND budget known (or Sell specs
       + photos); Follow-up = no customer reply for 24 hours. */
    expect(deriveStage({ advisor_workload: "gaming" })).toBe("new");
    expect(deriveStage({ advisor_workload: "gaming", customerReplied: true })).toBe("ai-qualified");
    expect(deriveStage({ advisor_workload: "gaming", advisor_budget: 80000 })).toBe("mature");
    expect(deriveStage({ sellReady: true })).toBe("mature");
    expect(deriveStage({ handled_by: "staff", phone: "03001234567" })).toBe("new");
    expect(deriveStage({ last_message: "payment bhej di hai" })).toBe("hot");
    expect(deriveStage({ last_message: "inspection slot book karna hai" })).toBe("hot");
    expect(deriveStage({ last_message: "store visit karna hai, kab aa sakte hain?" })).toBe("hot");
    expect(deriveStage({ status: "waiting_staff" })).toBe("new");
    expect(deriveStage({ lastCustomerAt: new Date(Date.now() - 25 * 3600 * 1000) })).toBe("follow-up");
    expect(deriveStage({ lastCustomerAt: new Date(Date.now() - 2 * 3600 * 1000) })).toBe("new");
    expect(deriveStage({ status: "closed", lastCustomerAt: new Date(Date.now() - 25 * 3600 * 1000) })).toBe("new");
  });

  it("stored labels win over derived ones; won/lost are never auto-derived", () => {
    const l = labelsOf({ lead_type: "sell", lead_stage: "won", topic: "buying", last_message: "payment bhej di" });
    expect(l).toEqual({ type: "sell", stage: "won", auto: false });
    const auto = labelsOf({ topic: "buying" });
    expect(auto).toEqual({ type: "buy", stage: "new", auto: true });
    expect(labelsOf({ lead_stage: "lost" }).stage).toBe("lost");
  });

  it("C-3: an order thread types Order even after the AI overwrites its topic", () => {
    /* A6 (SO-2026-0015): linkOrderToChat sets topic='order' AND
       context_kind='order', but topic is a single mutable slot — the
       payment-screenshot take-back ack overwrites it to "general"
       and the TX code scrolls out of last_message. context_kind is
       never touched by the agent, so it is the durable signal. */
    expect(deriveType({ topic: "general", context_kind: "order", last_message: "Photo mil gayi, shukriya" })).toBe("order");
    expect(deriveType({ topic: "order", context_kind: "order" })).toBe("order");
    expect(labelsOf({ topic: "general", context_kind: "order", last_message: "Photo mil gayi" }).type).toBe("order");
    /* An explicit new intent in the last message still wins, as before. */
    expect(deriveType({ topic: "order", context_kind: "order", last_message: "trade-in karna hai" })).toBe("trade-in");
  });

  it("C-3 consistency: agent topic 'sell' types Sell (its reply text does not match SELL_RE)", () => {
    /* agent.ts sets topic "sell", but its reply ("bech sakte hain")
       contains no SELL_RE word, so the thread derived null. */
    expect(deriveType({ topic: "sell", last_message: "Ji bilkul — aap apna laptop TechnoX ko bech sakte hain." })).toBe("sell");
    expect(deriveType({ topic: "sell" })).toBe("sell");
  });
});

describe("order stages — doc §7", () => {
  it("maps (handover status, payment_status) to the 6 stages", () => {
    expect(orderStage("pending", "awaiting")).toEqual({ stage: 1, stageText: "Placed" });
    expect(orderStage("pending", "submitted")).toEqual({ stage: 2, stageText: "Payment under review" });
    expect(orderStage("pending", "confirmed")).toEqual({ stage: 3, stageText: "Payment verified" });
    expect(orderStage("invoiced", "confirmed")).toEqual({ stage: 4, stageText: "Your laptop is being tested" });
    /* 24 Nov 2026: the CRM pipeline's own stages */
    expect(orderStage("confirmed", "confirmed")).toEqual({ stage: 3, stageText: "Payment verified" });
    expect(orderStage("operations", "confirmed")).toEqual({ stage: 4, stageText: "Your laptop is being tested" });
    expect(orderStage("ready", "confirmed")).toEqual({ stage: 4, stageText: "Quality check passed" });
    expect(orderStage("packed", "confirmed")).toEqual({ stage: 4, stageText: "Packed, ready to dispatch" });
    expect(orderStage("packed", "confirmed", "pickup")).toEqual({ stage: 4, stageText: "Packed, ready for pickup soon" });
    expect(orderStage("shipped", "confirmed")).toEqual({ stage: 5, stageText: "Dispatched" });
    expect(orderStage("delivered", "confirmed")).toEqual({ stage: 6, stageText: "Delivered" });
    expect(orderStage("completed", "confirmed")).toEqual({ stage: 6, stageText: "Delivered" });
    expect(orderStage("cancelled", "awaiting")).toEqual({ stage: 0, stageText: "Cancelled" });
  });
});

describe("order-linked chat message — video 2 follow-up", () => {
  const convRow = { id: 5, company_id: 1, channel: "website", status: "open", handled_by: "ai", customer_token: "a".repeat(32) };
  const msgRow = (body: string) => ({
    id: 9, conversation_id: 5, sender: "system", staff_user_id: null, body, media_type: null, media_url: null,
    label: null, external_id: null, kind: null, delivery: null, delivered_at: null, read_at: null, starred: 0,
    created_at: new Date(), staff_name: null,
  });
  function mockChat(existing: any | null) {
    const seen: string[] = [];
    const bodies: unknown[][] = [];
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      seen.push(sql);
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return (existing ? [existing] : []) as never;
      if (sql.startsWith("INSERT INTO tx_conversations")) return { insertId: 5 } as never;
      if (sql.startsWith("INSERT INTO tx_messages")) { bodies.push([...params]); return { insertId: 9 } as never; }
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [convRow] as never;
      if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages")) return [msgRow("Order SO-2026-0001 place ho gaya hai")] as never;
      return [] as never;
    });
    return { seen, bodies };
  }

  it("opens a conversation and posts the order note when the visitor has no open thread", async () => {
    const { seen, bodies } = mockChat(null);
    const id = await linkOrderToChat({ channel: "website", visitorId: "v-1", name: "Ali", phone: "03001234567",
      orderNumber: "SO-2026-0001", trackingCode: "TXX29MJ4SR", payable: 47999, items: "1 x HP EliteBook 840 G7" });
    expect(id).toBe(5);
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(true);
    expect(bodies).toHaveLength(1);
    const body = String(bodies[0][3]);
    expect(body).toContain("Order SO-2026-0001 place ho gaya hai");
    expect(body).toContain("1 x HP EliteBook 840 G7");
    expect(body).toContain("Rs 47,999");
    expect(body).toContain("Tracking code: TXX29MJ4SR");
    expect(seen.some((s) => s.startsWith("UPDATE tx_conversations SET last_message"))).toBe(true);
  });

  it("reuses the open thread, retargets it to the order and posts the note", async () => {
    const { seen, bodies } = mockChat(convRow);
    const id = await linkOrderToChat({ channel: "website", visitorId: "v-1",
      orderNumber: "SO-2026-0001", trackingCode: "TXX29MJ4SR", payable: 47999 });
    expect(id).toBe(5);
    expect(seen.some((s) => s.includes("context_kind = 'order'"))).toBe(true);
    expect(seen.some((s) => s.includes("topic = 'order'"))).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(String(bodies[0][3])).toContain("SO-2026-0001");
  });

  it("does nothing without a visitor id, or on a non website/app channel", async () => {
    const { seen } = mockChat(null);
    expect(await linkOrderToChat({ channel: "website", visitorId: null, orderNumber: "SO-1", trackingCode: "TXX29MJ4SR", payable: 1000 })).toBeNull();
    expect(await linkOrderToChat({ channel: "whatsapp", visitorId: "v-1", orderNumber: "SO-1", trackingCode: "TXX29MJ4SR", payable: 1000 })).toBeNull();
    expect(seen).toHaveLength(0);
  });
});
describe("finder match % — doc §4", () => {
  const gamingBeast = { name: "HP Omen RTX 4060", cpu: "Intel Core i7-13700H", ram: "16GB", storage: "512GB SSD", sale_price: 180000 };
  const officeBasic = { name: "HP EliteBook 840 G7", cpu: "Intel Core i5-10210U", ram: "8GB", storage: "256GB SSD", sale_price: 65000 };
  it("scores a strong gaming fit above a basic office laptop, with a plain-language reason", () => {
    const a = scoreMatch(gamingBeast, { workload: "Gaming", budget: 200000 });
    const b = scoreMatch(officeBasic, { workload: "Gaming", budget: 200000 });
    expect(a.match).toBeGreaterThan(b.match);
    expect(a.match).toBeLessThanOrEqual(98);
    expect(a.reason).toMatch(/16GB RAM/);
    expect(a.reason).toMatch(/dedicated graphics/);
    expect(a.reason).toMatch(/under your budget/);
    expect(b.match).toBeGreaterThanOrEqual(55);
  });
  it("rewards the 16GB+ RAM priority only when the laptop has it", () => {
    const withP = scoreMatch(gamingBeast, { workload: "Programming", priorities: ["16GB+ RAM"] });
    const withoutP = scoreMatch(gamingBeast, { workload: "Programming" });
    expect(withP.match).toBeGreaterThan(withoutP.match);
    const weak = scoreMatch(officeBasic, { workload: "Programming", priorities: ["16GB+ RAM"] });
    expect(weak.reason).toMatch(/less than the 16GB RAM/);
  });
  it("never claims battery/weight/screen — only CPU/RAM/storage/price in the reason", () => {
    const r = scoreMatch(gamingBeast, { workload: "Gaming", budget: 200000, priorities: ["Long battery", "Light to carry"] });
    expect(r.reason).not.toMatch(/battery|weight|screen/i);
  });
});
