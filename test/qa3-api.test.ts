/* QA Round 3 fix round — API (fix/qa3-api, 13 Nov 2026).
   P1-4 grade never invented · P1-5 delivery no longer hijacks laptop
   questions · P2-A1 battery hours never asserted from unknown health ·
   P2-A2 workload-aware advisor ranking · P2-A15 brand regex trailing
   boundary · P2-A5 locked-counter order numbers · P2-A6 atomic rate
   -limit increment · P2-A9 scored trade-in matching + /media-only
   pictures · P2-A11 case-insensitive invoice match · P2-A12
   last-10-digits phone key · P2-A13 webhook JSON error shapes ·
   P2-A14 kind-keyed handoff guard · P2-A8 trade-in photo upload
   (server-level tests at the bottom).
   The DB is faked (sql-sniffing mock of q); the server tests build
   the REAL server (src/server.ts) and inject.
Run: JWT_SECRET=test-secret-16-chars-long DB_PASSWORD=x APP_ENV=test npx vitest run test/qa3-api.test.ts
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-16-chars-long";
process.env.DB_PASSWORD = "x";
process.env.APP_ENV = "test";
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "technox-qa3-test-"));

const { q } = await import("../src/db.js");
const { agentReply, advisorReply, takebackReply, searchLaptops, rankLaptopsByWorkload } = await import("../src/lib/agent.js");
const { nextDocNumber } = await import("../src/routes/orders.js");
const { MysqlRateLimitStore, countWindowedEvent } = await import("../src/lib/rateLimitStore.js");
const { matchProduct, filterMediaPictures, v3InputsFromBreakdown, extractProcessorTier } = await import("../src/routes/phase2.js");
const { valueTradeIn, DEFAULT_VALUATION_RULES } = await import("../src/lib/valuation.js");
const { validateInvoiceReference } = await import("../src/routes/webrequests.js");
const { phoneKey } = await import("../src/lib/text.js");
const { getLastTakebackAt, countConsecutiveUnclearHandoffs, getHandoffAt } = await import("../src/lib/chat.js");

const YEAR = new Date(Date.now() + 5 * 3600000).getUTCFullYear();

const LAPTOPS = [
  { id: 1, name: "Dell Latitude 7300", sale_price: 47999, slug: "dell-latitude-7300", cpu: "Core i5-8350U", ram: "8GB", storage: "256GB", available: 1 },
  { id: 2, name: "HP EliteBook 840 G7", sale_price: 74999, slug: "hp-elitebook-840-g7", cpu: "Core i5-10210U", ram: "8GB", storage: "512GB", available: 1 },
  { id: 3, name: "Dell Precision 5570", sale_price: 79999, slug: "dell-precision-5570", cpu: "Core i7-12700H", ram: "16GB", storage: "512GB", available: 1 },
];

const AGENT_CONV = { id: 42, context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", channel: "website" };

let laptopRows: any[];
let productRow: any;
let lastSearchParams: unknown[] | null;
let lastSql: string;
let lastParams: unknown[];
let invoiceFound: boolean;
let takebackRows: any[];
let unclearRows: any[];
let handoffRows: any[];
let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastRateLimitKey: string | null;
let lastInsertId: number;
let rateLimitDbDown: boolean;

function installFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    lastSql = sql; lastParams = params;
    if (sql.startsWith("INSERT INTO tx_rate_limits")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      const [k, now, timeWindow] = params as [string, number, number];
      lastRateLimitKey = k;
      const row = rateLimits.get(k);
      if (!row || row.window_start_ms + timeWindow <= now) { rateLimits.set(k, { current: 1, window_start_ms: now }); lastInsertId = 1; }
      else { row.current += 1; lastInsertId = row.current; }
      return [] as never;
    }
    if (sql.startsWith("SELECT LAST_INSERT_ID()")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      return [{ n: lastInsertId }] as never;
    }
    if (sql.startsWith("SELECT current, window_start_ms FROM tx_rate_limits")) {
      if (rateLimitDbDown) throw new Error("MySQL down (test)");
      const row = rateLimits.get(params[0] as string);
      return (row ? [{ current: row.current, window_start_ms: row.window_start_ms }] : []) as never;
    }
    if (sql.includes("ORDER BY x.sale_price")) {
      lastSearchParams = params;
      return laptopRows as never;
    }
    if (sql.includes("w.battery_health")) return (productRow ? [productRow] : []) as never;
    if (sql.includes("AND UPPER(order_number)")) return (invoiceFound ? [{ found: 1 }] : []) as never;
    if (sql.includes("kind = 'takeback'")) return takebackRows as never;
    if (sql.includes("sender IN ('system', 'staff')")) return unclearRows as never;
    if (sql.includes("kind LIKE 'handoff:%'")) return handoffRows as never;
    return [] as never;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  laptopRows = LAPTOPS;
  productRow = { id: 7, name: "Dell Latitude 7300", sale_price: 47999, slug: "dell-latitude-7300", cpu: "Core i5-8350U", ram: "8GB", storage: "256GB", grade: null, battery_health: null, warranty_days: 100, available: 1 };
  lastSearchParams = null; lastSql = ""; lastParams = [];
  invoiceFound = true;
  takebackRows = []; unclearRows = []; handoffRows = [];
  rateLimits = new Map(); lastRateLimitKey = null; lastInsertId = 0; rateLimitDbDown = false;
  installFakeDb();
});

/* ---------- P1-4: grade is never invented ---------- */
describe("P1-4 — no invented 'grade A'", () => {
  it("price answer omits grade when the product has grade null", async () => {
    const r = await agentReply(AGENT_CONV, "is ki price kya hai?");
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.body).toContain("Rs 47,999");
    expect(r.body).not.toContain("grade");
    expect(r.body).not.toContain("grade A");
  });

  it("price answer shows the real grade when one is listed", async () => {
    productRow = { ...productRow, grade: "B" };
    const r = await agentReply(AGENT_CONV, "is ki price kya hai?");
    expect(r.body).toContain("grade B");
  });

  it("takeback product fallback omits grade when null", async () => {
    const r = await takebackReply(AGENT_CONV, "blah blah no match", null);
    expect(r.body).not.toContain("grade A");
    expect(r.body).not.toContain("grade");
  });
});

/* ---------- P1-5: delivery keywords must not hijack laptop questions ---------- */
describe("P1-5 — laptop + delivery gets BOTH answers", () => {
  it("'Dell i5 under 60k, Karachi delivery kitne din?' lists laptops AND a delivery note", async () => {
    const r = await agentReply(AGENT_CONV, "Dell i5 under 60k, Karachi delivery kitne din?");
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.body).toContain("Delivery:");
    expect(r.body).not.toContain("order kar dein");
    expect(r.handoff).toBeUndefined();
  });

  it("a delivery-only question still gets just the delivery reply", async () => {
    const r = await agentReply(AGENT_CONV, "Karachi mein delivery hai?");
    expect(r.body).toContain("Cash on delivery nahi hai");
    expect(r.body).not.toContain("Dell Latitude 7300");
  });

  it("a genuine 'COD hai?' still gets the payment answer", async () => {
    const r = await agentReply(AGENT_CONV, "COD hai?");
    expect(r.body).toContain("Cash on delivery nahi hai");
    expect(r.body).toContain("bank transfer");
  });

  it("'shipping charges for a laptop under 80k?' recommends laptops, not just shipping", async () => {
    const r = await agentReply(AGENT_CONV, "shipping charges for a laptop under 80k?");
    expect(r.body).toContain("Dell Latitude 7300");
    expect(r.body).toContain("Delivery:");
  });
});

/* ---------- P2-A1: battery hours never asserted from unknown health ---------- */
describe("P2-A1 — battery health unknown means no hours", () => {
  it("null battery_health says health is not listed and asserts no hours", async () => {
    const r = await agentReply(AGENT_CONV, "battery timing kitni hai?");
    expect(r.body).toContain("listed nahi hai");
    expect(r.body).not.toMatch(/\d+ se \d+ ghante/);
    expect(r.body).not.toContain("?%");
  });

  it("known battery_health 95% still gives hours", async () => {
    productRow = { ...productRow, battery_health: 95 };
    const r = await agentReply(AGENT_CONV, "battery timing kitni hai?");
    expect(r.body).toContain("95%");
    expect(r.body).toContain("4 se 5 ghante");
  });
});

/* ---------- P2-A2: workload-aware advisor recommendations ---------- */
describe("P2-A2 — advisor recommendations are workload-aware", () => {
  it("gaming prefers the 16GB i7 over the cheaper 8GB i5", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "Gaming", budget: 80000 });
    expect(r.body).toContain("Dell Precision 5570");
    expect(r.body.indexOf("Dell Precision 5570")).toBeLessThan(r.body.indexOf("Dell Latitude 7300"));
    expect(r.body).not.toMatch(/dedicated graphics/i);
  });

  it("office keeps cheapest-first order", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "office", budget: 80000 });
    expect(r.body.indexOf("Dell Latitude 7300")).toBeLessThan(r.body.indexOf("Dell Precision 5570"));
  });

  it("rankLaptopsByWorkload: a GPU-named pick wins for gaming on equal specs", () => {
    const rows = [
      { name: "Dell Latitude 7400", sale_price: 50000, cpu: "Core i5-8350U", ram: "8GB", storage: "256GB" },
      { name: "HP Gaming Laptop GTX 1650", sale_price: 52000, cpu: "Core i5-8350U", ram: "8GB", storage: "256GB" },
    ];
    expect(rankLaptopsByWorkload(rows, "Gaming")[0].name).toContain("GTX");
    expect(rankLaptopsByWorkload(rows, "office")[0].name).toContain("Latitude");
  });

  it("coding prefers the newer-gen CPU over the older one at the same RAM", async () => {
    const r = await advisorReply(AGENT_CONV, { workload: "Coding & business", budget: 80000 });
    expect(r.body.indexOf("HP EliteBook 840 G7")).toBeLessThan(r.body.indexOf("Dell Latitude 7300"));
  });
});

/* ---------- P2-A15: brand regex trailing boundary ---------- */
describe("P2-A15 — 'mac' must not match 'machine'", () => {
  it("'machine learning laptop' does not filter to Apple", async () => {
    await searchLaptops("machine learning laptop chahiye");
    expect(lastSearchParams).not.toContain("Apple");
  });

  it("'macbook air' still filters to Apple", async () => {
    await searchLaptops("macbook air chahiye");
    expect(lastSearchParams).toContain("Apple");
  });
});

/* ---------- P2-A5: locked-counter order numbers ---------- */
describe("P2-A5 — nextDocNumber uses the locked counter", () => {
  function fakeConn(state: { seq: number; max: number }) {
    let locked = false;
    const waiters: (() => void)[] = [];
    const acquire = async () => {
      if (!locked) { locked = true; return; }
      await new Promise<void>((r) => waiters.push(r));
    };
    const release = () => { const w = waiters.shift(); if (w) w(); else locked = false; };
    return {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM crm_doc_counters") && sql.includes("FOR UPDATE")) {
          await acquire();
          return [[{ seq: state.seq }]] as never;
        }
        if (sql.includes("FROM sales_orders") && sql.includes("MAX(")) {
          return [[{ m: state.max }]] as never;
        }
        if (sql.startsWith("UPDATE crm_doc_counters")) {
          state.seq = Number(params[0]);
          release();
          return [{ affectedRows: 1 }] as never;
        }
        throw new Error(`unexpected conn query: ${sql}`);
      },
    } as never;
  }

  it("issues from the counter, seeded from live MAX when higher", async () => {
    const c = fakeConn({ seq: 3, max: 10 });
    await expect(nextDocNumber(c, "sales_orders", "order_number", "SO")).resolves.toBe(`SO-${YEAR}-0011`);
  });

  it("two concurrent calls get distinct numbers (row lock serialises them)", async () => {
    const c = fakeConn({ seq: 10, max: 10 });
    const [a, b] = await Promise.all([
      nextDocNumber(c, "sales_orders", "order_number", "SO"),
      nextDocNumber(c, "sales_orders", "order_number", "SO"),
    ]);
    expect(new Set([a, b]).size).toBe(2);
    expect([a, b].sort()).toEqual([`SO-${YEAR}-0011`, `SO-${YEAR}-0012`]);
  });

  it("falls back to MAX+1 when the counter table does not exist yet", async () => {
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.includes("crm_doc_counters")) { const e = new Error("Table doesn't exist") as any; e.code = "ER_NO_SUCH_TABLE"; throw e; }
      return [] as never;
    });
    const c = {
      query: async (sql: string) => {
        if (sql.includes("MAX(")) return [[{ m: 7 }]] as never;
        throw new Error(`unexpected: ${sql}`);
      },
    } as never;
    await expect(nextDocNumber(c, "sales_orders", "order_number", "SO")).resolves.toBe(`SO-${YEAR}-0008`);
  });

  it("rejects an unknown table instead of interpolating it into SQL", async () => {
    const c = fakeConn({ seq: 0, max: 0 });
    await expect(nextDocNumber(c, "customers", "customer_code", "CUST")).rejects.toThrow("No locked numbering spec");
  });
});

/* ---------- P2-A6: atomic rate-limit increment ---------- */
describe("P2-A6 — rate-limit incr is atomic", () => {
  it("the upsert reports the new count via LAST_INSERT_ID (one statement)", async () => {
    const n1 = await countWindowedEvent("k1", 60_000);
    const n2 = await countWindowedEvent("k1", 60_000);
    expect([n1, n2]).toEqual([1, 2]);
    expect(lastSql).toContain("SELECT LAST_INSERT_ID()");
  });

  it("an expired window resets to 1", async () => {
    await countWindowedEvent("k2", 60_000);
    const row = rateLimits.get("k2")!;
    row.window_start_ms = Date.now() - 61_000;
    await expect(countWindowedEvent("k2", 60_000)).resolves.toBe(1);
  });

  it("store incr returns the atomic count and a ttl", async () => {
    const store = new MysqlRateLimitStore();
    const once = (key: string) => new Promise<{ current: number; ttl: number }>((resolve, reject) =>
      store.incr(key, (err, res) => (err ? reject(err) : resolve(res!)), 60_000, 5));
    await expect(once("r1")).resolves.toMatchObject({ current: 1 });
    await expect(once("r1")).resolves.toMatchObject({ current: 2 });
  });

  it("a store failure is a loud ALERT, not a quiet log line", async () => {
    rateLimitDbDown = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MysqlRateLimitStore();
    await expect(new Promise((resolve, reject) =>
      store.incr("r2", (err, res) => (err ? reject(err) : resolve(res)), 60_000, 5))).rejects.toThrow("MySQL down");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("ALERT"), expect.anything());
    errSpy.mockRestore();
  });
});

/* ---------- P2-A9: scored trade-in matching + /media-only pictures ---------- */
describe("P2-A9 — trade-in matching scores candidates, pictures are /media/-only", () => {
  const PRODUCTS = [
    { id: 1, name: "Dell Latitude 7300", purchase_price: 30000 },
    { id: 2, name: "Dell Latitude 7400", purchase_price: 32000 },
    { id: 3, name: "HP EliteBook 840 G7", purchase_price: 40000 },
  ];
  beforeEach(() => {
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      lastSql = sql; lastParams = params;
      if (sql.startsWith("SELECT id, purchase_price FROM products WHERE id = ?")) {
        const p = PRODUCTS.find((x) => x.id === Number(params[0]));
        return (p ? [p] : []) as never;
      }
      if (sql.includes("SELECT id, name, purchase_price FROM products")) return PRODUCTS as never;
      return [] as never;
    });
  });

  it("an exact model match wins over the first id", async () => {
    await expect(matchProduct("Dell", "Latitude 7400")).resolves.toMatchObject({ id: 2 });
  });

  it("a vague model ('laptop') matches nothing instead of the first hit", async () => {
    await expect(matchProduct("Dell", "laptop")).resolves.toBeNull();
  });

  it("a single token ('7300' alone, no company hit) matches nothing", async () => {
    await expect(matchProduct("", "7300")).resolves.toBeNull();
  });

  it("an explicit productId still matches exactly", async () => {
    await expect(matchProduct("Dell", "whatever", 3)).resolves.toMatchObject({ id: 3 });
  });

  it("filterMediaPictures keeps /media/ uploads and drops external URLs", () => {
    const good = `/media/${"a".repeat(24)}.jpg`;
    expect(filterMediaPictures([good, "https://evil.example/x.jpg", "/uploads/x.jpg", ""])).toEqual([good]);
  });
});

/* ---------- QA-3 fix2: generation tokens discriminate ---------- */
describe("QA-3 fix2 — trade-in matching tells generations apart", () => {
  /* Deliberately ordered so the WRONG generation has the LOWER id:
     on the old scoring a G5/G7 input tied on the shared tokens and
     the tie went to the lowest id (the G9 / G8). */
  const GEN_PRODUCTS = [
    { id: 10, name: "HP EliteBook 840 G9 Core i7 12th Gen", purchase_price: 90000 },
    { id: 11, name: "HP EliteBook 840 G5 Core i5 8th Gen", purchase_price: 45000 },
    { id: 12, name: "HP EliteBook 840 G8 Core i5 11th Gen", purchase_price: 70000 },
    { id: 13, name: "HP EliteBook 840 G7 Core i5 10th Gen", purchase_price: 60000 },
    { id: 14, name: "Dell Latitude 5420", purchase_price: 50000 },
    { id: 15, name: "Dell Latitude 5490", purchase_price: 48000 },
  ];
  beforeEach(() => {
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      lastSql = sql; lastParams = params;
      if (sql.startsWith("SELECT id, purchase_price FROM products WHERE id = ?")) {
        const p = GEN_PRODUCTS.find((x) => x.id === Number(params[0]));
        return (p ? [p] : []) as never;
      }
      if (sql.includes("SELECT id, name, purchase_price FROM products")) return GEN_PRODUCTS as never;
      return [] as never;
    });
  });

  it("(a) 'HP EliteBook 840 G5' picks the G5, not the lower-id G9", async () => {
    await expect(matchProduct("HP", "EliteBook 840 G5")).resolves.toMatchObject({ id: 11 });
  });

  it("(a2) 'EliteBook 840 G5 i5' still picks the G5 — the old full-string bonus does not fire here", async () => {
    await expect(matchProduct("HP", "EliteBook 840 G5 i5")).resolves.toMatchObject({ id: 11 });
  });

  it("(b) 'EliteBook 840 G7 i5' picks the G7, not the lower-id G8/G9", async () => {
    await expect(matchProduct("HP", "EliteBook 840 G7 i5")).resolves.toMatchObject({ id: 13 });
  });

  it("(b2) 'Dell Latitude 5490' picks the 5490, not the lower-id 5420", async () => {
    await expect(matchProduct("Dell", "Latitude 5490")).resolves.toMatchObject({ id: 15 });
  });

  it("(b3) 'EliteBook 840 12th Gen' (no G-token) picks the 12th-Gen G9 over the 8th-Gen G5", async () => {
    await expect(matchProduct("HP", "EliteBook 840 12th Gen")).resolves.toMatchObject({ id: 10 });
  });

  it("(c) vague 'EliteBook 840' with no generation still matches something (lowest id on a tie)", async () => {
    await expect(matchProduct("HP", "EliteBook 840")).resolves.toMatchObject({ id: 10 });
  });

  it("(d) 'EliteBook 840 G6' with no G6 product matches nothing instead of a wrong generation", async () => {
    await expect(matchProduct("HP", "EliteBook 840 G6")).resolves.toBeNull();
  });
});

/* ---------- Round 15: processor tier discriminates variants (SR-19) ---------- */
describe("Round 15 — trade-in matching tells processor variants apart (SR-19)", () => {
  /* Live SR-19: the form said "Dell Latitude 7300 Core i5" but the
     match landed on the i7 variant (lower id wins a tie on the shared
     tokens). The i7 is deliberately the LOWER id here, as live. */
  const VARIANT_PRODUCTS = [
    { id: 20, name: "Dell Latitude 7300 Core i7 8th Gen", purchase_price: 50000 },
    { id: 21, name: "Dell Latitude 7300 Core i5 8th Gen", purchase_price: 42000 },
    { id: 22, name: "Dell Latitude 7300", purchase_price: 40000 },
    { id: 23, name: "HP EliteBook 845 Ryzen 7", purchase_price: 60000 },
    { id: 24, name: "HP EliteBook 845 Ryzen 5", purchase_price: 52000 },
  ];
  beforeEach(() => {
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      lastSql = sql; lastParams = params;
      if (sql.startsWith("SELECT id, purchase_price FROM products WHERE id = ?")) {
        const p = VARIANT_PRODUCTS.find((x) => x.id === Number(params[0]));
        return (p ? [p] : []) as never;
      }
      if (sql.includes("SELECT id, name, purchase_price FROM products")) return VARIANT_PRODUCTS as never;
      return [] as never;
    });
  });

  it("extractProcessorTier reads Core i5/i7 and Ryzen 5/7, null otherwise", () => {
    expect(extractProcessorTier("Core i5")).toBe("i5");
    expect(extractProcessorTier("Dell Latitude 7300 Core i7 8th Gen")).toBe("i7");
    expect(extractProcessorTier("AMD Ryzen 5")).toBe("r5");
    expect(extractProcessorTier("HP EliteBook 845 Ryzen 7")).toBe("r7");
    expect(extractProcessorTier("Dell Latitude 7300")).toBeNull();
    expect(extractProcessorTier("Core i5-8250U")).toBe("i5");
  });

  it("(a) 'Latitude 7300' + processor 'Core i5' picks the i5, not the lower-id i7", async () => {
    await expect(matchProduct("Dell", "Latitude 7300", undefined, "Core i5")).resolves.toMatchObject({ id: 21 });
  });

  it("(b) tier in the model string itself ('Latitude 7300 Core i5') also picks the i5", async () => {
    await expect(matchProduct("Dell", "Latitude 7300 Core i5")).resolves.toMatchObject({ id: 21 });
  });

  it("(c) processor 'Core i7' picks the i7", async () => {
    await expect(matchProduct("Dell", "Latitude 7300", undefined, "Core i7")).resolves.toMatchObject({ id: 20 });
  });

  it("(d) no processor anywhere keeps the old tie-break (lowest id) — nothing invented", async () => {
    await expect(matchProduct("Dell", "Latitude 7300")).resolves.toMatchObject({ id: 20 });
  });

  it("(e) 'Core i9' with no i9 product falls back to the tier-less listing, never the wrong tier", async () => {
    await expect(matchProduct("Dell", "Latitude 7300", undefined, "Core i9")).resolves.toMatchObject({ id: 22 });
  });

  it("(f) Ryzen 5 never lands on the Ryzen 7 variant", async () => {
    await expect(matchProduct("HP", "EliteBook 845", undefined, "Ryzen 5")).resolves.toMatchObject({ id: 24 });
  });
});

/* ---------- Round 15: v3 estimate inputs rebuild from the stored breakdown ---------- */
describe("Round 15 — v3InputsFromBreakdown rebuilds the estimate inputs (re-match reprice)", () => {
  const pics = JSON.stringify([1, 2, 3, 4].map(() => `/media/${"a".repeat(24)}.jpg`));
  it("rebuilds every input from a stored breakdown, and the reprice is lossless at the same resale price", () => {
    const first = valueTradeIn({
      resalePrice: 54999, category: "business", generation: 8, condition: "good",
      batteryPercent: 85, stockCount: 2, daysToSell: 30, accessories: ["charger"],
      issues: ["speaker_mic"], isTradeIn: true, photosComplete: true,
    }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
    expect(first.point).toBe(44000); // 54,999 × .82 × .95 × .98 × .98 (30d demand) = 41,147 + charger 1,000 + bonus 2,000 = 44,147 → 44,000
    const inputs = v3InputsFromBreakdown(first.breakdown, { generation: 8, pictures: pics });
    expect(inputs).toMatchObject({
      category: "business", generation: 8, condition: "good", batteryPercent: 85,
      stockCount: 2, daysToSell: 30, accessories: ["charger"], issues: ["speaker_mic"],
      isTradeIn: true, photosComplete: true,
    });
    const again = valueTradeIn({ resalePrice: 54999, ...inputs! }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
    expect(again.point).toBe(first.point);
    expect(again.low).toBe(first.low);
    expect(again.high).toBe(first.high);
  });

  it("re-pricing the same inputs at the i5 sale price (Rs 47,999) moves the range", () => {
    const first = valueTradeIn({
      resalePrice: 54999, category: "business", generation: 8, condition: "good",
      batteryPercent: 85, stockCount: 2, daysToSell: 30, accessories: ["charger"],
      issues: ["speaker_mic"], isTradeIn: true, photosComplete: true,
    }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
    const inputs = v3InputsFromBreakdown(first.breakdown, { generation: 8, pictures: pics });
    const repriced = valueTradeIn({ resalePrice: 47999, ...inputs! }, DEFAULT_VALUATION_RULES, new Date("2026-11-15T03:00:00.000Z"));
    expect(repriced.point).toBeLessThan(first.point);
    expect(repriced.low).not.toBe(first.low);
  });

  it("margin 14 → macbook, 22 → gaming; unknown margin / missing grade / null breakdown → null (never guess)", () => {
    const row = { generation: 8, pictures: pics };
    expect(v3InputsFromBreakdown({ ...valueTradeIn({ resalePrice: 100000, category: "macbook", condition: "mint" }, DEFAULT_VALUATION_RULES).breakdown }, row)?.category).toBe("macbook");
    expect(v3InputsFromBreakdown({ ...valueTradeIn({ resalePrice: 100000, category: "gaming", condition: "mint" }, DEFAULT_VALUATION_RULES).breakdown }, row)?.category).toBe("gaming");
    expect(v3InputsFromBreakdown(null, row)).toBeNull();
    expect(v3InputsFromBreakdown({}, row)).toBeNull();
    expect(v3InputsFromBreakdown({ conditionGrade: "good", marginPercent: 99 }, row)).toBeNull();
    expect(v3InputsFromBreakdown({ conditionGrade: "lush", marginPercent: 18 }, row)).toBeNull();
  });
});

/* ---------- P2-A11 + P2-A12: normalisation ---------- */
describe("P2-A11/A12 — case-insensitive invoice match, last-10 phone key", () => {
  it("a lowercase invoice reference is upper-cased before the lookup", async () => {
    await validateInvoiceReference("so-2026-0009");
    expect(lastParams).toContain("SO-2026-0009");
  });

  it("an unknown reference still 400s with invoice_not_found", async () => {
    invoiceFound = false;
    await expect(validateInvoiceReference("SO-2026-9999")).rejects.toMatchObject({ code: "invoice_not_found" });
  });

  it("phoneKey unifies +92 / 03 / dashed spellings of one number", () => {
    expect(phoneKey("+92 300 1234567")).toBe("3001234567");
    expect(phoneKey("0300-1234567")).toBe("3001234567");
    expect(phoneKey("03001234567")).toBe("3001234567");
    expect(phoneKey(null)).toBe("");
  });
});

/* ---------- P2-A14: handoff guard keyed to kind, not wording ---------- */
describe("P2-A14 — handoff guard reads the kind column", () => {
  it("getLastTakebackAt queries kind='takeback'", async () => {
    takebackRows = [{ created_at: new Date("2026-11-13T00:00:00Z") }];
    const at = await getLastTakebackAt(42);
    expect(at?.toISOString()).toBe("2026-11-13T00:00:00.000Z");
    expect(lastSql).toContain("kind = 'takeback'");
  });

  it("countConsecutiveUnclearHandoffs counts kind, not the body text", async () => {
    unclearRows = [
      { sender: "system", body: "Passed to staff: AI was not sure", kind: "handoff:unclear" },
      { sender: "system", body: "Passed to staff: AI was not sure", kind: "handoff:human" },
      { sender: "system", body: "Passed to staff: AI was not sure", kind: "handoff:unclear" },
    ];
    await expect(countConsecutiveUnclearHandoffs(42)).resolves.toBe(2);
  });

  it("a staff message still stops the count", async () => {
    unclearRows = [
      { sender: "system", body: "Passed to staff: AI was not sure", kind: "handoff:unclear" },
      { sender: "staff", body: "Ji?", kind: null },
      { sender: "system", body: "Passed to staff: AI was not sure", kind: "handoff:unclear" },
    ];
    await expect(countConsecutiveUnclearHandoffs(42)).resolves.toBe(1);
  });

  it("pre-migration rows (kind NULL + old wording) still count via the fallback", async () => {
    unclearRows = [{ sender: "system", body: "Passed to staff: AI was not sure", kind: null }];
    await expect(countConsecutiveUnclearHandoffs(42)).resolves.toBe(1);
  });

  it("getHandoffAt queries kind LIKE 'handoff:%'", async () => {
    handoffRows = [{ created_at: new Date("2026-11-13T01:00:00Z") }];
    await expect(getHandoffAt(42)).resolves.toEqual(new Date("2026-11-13T01:00:00Z"));
    expect(lastSql).toContain("kind LIKE 'handoff:%'");
  });
});

/* ---------- server-level: P2-A13 webhook errors, P2-A8 photo upload ---------- */
const PNG_70 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

function multipartTradeinPhoto(phone: string | null, withFile = true) {
  const boundary = "----qa3-test-boundary";
  const chunks: Buffer[] = [];
  if (phone !== null) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="phone"\r\n\r\n${phone}\r\n`, "utf8"));
  }
  if (withFile) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`, "utf8"));
    chunks.push(PNG_70);
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  } else {
    chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  }
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("server — P2-A13 webhook errors + P2-A8 trade-in photos", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let tradeinRow: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    rateLimits = new Map(); lastRateLimitKey = null; lastInsertId = 0; rateLimitDbDown = false;
    for (const f of fs.readdirSync(process.env.UPLOAD_DIR!)) fs.unlinkSync(path.join(process.env.UPLOAD_DIR!, f));
    tradeinRow = {
      id: 7, company_id: 1, account_id: null, name: "Ali", phone: "03001234567", company: "Dell", model: "Latitude 7300",
      processor: null, generation: 8, ram: "8GB", ssd: null, gpu: null, condition_score: 9, battery_percent: 85,
      is_repaired: 0, is_damaged: 0, is_faulty: 0, pictures: "[]", matched_product_id: null, purchase_price: null,
      eligible: 1, eligibility_notes: null, estimate_percent: null, estimate_amount: null, status: "needs_review",
      final_price: null, final_condition: null, final_battery_percent: null, final_battery_report: null,
      final_testing_report: null, final_percent: null, final_at: null, created_at: new Date(),
    };
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      lastSql = sql; lastParams = params;
      if (sql.startsWith("INSERT INTO tx_rate_limits")) {
        const [k, now, timeWindow] = params as [string, number, number];
        lastRateLimitKey = k;
        const row = rateLimits.get(k);
        if (!row || row.window_start_ms + timeWindow <= now) { rateLimits.set(k, { current: 1, window_start_ms: now }); lastInsertId = 1; }
        else { row.current += 1; lastInsertId = row.current; }
        return [] as never;
      }
      if (sql.startsWith("SELECT LAST_INSERT_ID()")) return [{ n: lastInsertId }] as never;
      if (sql.startsWith("SELECT current, window_start_ms FROM tx_rate_limits")) {
        const row = rateLimits.get(params[0] as string);
        return (row ? [{ current: row.current, window_start_ms: row.window_start_ms }] : []) as never;
      }
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRow] as never;
      if (sql.startsWith("INSERT INTO tx_media")) return [] as never;
      if (sql.startsWith("UPDATE tx_tradeins SET pictures")) {
        tradeinRow = { ...tradeinRow, pictures: params[0] as string };
        return [] as never;
      }
      return [] as never;
    });
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  it("GET /webhooks/meta with a wrong token is 403 JSON with a code", async () => {
    const res = await app.inject({ method: "GET", url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "forbidden", code: "forbidden" });
  });

  it("POST /webhooks/meta with a bad signature is 401 JSON with a code", async () => {
    const res = await app.inject({ method: "POST", url: "/webhooks/meta", payload: { object: "whatsapp_business_account", entry: [] } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "bad signature", code: "bad_signature" });
  });

  it("trade-in photo with the right phone uploads and lands in /media", async () => {
    const { payload, contentType } = multipartTradeinPhoto("03001234567");
    const res = await app.inject({ method: "POST", url: "/trade-ins/7/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.pictures).toHaveLength(1);
    expect(body.pictures[0]).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
    const files = fs.readdirSync(process.env.UPLOAD_DIR!);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{24}\.png$/);
  });

  it("trade-in photo with a wrong phone is 404 and stores no file", async () => {
    const { payload, contentType } = multipartTradeinPhoto("03009999999");
    const res = await app.inject({ method: "POST", url: "/trade-ins/7/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(404);
    expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
  });

  it("trade-in photo with no phone at all is 404 and stores no file", async () => {
    const { payload, contentType } = multipartTradeinPhoto(null);
    const res = await app.inject({ method: "POST", url: "/trade-ins/7/photos", headers: { "content-type": contentType }, payload });
    expect(res.statusCode).toBe(404);
    expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
  });
});
