import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { q } from "../db.js";
import { accountFromRequest, requireAccount } from "../lib/accounts.js";
import { logAudit } from "../lib/audit.js";
import { requirePerm } from "../lib/auth.js";
import { couponDiscount, couponProblem } from "../lib/coupons.js";
import { HttpError, badRequest, notFound } from "../lib/errors.js";
import { getSetting } from "../lib/settings.js";
import { normalizePhone } from "../lib/text.js";
import { safeJson } from "../lib/safeJson.js";
import { assessEligibility, deductionPercent, estimateBreakdown } from "../lib/tradein.js";
import { resolveValuationRules, valueTradeIn, valuationRange, type ConditionGrade, type ValuationAccessory, type ValuationIssue, type ValuationRules } from "../lib/valuation.js";

/* Faheem 18 Nov 2026: screen-on + lid/back are required, the rest optional. */
export const MIN_TRADEIN_PHOTOS = 2;
import { UPLOAD_DIR } from "./chat.js";
import { addMessage, createConversation, tradeinChatNote } from "../lib/chat.js";

/* ============================================================
   Faheem Round 2, Phase 2: the public payment details, coupons
   and trade-ins. (The payment journey itself lives in orders.ts
   and chat.ts; add-on pricing in catalog.ts + settings.)
============================================================ */
const C = () => config.COMPANY_ID;
const jsonArr = (v: unknown, rowId?: unknown): string[] => safeJson<string[]>(v, [], rowId);

/* Fix round 14 (PDF §10/§11, G13-4): "Inspection today" — the visit
   slot is stored as "Sun 2:00pm" (day abbreviation + time, see
   POST /trade-ins/:id/visit), so "today" is the slot's day token
   matching today's weekday in PKT (UTC+5, the shop's timezone).
   Exported for tests. */
const PKT_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const PKT_DAY_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/* 25 Nov 2026 (Faheem): shop hours — Mon–Sat 11:00 AM–11:00 PM,
   Sunday 2:00–7:00 PM. A 15-minute inspection visit must start and
   finish inside them. Exported for tests. */
export const SHOP_HOURS: Record<string, { open: string; close: string }> = {
  mon: { open: "11:00", close: "23:00" }, tue: { open: "11:00", close: "23:00" }, wed: { open: "11:00", close: "23:00" },
  thu: { open: "11:00", close: "23:00" }, fri: { open: "11:00", close: "23:00" }, sat: { open: "11:00", close: "23:00" },
  sun: { open: "14:00", close: "19:00" },
};
const hhmmToMin = (s: string) => { const [h, m] = s.split(":").map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : NaN; };
export function slotInShopHours(day: string, time: string, visitMinutes = 15): boolean {
  const h = SHOP_HOURS[day.trim().slice(0, 3).toLowerCase()];
  const t = hhmmToMin(time);
  if (!h || !Number.isFinite(t)) return false;
  return t >= hhmmToMin(h.open) && t + visitMinutes <= hhmmToMin(h.close);
}
export function shopHoursText(): string { return "Mon–Sat 11:00 AM–11:00 PM, Sunday 2:00–7:00 PM"; }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/* 1 Dec 2026 (Faheem): a visit slot carries its real date —
   "Wed 2 Dec, 2:00pm" — not just a weekday. The next date for a
   weekday in Pakistan time: today if the slot time has not passed,
   else the coming one. Exported for tests. */
export function nextSlotDate(day: string, time: string, now = Date.now()): Date {
  const pk = new Date(now + 5 * 3600 * 1000);
  const want = PKT_DAY_NAMES.findIndex((d) => d.toLowerCase() === day.trim().slice(0, 3).toLowerCase());
  let add = (want - pk.getUTCDay() + 7) % 7;
  const nowMin = pk.getUTCHours() * 60 + pk.getUTCMinutes();
  if (add === 0 && hhmmToMin(time) <= nowMin) add = 7;
  return new Date(Date.UTC(pk.getUTCFullYear(), pk.getUTCMonth(), pk.getUTCDate() + add));
}
export function slotDateLabel(d: Date): string { return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; }

export function isInspectionToday(slot: string | null, now = Date.now()): boolean {
  if (!slot) return false;
  const parts = slot.trim().replace(/,/g, " ").split(/\s+/);
  const token = parts[0]?.toLowerCase();
  if (!token) return false;
  const pk = new Date(now + 5 * 3600 * 1000);
  const today = pk.getUTCDay();
  const dayOk = token === PKT_DAY_NAMES[today].toLowerCase() || token === PKT_DAY_FULL[today].toLowerCase();
  /* slots booked since 1 Dec 2026 carry the date: "Wed 2 Dec, 2:00pm" */
  if (dayOk && /^\d{1,2}$/.test(parts[1] ?? "") && MONTHS.includes(parts[2] ?? "")) {
    return Number(parts[1]) === pk.getUTCDate() && parts[2] === MONTHS[pk.getUTCMonth()];
  }
  return dayOk;
}

/* Fix round 14 (PDF §10, G13-1): market-price staleness — a price is
   stale when its as-of date is older than staleDays (valuation
   rule priceStaleDays, default 30). No date at all counts as stale:
   freshness cannot be verified. Exported for tests. */
export function marketPriceStale(asOfDate: string | Date | null, staleDays: number, now = Date.now()): { stale: boolean; staleDays: number | null } {
  if (asOfDate == null || asOfDate === "") return { stale: true, staleDays: null };
  const at = new Date(asOfDate).getTime();
  if (!Number.isFinite(at)) return { stale: true, staleDays: null };
  const age = Math.floor((now - at) / 86_400_000);
  return { stale: age > staleDays, staleDays: age };
}

/* M-P1-1: strip the backend purchase price out of an estimate breakdown
   for customer-facing responses (admin responses keep the full object). */
const stripPurchasePrice = (b: ReturnType<typeof estimateBreakdown>, admin: boolean) => {
  if (admin) return b;
  const { purchasePrice: _pp, ...rest } = b;
  return rest;
};

/* match the customer's laptop to a CRM product to read its backend
   purchase price (never exposed in customer responses — M-P1-1).
   P2-A9 (QA-3): the old match took the FIRST LIKE %token% hit
   (ORDER BY id LIMIT 1), so a vague model string could match the
   wrong product and the estimate was priced off that product's
   backend purchase price. Now every candidate is scored and a
   weak match returns NO match (needs_review) instead of a wrong
   one: the full "company model" string in the name wins, else at
   least TWO distinct tokens must appear in the name; ties go to
   the lowest id. A lone token can never misprice an estimate.
   QA-3 fix2 (generation discrimination): P2-A9 still could not
   tell generations apart, and a G5 trade-in was matched to a G9
   product live. The token filter dropped every 2-character token
   (`t.length > 2`), so "G5"/"G9" never entered the tokens, the
   LIKE query or the score at all — a G5 and a G9 candidate tied
   on the shared tokens ("elitebook", "840") and the tie went to
   the lowest id, and the full-string bonus only saves the match
   when the input is an exact prefix of the product name (any
   extra word after the generation, e.g. "840 G5 i5", breaks it).
   Generation is now a first-class signal: "G5" is kept as a
   token, and both the G-series token (G5…G9) and the CPU
   generation ("8th Gen"/"12th Gen"/"Gen 9") are extracted from
   the input and from each candidate name. A candidate whose
   G-series token CONFLICTS with the input's is a different
   laptop and is skipped outright — so a G5 input can never land
   on a G9 product while a G5 (or generation-less) candidate
   exists, and returns NO match (needs_review) when every
   candidate conflicts. A matching G-series token scores +12, a
   matching CPU generation +8, a conflicting CPU generation −12;
   a candidate with no generation token at all stays neutral.
   Vague inputs with no generation token are unaffected.
   Exported for tests. */
const GEN_SERIES_RE = /\bg(\d{1,2})\b/;
const CPU_GEN_RE = /(\d{1,2})(?:st|nd|rd|th)\s*gen\b|\bgen\s*(\d{1,2})\b/;
/* Round 15 (sell-flow follow-up, 15 Nov 2026): the processor tier is
   a first-class signal, same as the G-series token above. SR-19
   live: the form said "Dell Latitude 7300 Core i5" but the match
   landed on "Dell Latitude 7300 Core i7 8th Gen" — the matcher only
   ever saw company + model, so the i5 and i7 variants tied on the
   shared tokens and the tie went to the lowest id. "Core i5" vs
   "Core i7" (or Ryzen 5 vs Ryzen 7) is a different laptop: a
   candidate whose tier CONFLICTS with the input's is skipped
   outright, a matching tier scores +8, a tier-less candidate stays
   neutral. The tier is read from the model string AND the separate
   processor field (POST /trade-ins carries them apart). Inputs with
   no tier are unaffected. */
const CPU_TIER_RE = /\bryzen\s*([3579])\b|(?:core\s+)?i([3579])\b/;
export function extractProcessorTier(s: string): string | null {
  const m = s.toLowerCase().match(CPU_TIER_RE);
  if (!m) return null;
  return m[1] ? `r${m[1]}` : `i${m[2]}`;
}
function extractGeneration(s: string): { g: number | null; cpu: number | null } {
  const g = s.match(GEN_SERIES_RE);
  const cpu = s.match(CPU_GEN_RE);
  return { g: g ? Number(g[1]) : null, cpu: cpu ? Number(cpu[1] ?? cpu[2]) : null };
}
export async function matchProduct(company: string, model: string, productId?: number, processor?: string) {
  if (productId) {
    const [p] = await q<any[]>(`SELECT id, purchase_price FROM products WHERE id = ? AND company_id = ? AND status = 'active'`, [productId, C()]);
    if (p) return p;
  }
  /* 2-character tokens are dropped, EXCEPT a G-series token
     ("g5"…"g9"): it is the generation signal and must survive. */
  const tokens = [...new Set(`${company} ${model}`.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 || /^g\d{1,2}$/.test(t)))].slice(0, 6);
  if (!tokens.length) return null;
  const full = `${company} ${model}`.trim().toLowerCase();
  const inputGen = extractGeneration(full);
  /* Processor tier: from the model string ("… G5 i5") and from the
     separate processor field ("Core i5") — either source counts. */
  const inputTier = extractProcessorTier(`${full} ${processor ?? ""}`);
  const likeSql = tokens.map(() => `name LIKE ?`).join(" OR ");
  const rows = await q<any[]>(
    `SELECT id, name, purchase_price FROM products WHERE company_id = ? AND status = 'active' AND (${likeSql}) ORDER BY id LIMIT 20`,
    [C(), ...tokens.map((t) => `%${t}%`)]);
  let best: any = null; let bestScore = -1;
  for (const r of rows) {
    const name = String(r.name ?? "").toLowerCase();
    const candGen = extractGeneration(name);
    /* G-series conflict = a different laptop, not a worse match. */
    if (inputGen.g != null && candGen.g != null && candGen.g !== inputGen.g) continue;
    /* Processor-tier conflict = a different laptop too (SR-19: an
       i5 form must never land on the i7 variant). A tier-less
       candidate stays neutral — it is not a conflict. */
    const candTier = extractProcessorTier(name);
    if (inputTier != null && candTier != null && candTier !== inputTier) continue;
    const matched = tokens.filter((t) => name.includes(t)).length;
    /* The full-string bonus only counts when "company model" is more
       than one token: a lone "7300" IS the whole input, so it must
       not bonus itself into a match. */
    const fullHit = tokens.length > 1 && name.includes(full);
    let score = (fullHit ? 10 : 0) + matched * 2;
    if (inputGen.g != null && candGen.g === inputGen.g) score += 12;
    if (inputTier != null && candTier === inputTier) score += 8;
    if (inputGen.cpu != null) {
      if (candGen.cpu === inputGen.cpu) score += 8;
      else if (candGen.cpu != null) score -= 12;
    }
    if ((fullHit || matched >= 2) && score > bestScore) { best = r; bestScore = score; }
  }
  return best;
}


/* 22 Nov 2026 (tester items #7/#10): the website/app estimate used to
   price ONLY off a laptop currently in stock — once the shop's
   Latitude 7400 sold, SR-38 got no estimate (null) and the owner had
   to pick "Other". The resale price now comes from (1) the CRM's
   "Market resale prices" table (tx_market_prices, team-entered, the
   doc §11 source), then (2) any catalogue laptop with that model —
   sold-out ones included, because the shop's own last sale price is
   exactly "market prices from own sales". Same scoring rules as
   matchProduct: ≥2 token hits or the full string, G-series and
   processor-tier conflicts skipped. Nothing is invented: no match
   returns null and the request goes to the team (needs_review).
   Exported for tests. */
export function scoreResaleCandidate(input: { full: string; tokens: string[]; tier: string | null; gen: { g: number | null; cpu: number | null } }, candidateName: string): number {
  const name = candidateName.toLowerCase();
  const candGen = extractGeneration(name);
  if (input.gen.g != null && candGen.g != null && candGen.g !== input.gen.g) return -1;
  const candTier = extractProcessorTier(name);
  if (input.tier != null && candTier != null && candTier !== input.tier) return -1;
  const matched = input.tokens.filter((t) => name.includes(t)).length;
  const fullHit = input.tokens.length > 1 && name.includes(input.full);
  if (!(fullHit || matched >= 2)) return -1;
  let score = (fullHit ? 10 : 0) + matched * 2;
  if (input.gen.g != null && candGen.g === input.gen.g) score += 12;
  if (input.tier != null && candTier === input.tier) score += 8;
  if (input.gen.cpu != null) {
    if (candGen.cpu === input.gen.cpu) score += 8;
    else if (candGen.cpu != null) score -= 12;
  }
  return score;
}
export function resaleInput(company: string, model: string, processor?: string | null) {
  const full = `${company} ${model}`.trim().toLowerCase().replace(/\s+/g, " ");
  const tokens = [...new Set(full.split(/[^a-z0-9]+/).filter((t) => t.length > 2 || /^g\d{1,2}$/.test(t)))].slice(0, 6);
  return { full, tokens, tier: extractProcessorTier(`${full} ${processor ?? ""}`), gen: extractGeneration(full) };
}
export async function findResalePriceServer(company: string, model: string, processor?: string | null):
  Promise<{ price: number; asOfDate: string | null; stockCount: number; source: "market" | "catalogue" } | null> {
  const input = resaleInput(company, model, processor);
  if (!input.tokens.length) return null;
  const like = input.tokens.map(() => `CONCAT(model, ' ', COALESCE(config, '')) LIKE ?`).join(" OR ");
  try {
    const rows = await q<any[]>(`SELECT model, config, resale_price, stock, as_of_date FROM tx_market_prices WHERE company_id = ? AND (${like}) LIMIT 50`,
      [C(), ...input.tokens.map((t) => `%${t}%`)]);
    let best: any = null; let bestScore = -1;
    for (const r of rows) {
      const sc = scoreResaleCandidate(input, `${r.model} ${r.config ?? ""}`);
      if (sc > bestScore && Number(r.resale_price) > 0) { best = r; bestScore = sc; }
    }
    if (best) return { price: Number(best.resale_price), asOfDate: best.as_of_date ? new Date(best.as_of_date).toISOString().slice(0, 10) : null,
      stockCount: best.stock == null ? 0 : Number(best.stock), source: "market" };
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_NO_SUCH_TABLE") throw e;
  }
  const plike = input.tokens.map(() => `name LIKE ?`).join(" OR ");
  const prows = await q<any[]>(`SELECT id, name, sale_price FROM products WHERE company_id = ? AND sale_price > 0 AND (${plike}) ORDER BY id DESC LIMIT 40`,
    [C(), ...input.tokens.map((t) => `%${t}%`)]);
  let best: any = null; let bestScore = -1;
  for (const r of prows) {
    const sc = scoreResaleCandidate(input, String(r.name ?? ""));
    if (sc > bestScore) { best = r; bestScore = sc; }
  }
  if (!best) return null;
  return { price: Number(best.sale_price), asOfDate: null, stockCount: 0, source: "catalogue" };
}

/* 25 Nov 2026 (Faheem): what a trade-in is priced FROM.
   1. We have this model (a matching CRM product with a purchase
      price): our purchase price, basis "stock".
   2. Otherwise: the LOWEST market sale price on record for the
      best-matching model (tx_market_prices), basis "market".
   3. Otherwise: our own lowest catalogue sale price for it, basis
      "market" (still a sale price, so the market band applies).
   The customer never sees the basis price — only the range. */
export async function findTradeinBasis(company: string, model: string, processor?: string | null):
  Promise<{ basis: "stock" | "market"; price: number; note: string; asOfDate: string | null } | null> {
  const p = await matchProduct(company, model, undefined, processor ?? undefined);
  if (p && Number(p.purchase_price) > 0) {
    const [row] = await q<any[]>(`SELECT name FROM products WHERE id = ?`, [p.id]);
    return { basis: "stock", price: Number(p.purchase_price), note: `our purchase price, ${row?.name ?? "product"} #${p.id}`, asOfDate: null };
  }
  const input = resaleInput(company, model, processor);
  if (!input.tokens.length) return null;
  const like = input.tokens.map(() => `CONCAT(model, ' ', COALESCE(config, '')) LIKE ?`).join(" OR ");
  try {
    const rows = await q<any[]>(`SELECT model, config, resale_price, source, as_of_date FROM tx_market_prices WHERE company_id = ? AND resale_price > 0 AND (${like}) LIMIT 50`,
      [C(), ...input.tokens.map((t) => `%${t}%`)]);
    let bestScore = -1; let best: any[] = [];
    for (const r of rows) {
      const sc = scoreResaleCandidate(input, `${r.model} ${r.config ?? ""}`);
      /* 1 Dec 2026: -1 means "not this laptop" (other generation /
         processor tier). It used to tie with the starting -1 and get
         picked — an 840 G5 was priced from an 840 G8 at Rs 132,000. */
      if (sc < 0) continue;
      if (sc > bestScore) { bestScore = sc; best = [r]; } else if (sc === bestScore) best.push(r);
    }
    if (best.length) {
      const low = best.reduce((a, b) => (Number(b.resale_price) < Number(a.resale_price) ? b : a));
      return { basis: "market", price: Number(low.resale_price),
        note: `lowest market price${low.source ? `, ${low.source}` : ""}${low.as_of_date ? `, ${new Date(low.as_of_date).toISOString().slice(0, 10)}` : ""}`,
        asOfDate: low.as_of_date ? new Date(low.as_of_date).toISOString().slice(0, 10) : null };
    }
  } catch (e) {
    if ((e as { code?: string }).code !== "ER_NO_SUCH_TABLE") throw e;
  }
  const r = await findResalePriceServer(company, model, processor);
  return r ? { basis: "market", price: r.price, note: "our catalogue sale price (no market price on record)", asOfDate: r.asOfDate } : null;
}

/* P2-A9 (QA-3): POST /trade-ins used to store arbitrary `pictures`
   URLs verbatim — any external URL. Only /media/… paths (files the
   customer actually uploaded through /media or /trade-ins/:id/photos)
   are stored; anything else is dropped, never stored. PDF re-audit
   (§11): 2 photos are required — POST /trade-ins now rejects a
   submission with fewer than 2 valid photos (checked after this
   filter, so 4 external URLs count as 0). Exported for tests. */
export const MEDIA_PICTURE_RE = /^\/media\/[a-f0-9]{24}\.[a-z0-9]+$/;
export function filterMediaPictures(pictures: string[]): string[] {
  return pictures.filter((u) => MEDIA_PICTURE_RE.test(u));
}

/* Round 15 (sell-flow follow-up, SR-19): rebuild valueTradeIn()
   inputs from a stored v3_breakdown so POST /admin/trade-ins/:id/match
   can re-price the attached v3 estimate from the newly matched
   product's sale price. NOTHING is guessed: the grade, battery,
   stock, days-to-sell, issues, accessories and trade-in flag all
   come from the stored breakdown (valueTradeIn() writes every one
   of them there); the generation comes from the row; the category is
   recovered from the stored margin (14 macbook, 22 gaming — the
   workstation margin is the same 22%, so "gaming" reproduces the
   maths exactly; 25 is the older-than-8th-gen margin, reproduced
   by the row's generation whatever the category). Returns null when
   the breakdown is missing or unusable — the caller then leaves the
   v3 range untouched instead of repricing on an assumption.
   Exported for tests. */
const V3_GRADES = ["mint", "excellent", "good", "fair", "rough"];
const V3_ISSUES = ["screen_spots", "keys_not_working", "loose_hinge", "battery_not_charging", "speaker_mic", "other"];
const V3_ACCESSORIES = ["charger"];
export function v3InputsFromBreakdown(breakdown: any, row: any): {
  category: "business" | "macbook" | "gaming";
  generation: number | null; condition: ConditionGrade; batteryPercent: number | null;
  stockCount: number | null; daysToSell: number | null;
  issues: ValuationIssue[]; accessories: ValuationAccessory[]; isTradeIn: boolean; photosComplete: boolean;
  basis?: "stock" | "market"; basisNote?: string | null;
} | null {
  if (!breakdown || typeof breakdown !== "object") return null;
  if (!V3_GRADES.includes(breakdown.conditionGrade)) return null;
  const margin = Number(breakdown.marginPercent);
  /* 25 Nov 2026: a basis-priced estimate carries its own discount % */
  const basis = breakdown.basis === "stock" || breakdown.basis === "market" ? breakdown.basis as "stock" | "market" : null;
  if (!basis && ![14, 18, 22, 25].includes(margin)) return null;
  const keys = <T extends string>(v: unknown, valid: readonly T[]): T[] =>
    (Array.isArray(v) ? v : []).map((x: any) => x?.key).filter((k: unknown): k is T => typeof k === "string" && (valid as readonly string[]).includes(k));
  const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    category: margin === 14 ? "macbook" : margin === 22 ? "gaming" : "business",
    generation: row?.generation == null ? null : Number(row.generation),
    condition: breakdown.conditionGrade as ConditionGrade,
    batteryPercent: numOrNull(breakdown.batteryPercent),
    stockCount: numOrNull(breakdown.stockCount),
    daysToSell: numOrNull(breakdown.daysToSell),
    issues: keys(breakdown.issues, V3_ISSUES as ValuationIssue[]),
    accessories: keys(breakdown.accessories, V3_ACCESSORIES as ValuationAccessory[]),
    isTradeIn: Number(breakdown.tradeInBonus ?? 0) > 0,
    photosComplete: jsonArr(row?.pictures, row?.id).length >= 4,
    ...(basis ? { basis, basisNote: typeof breakdown.basisNote === "string" ? breakdown.basisNote : null } : {}),
  };
}

/* Round 17 (SR-23) — final price at onsite inspection, from the v3
   valuation, NOT the legacy purchase-price deduction. The "Set final
   price" step used to run deductionPercent() (best 15% / worst 30%)
   over the purchase price, so a request whose v3 point was Rs 38,000
   (resale 47,999, good condition, 85% battery) came out at
   Rs 28,000 = 40,000 × 0.7 — the legacy system estimate, below the
   approved range. This re-runs the §11 engine (valueTradeIn) from
   the stored v3_breakdown with ONLY condition + battery replaced by
   the onsite values staff enter — every other input (resale price,
   margin/category, stock, demand, issues, accessories, trade-in
   bonus) is rebuilt from the breakdown by v3InputsFromBreakdown, so
   nothing is guessed and the same onsite inputs reproduce the stored
   v3 point exactly. Returns null when there is no usable v3 estimate
   (no v3_point, or the breakdown is missing/corrupt) — the caller
   then keeps the legacy purchase-price deduction as the fallback.
   Exported for tests. */
export function v3FinalPrice(
  breakdown: any,
  row: any,
  onsite: { conditionScore: number; batteryPercent: number },
  rules: ValuationRules
): number | null {
  const inputs = v3InputsFromBreakdown(breakdown, row);
  if (!inputs) return null;
  const resalePrice = Number(breakdown?.resalePrice);
  if (!Number.isFinite(resalePrice) || resalePrice <= 0) return null;
  const out = valueTradeIn({
    resalePrice,
    category: inputs.category,
    generation: inputs.generation,
    conditionScore: onsite.conditionScore,
    batteryPercent: onsite.batteryPercent,
    stockCount: inputs.stockCount,
    daysToSell: inputs.daysToSell,
    issues: inputs.issues,
    accessories: inputs.accessories,
    isTradeIn: inputs.isTradeIn,
    photosComplete: inputs.photosComplete,
    basis: inputs.basis ?? null,
    basisNote: inputs.basisNote ?? null,
  }, rules);
  return out.point;
}

export async function phase2Routes(app: FastifyInstance) {
  /* ---------- where to pay: shown at checkout and in the chat ---------- */
  app.get("/payment-details", async () => getSetting("payment"));

  /* ================= coupons ================= */
  const couponShape = (r: any) => ({
    id: r.id, code: r.code, ownerAccountId: r.owner_account_id ?? null,
    discountType: r.discount_type, discountValue: Number(r.discount_value),
    maxDiscount: r.max_discount == null ? null : Number(r.max_discount), minTotal: Number(r.min_total),
    ownerPoints: Number(r.owner_points), expiresAt: r.expires_at, maxUses: r.max_uses,
    usedCount: Number(r.used_count), status: r.status, createdAt: r.created_at,
  });

  /* checkout preview: what would this code take off a cart of `total`? */
  app.post("/coupons/validate", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const b = z.object({ code: z.string().trim().min(1).max(32), total: z.number().min(0) }).parse(req.body);
    const [r] = await q<any[]>(`SELECT * FROM tx_coupons WHERE company_id = ? AND code = ?`, [C(), b.code.toUpperCase()]);
    if (!r) throw badRequest("This coupon code is not valid");
    const problem = couponProblem(r, b.total);
    if (problem) throw badRequest(problem);
    return { code: r.code, discount: couponDiscount(r, b.total), expiresAt: r.expires_at };
  });

  /* a signed-in customer / affiliate makes their own code to share:
     whoever uses it saves money, the owner earns loyalty points */
  app.post("/account/coupons", async (req, reply) => {
    const a = await requireAccount(req);
    const b = z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9-]{4,32}$/, "Use 4-32 letters, numbers or dashes").optional(),
      discountType: z.enum(["percent", "fixed"]).default("percent"),
      discountValue: z.number().positive(),
      expiresInDays: z.number().int().min(1).max(365).default(30),
    }).parse(req.body);
    /* self-service codes stay modest; bigger ones are staff-made */
    if (b.discountType === "percent" && b.discountValue > 30) throw badRequest("Your own coupon can be at most 30% off. Ask the team for a bigger one.");
    if (b.discountType === "fixed" && b.discountValue > 5000) throw badRequest("Your own coupon can be at most Rs 5,000 off. Ask the team for a bigger one.");
    const code = (b.code ?? `${(a.name || "TX").replace(/[^A-Za-z]/g, "").slice(0, 5).toUpperCase() || "TX"}${crypto.randomInt(100, 1000)}`).toUpperCase();
    const [clash] = await q<any[]>(`SELECT id FROM tx_coupons WHERE company_id = ? AND code = ?`, [C(), code]);
    if (clash) throw badRequest("This coupon code is already taken");
    const exp = new Date(Date.now() + b.expiresInDays * 86400000);
    const r = await q<any>(`INSERT INTO tx_coupons (company_id, code, owner_account_id, discount_type, discount_value, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [C(), code, a.id, b.discountType, b.discountValue, exp]);
    const [row] = await q<any[]>(`SELECT * FROM tx_coupons WHERE id = ?`, [r.insertId]);
    reply.status(201);
    return couponShape(row);
  });

  app.get("/account/coupons", async (req) => {
    const a = await requireAccount(req);
    const rows = await q<any[]>(
      `SELECT c.*, COALESCE(SUM(u.points_awarded), 0) AS points_earned, COUNT(u.id) AS uses
         FROM tx_coupons c LEFT JOIN tx_coupon_uses u ON u.coupon_id = c.id
        WHERE c.owner_account_id = ? GROUP BY c.id ORDER BY c.id DESC`, [a.id]);
    return rows.map((r) => ({ ...couponShape(r), uses: Number(r.uses), pointsEarned: Number(r.points_earned) }));
  });

  app.get("/admin/coupons", async (req) => {
    await requirePerm(req, "rewards.manage");
    const rows = await q<any[]>(`SELECT * FROM tx_coupons WHERE company_id = ? ORDER BY id DESC LIMIT 300`, [C()]);
    return rows.map(couponShape);
  });

  app.post("/admin/coupons", async (req, reply) => {
    const a = await requirePerm(req, "rewards.manage");
    const b = z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9-]{3,32}$/), ownerAccountId: z.number().int().positive().nullable().optional(),
      discountType: z.enum(["percent", "fixed"]), discountValue: z.number().positive(),
      maxDiscount: z.number().min(0).nullable().optional(), minTotal: z.number().min(0).default(0),
      ownerPoints: z.number().int().min(0).default(100), expiresAt: z.string().datetime().nullable().optional(),
      maxUses: z.number().int().min(1).nullable().optional(),
    }).parse(req.body);
    if (b.discountType === "percent" && b.discountValue > 100) throw badRequest("Percent discount cannot be over 100");
    const code = b.code.toUpperCase();
    const [clash] = await q<any[]>(`SELECT id FROM tx_coupons WHERE company_id = ? AND code = ?`, [C(), code]);
    if (clash) throw badRequest("This coupon code is already taken");
    const r = await q<any>(
      `INSERT INTO tx_coupons (company_id, code, owner_account_id, discount_type, discount_value, max_discount, min_total, owner_points, expires_at, max_uses, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [C(), code, b.ownerAccountId ?? null, b.discountType, b.discountValue, b.maxDiscount ?? null, b.minTotal, b.ownerPoints,
       b.expiresAt ? new Date(b.expiresAt) : null, b.maxUses ?? null, a.userId]);
    const [row] = await q<any[]>(`SELECT * FROM tx_coupons WHERE id = ?`, [r.insertId]);
    reply.status(201);
    return couponShape(row);
  });

  app.patch("/admin/coupons/:id", async (req) => {
    await requirePerm(req, "rewards.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({
      status: z.enum(["active", "disabled"]).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      maxUses: z.number().int().min(1).nullable().optional(),
    }).parse(req.body);
    const sets: string[] = []; const args: unknown[] = [];
    if (b.status !== undefined) { sets.push("status = ?"); args.push(b.status); }
    if (b.expiresAt !== undefined) { sets.push("expires_at = ?"); args.push(b.expiresAt ? new Date(b.expiresAt) : null); }
    if (b.maxUses !== undefined) { sets.push("max_uses = ?"); args.push(b.maxUses); }
    if (!sets.length) throw badRequest("Nothing to change");
    const r = await q<any>(`UPDATE tx_coupons SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`, [...args, id, C()]);
    if (!r.affectedRows) throw notFound("Coupon not found");
    return { ok: true };
  });

  /* ================= trade-ins ================= */
  /* Design v3.0 (§11) valuation estimate — POST /trade-ins/estimate.
     Prices off the MARKET RESALE price (own sales + market checks),
     not the backend purchase price the old POST /trade-ins flow
     uses. PDF re-audit (CRITICAL): this endpoint is unauthenticated
     and used to return the FULL valueTradeIn() result — point,
     breakdown (resale price, margin, condition/battery/stock/demand
     steps, accessories, issues, trade-in bonus, subtotal) and the
     "Why this price?" explanation lines. The customer-facing
     response is now ONLY low/high + validUntil + approval (+ warnings
     when there are any): the full breakdown is stored with the
     submission (v3_breakdown, migration 015) and stays staff-only —
     the admin trade-in shape below is the only place it is read back.
     The website/app MUST show the customer only the range + "final
     price after a quick check" (doc §11). */
  /* Tester #7/#10: resale price for the instant estimate when no
     in-stock laptop matches (see findResalePriceServer). Public and
     rate-limited; returns only the price the range is built from. */
  app.get("/trade-ins/resale-price", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const b = z.object({ company: z.string().trim().max(60).default(""), model: z.string().trim().min(2).max(120), processor: z.string().trim().max(60).optional() }).parse(req.query);
    const r = await findResalePriceServer(b.company, b.model, b.processor ?? null);
    return r ? { found: true, price: r.price, asOfDate: r.asOfDate, stockCount: r.stockCount } : { found: false };
  });

  app.post("/trade-ins/estimate", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const b = z.object({
      resalePrice: z.number().positive().max(10_000_000),
      resalePriceAsOf: z.string().trim().max(30).optional(),
      category: z.enum(["business", "macbook", "gaming", "workstation", "other"]).default("other"),
      generation: z.number().int().min(1).max(20).optional(),
      condition: z.enum(["mint", "excellent", "good", "fair", "rough"]).optional(),
      conditionScore: z.number().min(1).max(10).optional(),
      batteryPercent: z.number().int().min(0).max(100).optional(),
      stockCount: z.number().int().min(0).max(10000).optional(),
      daysToSell: z.number().int().min(0).max(3650).optional(),
      issues: z.array(z.enum(["screen_spots", "keys_not_working", "loose_hinge", "battery_not_charging", "speaker_mic", "other"])).max(5).default([]),
      /* PDF §10 accessories ONLY (fix round 2, 14 Nov 2026): charger,
         box, bag, receipt. The video-2 extras (extra battery, carrying
         case) are not in the PDF and were removed from valuation.ts —
         sending them now 400s, so they must not be accepted here. */
      accessories: z.array(z.enum(["charger"])).max(1).default([]),
      isTradeIn: z.boolean().default(false),
      photosComplete: z.boolean().default(false),
      tradeInId: z.number().int().positive().optional(),
      phone: z.string().max(30).optional(),
      /* 25 Nov 2026: the laptop itself, so the SERVER picks the basis
         (our purchase price, or the lowest market price). Optional:
         old clients still send only resalePrice. */
      company: z.string().trim().max(80).optional(),
      model: z.string().trim().max(150).optional(),
      processor: z.string().trim().max(120).optional(),
    }).parse(req.body);
    const rules = resolveValuationRules(await getSetting("valuation"));
    let laptop = b.model ? { company: b.company ?? "", model: b.model, processor: b.processor ?? null } : null;
    if (!laptop && b.tradeInId) {
      const [tr] = await q<any[]>(`SELECT company, model, processor FROM tx_tradeins WHERE id = ? AND company_id = ?`, [b.tradeInId, C()]);
      if (tr) laptop = { company: String(tr.company ?? ""), model: String(tr.model ?? ""), processor: tr.processor ?? null };
    }
    const found = laptop ? await findTradeinBasis(laptop.company, laptop.model, laptop.processor) : null;
    const out = valueTradeIn({
      resalePrice: found?.price ?? b.resalePrice, resalePriceAsOf: found ? found.asOfDate : b.resalePriceAsOf, category: b.category, generation: b.generation ?? null,
      condition: b.condition, conditionScore: b.conditionScore ?? null, batteryPercent: b.batteryPercent ?? null,
      stockCount: b.stockCount ?? null, daysToSell: b.daysToSell ?? null, issues: b.issues, accessories: b.accessories,
      isTradeIn: b.isTradeIn, photosComplete: b.photosComplete,
      /* the client's resalePrice is a sale price, so without a server
         basis it is priced on the market band */
      basis: found?.basis ?? "market", basisNote: found?.note ?? "price sent by the website",
    }, rules);
    if (b.tradeInId) {
      /* Attaching an estimate to a submission needs the same proof
         of ownership as the photo upload (account or phone); a
         missing trade-in and a wrong phone both 404 alike. */
      const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [b.tradeInId, C()]);
      if (!t) throw notFound("Trade-in not found");
      const account = await accountFromRequest(req);
      const authed = (account?.id != null && t.account_id != null && Number(t.account_id) === account.id)
        || (b.phone != null && normalizePhone(b.phone) != null && normalizePhone(b.phone) === normalizePhone(t.phone));
      if (!authed) throw notFound("Trade-in not found");
      /* Trade-in form: 2 photos are required (screen on + lid/back,
         Faheem 18 Nov 2026) — an estimate cannot be attached to a
         submission with fewer. */
          if (jsonArr(t.pictures, t.id).length < MIN_TRADEIN_PHOTOS) {
            throw badRequest("Add the 2 required photos (screen on and lid/back) before requesting an estimate");
      }
      try {
        const keepStatus = t.status === "final" || t.status === "rejected" || t.status === "visit_booked";
        await q(`UPDATE tx_tradeins SET v3_point = ?, v3_low = ?, v3_high = ?, v3_valid_until = ?, v3_breakdown = ?, v3_approval = ?${keepStatus ? "" : ", status = 'estimated'"} WHERE id = ?`,
          [out.point, out.low, out.high, new Date(out.validUntil), JSON.stringify(out.breakdown), out.approval, b.tradeInId]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e; // pre-015 DB: estimate still returned, just not stored
      }
    }
    /* Customer-facing shape only — see the header comment above:
       no point, no breakdown, no "Why this price?" lines. */
    return {
      low: out.low, high: out.high, validUntil: out.validUntil, approval: out.approval,
    };
  });

  /* Design v3.0 (§10) inspection visit slots. The defaults are the
     DOC'S EXAMPLE (Sat/Sun/Mon/Tue, 12:00pm/2:00pm/3:30pm/5:00pm/
     6:30pm/8:00pm — the "Book shop visit" screen), not confirmed
     shop hours — the team sets real slots in admin settings
     (inspection key) before customers book. */
  const fmtSlotTime = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
    return `${h % 12 || 12}:${String(m).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
  };
  /* 25 Nov 2026: per-day times inside shop hours (timesByDay); a day
     with no time inside its hours is left out. days/times/displayTimes
     stay for older clients. */
  const slotsInHours = (s: { days: string[]; times: string[] }) => {
    const timesByDay: Record<string, string[]> = {};
    for (const d of s.days) {
      const ts = s.times.filter((t) => slotInShopHours(d, t));
      if (ts.length) timesByDay[d] = ts;
    }
    return timesByDay;
  };
  app.get("/trade-ins/slots", async () => {
    const s = await getSetting("inspection");
    const timesByDay = slotsInHours(s);
    const days = s.days.filter((d) => timesByDay[d]);
    const times = s.times.filter((t) => days.some((d) => timesByDay[d].includes(t)));
    return {
      days, times, displayTimes: times.map(fmtSlotTime),
      timesByDay,
      displayTimesByDay: Object.fromEntries(Object.entries(timesByDay).map(([d, ts]) => [d, ts.map(fmtSlotTime)])),
      /* 1 Dec 2026: the real date each day button stands for (the
         next one in Pakistan time), e.g. { Wed: "Wed 2 Dec" } */
      dateLabelByDay: Object.fromEntries(days.map((d) => {
        const ts = timesByDay[d];
        const last = ts[ts.length - 1];
        return [d, `${d} ${slotDateLabel(nextSlotDate(d, last))}`];
      })),
      shopHours: shopHoursText(),
      note: `Shop hours: ${shopHoursText()}. The visit takes about 15 minutes.`,
    };
  });

  /* Book the 15-minute inspection visit for a trade-in. Same
     ownership proof as the photo upload (account or phone).
     Fix round 14 (G12-10): the website's /account/sell-requests
     pages call POST /trade-ins/:code/book-visit — same handler,
     same validation against /trade-ins/slots, same visit_booked
     status. :code is the numeric trade-in id (the "reference" the
     website thank-you screen shows). */
  /* 1 Dec 2026 (Faheem): each step of a sell / trade-in request is
     posted into the request's own chat, in the same plain Roman-Urdu
     voice as the first acknowledgement. */
  const rsPk = (n: unknown) => `Rs ${Math.round(Number(n) || 0).toLocaleString("en-PK")}`;
  const PAYOUT_LABEL: Record<string, string> = { cash: "cash (shop par)", bank: "bank transfer", jazzcash: "JazzCash", easypaisa: "Easypaisa", trade_in_credit: "trade-in credit" };
  const tradeinStepNote = (t: any, event: string): string | null => {
    const ref = `SR-${t.id}`;
    if (event === "range" && t.sent_low != null) return `${ref}: aap ke laptop ki approved price range ${rsPk(t.sent_low)} – ${rsPk(t.sent_high)} hai.${t.sent_note ? ` ${t.sent_note}.` : ""} Ab apni request ke page par shop visit ka din aur waqt book kar lein (15 minute ki inspection).`;
    if (event === "visit" && t.visit_slot) return `${ref}: aap ka shop visit book ho gaya: ${t.visit_slot}. Saath laayein: laptop + charger, CNIC, aur Windows / iCloud se sign out. Pata: Siddique Trade Center, Gulberg II, Lahore.`;
    if (event === "final" && t.final_price != null) return `${ref}: inspection mukammal. Final price ${rsPk(t.final_price)} hai. Apni request ke page par payment ka tareeqa chun kar accept kar dein.`;
    if (event === "accepted") return `${ref}: shukriya, aap ne final price accept kar li${t.accepted_payout ? ` (${PAYOUT_LABEL[t.accepted_payout] ?? t.accepted_payout})` : ""}. Hamari team payment confirm karegi.`;
    if (event === "declined") return `${ref}: aap ne final price decline ki. Koi sawal ho to yahin likh dein.`;
    if (event === "paid" && t.payout_method) return t.payout_method === "trade_in_credit"
      ? `${ref}: ${rsPk(t.payout_amount)} trade-in credit aap ke account mein add ho gaya (Rs 2,000 bonus samet). Ye aap ke naye laptop ki qeemat mein lag jayega.`
      : `${ref}: ${rsPk(t.payout_amount)} ki payment ${PAYOUT_LABEL[t.payout_method] ?? t.payout_method} se kar di gayi${t.payout_reference ? ` (ref ${t.payout_reference})` : ""}. Techno X ke saath deal ka shukriya!`;
    if (event === "rejected") return `${ref}: maazrat, ye laptop hamari shara'it par poora nahi utra, is liye hum ise nahi le sakte.${t.eligibility_notes ? ` (${String(t.eligibility_notes).trim().slice(0, 160)})` : ""} Koi sawal ho to yahin likh dein.`;
    return null;
  };
  const postTradeinStep = async (id: number, event: string) => {
    try {
      const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
      const body = t ? tradeinStepNote(t, event) : null;
      if (body) await tradeinChatNote(id, body);
    } catch (e) { console.warn("[trade-ins] step note failed:", (e as Error).message); }
  };
  /* the CRM's own trade-in actions (approve range, final price,
     payout, reject) post the step through this */
  app.post("/admin/trade-ins/:id/chat-note", async (req) => {
    await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ event: z.enum(["range", "final", "paid", "rejected"]) }).parse(req.body);
    await postTradeinStep(id, b.event);
    return { ok: true };
  });

  const bookVisit = async (req: any) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ day: z.string().trim().max(10), time: z.string().trim().max(5), phone: z.string().max(30).optional() }).parse(req.body);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    const account = await accountFromRequest(req);
    const authed = (account?.id != null && t.account_id != null && Number(t.account_id) === account.id)
      || (b.phone != null && normalizePhone(b.phone) != null && normalizePhone(b.phone) === normalizePhone(t.phone));
    if (!authed) throw notFound("Trade-in not found");
    const s = await getSetting("inspection");
    if (!s.days.includes(b.day)) throw badRequest(`Visits are open on ${s.days.join(", ")} — please pick one of those days`);
    if (!s.times.includes(b.time)) throw badRequest(`Please pick one of the listed visit times (${s.times.map(fmtSlotTime).join(", ")})`);
    if (!slotInShopHours(b.day, b.time)) {
      const ok = slotsInHours(s)[b.day] ?? [];
      throw badRequest(`The shop is closed at that time on ${b.day} (shop hours: ${shopHoursText()}).${ok.length ? ` Times on ${b.day}: ${ok.map(fmtSlotTime).join(", ")}` : ""}`);
    }
    /* today's label means today: a time already gone today is refused,
       not silently moved a week ahead */
    const lastToday = (slotsInHours(s)[b.day] ?? []).slice(-1)[0];
    if (lastToday && nextSlotDate(b.day, lastToday).getTime() !== nextSlotDate(b.day, b.time).getTime()) {
      throw badRequest("That time has already passed today — please pick a later time or another day");
    }
    const slot = `${b.day} ${slotDateLabel(nextSlotDate(b.day, b.time))}, ${fmtSlotTime(b.time)}`;
    await q(`UPDATE tx_tradeins SET visit_slot = ?, visit_booked_at = NOW(), status = 'visit_booked' WHERE id = ?`, [slot, id]);
    void postTradeinStep(id, "visit");
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    return tradeinShape(row);
  };
  app.post("/trade-ins/:id/visit", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, bookVisit);
  app.post("/trade-ins/:code/book-visit", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    (req.params as any).id = (req.params as any).code;
    return bookVisit(req);
  });

  /* Fix round 14 (G12-10): read one request by its reference code
     (the numeric trade-in id — the website shows it as "Your
     reference is {code}"). Same ownership proof as the visit/photo
     routes (signed-in account that owns it, or the phone it was
     submitted with); a missing request and a wrong phone both 404
     alike. Customer view only — the point/breakdown stay staff-only
     (tradeinShape without admin=true). */
  /* QA 21 Nov 2026 (BUG-05): rate-limited — ids are sequential and the
     phone is the only proof, so unlimited reads let someone who knows a
     customer's number walk the ids to find their request. */
  app.get("/trade-ins/:code", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const { code } = z.object({ code: z.coerce.number().int() }).parse(req.params);
    const f = z.object({ phone: z.string().max(30).optional() }).parse(req.query);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [code, C()]);
    if (!t) throw notFound("Trade-in not found");
    const account = await accountFromRequest(req);
    const authed = (account?.id != null && t.account_id != null && Number(t.account_id) === account.id)
      || (f.phone != null && normalizePhone(f.phone) != null && normalizePhone(f.phone) === normalizePhone(t.phone));
    if (!authed) throw notFound("Trade-in not found");
    return tradeinShape(t);
  });

  /* Fix round 14 (G12-10): the customer accepts the final offer and
     picks how to be paid. Only from status 'final' with a final
     price on record — accepting anything earlier is a 400. The
     payout choice is stored as accepted_payout; it is NOT the staff
     payout record (payout_method/payout_paid_at stay staff-side
     until the team actually pays — see /admin/trade-ins/:id/payout,
     which now also accepts offer_accepted rows). */
  const PAYOUT_CHOICE = ["cash", "bank", "jazzcash", "easypaisa", "trade_in_credit"] as const;
  const loadOwnedTradein = async (req: any) => {
    const { code } = z.object({ code: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ phone: z.string().max(30).optional() }).parse(req.body ?? {});
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [code, C()]);
    if (!t) throw notFound("Trade-in not found");
    const account = await accountFromRequest(req);
    const authed = (account?.id != null && t.account_id != null && Number(t.account_id) === account.id)
      || (b.phone != null && normalizePhone(b.phone) != null && normalizePhone(b.phone) === normalizePhone(t.phone));
    if (!authed) throw notFound("Trade-in not found");
    return { t, code };
  };
  app.post("/trade-ins/:code/accept", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const { t, code } = await loadOwnedTradein(req);
    const b = z.object({ payout: z.enum(PAYOUT_CHOICE) }).parse(req.body);
    if (t.status !== "final" || t.final_price == null) throw badRequest("There is no final offer to accept yet — the team sets the final price after the inspection");
    try {
      await q(`UPDATE tx_tradeins SET status = 'offer_accepted', accepted_payout = ?, offer_accepted_at = NOW() WHERE id = ?`, [b.payout, code]);
      void postTradeinStep(code, "accepted");
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      throw badRequest("Offer columns are not on this database yet — run migration 029");
    }
    await logAudit({ action: "tradein_offer_accept", entityType: "tradein", entityId: code,
      oldValues: { status: t.status }, newValues: { status: "offer_accepted", payout: b.payout, finalPrice: Number(t.final_price) },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [code]);
    return tradeinShape(row);
  });

  /* Fix round 14 (G12-10): the customer declines the final offer.
     Same 'final'-only guard as accept. */
  app.post("/trade-ins/:code/decline", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const { t, code } = await loadOwnedTradein(req);
    if (t.status !== "final" || t.final_price == null) throw badRequest("There is no final offer to decline yet — the team sets the final price after the inspection");
    try {
      await q(`UPDATE tx_tradeins SET status = 'offer_declined', offer_declined_at = NOW() WHERE id = ?`, [code]);
      void postTradeinStep(code, "declined");
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      throw badRequest("Offer columns are not on this database yet — run migration 029");
    }
    await logAudit({ action: "tradein_offer_decline", entityType: "tradein", entityId: code,
      oldValues: { status: t.status }, newValues: { status: "offer_declined", finalPrice: Number(t.final_price) },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [code]);
    return tradeinShape(row);
  });

  /* Design v3.0 (§12): write a review, earn 100 Coins. Reviews
     start `pending`; staff approve in the admin list below and the
     Coins are awarded on approval only (INSERT IGNORE on the
     uq_once key, ref `review-<id>`, so a re-approve never pays
     twice and a rejected review pays nothing). */
  const reviewShape = (r: any) => ({
    id: r.id, accountId: r.account_id, productId: r.product_id, rating: Number(r.rating),
    text: r.text, status: r.status, createdAt: r.created_at,
  });
  app.post("/account/reviews", async (req, reply) => {
    const a = await requireAccount(req);
    const b = z.object({
      productId: z.number().int().positive().optional(),
      rating: z.number().int().min(1).max(5),
      text: z.string().trim().min(2).max(2000),
    }).parse(req.body);
    if (b.productId) {
      const [p] = await q<any[]>(`SELECT p.id FROM products p JOIN tx_product_web w ON w.product_id = p.id AND w.published = 1 WHERE p.id = ? AND p.company_id = ? AND p.status = 'active'`, [b.productId, C()]);
      if (!p) throw notFound("Laptop not found");
    }
    const r = await q<any>(`INSERT INTO tx_reviews (company_id, account_id, product_id, rating, text, status) VALUES (?, ?, ?, ?, ?, 'pending')`,
      [C(), a.id, b.productId ?? null, b.rating, b.text]);
    const [row] = await q<any[]>(`SELECT * FROM tx_reviews WHERE id = ?`, [r.insertId]);
    reply.status(201);
    return reviewShape(row);
  });

  app.get("/account/reviews", async (req) => {
    const a = await requireAccount(req);
    const rows = await q<any[]>(`SELECT * FROM tx_reviews WHERE account_id = ? ORDER BY id DESC LIMIT 50`, [a.id]);
    return rows.map(reviewShape);
  });

  app.get("/admin/reviews", async (req) => {
    await requirePerm(req, "rewards.manage");
    const rows = await q<any[]>(`SELECT * FROM tx_reviews WHERE company_id = ? ORDER BY status = 'pending' DESC, id DESC LIMIT 300`, [C()]);
    return rows.map(reviewShape);
  });

  app.post("/admin/reviews/:id", async (req) => {
    const a = await requirePerm(req, "rewards.manage");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ status: z.enum(["approved", "rejected"]) }).parse(req.body);
    const [r] = await q<any[]>(`SELECT * FROM tx_reviews WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!r) throw notFound("Review not found");
    if (r.status !== "pending") return { ok: true, already: true, status: r.status, pointsAwarded: 0 };
    await q(`UPDATE tx_reviews SET status = ? WHERE id = ?`, [b.status, id]);
    let pointsAwarded = 0;
    if (b.status === "approved") {
      const rw = await getSetting("rewards");
      pointsAwarded = rw.reviewPoints;
      await q(`INSERT IGNORE INTO tx_points (company_id, account_id, points, reason, ref) VALUES (?, ?, ?, 'review', ?)`,
        [C(), r.account_id, rw.reviewPoints, `review-${r.id}`]);
    }
    /* Fix round 2: audit trail (see lib/audit.ts). */
    await logAudit({ userId: a.userId, action: b.status === "approved" ? "review_approve" : "review_reject", entityType: "review", entityId: id,
      oldValues: { status: r.status }, newValues: { status: b.status, pointsAwarded, productId: r.product_id, accountId: r.account_id },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return { ok: true, status: b.status, pointsAwarded };
  });
  /* M-P1-1 (QA-3 F-03): the customer-facing shape must never carry the
     backend purchase price — POST /trade-ins and GET /account/trade-ins
     used to return it verbatim (and inside estimate.breakdown). Staff
     routes pass admin=true and keep it: the team needs the basis of
     the estimate they are reviewing. */
  const tradeinShape = (r: any, admin = false) => ({
    id: r.id, name: r.name, phone: r.phone, company: r.company, model: r.model, processor: r.processor,
    generation: r.generation, ram: r.ram, ssd: r.ssd, gpu: r.gpu,
    /* QA Round 3 follow-up (P2-W6): what the customer wants to upgrade
       to — stored by POST /trade-ins (migration 014), null on older
       rows and on pre-migration DBs. */
    upgradeTo: r.upgrade_to ?? null,
    /* Round 15 (sell-flow follow-up, 15 Nov 2026): the sell form's
       city, series, issues and condition grade — stored by
       POST /trade-ins (migration 030), null/[] on older rows. The
       customer submitted them, so both shapes return them. */
    city: r.city ?? null,
    series: r.series ?? null,
    issues: jsonArr(r.issues, r.id),
    condition: r.condition ?? null,
    conditionScore: Number(r.condition_score), batteryPercent: r.battery_percent,
    repaired: !!r.is_repaired, damaged: !!r.is_damaged, faulty: !!r.is_faulty,
    pictures: jsonArr(r.pictures, r.id), matchedProductId: r.matched_product_id,
    ...(admin ? { purchasePrice: r.purchase_price == null ? null : Number(r.purchase_price) } : {}),
    eligible: !!r.eligible, eligibilityNotes: r.eligibility_notes,
    /* Design v3.0 (§8/§10): the customer's expected price, and the
       v3 valuation. Customers see only the RANGE (low/high +
       validUntil) — the point and breakdown stay staff-only. */
    expectedPrice: r.expected_price == null ? null : Number(r.expected_price),
    valuation: r.v3_point == null ? null : admin
      ? { point: Number(r.v3_point), low: Number(r.v3_low), high: Number(r.v3_high), validUntil: r.v3_valid_until, approval: r.v3_approval,
          breakdown: safeJson<Record<string, unknown>>(r.v3_breakdown, {}, r.id) }
      : { low: Number(r.v3_low), high: Number(r.v3_high), validUntil: r.v3_valid_until },
    visit: r.visit_slot ? { slot: r.visit_slot, bookedAt: r.visit_booked_at } : null,
    /* Fix round 14 (PDF §10, G13-2/3): the range + note staff sent
       to the customer on approve (POST /admin/trade-ins/:id/approve).
       This IS the customer-visible range — shown to both sides, never
       the point/breakdown (those stay admin-only in valuation above). */
    sentRange: r.sent_low == null || r.sent_high == null ? null : {
      low: Number(r.sent_low), high: Number(r.sent_high), note: r.sent_note ?? null, at: r.sent_at ?? null,
    },
    /* Fix round 14 (PDF §10, G12-10): the customer's accept/decline
       of the final offer (POST /trade-ins/:code/accept|decline). */
    offer: r.status === "offer_accepted" ? { decision: "accepted" as const, payout: r.accepted_payout ?? null, at: r.offer_accepted_at ?? null }
      : r.status === "offer_declined" ? { decision: "declined" as const, payout: null, at: r.offer_declined_at ?? null }
      : null,
    /* PDF re-audit: the OLD-flow estimate was customer-facing with
       {percent, amount, breakdown} — the deduction percent and the
       factor breakdown leak the pricing basis, same class as the
       v3 leak above. Customers now see only the RANGE around the
       amount (same ±8% / floor-to-Rs-1,000 convention as the v3
       range); staff keep percent + amount + breakdown. */
    estimate: r.estimate_amount == null ? null : admin
      ? {
          percent: Number(r.estimate_percent), amount: Number(r.estimate_amount),
          breakdown: r.purchase_price != null && r.estimate_percent != null
            ? stripPurchasePrice(estimateBreakdown(Number(r.purchase_price), Number(r.estimate_percent)), admin) : null,
        }
      : valuationRange(Number(r.estimate_amount)),
    /* PDF re-audit (§10): review SLA is staff display only — the
       due timestamp is admin-only (migration 022). */
    ...(admin ? { reviewDueAt: r.review_due_at ?? null } : {}),
    status: r.status, createdAt: r.created_at,
    final: r.final_price == null ? null : {
      conditionScore: Number(r.final_condition), batteryPercent: r.final_battery_percent,
      batteryReport: r.final_battery_report, testingReport: r.final_testing_report,
      percent: Number(r.final_percent), price: Number(r.final_price), at: r.final_at,
      /* PDF re-audit (§10) payout: how the customer is paid. The
         amount is the customer's money, so it is shown to both sides;
         null until staff record a payout method. payoutDueAt is the
         ~24h payout promise, counted from the final price time — for
         trade-in credit there is no wait, the bonus is applied to the
         new laptop instead. */
      payout: r.payout_method == null ? null : {
        method: r.payout_method, amount: Number(r.payout_amount), bonus: Number(r.payout_bonus ?? 0),
        reference: r.payout_reference ?? null, paidAt: r.payout_paid_at ?? null,
        dueAt: r.payout_method === "trade_in_credit" ? null
          : r.final_at ? new Date(new Date(r.final_at).getTime() + 24 * 3600 * 1000).toISOString() : null,
      },
    },
  });

  /* NOTE (PDF re-audit, item 12 — old valuation engine): POST
     /trade-ins, admin match and admin final below STILL run the old
     tradein.ts engine (15%/30% deduction off the backend purchase
     price). The migration to valueTradeIn() was attempted and LEFT
     OUT deliberately: no stored resale price exists for a submission
     (tx_tradeins holds only purchase_price from the match and the
     v3_* estimate OUTPUT once attached), and the v3 inputs category /
     stockCount / daysToSell are not stored on the submission either —
     so routing the live flows through valueTradeIn() would silently
     reprice every trade-in on an unconfirmed assumption (e.g. using
     the matched product's sale_price as the resale price). Decision
     needed: staff enter a resale price at match time, or match/final
     require an attached v3 estimate first. Until then the old engine
     stays — do not "finish" this migration by guessing a source. */
  app.post("/trade-ins", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = z.object({
      name: z.string().trim().min(2).max(120), phone: z.string().max(30),
      company: z.string().trim().min(2).max(80), model: z.string().trim().min(1).max(150),
      processor: z.string().trim().max(120).optional(), generation: z.number().int().min(1).max(20).optional(),
      ram: z.string().trim().max(40).optional(), ssd: z.string().trim().max(40).optional(), gpu: z.string().trim().max(120).optional(),
      /* QA Round 3 follow-up (P2-W6): "What would you like to upgrade
         to?" — the website form already sends this (tradeInBody); it
         used to be stripped by this schema. Optional free text, stored
         in upgrade_to (migration 014) and returned by tradeinShape. */
      upgradeTo: z.string().trim().max(200).optional(),
      /* Round 15 (sell-flow follow-up, 15 Nov 2026): the sell form
         sends these and the website review step shows them, but the
         schema stripped them — the CRM detail page had no city
         anywhere (live, SR-19: city Lahore submitted, absent in
         CRM). Stored in migration-030 columns, returned by
         tradeinShape. issues uses the same 5-key enum as
         POST /trade-ins/estimate (speaker_mic included, deduction
         0 — staff info only, PDF §11). */
      city: z.string().trim().max(60).optional(),
      series: z.string().trim().max(80).optional(),
      issues: z.array(z.enum(["screen_spots", "keys_not_working", "loose_hinge", "battery_not_charging", "speaker_mic", "other"])).max(5).default([]),
      /* client 22 Nov: "Other" issue opens a box to describe it; stored in
         the eligibility notes the CRM already shows */
      issueOther: z.string().trim().max(300).optional(),
      /* client 22 Nov: the website says whether this is a sell or a
         trade-in and who the visitor is, so the request lands in that
         visitor's chat under the right tab */
      kind: z.enum(["sell", "trade-in"]).optional(),
      visitorId: z.string().trim().max(80).optional(),
      condition: z.enum(["mint", "excellent", "good", "fair", "rough"]).optional(),
      conditionScore: z.number().min(1).max(10), batteryPercent: z.number().int().min(0).max(100).optional(),
      repaired: z.boolean().default(false), damaged: z.boolean().default(false), faulty: z.boolean().default(false),
      pictures: z.array(z.string().max(500)).max(10).default([]),
      productId: z.number().int().positive().optional(),
      /* Design v3.0 (§8): the sell form asks the expected price —
         stored (migration 015) and shown in the CRM review. */
      expectedPrice: z.number().positive().max(10_000_000).optional(),
    }).parse(req.body);
    const phone = normalizePhone(b.phone);
    if (!phone) throw badRequest("Please enter a valid mobile number, e.g. 0300 1234567");
    /* Trade-in form: 2 photos are required (QA 21 Nov 2026, BUG-07: this
       still demanded 4 while the website and app ask for 2, so every
       trade-in was refused). Counted AFTER the
       /media filter above, so only photos the customer actually
       uploaded count. Clients pre-upload via POST /media and send the
       returned URLs here. */
    const pictures = filterMediaPictures(b.pictures);
    if (pictures.length < MIN_TRADEIN_PHOTOS) throw badRequest("Please add the 2 required photos of your laptop: screen on and lid/back");
    const account = await accountFromRequest(req);
    const rules = await getSetting("tradein");
    const device = { generation: b.generation ?? null, condition: b.conditionScore, batteryPercent: b.batteryPercent ?? null, isRepaired: b.repaired, isDamaged: b.damaged, isFaulty: b.faulty };
    const { eligible, reasons } = assessEligibility(device);
    const match = await matchProduct(b.company, b.model, b.productId, b.processor);
    const purchasePrice = match && Number(match.purchase_price) > 0 ? Number(match.purchase_price) : null;
    const percent = eligible ? deductionPercent(b.conditionScore, b.batteryPercent ?? null, rules) : null;
    const estimate = eligible && purchasePrice != null && percent != null ? estimateBreakdown(purchasePrice, percent) : null;
    /* QA 21 Nov 2026 (checklist 2.3/2.4): the form offers Fair (7/10) and
       Rough (6/10) and shows the customer a price range for them, but the
       old round-2 gate (condition >= 8, battery >= 70, 6th gen+) then
       stored the request as "rejected" — the customer saw "Not accepted"
       the instant they sent it. A request that misses the gate now goes
       to the team as needs_review with the reasons kept in
       eligibility_notes (eligible = 0), and staff decide. */
    const status = estimate ? "estimated" : "needs_review";
    /* PDF re-audit (§10): review SLA — review_due_at is submitted +
       tradein.reviewSlaHours (default 2h). Staff display only. */
    const slaHours = Number((rules as { reviewSlaHours?: number }).reviewSlaHours ?? 2);
    const r = await q<any>(
      `INSERT INTO tx_tradeins (company_id, account_id, name, phone, company, model, processor, generation, ram, ssd, gpu, upgrade_to,
         city, series, issues, \`condition\`,
         condition_score, battery_percent, is_repaired, is_damaged, is_faulty, pictures, matched_product_id, purchase_price,
         eligible, eligibility_notes, estimate_percent, estimate_amount, status, review_due_at, expected_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR), ?)`,
      [C(), account?.id ?? null, b.name, phone, b.company, b.model, b.processor ?? null, b.generation ?? null, b.ram ?? null,
       b.ssd ?? null, b.gpu ?? null, b.upgradeTo ?? null, b.city ?? null, b.series ?? null, JSON.stringify(b.issues), b.condition ?? null,
       b.conditionScore, b.batteryPercent ?? null, b.repaired ? 1 : 0, b.damaged ? 1 : 0,
       b.faulty ? 1 : 0, JSON.stringify(pictures), match?.id ?? null, purchasePrice,
       eligible ? 1 : 0, [...reasons, ...(b.issueOther && b.issues.includes("other") ? [`Other issue: ${b.issueOther}`] : [])].join("; ") || null, percent, estimate?.estimate ?? null, status, slaHours, b.expectedPrice ?? null]);
    /* 25 Nov 2026: price the request on the server at once, from the
       basis (our purchase price / lowest market price), so the team
       always sees a range and its basis even if the website's own
       estimate call never arrives. Best-effort: never blocks submit. */
    try {
      const found = await findTradeinBasis(b.company, b.model, b.processor ?? null);
      if (found) {
        const vr = resolveValuationRules(await getSetting("valuation"));
        const est = valueTradeIn({
          resalePrice: found.price, resalePriceAsOf: found.asOfDate, generation: b.generation ?? null,
          condition: b.condition, conditionScore: b.conditionScore, batteryPercent: b.batteryPercent ?? null,
          issues: b.issues, accessories: [], isTradeIn: (b.kind ?? (b.upgradeTo ? "trade-in" : "sell")) === "trade-in",
          photosComplete: pictures.length >= MIN_TRADEIN_PHOTOS, basis: found.basis, basisNote: found.note,
        }, vr);
        await q(`UPDATE tx_tradeins SET v3_point = ?, v3_low = ?, v3_high = ?, v3_valid_until = ?, v3_breakdown = ?, v3_approval = ? WHERE id = ?`,
          [est.point, est.low, est.high, new Date(est.validUntil), JSON.stringify({ ...est.breakdown, explanation: est.explanation }), est.approval, r.insertId]);
      }
    } catch (e) {
      console.warn("[trade-ins] basis estimate failed:", (e as Error).message);
    }
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [r.insertId]);
    /* Client 22 Nov 2026: the request goes into the customer's chat (Sell
       or Trade-in tab in the CRM inbox) with an instant acknowledgement,
       so the customer sees the next step and the team sees it in the
       inbox. Best-effort and NOT awaited: the customer's submit returns
       at once (the slow send was the old behaviour). */
    void (async () => {
      try {
        const kind = b.kind ?? (b.upgradeTo ? "trade-in" : "sell");
        const ref = `SR-${r.insertId}`;
        /* 1 Dec 2026: its own thread, titled with the request, never the
           visitor's order / buy chat */
        const conv = await createConversation({ channel: "website", visitorId: b.visitorId ?? null, name: b.name !== "Customer" ? b.name : null, phone,
          topic: "sell", dept: kind === "trade-in" ? "trade-in" : "sell", forceNew: true,
          context: { kind: "tradein", id: Number(r.insertId), title: `${kind === "trade-in" ? "Trade-in" : "Sell"} request ${ref} · ${[b.company, b.model].filter(Boolean).join(" ")}`.slice(0, 250) } });
        try { await q(`UPDATE tx_conversations SET lead_type = ? WHERE id = ?`, [kind, conv.id]); } catch { /* pre-015 */ }
        const spec = [b.company, b.series && !b.model.toLowerCase().startsWith(b.series.toLowerCase()) ? b.series : null, b.model, b.processor, b.ram, b.ssd].filter(Boolean).join(" ");
        await addMessage(conv.id, "customer", { body: `${kind === "trade-in" ? "Trade-in" : "Sell"} request ${ref}: ${spec}. Condition ${b.condition ?? b.conditionScore + "/10"}, battery ${b.batteryPercent ?? "?"}%${b.expectedPrice ? `, expected Rs ${Number(b.expectedPrice).toLocaleString("en-PK")}` : ""}.` }, null, { runAgent: false });
        await addMessage(conv.id, "ai", { body: `Shukriya! Aapki ${kind === "trade-in" ? "trade-in" : "sell"} request ${ref} mil gayi hai. Hamari team 2 ghante ke andar (10am–8pm) check karke price range bhejegi. Uske baad aap shop visit ka time book kar sakte hain: 15 minute ki inspection, phir final price aur payment. Kuch aur batana ho to yahin likh dein.` }, null, { runAgent: false });
      } catch (e) { console.warn("[trade-ins] chat note failed:", (e as Error).message); }
    })();
    reply.status(201);
    return tradeinShape(row);
  });

  app.get("/account/trade-ins", async (req) => {
    const a = await requireAccount(req);
    const rows = await q<any[]>(`SELECT * FROM tx_tradeins WHERE company_id = ? AND (account_id = ? OR phone = ?) ORDER BY id DESC LIMIT 50`, [C(), a.id, a.phone]);
    return rows.map((r) => tradeinShape(r));
  });

  /* Brief round 1 (B32): photo upload for a trade-in. POST /trade-ins
     only accepted picture URLs — now the customer can upload the
     photos themselves (max 10 in total, matching the pictures limit).
     Auth: trade-in submissions are anonymous / pre-auth, so there is
     no login to check. The caller must prove ownership one of two
     ways: (a) a signed-in account that owns the submission
     (tx_tradeins.account_id), or (b) the `phone` multipart field
     matching the phone the submission was made with (normalised the
     same way as at submission). A missing trade-in and a wrong phone
     both 404 with the same message, so a phone guess learns nothing.
     Files are stored in the same upload dir as chat media and served
     by GET /media/:name (registered in tx_media, conversation NULL);
     the returned URLs are appended to the trade-in's pictures. */
  const TRADEIN_PHOTO: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
  app.post("/trade-ins/:id/photos", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    /* P2-A8 (QA-3): auth BEFORE any file is kept. The old code read
       all parts (up to 12 x 8 MB) into memory BEFORE checking
       account/phone ownership, so an unauthenticated caller could
       force ~96 MB of buffering per request. Ownership is provable
       two ways: a signed-in account (header — checkable before the
       body is read) or the `phone` field (checked the moment it
       arrives — the website sends phone before the file parts, so a
       wrong phone aborts the request before any file part is read).
       File parts are STREAMED to temp files on disk, never buffered
       in memory, with an 8 MB per-file cap and early abort; they are
       only moved into the upload dir AFTER auth passes, and deleted
       on any failure. A missing trade-in and a wrong phone both 404
       with the same message, so a phone guess learns nothing. */
    const account = await accountFromRequest(req);
    let authed = account?.id != null && t.account_id != null && Number(t.account_id) === account.id;
    const tmpFiles: { tmp: string; mime: string; ext: string; bytes: number }[] = [];
    const cleanupTemps = () => { for (const f of tmpFiles) { try { fs.unlinkSync(f.tmp); } catch { /* already gone */ } } };
    try {
      for await (const part of req.parts({ limits: { fileSize: 8 * 1024 * 1024, parts: 12 } })) {
        if (part.type === "field" && part.fieldname === "phone" && typeof part.value === "string") {
          /* Phone arrived: decide ownership NOW. A wrong phone aborts
             the request before any further file part is read. */
          if (!authed) {
            const norm = normalizePhone(part.value);
            if (norm != null && t.phone != null && norm === normalizePhone(t.phone)) authed = true;
            else throw notFound("Trade-in not found");
          }
        } else if (part.type === "file") {
          const ext = TRADEIN_PHOTO[part.mimetype];
          if (!ext) throw badRequest("Only photos (JPEG, PNG, WebP)");
          if (tmpFiles.length >= 12) throw badRequest("Too many photos");
          /* Stream to a temp file, not memory: chunk-counted, so a file
             over 8 MB aborts mid-stream instead of buffering. */
          const tmp = path.join(UPLOAD_DIR, `.tmp-${crypto.randomBytes(12).toString("hex")}`);
          fs.mkdirSync(UPLOAD_DIR, { recursive: true });
          const ws = fs.createWriteStream(tmp);
          let bytes = 0;
          try {
            for await (const chunk of part.file) {
              bytes += (chunk as Buffer).length;
              if (bytes > 8 * 1024 * 1024) { ws.destroy(); throw badRequest("Each photo must be smaller than 8 MB"); }
              if (!ws.write(chunk)) await new Promise((r) => ws.once("drain", r));
            }
          } catch (e) {
            ws.destroy();
            try { fs.unlinkSync(tmp); } catch { /* already gone */ }
            throw e;
          } finally {
            ws.end();
            await new Promise<void>((r) => { ws.on("finish", r); ws.on("close", r); ws.on("error", r); });
          }
          if (part.file.truncated) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } throw badRequest("Each photo must be smaller than 8 MB"); }
          tmpFiles.push({ tmp, mime: part.mimetype, ext, bytes });
        }
      }
    } catch (e) {
      cleanupTemps();
      throw e;
    }
    if (!authed) { cleanupTemps(); throw notFound("Trade-in not found"); }
    if (!tmpFiles.length) throw badRequest("Attach at least one photo");
    const existing = jsonArr(t.pictures, t.id);
    if (existing.length + tmpFiles.length > 10) { cleanupTemps(); throw badRequest("A trade-in can have at most 10 photos"); }
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const urls: string[] = [];
    for (const f of tmpFiles) {
      const fid = crypto.randomBytes(12).toString("hex");
      const name = `${fid}.${f.ext}`;
      fs.renameSync(f.tmp, path.join(UPLOAD_DIR, name));
      try {
        await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) VALUES (?, ?, 'image', ?, ?, ?, NULL)`,
          [fid, C(), f.mime, f.bytes, name]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
        await q(`INSERT INTO tx_media (id, company_id, kind, mime, bytes, path) VALUES (?, ?, 'image', ?, ?, ?)`,
          [fid, C(), f.mime, f.bytes, name]);
      }
      urls.push(`/media/${name}`);
    }
    await q(`UPDATE tx_tradeins SET pictures = ? WHERE id = ?`, [JSON.stringify([...existing, ...urls]), id]);
    /* Fix round 2: audit trail — a customer action, so no staff
       user_id; the account id + photo count go in the entry. */
    await logAudit({ action: "tradein_photos", entityType: "tradein", entityId: id,
      oldValues: { photoCount: existing.length },
      newValues: { photosAdded: tmpFiles.length, photoCount: existing.length + tmpFiles.length, accountId: account?.id ?? t.account_id ?? null },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    reply.status(201);
    return tradeinShape(row);
  });

  /* Fix round 14 (PDF §10, G13-4): the sidebar statuses. The stored
     status values are estimated / needs_review / rejected / final /
     visit_booked (visit_booked = "range approved, awaiting visit" —
     the CRM's approve-range action sets it, see crm-technox-source
     src/app/api/trade-ins/[id]/route.ts). Three PDF statuses are
     DERIVED, not stored: inspection_today (a visit booked for
     today — visit_slot day token == today's PKT weekday),
     offer_accepted (customer accepted the final price — stored
     status, set by POST /trade-ins/:code/accept) and paid (a
     payout is recorded — payout_method set). ?status= filters the
     list; range_approved is an alias for visit_booked. */
  app.get("/admin/trade-ins", async (req) => {
    await requirePerm(req, "orders.online");
    const f = z.object({
      status: z.enum(["all", "needs_review", "estimated", "visit_booked", "range_approved", "final", "rejected", "offer_accepted", "offer_declined", "inspection_today", "paid"]).default("all"),
    }).parse(req.query);
    const where = ["company_id = ?"]; const args: unknown[] = [C()];
    if (f.status === "visit_booked" || f.status === "range_approved") where.push("status = 'visit_booked'");
    else if (f.status === "inspection_today") where.push("status = 'visit_booked' AND visit_slot IS NOT NULL");
    else if (f.status === "paid") where.push("payout_method IS NOT NULL");
    else if (f.status !== "all") { where.push("status = ?"); args.push(f.status); }
    let rows: any[];
    try {
      rows = await q<any[]>(`SELECT * FROM tx_tradeins WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 300`, args);
    } catch (e) {
      /* ?status=paid reads the migration-022 payout columns; a
         pre-022 DB gets a clear 400 instead of a 500. */
      if (f.status === "paid" && (e as { code?: string }).code === "ER_BAD_FIELD_ERROR") throw badRequest("Payout columns are not on this database yet — run migration 022");
      throw e;
    }
    const shaped = rows.map((r) => tradeinShape(r, true));    /* inspection_today needs the day-token check (SQL cannot know
       "today" in PKT from the "Sun 2:00pm" slot string). */
    return f.status === "inspection_today" ? shaped.filter((r) => isInspectionToday(r.visit?.slot ?? null)) : shaped;
  });

  /* Fix round 14 (PDF §10, G13-2/3): staff approve the range to
     send to the customer — with an EDITED range and a note. The CRM
     calls this with exactly {low, high, note}. low/high are
     optional: omitted, the computed v3 range is sent as-is (and a
     request with no v3 valuation at all is a 400 — there is honestly
     nothing to approve). The sent range + note are stored (migration
     029) and returned in tradeinShape.sentRange; the customer sees
     ONLY the range + note, never the point/breakdown. Status becomes
     'visit_booked' — the CRM's existing "Range approved, awaiting
     visit" convention (its approve-range action sets the same
     status). Re-approving an already-approved request updates the
     sent range; rejected/final/accepted/declined requests cannot be
     (re-)approved. */
  app.post("/admin/trade-ins/:id/approve", async (req) => {
    const a = await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({
      low: z.number().int().positive().max(10_000_000).optional(),
      high: z.number().int().positive().max(10_000_000).optional(),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body);
    if ((b.low == null) !== (b.high == null)) throw badRequest("Send the full range — low and high together");
    if (b.low != null && b.high != null && b.high < b.low) throw badRequest("The high end of the range cannot be below the low end");
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    if (["rejected", "final", "offer_accepted", "offer_declined"].includes(t.status)) throw badRequest(`This request is ${t.status} — the range can no longer be approved`);
    const low = b.low ?? (t.v3_low == null ? null : Number(t.v3_low));
    const high = b.high ?? (t.v3_high == null ? null : Number(t.v3_high));
    if (low == null || high == null) throw badRequest("No valuation on this request yet — run the estimate first, then approve the range");
    try {
      await q(`UPDATE tx_tradeins SET sent_low = ?, sent_high = ?, sent_note = ?, sent_at = NOW(), status = 'visit_booked' WHERE id = ?`,
        [low, high, b.note ?? null, id]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      throw badRequest("Sent-range columns are not on this database yet — run migration 029");
    }
    await logAudit({ userId: a.userId, action: "tradein_approve", entityType: "tradein", entityId: id,
      oldValues: { status: t.status, low: t.v3_low ?? null, high: t.v3_high ?? null },
      newValues: { status: "visit_booked", sentLow: low, sentHigh: high, note: b.note ?? null },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    return tradeinShape(row, true);
  });

  /* Fix round 14 (PDF §10, G13-1): market resale-prices table — the
     settings page's "Market resale prices" (Model · config / Resale
     price / Source / Stock). The table starts EMPTY: no prices are
     seeded or invented anywhere — the team supplies real values
     (own last sales + market checks) through POST below. Rows whose
     as_of_date is older than valuation.priceStaleDays (default 30)
     are flagged stale at read time. */
  const marketPriceShape = (r: any, staleDays: number) => {
    const { stale, staleDays: age } = marketPriceStale(r.as_of_date ?? null, staleDays);
    return {
      id: Number(r.id), model: r.model, config: r.config ?? "", resalePrice: Number(r.resale_price),
      source: r.source ?? null, stock: r.stock == null ? null : Number(r.stock),
      asOfDate: r.as_of_date ? new Date(r.as_of_date).toISOString().slice(0, 10) : null,
      stale, staleDays: age, updatedAt: r.updated_at ?? null,
    };
  };
  const marketStaleDays = async (): Promise<number> => {
    const rules = resolveValuationRules(await getSetting("valuation"));
    return Number(rules.priceStaleDays ?? 30);
  };
  app.get("/admin/market-prices", async (req) => {
    await requirePerm(req, "orders.online");
    let rows: any[];
    try {
      rows = await q<any[]>(`SELECT * FROM tx_market_prices WHERE company_id = ? ORDER BY model, config`, [C()]);
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") throw badRequest("Market-prices table is not on this database yet — run migration 029");
      throw e;
    }
    const staleDays = await marketStaleDays();
    return rows.map((r) => marketPriceShape(r, staleDays));
  });

  app.post("/admin/market-prices", async (req, reply) => {
    const a = await requirePerm(req, "orders.online");
    const b = z.object({
      model: z.string().trim().min(1).max(150),
      config: z.string().trim().max(150).default(""),
      resalePrice: z.number().int().positive().max(10_000_000),
      source: z.string().trim().max(120).optional(),
      stock: z.number().int().min(0).max(100000).optional(),
      asOfDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "asOfDate must be YYYY-MM-DD").optional(),
    }).parse(req.body);
    try {
      await q(`INSERT INTO tx_market_prices (company_id, model, config, resale_price, source, stock, as_of_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE resale_price = VALUES(resale_price), source = VALUES(source),
                   stock = VALUES(stock), as_of_date = VALUES(as_of_date), updated_at = NOW()`,
        [C(), b.model, b.config, b.resalePrice, b.source ?? null, b.stock ?? null, b.asOfDate ?? null]);
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") throw badRequest("Market-prices table is not on this database yet — run migration 029");
      throw e;
    }
    const [row] = await q<any[]>(`SELECT * FROM tx_market_prices WHERE company_id = ? AND model = ? AND config = ?`, [C(), b.model, b.config]);
    await logAudit({ userId: a.userId, action: "market_price_upsert", entityType: "market_price", entityId: Number(row?.id ?? 0),
      oldValues: {}, newValues: { model: b.model, config: b.config, resalePrice: b.resalePrice, source: b.source ?? null },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const staleDays = await marketStaleDays();
    reply.status(201);
    return marketPriceShape(row, staleDays);
  });

  app.delete("/admin/market-prices/:id", async (req) => {
    const a = await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    let rows: any[];
    try {
      rows = await q<any[]>(`SELECT * FROM tx_market_prices WHERE id = ? AND company_id = ?`, [id, C()]);
    } catch (e) {
      if ((e as { code?: string }).code === "ER_NO_SUCH_TABLE") throw badRequest("Market-prices table is not on this database yet — run migration 029");
      throw e;
    }
    if (!rows[0]) throw notFound("Market price not found");
    await q(`DELETE FROM tx_market_prices WHERE id = ?`, [id]);
    await logAudit({ userId: a.userId, action: "market_price_delete", entityType: "market_price", entityId: id,
      oldValues: { model: rows[0].model, config: rows[0].config }, newValues: {},
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return { ok: true };
  });

  /* staff point a submission at the right CRM product (sets the
     backend purchase price the estimate is based on) and re-estimate.
     Round 15 (sell-flow follow-up, SR-19): re-matching ALSO
     re-prices the attached v3 estimate from the NEW product's SALE
     price — but ONLY when no range has been approved/sent yet
     (sent_low/sent_high null). Once staff have sent a range, that
     range is the promise to the customer and a re-match must not
     move it. The v3 inputs are rebuilt from the stored v3_breakdown
     (nothing is guessed: no stored breakdown, no reprice — the old
     engine estimate is still recomputed as before). The resale-price
     basis is the same one the live website already uses
     (findResalePrice: the matched catalogue product's sale price IS
     the market resale price, doc §11 "own sales + market checks").
     The CRM mirrors this handler (its own /api/trade-ins/[id]
     route) and needs the same change — that tree is not this one. */
  app.post("/admin/trade-ins/:id/match", async (req) => {
    const a = await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({ productId: z.number().int().positive() }).parse(req.body);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    const [p] = await q<any[]>(`SELECT id, purchase_price, sale_price FROM products WHERE id = ? AND company_id = ?`, [b.productId, C()]);
    if (!p) throw notFound("Product not found in the CRM");
    const rules = await getSetting("tradein");
    const purchasePrice = Number(p.purchase_price) > 0 ? Number(p.purchase_price) : null;
    const percent = t.eligible ? deductionPercent(Number(t.condition_score), t.battery_percent, rules) : null;
    const estimate = t.eligible && purchasePrice != null && percent != null ? estimateBreakdown(purchasePrice, percent) : null;
    /* v3 reprice (see the header comment): only with a stored v3
       estimate, no sent range yet, and a real sale price on the new
       product. Any missing piece → the v3 range stays exactly as it
       was; the match itself still succeeds. */
    let v3: { point: number; low: number; high: number; validUntil: string; breakdown: unknown; approval: string } | null = null;
    /* 25 Nov 2026: matching to OUR product prices from OUR purchase
       price (basis "stock"), not its sale price */
    /* 1 Dec 2026: a matched product with no purchase price used to
       leave the old (possibly wrong) range in place. Now the range is
       re-worked from the same basis a new request gets — the lowest
       market price / our catalogue price for this model. */
    let basisPrice: number | null = purchasePrice;
    let basisKind: "stock" | "market" = "stock";
    let basisNote: string | null = null;
    if (basisPrice == null) {
      const f = await findTradeinBasis(String(t.company ?? ""), String(t.model ?? ""), t.processor ?? null).catch(() => null);
      if (f && f.price > 0) { basisPrice = f.price; basisKind = f.basis; basisNote = f.note; }
    }
    if (t.v3_point != null && t.sent_low == null && t.sent_high == null && basisPrice != null && basisPrice > 0) {
      const inputs = v3InputsFromBreakdown(safeJson<Record<string, unknown>>(t.v3_breakdown, {}, t.id), t);
      if (inputs) {
        const [pn] = await q<any[]>(`SELECT name FROM products WHERE id = ?`, [p.id]);
        const out = valueTradeIn({ resalePrice: basisPrice, ...inputs, basis: basisKind, basisNote: basisNote ?? `our purchase price, ${pn?.name ?? "product"} #${p.id}` },
          resolveValuationRules(await getSetting("valuation")));
        v3 = { point: out.point, low: out.low, high: out.high, validUntil: out.validUntil, breakdown: out.breakdown, approval: out.approval };
      }
    }
    const sets = "matched_product_id = ?, purchase_price = ?, estimate_percent = ?, estimate_amount = ?, status = ?";
    const args: unknown[] = [p.id, purchasePrice, percent, estimate?.estimate ?? null, t.eligible ? (estimate ? "estimated" : "needs_review") : "rejected"];
    await q(`UPDATE tx_tradeins SET ${v3 ? `${sets}, v3_point = ?, v3_low = ?, v3_high = ?, v3_valid_until = ?, v3_breakdown = ?, v3_approval = ?` : sets} WHERE id = ?`,
      v3 ? [...args, v3.point, v3.low, v3.high, new Date(v3.validUntil), JSON.stringify(v3.breakdown), v3.approval, id] : [...args, id]);
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    /* Fix round 2: audit trail — a match that leaves the trade-in
       "rejected" IS the reject decision (there is no separate
       reject endpoint); log it as tradein_reject so the audit log
       shows approve/reject, not just matches. */
    await logAudit({ userId: a.userId, action: row.status === "rejected" ? "tradein_reject" : "tradein_match", entityType: "tradein", entityId: id,
      oldValues: { status: t.status }, newValues: { status: row.status, matchedProductId: p.id, estimateAmount: estimate?.estimate ?? null,
        ...(v3 ? { v3Repriced: true, v3Low: v3.low, v3High: v3.high } : { v3Repriced: false }) },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    return tradeinShape(row, true);
  });

  /* PDF re-audit (§10): trade-in payout. Methods are cash / bank /
     JazzCash / Easypaisa / trade-in credit. The +Rs 2,000 bonus
     (valuation.tradeInBonus — the doc §10 meaning: "payout ~24h or
     trade-in credit (+2,000 bonus)") applies ONLY when the method is
     trade-in credit, and it is added to the actual payout amount —
     it used to live only inside valueTradeIn() as part of the
     estimate point, never on a real payout. Exported for tests. */
  const payoutFor = (finalPrice: number, method: string, tradeInBonus: number) => {
    const bonus = method === "trade_in_credit" ? tradeInBonus : 0;
    return { amount: finalPrice + bonus, bonus };
  };

  /* onsite: the team tests the laptop, records condition + battery +
     the detailed testing report, and the system gives the final price.
     Round 17 (SR-23): the price comes from the v3 valuation
     (v3FinalPrice — the §11 engine re-run with the onsite condition
     + battery) whenever the request has a stored v3 estimate; the
     legacy purchase-price deduction below is only the fallback for
     requests with no v3 estimate. final_percent in the v3 path is
     the realised discount against the purchase price (there is no
     deduction percent in the v3 flow), so the "(−X%)" display keeps
     meaning "X% below the purchase price". */
  app.post("/admin/trade-ins/:id/final", async (req) => {
    const a = await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({
      conditionScore: z.number().min(1).max(10), batteryPercent: z.number().int().min(0).max(100),
      batteryReport: z.string().trim().max(5000), testingReport: z.string().trim().max(10000),
      payoutMethod: z.enum(["cash", "bank", "jazzcash", "easypaisa", "trade_in_credit"]).optional(),
      payoutReference: z.string().trim().max(100).optional(),
      /* 25 Nov 2026: owner's OK to pay above the range the customer was sent */
      confirmAboveRange: z.boolean().optional(),
    }).parse(req.body);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    /* a basis-priced estimate (our purchase price or the market price)
       prices the final itself; only the old flow needs a matched product */
    if (t.purchase_price == null && t.v3_point == null) throw badRequest("No purchase price on record yet — match this trade-in to a CRM product first");
    const v3Price = t.v3_point != null
      ? v3FinalPrice(safeJson<Record<string, unknown>>(t.v3_breakdown, {}, t.id), t,
          { conditionScore: b.conditionScore, batteryPercent: b.batteryPercent },
          resolveValuationRules(await getSetting("valuation")))
      : null;
    let percent: number;
    let price: number;
    if (v3Price != null) {
      price = v3Price;
      const basePrice = Number(safeJson<Record<string, unknown>>(t.v3_breakdown, {}, t.id).resalePrice) || Number(t.purchase_price) || 0;
      percent = basePrice > 0 ? Math.round((1 - price / basePrice) * 100 * 100) / 100 : 0;
    } else {
      if (t.purchase_price == null) throw badRequest("This request has no estimate yet — match it to a CRM product first");
      const rules = await getSetting("tradein");
      percent = deductionPercent(b.conditionScore, b.batteryPercent, rules);
      price = Math.round(Number(t.purchase_price) * (1 - percent / 100));
    }
    /* 25 Nov 2026: never pay above the range the customer was sent
       without the owner's explicit OK (a wrong model match used to
       push the final 50% over the range, silently) */
    if (t.sent_high != null && price > Number(t.sent_high)) {
      if (!b.confirmAboveRange) {
        throw new HttpError(409, `Final price Rs ${price.toLocaleString("en-PK")} is above the range sent to the customer (Rs ${Number(t.sent_low).toLocaleString("en-PK")} to Rs ${Number(t.sent_high).toLocaleString("en-PK")}). Check the model match, or confirm to pay above the range.`, "above_range");
      }
      if (!a.isSuperAdmin) throw new HttpError(403, "Only the owner can approve a final price above the range sent to the customer", "forbidden");
    }
    await q(
      `UPDATE tx_tradeins SET final_condition = ?, final_battery_percent = ?, final_battery_report = ?, final_testing_report = ?,
         final_percent = ?, final_price = ?, final_by = ?, final_at = NOW(), status = 'final' WHERE id = ?`,
      [b.conditionScore, b.batteryPercent, b.batteryReport, b.testingReport, percent, price, a.userId, id]);
    if (b.payoutMethod) {
      /* Payout columns are migration 022: a pre-022 DB still saves
         the final price above — the payout just is not stored (logged,
         never a 500). */
      const tradeInBonus = resolveValuationRules(await getSetting("valuation")).tradeInBonus;
      const payout = payoutFor(price, b.payoutMethod, tradeInBonus);
      try {
        await q(
          `UPDATE tx_tradeins SET payout_method = ?, payout_amount = ?, payout_bonus = ?, payout_reference = ?, payout_paid_at = NOW(), payout_by = ? WHERE id = ?`,
          [b.payoutMethod, payout.amount, payout.bonus, b.payoutReference ?? null, a.userId, id]);
      } catch (e) {
        if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
        console.warn("[phase2] payout: 022 columns missing, payout not stored for trade-in", id);
      }
    }
    /* Fix round 2: audit trail — the final price IS the staff
       approve decision on the trade-in. */
    await logAudit({ userId: a.userId, action: "tradein_final", entityType: "tradein", entityId: id,
      oldValues: { status: t.status }, newValues: { status: "final", finalPrice: price, payoutMethod: b.payoutMethod ?? null },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    return tradeinShape(row, true);
  });

  /* Record (or change) the payout on an already-final trade-in, for
     when the payout method is decided after testing. The final price
     is the basis; trade-in credit adds the +Rs 2,000 bonus, every
     other method pays the final price as-is. */
  app.post("/admin/trade-ins/:id/payout", async (req) => {
    const a = await requirePerm(req, "orders.online");
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const b = z.object({
      payoutMethod: z.enum(["cash", "bank", "jazzcash", "easypaisa", "trade_in_credit"]),
      payoutReference: z.string().trim().max(100).optional(),
    }).parse(req.body);
    const [t] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ? AND company_id = ?`, [id, C()]);
    if (!t) throw notFound("Trade-in not found");
    /* Fix round 14 (G12-10): the customer accepts the final offer
       (status offer_accepted) BEFORE the team pays — so a payout
       needs a final trade-in OR an accepted offer, not 'final'
       alone. Accepting must never block the payout. */
    if ((t.status !== "final" && t.status !== "offer_accepted") || t.final_price == null) throw badRequest("Record the final price first — a payout needs a final trade-in");
    const tradeInBonus = resolveValuationRules(await getSetting("valuation")).tradeInBonus;
    const payout = payoutFor(Number(t.final_price), b.payoutMethod, tradeInBonus);
    try {
      await q(
        `UPDATE tx_tradeins SET payout_method = ?, payout_amount = ?, payout_bonus = ?, payout_reference = ?, payout_paid_at = NOW(), payout_by = ? WHERE id = ?`,
        [b.payoutMethod, payout.amount, payout.bonus, b.payoutReference ?? null, a.userId, id]);
    } catch (e) {
      if ((e as { code?: string }).code !== "ER_BAD_FIELD_ERROR") throw e;
      throw badRequest("Payout columns are not on this database yet — run migration 022");
    }
    /* Fix round 2: audit trail. */
    await logAudit({ userId: a.userId, action: "tradein_payout", entityType: "tradein", entityId: id,
      oldValues: { payoutMethod: t.payout_method ?? null }, newValues: { payoutMethod: b.payoutMethod, amount: payout.amount, bonus: payout.bonus },
      ip: req.ip, userAgent: req.headers["user-agent"] });
    const [row] = await q<any[]>(`SELECT * FROM tx_tradeins WHERE id = ?`, [id]);
    /* Client 22 Nov 2026: the customer gets a receipt in their chat when
       the payout is recorded (amount, method, reference). Best-effort. */
    void (async () => {
      try {
        const [conv] = await q<any[]>(`SELECT id FROM tx_conversations WHERE company_id = ? AND phone = ? ORDER BY last_message_at DESC LIMIT 1`, [C(), t.phone]);
        if (!conv) return;
        const how: Record<string, string> = { cash: "cash at the shop", bank: "bank transfer", jazzcash: "JazzCash", easypaisa: "Easypaisa", trade_in_credit: "trade-in credit" };
        await addMessage(Number(conv.id), "staff", { body: `Payment receipt, SR-${id}: Rs ${Math.round(payout.amount).toLocaleString("en-PK")} by ${how[b.payoutMethod] ?? b.payoutMethod}${b.payoutReference ? `, reference ${b.payoutReference}` : ""}${payout.bonus ? ` (includes Rs ${payout.bonus.toLocaleString("en-PK")} trade-in bonus)` : ""}. Thank you for selling to TechnoX.`, label: "receipt" }, a.userId, { runAgent: false });
      } catch (e) { console.warn("[trade-ins] payout receipt note failed:", (e as Error).message); }
    })();
    return tradeinShape(row, true);
  });
}
