import { config } from "../config.js";
import { q } from "../db.js";
import { AVAILABLE_SQL } from "./stock.js";
import { cleanProductName } from "./text.js";

/* ============================================================
   TechnoX AI agent (free, rule-based, runs on our server).
   Answers the common questions from live CRM data, and hands
   the chat to staff for discounts, repairs, unclear questions or
   when the customer asks for a person. Replies in the same
   Roman Urdu / English mix customers use.
============================================================ */
export interface AgentConv {
  id: number; context_kind: string | null; context_id: number | null; context_title: string | null; channel: string;
  phone?: string | null; // the phone on this conversation, if the customer shared one
}
export interface AgentReply { body: string; handoff?: "negotiation" | "repair" | "human" | "unclear" | "qualified"; topic: string }

const SHOP = "Shop M-18, M-19, M-20, Siddiq Trade Center, Gulberg II, Lahore. Timing: Mon-Sat 11:00 AM to 11:00 PM, Sunday 2:00 PM to 7:00 PM.";
const has = (t: string, ...words: (string | RegExp)[]) => words.some((w) => (typeof w === "string" ? t.includes(w) : w.test(t)));
const rs = (n: number) => "Rs " + Number(n).toLocaleString("en-PK");

/* Signals that a message is asking for a laptop (P1-5, QA-3): shared by
   the delivery branch below, section 7 and takebackReply, so a laptop
   question never gets answered as a delivery-only question again. */
const LAPTOP_SIGNALS: (string | RegExp)[] = ["laptop", /\b(dell|hp|lenovo|thinkpad|mac|macbook|apple|i3|i5|i7|i9)\b/, /\d{2,3}\s?k\b/, /\d{2,3},?000\b/, "student", "gaming"];

/* P1-4 (QA-3): never invent a grade. All 18 live products have grade
   null, so `grade ${p.grade ?? "A"}` fabricated "grade A" in every
   PDP-context price answer. Omit the grade entirely when it is not
   listed (the website shows the same null as "not listed"). */
const gradeText = (p: { grade?: string | null }) => (typeof p.grade === "string" && p.grade.trim() ? `, grade ${p.grade.trim()}` : "");

async function productInfo(id: number) {
  const [p] = await q<any[]>(
    `SELECT p.id, p.name, p.sale_price, w.slug, w.cpu, w.ram, w.storage, w.grade, w.battery_health, w.warranty_days, ${AVAILABLE_SQL("p")} AS available
       FROM products p LEFT JOIN tx_product_web w ON w.product_id = p.id WHERE p.id = ? AND p.company_id = ?`, [id, config.COMPANY_ID]);
  return p;
}

/* "dell i7 under 60k", "hp 16gb", "macbook", "laptop 60000".
   maxPrice (Rs) overrides the budget parsed from the text: the
   Ask-card advisor path passes the customer's numeric budget
   directly, because text parsing misses odd budgets — "Rs 47,999
   tak" matches neither the "80k" nor the "80,000" pattern.
   opts.workload (P2-A2, QA-3): with a workload the search fetches
   more candidates (default 8) and ranks them workload-aware
   (rankLaptopsByWorkload) instead of returning the cheapest 3 —
   a "Gaming" ask must not get the cheapest weak laptop just because
   it is under budget. Without a workload the cheapest 3 win, as
   before. */
export async function searchLaptops(text: string, maxPrice?: number, opts?: { limit?: number; workload?: string | null; maxResults?: number }) {
  const t = text.toLowerCase();
  const where = ["p.company_id = ?", "p.status = 'active'", "w.published = 1"]; const args: unknown[] = [config.COMPANY_ID];
  const brands: Record<string, string> = { dell: "Dell", hp: "HP", lenovo: "Lenovo", thinkpad: "Lenovo", mac: "Apple", apple: "Apple", acer: "Acer", asus: "Asus" };
  /* P2-A15 (QA-3): trailing boundary — "mac" matched "machine", so a
     "machine learning laptop" question filtered to brand Apple and
     returned no stock. The `book` alternative keeps "macbook" matching
     Apple: \bmac\b alone would miss it. */
  for (const [k, v] of Object.entries(brands)) if (new RegExp(`\\b${k}(?:\\b|book\\b)`).test(t)) { where.push("w.brand = ?"); args.push(v); break; }
  const cpu = t.match(/\b(i[3579])\b/); if (cpu) { where.push("LOWER(w.cpu) LIKE ?"); args.push(`%${cpu[1]}%`); }
  const ram = t.match(/\b(8|16|32|64)\s?gb\b/); if (ram) { where.push("w.ram LIKE ?"); args.push(`${ram[1]}GB%`); }
  const k = t.match(/(\d{2,3})\s?k\b/) || t.match(/(\d{2,3}),?000\b/);
  const max = maxPrice != null && maxPrice > 0 ? Math.floor(maxPrice) : k ? Number(k[1]) * 1000 + 999 : null;
  if (max) { where.push("p.sale_price <= ?"); args.push(max); }
  /* LIMIT is an interpolated literal, never user input: the value comes
     from opts (code) or the fixed default 3. */
  const fetchLimit = Math.max(3, Math.min(20, Math.floor(opts?.limit ?? (opts?.workload ? 8 : 3))));
  const rows = await q<any[]>(
    `SELECT * FROM (SELECT p.id, p.name, p.sale_price, w.slug, w.cpu, w.ram, w.storage, ${AVAILABLE_SQL("p")} AS available
       FROM products p JOIN tx_product_web w ON w.product_id = p.id WHERE ${where.join(" AND ")}) x WHERE x.available > 0
      ORDER BY x.sale_price LIMIT ${fetchLimit}`, args);
  /* Design v3.0 (§4): the advisor endpoint wants more than the chat's
     top 3 — maxResults lifts the cap (default 3, chat behaviour
     unchanged). The budget filter above is HARD: the SQL never
     returns an over-budget row, whatever the ranking does. */
  if (opts?.workload) return rankLaptopsByWorkload(rows, opts.workload).slice(0, opts?.maxResults ?? 3);
  return rows.slice(0, opts?.maxResults ?? 3);
}

/* Workload-aware ranking (P2-A2, QA-3). advisorReply used to call
   searchLaptops("laptop", budget) — workload only in the reply
   wording, so "Gaming" with Rs 80,000 got the cheapest 3 under
   budget, which may have no GPU. The catalog has NO GPU field, so
   nothing here invents GPU data: ranking uses only fields that
   exist (RAM, CPU tier/generation, storage) plus name/spec TEXT
   signals ("GTX"/"RTX"/"gaming" in the product name) — and the reply
   never claims a pick has dedicated graphics it doesn't have (the
   wording stays name/price/CPU/RAM; coordinate with the website
   copy reword, P1-1, which promises the same). Light workloads
   (office/student/browsing) keep the cheapest-first order — price
   is the point there. Exported for tests. */
export function rankLaptopsByWorkload(rows: any[], workload: string | null | undefined): any[] {
  const w = (workload ?? "").toLowerCase();
  const isGaming = /gam(e|ing)\b/.test(w);
  const isHeavy = /design|edit|render|\b3d\b|video|animat|\bcad\b/.test(w);
  const isCode = /cod(e|ing)\b|develop|program/.test(w);
  if (!isGaming && !isHeavy && !isCode) return rows;
  const ramGB = (r: any) => Number(String(r.ram ?? "").match(/(\d+)\s*gb/i)?.[1] ?? 0) || 0;
  const cpuScore = (r: any) => {
    const m = String(r.cpu ?? "").match(/i([3579])\D*?(\d{4,5})/i);
    if (!m) return 0;
    /* 8350 -> 8th gen (4 digits: first digit), 10210 -> 10th gen
       (5 digits: first two). Slicing two digits blindly turns an
       8th-gen i5 (83) into a better score than a 10th-gen i5 (10). */
    const digits = String(m[2]);
    const gen = digits.length >= 5 ? Number(digits.slice(0, 2)) : Number(digits.slice(0, 1));
    return Number(m[1]) * 10 + gen;
  };
  const storageGB = (r: any) => {
    const m = String(r.storage ?? "").match(/(\d+)\s*(tb|gb)/i);
    if (!m) return 0;
    return Number(m[1]) * (m[2].toLowerCase() === "tb" ? 1024 : 1);
  };
  const gpuSignal = (r: any) => /gtx|rtx|radeon|geforce|quadro|dedicated|gaming/i.test(`${r.name ?? ""} ${r.cpu ?? ""}`);
  const score = (r: any) => ramGB(r) * 2 + cpuScore(r) + Math.min(storageGB(r), 1024) / 256 + (isGaming && gpuSignal(r) ? 15 : 0);
  return [...rows].sort((a, b) => score(b) - score(a) || Number(a.sale_price) - Number(b.sale_price));
}

/* Design v3.0 (§4) finder match %: a transparent score (55–98, never
   a perfect 100) plus a plain-language reason per pick, built ONLY
   from fields the query actually returns (CPU / RAM / storage /
   name / price) — nothing is invented about battery, weight or
   screen, which this query does not carry. The budget is a HARD
   filter upstream (searchLaptops' SQL); this function never sees an
   over-budget row, it only scores the ones that passed. Exported
   for tests and the POST /advisor/matches endpoint. */
export interface MatchInput { workload?: string | null; budget?: number | null; priorities?: string[] }
export function scoreMatch(row: any, input: MatchInput): { match: number; reason: string } {
  const w = (input.workload ?? "").toLowerCase();
  const isGaming = /gam(e|ing)\b/.test(w);
  const isHeavy = /design|edit|render|\b3d\b|video|animat|\bcad\b/.test(w);
  const isCode = /cod(e|ing)\b|develop|program/.test(w);
  const isLight = !isGaming && !isHeavy && !isCode;
  const ram = Number(String(row.ram ?? "").match(/(\d+)\s*gb/i)?.[1] ?? 0) || 0;
  const cpuM = String(row.cpu ?? "").match(/i([3579])\D*?(\d{4,5})/i);
  const tier = cpuM ? Number(cpuM[1]) : 0;
  const digits = cpuM ? String(cpuM[2]) : "";
  const gen = digits ? (digits.length >= 5 ? Number(digits.slice(0, 2)) : Number(digits.slice(0, 1))) : 0;
  const sM = String(row.storage ?? "").match(/(\d+)\s*(tb|gb)/i);
  const storage = sM ? Number(sM[1]) * (sM[2].toLowerCase() === "tb" ? 1024 : 1) : 0;
  const gpu = /gtx|rtx|radeon|geforce|quadro|dedicated|gaming/i.test(`${row.name ?? ""} ${row.cpu ?? ""}`);
  const price = Number(row.sale_price ?? 0);

  let score = 60; // in stock + within budget is the baseline
  const notes: string[] = [];
  if (ram >= 16) { score += isLight ? 8 : 12; notes.push("16GB RAM"); }
  else if (ram >= 8) { score += isLight ? 8 : 5; notes.push("8GB RAM"); }
  else if (ram > 0) notes.push(`only ${ram}GB RAM`);
  if (tier >= 7) { score += 10; notes.push(`Core i${tier}`); }
  else if (tier >= 5) { score += 6; notes.push(`Core i${tier}`); }
  else if (tier >= 3) { score += 2; notes.push(`Core i${tier}`); }
  if (gen >= 10) score += 4;
  else if (gen >= 8) score += 2;
  if (storage >= 512) { score += 4; notes.push("512GB+ storage"); }
  else if (storage >= 256) score += 2;
  if (gpu && isGaming) { score += 8; notes.push("dedicated graphics"); }
  else if (gpu && isHeavy) { score += 4; notes.push("graphics in the name"); }
  /* Priorities (doc §4): only "16GB+ RAM" is checkable from the
     fields this query returns — weight, screen size, battery and
     backlit keys are not in the catalog rows here, so they are not
     scored (and never claimed in the reason). */
  const wantsRam = (input.priorities ?? []).some((p) => /16\s?gb/i.test(p));
  if (wantsRam && ram >= 16) { score += 6; notes.push("16GB+ RAM as you asked"); }
  if (wantsRam && ram < 16) notes.push("less than the 16GB RAM you asked for");

  const match = Math.max(55, Math.min(98, score));
  const workload = (input.workload ?? "").trim();
  const fit = notes.length ? notes.slice(0, 4).join(", ") : "basic specs for everyday use";
  let priceNote = "";
  if (input.budget != null && price > 0) {
    const under = Math.floor(input.budget) - price;
    if (under >= 1000) priceNote = `, Rs ${under.toLocaleString("en-PK")} under your budget`;
    else priceNote = ", fits your budget";
  }
  const reason = `${fit} — ${workload ? `good for ${workload}` : "a solid all-rounder"}${priceNote}.`;
  return { match, reason };
}

/* 24 Nov 2026 — owner-trained answers (bot.faqs) and greeting (askText) */
export interface AgentOptions { askText?: string | null; faqs?: { keywords: string; answer: string }[] | null }

export function faqAnswer(text: string, faqs: AgentOptions["faqs"]): string | null {
  const t = ` ${text.toLowerCase().trim()} `;
  for (const f of faqs ?? []) {
    const answer = String(f?.answer ?? "").trim();
    const keys = String(f?.keywords ?? "").split(",").map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 2);
    if (answer && keys.some((k) => t.includes(k))) return answer;
  }
  return null;
}

/* "60k", "60,000", "Rs 60000", "1 lakh", "1.5 lac" -> rupees (null if none) */
export function parseBudget(text: string): number | null {
  const t = text.toLowerCase().replace(/rs\.?/g, " ");
  const lakh = t.match(/(\d+(?:\.\d+)?)\s*(lakh|lac|lak)\b/);
  if (lakh) return Math.round(Number(lakh[1]) * 100000);
  const k = t.match(/\b(\d{2,3})\s?k\b/);
  if (k) return Number(k[1]) * 1000;
  const n = t.match(/\b(\d{1,3}(?:,\d{3})+|\d{5,6})\b/);
  if (n) { const v = Number(n[1].replace(/,/g, "")); if (v >= 20000 && v <= 1000000) return v; }
  return null;
}

/* the workload a message names, as the Ask-card label (null if none) */
export function parseWorkload(text: string): string | null {
  const t = text.toLowerCase();
  if (/\b(gaming|game|games)\b/.test(t)) return "Gaming";
  if (/\b(design|designing|editing|edit|video|photoshop|premiere|autocad|3d|render)/.test(t)) return "Design and editing";
  if (/\b(coding|code|programming|developer|software|business)\b/.test(t)) return "Coding and business";
  if (/\b(office|study|student|university|school|college|online class|zoom|basic|browsing)\b/.test(t)) return "Office and study";
  return null;
}

export async function agentReply(conv: AgentConv, text: string, opts: AgentOptions = {}): Promise<AgentReply> {
  const t = ` ${text.toLowerCase().trim()} `;

  /* 1. customer wants a person */
  if (has(t, "insaan", "human", "staff", "agent se", "kisi banday", "manager", "real person", "call karo", "call kar", "call me")) {
    return { body: "Ji zaroor, main aap ki baat hamari team se karwa raha hoon. Koi abhi reply karega.", handoff: "human", topic: "general" };
  }
  /* 1b. the owner's own trained answers come before the built-in ones */
  const trained = faqAnswer(text, opts.faqs);
  if (trained) return { body: trained, topic: "general" };
  /* 2. price negotiation -> staff decides */
  if (has(t, "discount", "kam kar", "kam karein", "last price", "best price", "final price", "rate kam", "thora kam", "kuch kam", "less")) {
    return { body: "Price ki baat hamari sales team karti hai. Main ne unhein bata diya hai, woh abhi aap ko best offer batayenge.", handoff: "negotiation", topic: "negotiation" };
  }
  /* 3. repair / problem with a laptop bought earlier */
  if (has(t, "repair", "kharab", "garam", "heat", "slow", "toot", "broken", "on nahi", "not working", "warranty claim", "claim", "problem", "masla")) {
    return { body: "Afsos hua sun kar. Agar laptop TechnoX se liya hai to warranty mein repair free hai. Main repairs desk ko bhej raha hoon, woh pickup ya shop visit ka time set karenge. Ho sake to masle ki photo ya video bhej dein.", handoff: "repair", topic: "repair" };
  }
  /* P2-8 (QA 14 Nov 2026): SELL intent — the customer wants to SELL
     their laptop, not buy one. This used to fall through to the
     laptop-recommendation section and answer with a buy-list ("Yeh
     laptops abhi available hain…"), which confused sellers. A sell
     message now starts the SELL flow instead: brand/model, condition,
     photos, then an estimate — never a buy-list. Runs BEFORE the
     delivery / recommendation branches below. Word boundaries matter:
     "sellers"/"best sellers" must not match (\bsell\b only), and
     "exchange" alone stays with warranty (section 6) — only
     "exchange karna" (swap/sell) counts here. */
  if (has(t, "bechna", "bechna hai", "bechna chahta", "bechna chahti", "bech doon", "bech don", /\bsell\b/, "sell karna", "sale karna", "trade-in", "trade in", "exchange karna", "mera laptop bech", "purana laptop bech")) {
    return {
      body: "Ji bilkul — aap apna laptop TechnoX ko bech sakte hain. Mujhe yeh bata dein:\n1. Laptop ka brand aur model (jaise Dell Latitude 7300, HP EliteBook 840)\n2. Condition kaisi hai (mint / excellent / good / fair)\n3. Battery timing kaisi hai\nPhir laptop ki 2-3 photos bhej dein — front, keyboard aur screen ki — to team aap ko estimate de degi. Ya seedha Trade-in page se form bhar dein, team 2 ghante mein reply karegi.",
      topic: "sell",
    };
  }
  /* 4. order status: "order TX..." — F-14 (QA-3): this used to answer
     for any tracking code with no phone check, while /orders/track
     requires code + phone. Same rule here: without the phone on this
     conversation the agent asks for it instead of looking the order
     up, and with a phone the lookup is scoped to orders on that phone
     (a code alone reveals nothing). */
  const code = text.toUpperCase().match(/\bTX[A-Z2-9]{8}\b/);
  if (code) {
    if (!conv.phone) {
      return { body: "Order ka status batane ke liye woh mobile number chahiye jo order karte waqt diya tha — woh number yahin bhej dein, phir main status bata doon ga.", topic: "order" };
    }
    const [o] = await q<any[]>(`SELECT h.status, h.courier, h.tracking_no, so.order_number FROM tx_online_orders o JOIN crm_order_handovers h ON h.id = o.handover_id JOIN sales_orders so ON so.id = o.sales_order_id WHERE o.tracking_code = ? AND o.phone = ?`, [code[0], conv.phone]);
    if (o) {
      const s: Record<string, string> = { pending: "confirm ho gaya hai aur testing ke baad pack hoga", invoiced: "test aur pack ho chuka hai", shipped: `courier ke paas hai${o.courier ? ` (${o.courier} ${o.tracking_no ?? ""})` : ""}`, delivered: "deliver ho chuka hai", completed: "deliver ho chuka hai", cancelled: "cancel ho chuka hai" };
      return { body: `Aap ka order ${o.order_number} ${s[o.status] ?? o.status}.`, topic: "order" };
    }
    return { body: "Is tracking code ka order is number par nahi mila. Order number (TX…) aur woh mobile number dobara check kar ke bhej dein jo order karte waqt diya tha.", topic: "order" };
  }

  /* delivery questions: "Karachi mein COD hai?" — there is NO cash
     on delivery at TechnoX; payment is bank transfer + screenshot in chat.
     "cod" is a word-boundary regex, NOT a substring: the Ask-card
     workload label "Coding & business" contains "cod" inside "coding",
     and the substring match hijacked the advisor reply — the final
     test (13 Nov 2026) got this payment answer instead of laptop
     recommendations. "coding", "decode", "code" must not match; a real
     "COD hai?" still does.
     P1-5 (QA-3): the same hijack class, one branch wider — a message
     that ALSO asks for a laptop ("Dell i5 under 60k, Karachi delivery
     kitne din?") used to get ONLY this payment reply and no laptop
     list, because this branch runs before the recommendation section.
     When laptop signals are present, answer BOTH: recommendations
     first, then a short delivery note. Delivery-only questions still
     get just the delivery reply. */
  if (has(t, /\bcod\b/, "cash on delivery", "delivery", "deliver", "karachi", "islamabad", "shipping", "courier")) {
    if (has(t, ...LAPTOP_SIGNALS)) {
      const rows = await searchLaptops(text);
      const note = "Delivery: Cash on delivery nahi hai — payment pehle bank transfer se hoti hai, screenshot is chat mein bhej dein. Lahore mein delivery 24 ghante, baaqi shehron mein 2 se 3 din.";
      if (rows.length) {
        return { body: "Yeh laptops abhi available hain:\n" + rows.map((r) => `- ${cleanProductName(r.name)}: ${rs(r.sale_price)} (${[r.cpu, r.ram].filter(Boolean).join(", ")})`).join("\n") + `\nKisi ki detail chahiye?\n${note}`, topic: "buying" };
      }
      return { body: "Is requirement ka laptop abhi stock mein nahi. Main team ko bata deta hoon, woh aap ke budget mein option dhoondh kar batayenge.\n" + note, handoff: "unclear", topic: "buying" };
    }
    return { body: "Cash on delivery nahi hai. Payment pehle bank transfer se hoti hai: order kar dein, payment ki screenshot is chat mein bhej dein, hamari team confirm karke laptop dispatch kar degi. Lahore mein delivery 24 ghante, baaqi shehron mein 2 se 3 din.", topic: "buying" };
  }
  /* 5. questions about the laptop the chat was opened from */
  const p = conv.context_kind === "product" && conv.context_id ? await productInfo(conv.context_id) : null;
  if (p) {
    if (has(t, "battery", "backup", "timing kitni", "kitni chalti")) {
      /* P2-A1 (QA-3): battery_health null used to fall through the
         comparisons to "2 se 3 ghante" while the same sentence said
         "battery health ?%" — hours asserted from unknown health.
         When health is not listed, say so and assert no hours. */
      if (p.battery_health == null) {
        return { body: "Is unit ki battery health listed nahi hai — technician se confirm kar ke batate hain. Test video chahiye to bata dein, us mein battery timing bhi dikh jayegi.", topic: "buying" };
      }
      const hrs = p.battery_health >= 90 ? "4 se 5" : p.battery_health >= 80 ? "3 se 4" : "2 se 3";
      return { body: `Is unit ki battery health ${p.battery_health}% hai, normal use mein ${hrs} ghante. Technician ki test video chahiye to bata dein.`, topic: "buying" };
    }
    if (has(t, "price", "qeemat", "kitne", "kitna", "rate", "available", "stock", "mil jaye", "milega")) {
      return Number(p.available) > 0
        ? { body: `${cleanProductName(p.name)} available hai: ${rs(p.sale_price)}. ${p.cpu ?? ""} ${p.ram ?? ""} ${p.storage ?? ""}${gradeText(p)}, ${p.warranty_days ?? 100} din warranty. Order karna ho to "Buy now" dabayein ya yahin naam aur address bhej dein.`.replace(/\s+/g, " "), topic: "buying" }
        : { body: `${cleanProductName(p.name)} abhi sold out hai. Isi range ke doosre laptops dikhaoon?`, topic: "buying" };
    }
  }

  /* 6. general shop questions */
  if (has(t, "warranty", "guarantee", "return", "wapis", "exchange")) {
    return { body: "Har laptop par 100 din warranty hai. Delivery ke 7 din ke andar koi technical kharabi nikle to bina katoti exchange ya refund.", topic: "buying" };
  }
  if (has(t, "address", "location", "shop", "kahan", "timing", "time", "visit")) {
    /* Fix round 2 (14 Nov 2026): the old reply printed the phone number
       in chat ("Call: 0322-4350505") — the number lives in the footer
       and on /visit only, never in chat. Shop questions get the
       address + hours only; a customer who wants to call taps the
       Call button. */
    return { body: SHOP, topic: "general" };
  }

  /* 7. looking for a laptop */
  if (has(t, ...LAPTOP_SIGNALS)) {
    const rows = await searchLaptops(text);
    if (rows.length) {
      return { body: "Yeh laptops abhi available hain:\n" + rows.map((r) => `- ${cleanProductName(r.name)}: ${rs(r.sale_price)} (${[r.cpu, r.ram].filter(Boolean).join(", ")})`).join("\n") + "\nKisi ki detail chahiye?", topic: "buying" };
    }
    return { body: "Is requirement ka laptop abhi stock mein nahi. Main team ko bata deta hoon, woh aap ke budget mein option dhoondh kar batayenge.", handoff: "unclear", topic: "buying" };
  }
  if (has(t, " salam", "assalam", " aoa ", " hi ", " hello ", " hey ")) {
    return { body: opts.askText?.trim() || "Wa alaikum assalam! TechnoX mein khush aamdeed. Kaunsa laptop dhoond rahe hain, ya kis cheez mein madad karoon?", topic: "general" };
  }
  /* 8. not sure -> a person answers */
  return { body: AGENT_DEFERRAL, handoff: "unclear", topic: "general" };
}

/* ============================================================
   Ask-card (advisor) replies — fix/askcard-offtopic, 13 Nov 2026.
   Root cause of the live final-test failure (02:35 PKT): the Ask
   card sends a fixed template — "Mujhe laptop chahiye. Workload:
   Coding & business. Budget: Rs 80,000 tak." — with structured
   advisor {workload, budget}, and agentReply's delivery branch
   matched the substring "cod" inside "coding" and answered about
   COD/payment instead of recommending laptops. The round-1 probe
   (workload key "office") had no "cod" in its text, so it fell
   through to the recommendation section and worked — the advisor
   path only broke for labels containing "cod".
   So an Ask-card message never goes through agentReply's keyword
   roulette at all: runAgentReply calls this first whenever the
   message carries advisor data. The workload arrives as a key
   ("office") or a human label ("Coding & business") — it drives the
   workload-aware ranking in searchLaptops (P2-A2) as well as the
   reply wording; the numeric budget drives the search directly
   (searchLaptops maxPrice), because text parsing misses odd budgets
   like Rs 47,999. Short,
   human-like reply, no handoff when laptops are found; no stock
   mirrors section 7 above (substantive body + "unclear" handoff
   so staff can find an option — never the bare deferral).
============================================================ */
export interface AdvisorInput { workload?: string | null; budget?: number | null }

export async function advisorReply(_conv: AgentConv, advisor: AdvisorInput): Promise<AgentReply> {
  const work = (advisor.workload ?? "").trim();
  const budget = advisor.budget != null && Number.isFinite(advisor.budget) && advisor.budget > 0 ? Math.floor(advisor.budget) : null;
  /* P2-A2 (QA-3): workload-aware, not budget-only. searchLaptops gets
     the workload so it ranks by RAM/CPU/storage (and name-text GPU
     signals for gaming) instead of returning the cheapest 3 — the
     workload is no longer only reply wording. */
  const rows = await searchLaptops("laptop", budget ?? undefined, { workload: work || undefined });
  if (rows.length) {
    const head = budget ? `${work ? `${work} ke liye, ` : ""}${rs(budget)} tak mein yeh laptops available hain:` : `${work ? `${work} ke liye yeh laptops available hain:` : "Yeh laptops abhi available hain:"}`;
    return { body: head + "\n" + rows.map((r) => `- ${cleanProductName(r.name)}: ${rs(r.sale_price)} (${[r.cpu, r.ram].filter(Boolean).join(", ")})`).join("\n") + "\nKisi ki detail chahiye?", topic: "buying" };
  }
  return { body: budget ? `Is budget (${rs(budget)} tak) mein laptop abhi stock mein nahi. Main team ko bata deta hoon, woh aap ke budget mein option dhoondh kar batayenge.` : "Is requirement ka laptop abhi stock mein nahi. Main team ko bata deta hoon, woh aap ke budget mein option dhoondh kar batayenge.", handoff: "unclear", topic: "buying" };
}

/* The plain deferral (section 8 above): the ONLY body bot.instructions
   may ever replace (M-P1-2, QA-2 F4 = QA-3 F-04). The team's custom
   instructions are the words the AI uses when it cannot answer — they
   must never overwrite a substantive answer the agent actually gave. */
export const AGENT_DEFERRAL = "Main yeh hamari team se confirm kar ke batata hoon, koi abhi reply karega.";

/* The media-only acknowledgement takebackReply gives to a photo /
   voice note with no text: acknowledge it and ask what it is about,
   with NO handoff. Exported (not inlined) so takeBackFromStaff can
   recognise a stored copy as "not an answer" — see isNonAnswerReply. */
export function mediaAckBody(mediaType: string | null): string {
  return `${mediaType === "voice" ? "Voice note" : "Photo"} mil gaya, shukriya. Bataiye, is ke baare mein kya poochna hai — laptop ki detail, price, ya order ka status?`;
}

/* Canned media-only receipts the pre-merged-round code stored
   (runAgentReply, before the F-16 media fix): "Voice note mil gaya.
   Hamari team sun kar abhi jawab degi." / "Photo mil gayi, shukriya.
   Team dekh kar jawab degi." No code generates them any more, but
   threads handed off before that round still carry them in
   tx_messages — a receipt, not an answer. Frozen history: these
   strings must match the stored rows byte-for-byte, so they live here
   as constants, not as a pattern. */
export const LEGACY_MEDIA_ACKS: readonly string[] = [
  "Voice note mil gaya. Hamari team sun kar abhi jawab degi.",
  "Photo mil gayi, shukriya. Team dekh kar jawab degi.",
];

/* True when a stored AI reply is NOT an answer to the customer's
   message — the plain deferral, a canned media-only receipt (current
   or legacy), or the deferral as delivered through the team's
   bot.instructions substitution (runAgentReply only ever stores the
   instructions text in place of AGENT_DEFERRAL). Used by
   takeBackFromStaff (fix/ask-ai-dead-button, 13 Nov 2026): a thread
   whose latest follow-up is only one of these is still waiting for a
   real answer, so ask-ai / expiry may take it back. Anything else —
   a substantive AI reply, any staff reply — counts as answered. */
export function isNonAnswerReply(body: string | null | undefined, instructions: string): boolean {
  if (!body) return false;
  if (body === AGENT_DEFERRAL) return true;
  if (body === mediaAckBody("voice") || body === mediaAckBody("photo")) return true;
  if (LEGACY_MEDIA_ACKS.includes(body)) return true;
  const ins = instructions?.trim();
  if (ins && body === ins) return true;
  return false;
}

/* ============================================================
   Take-back reply (fix/chat-handoff-loop, 12 Nov 2026).
   Live re-test 22:44–22:54 PKT: the 2-minute handoff expiry fired,
   the AI took the chat back — and then answered with the section-8
   deferral ("Main yeh hamari team se confirm kar ke batata hoon…")
   with handoff "unclear", so chat.ts handed the thread straight back
   to staff. Next expiry, same deferral, same handoff — a loop every
   ~2 minutes in which the customer never got a substantive answer.
   takebackReply is the guarded answer path used after a take-back
   (expiry or ask-ai): it runs the normal agentReply first, and ONLY
   converts a plain "unclear" result into a substantive fallback
   answer with NO handoff. Genuine escalation triggers (human,
   negotiation, repair) pass through untouched and still hand off.
   The fallback never invents prices, stock or order data: it uses
   the real product context / live catalog search when the message is
   about a laptop, and otherwise gives a useful capabilities menu and
   asks the customer's actual requirement (use + budget).
============================================================ */
const LAPTOP_WORDS: (string | RegExp)[] = LAPTOP_SIGNALS;

function helpMenu(): string {
  return "Ji, main yahan hoon — bataiye kis cheez mein madad karoon? Main aap ko laptop dhoondh kar de sakta hoon (brand, use ya budget batayein — jaise 'Dell i5 under 60k'), order ka status tracking code se bata sakta hoon, aur warranty, delivery ya shop timing ki maloomat de sakta hoon. Har laptop par 100 din warranty hai, aur 7 din ke andar technical kharabi par exchange ya refund. Aap laptop kis kaam ke liye chahte hain aur budget kya hai?";
}

export async function takebackReply(conv: AgentConv, text: string | null, mediaType: string | null): Promise<AgentReply> {
  /* Media-only message after a take-back: acknowledge it and ask what
     the customer needs — no handoff for a photo/voice note alone. */
  if (mediaType && !text?.trim()) {
    return { body: mediaAckBody(mediaType), topic: "general" };
  }
  const t = text ?? "";
  const r = await agentReply(conv, t);
  if (!r.handoff) return r;
  if (r.handoff !== "unclear") return r; // genuine escalation: still hands off
  /* Plain "unclear" after a take-back: answer substantively instead. */
  const p = conv.context_kind === "product" && conv.context_id ? await productInfo(conv.context_id) : null;
  if (p) {
    return {
      body: `${cleanProductName(p.name)} — ${rs(p.sale_price)}${Number(p.available) > 0 ? " (available hai)" : " (abhi sold out hai)"}. ${p.cpu ?? ""} ${p.ram ?? ""} ${p.storage ?? ""}${gradeText(p)}, ${p.warranty_days ?? 100} din warranty. Is ke baare mein kya poochna hai — battery, price, ya order karna hai?`.replace(/\s+/g, " "),
      topic: "buying",
    };
  }
  const lt = ` ${t.toLowerCase().trim()} `;
  if (has(lt, ...LAPTOP_WORDS)) {
    const rows = await searchLaptops(t);
    if (rows.length) {
      return { body: "Yeh laptops abhi available hain:\n" + rows.map((row) => `- ${cleanProductName(row.name)}: ${rs(row.sale_price)} (${[row.cpu, row.ram].filter(Boolean).join(", ")})`).join("\n") + "\nKisi ki detail chahiye?", topic: "buying" };
    }
    return { body: "Is requirement ka laptop abhi stock mein nahi hai. Budget batayein (jaise 50k, 80k) ya brand batayein, main available laptops mein se qareebi option nikal kar batata hoon.", topic: "buying" };
  }
  return { body: helpMenu(), topic: "general" };
}
