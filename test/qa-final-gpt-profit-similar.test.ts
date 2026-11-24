/* QA final fix round (13 Nov 2026) — API items 3+4.
   Item 3 (P1, QA-4 F-P1-1): GPT "Yesterday" profit ignored order-level
   discounts — profit was SUM(line_total − unit_cost*qty) over invoice
   items (pre-discount) while sales is SUM(grand_total) (post-discount),
   so profit exceeded sales by the discount (live: Rs 6.2L > Rs 6.1L).
   The fix subtracts only the ORDER-level part of discount_total
   (discount_total − SUM(line_discount), since line_total is already net
   of line discounts) once per invoice, then sums. The DB is faked
   (sql-sniffing mock of q) and the mock evaluates the same per-invoice
   formula in JS over in-memory invoices/items; the SQL text itself is
   also asserted so the real query carries the subtraction.
   Item 4 (P2, QA-1 F3): Precision 5570 PDP showed no "Similar laptops"
   — the strict ±25% price band is empty for a price outlier (Rs 248,999;
   nothing else in stock sits within 25%). The fix fills the remaining
   slots with the nearest in-stock laptops (same category, then same
   brand, then nearest price) so the section is never empty, while
   products that already get 4 strict matches are untouched.
   Run: JWT_SECRET=test-secret-16-chars-long DB_PASSWORD=x npx vitest run test/qa-final-gpt-profit-similar.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { q } from "../src/db.js";
import { askGpt } from "../src/lib/gpt.js";
import { catalogRoutes } from "../src/routes/catalog.js";
import type { Access } from "../src/lib/auth.js";

const ACCESS: Access = {
  userId: 1, companyId: 1, branchId: null, name: "Faheem",
  isSuperAdmin: true, roleId: null, roleName: null, perms: new Set(["gpt.financials"]),
};

/* ================= item 3: GPT profit vs discounts ================= */

interface Inv { id: number; status: string; grand_total: number; discount_total: number; shipping_total: number }
interface Item { invoice_id: number; line_total: number; line_discount: number; unit_cost: number | null; quantity: number }

let invoices: Inv[];
let items: Item[];
let capturedSql: string[];

/* Same per-invoice formula as the fixed SQL, evaluated in the mock:
   profit per invoice = SUM(line_total − unit_cost*qty) − (discount_total
   − SUM(line_discount)); live invoices only, then summed. */
function fakeProfit(): number {
  return invoices.filter((i) => !["cancelled", "draft", "void"].includes(i.status)).reduce((sum, inv) => {
    const its = items.filter((it) => it.invoice_id === inv.id);
    const lines = its.reduce((s, it) => s + (it.line_total - (it.unit_cost ?? 0) * it.quantity), 0);
    const lineDisc = its.reduce((s, it) => s + (it.line_discount ?? 0), 0);
    return sum + lines - ((inv.discount_total ?? 0) - lineDisc);
  }, 0);
}

function installGptFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, _params: unknown[] = []) => {
    capturedSql.push(sql);
    if (sql.startsWith("SELECT COUNT(*) AS n, COALESCE(SUM(i.grand_total)")) {
      const live = invoices.filter((i) => !["cancelled", "draft", "void"].includes(i.status));
      return [{ n: live.length, total: live.reduce((s, i) => s + i.grand_total, 0), profit: fakeProfit() }] as never;
    }
    if (sql.startsWith("SELECT COUNT(*) AS n, COALESCE(SUM(total - discount)")) return [{ n: 0, t: 0 }] as never;
    if (sql.startsWith("SELECT channel, COUNT(*)")) return [] as never;
    return [] as never;
  });
}

describe("GPT sales profit subtracts order-level discounts (QA-4 F-P1-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedSql = [];
    invoices = [];
    items = [];
    installGptFakeDb();
  });

  it("SO-2026-0009 shape: line 38,999, discount 2,000, grand 36,999 → profit 36,999 = sales (not 38,999)", async () => {
    invoices = [{ id: 9, status: "unpaid", grand_total: 36999, discount_total: 2000, shipping_total: 0 }];
    items = [{ invoice_id: 9, line_total: 38999, line_discount: 0, unit_cost: 0, quantity: 1 }];
    const a = await askGpt("kal ki sale", ACCESS);
    expect(a.intent).toBe("sales");
    expect(a.answer).toContain("Sale yesterday: Rs 36,999 from 1 invoices, estimated profit Rs 36,999");
  });

  it("line discount is NOT subtracted twice: line_total already net of it", async () => {
    /* line 10,000 − 1,000 line discount = 9,000; discount_total 1,000 is
       entirely the line discount, so the order-level part is 0. */
    invoices = [{ id: 10, status: "unpaid", grand_total: 9000, discount_total: 1000, shipping_total: 0 }];
    items = [{ invoice_id: 10, line_total: 9000, line_discount: 1000, unit_cost: 0, quantity: 1 }];
    const a = await askGpt("kal ki sale", ACCESS);
    expect(a.answer).toContain("estimated profit Rs 9,000");
    expect(a.answer).not.toContain("estimated profit Rs 8,000");
  });

  it("unit cost is honoured: line 38,999, cost 30,000, discount 2,000 → profit 6,999", async () => {
    invoices = [{ id: 11, status: "unpaid", grand_total: 36999, discount_total: 2000, shipping_total: 0 }];
    items = [{ invoice_id: 11, line_total: 38999, line_discount: 0, unit_cost: 30000, quantity: 1 }];
    const a = await askGpt("kal ki sale", ACCESS);
    expect(a.answer).toContain("Sale yesterday: Rs 36,999 from 1 invoices, estimated profit Rs 6,999");
  });

  it("join trap: a 2-item invoice's discount is subtracted ONCE, not per item", async () => {
    /* lines 38,999 + 39,999 = 78,998, order discount 2,000 → profit
       76,998. The old formula gave 78,998; a naive per-row subtraction
       would give 78,998 − 2×2,000 = 74,998. */
    invoices = [{ id: 12, status: "unpaid", grand_total: 76998, discount_total: 2000, shipping_total: 0 }];
    items = [
      { invoice_id: 12, line_total: 38999, line_discount: 0, unit_cost: 0, quantity: 1 },
      { invoice_id: 12, line_total: 39999, line_discount: 0, unit_cost: 0, quantity: 1 },
    ];
    const a = await askGpt("kal ki sale", ACCESS);
    expect(a.answer).toContain("estimated profit Rs 76,998");
    expect(a.answer).not.toContain("estimated profit Rs 78,998");
    expect(a.answer).not.toContain("estimated profit Rs 74,998");
  });

  it("cancelled invoices are excluded from both sales and profit", async () => {
    invoices = [
      { id: 9, status: "unpaid", grand_total: 36999, discount_total: 2000, shipping_total: 0 },
      { id: 13, status: "cancelled", grand_total: 50000, discount_total: 0, shipping_total: 0 },
    ];
    items = [
      { invoice_id: 9, line_total: 38999, line_discount: 0, unit_cost: 0, quantity: 1 },
      { invoice_id: 13, line_total: 50000, line_discount: 0, unit_cost: 0, quantity: 1 },
    ];
    const a = await askGpt("kal ki sale", ACCESS);
    expect(a.answer).toContain("Sale yesterday: Rs 36,999 from 1 invoices, estimated profit Rs 36,999");
  });

  it("the real SQL subtracts the order-level discount per invoice (GROUP BY i2.id)", async () => {
    invoices = [{ id: 9, status: "unpaid", grand_total: 36999, discount_total: 2000, shipping_total: 0 }];
    items = [{ invoice_id: 9, line_total: 38999, line_discount: 0, unit_cost: 0, quantity: 1 }];
    await askGpt("kal ki sale", ACCESS);
    const salesSql = capturedSql.find((s) => s.includes("SUM(i.grand_total)"));
    expect(salesSql).toBeTruthy();
    expect(salesSql).toContain("- (COALESCE(i2.discount_total, 0) - COALESCE(SUM(ii.line_discount), 0))");
    expect(salesSql).toContain("GROUP BY i2.id, i2.discount_total");
    expect(salesSql).not.toContain("SELECT SUM(ii.line_total - COALESCE(ii.unit_cost, 0) * ii.quantity) FROM invoice_items ii JOIN invoices i2");
  });
});

/* ================= item 4: similar laptops fallback ================= */

interface Prod {
  id: number; slug: string; name: string; brand: string; sale_price: number;
  category_id: number; category_name: string; available: number;
}

function prodRow(p: Prod) {
  return {
    id: p.id, slug: p.slug, name: p.name, brand: p.brand, sale_price: p.sale_price,
    cpu: "Intel Core i7", ram: "16 GB", storage: "512 GB SSD", screen: '15.6"',
    grade: null, battery_health: null, warranty_days: 100,
    images: JSON.stringify(["https://example.com/1.jpg"]), featured: 0,
    description: p.name, video_url: null, seo_title: null, seo_description: null,
    category_id: p.category_id, category_name: p.category_name, available: p.available,
  };
}

let products: Prod[];
let fallbackCalls: number;

function installCatalogFakeDb() {
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("w.slug = ?")) {
      const row = products.find((p) => p.slug === params[1]);
      return (row ? [prodRow(row)] : []) as never;
    }
    if (sql.includes("tx_product_addons")) return [] as never;
    if (sql.includes("similar-fallback")) {
      /* params: [company, selfId, ...seenIds, categoryId, brand, price, limit] */
      fallbackCalls++;
      const selfId = Number(params[1]);
      const limit = Number(params[params.length - 1]);
      const price = Number(params[params.length - 2]);
      const brand = params[params.length - 3] as string | null;
      const categoryId = params[params.length - 4] as number | null;
      const seen = new Set((params.slice(2, params.length - 4) as unknown[]).map(Number));
      const rows = products
        .filter((p) => p.id !== selfId && !seen.has(p.id) && p.available > 0)
        .sort((a, b) =>
          (Number(b.category_id === categoryId) - Number(a.category_id === categoryId)) ||
          (Number(b.brand === brand) - Number(a.brand === brand)) ||
          (Math.abs(a.sale_price - price) - Math.abs(b.sale_price - price)));
      return rows.slice(0, limit).map(prodRow) as never;
    }
    if (sql.includes("BETWEEN")) {
      /* strict ±25% band: params [company, selfId, lo, hi, price] */
      const selfId = Number(params[1]);
      const lo = Number(params[2]);
      const hi = Number(params[3]);
      const price = Number(params[4]);
      const rows = products
        .filter((p) => p.id !== selfId && p.available > 0 && p.sale_price >= lo && p.sale_price <= hi)
        .sort((a, b) => Math.abs(a.sale_price - price) - Math.abs(b.sale_price - price));
      return rows.slice(0, 4).map(prodRow) as never;
    }
    return [] as never;
  });
}

async function makeCatalogApp() {
  const app = Fastify();
  app.setErrorHandler((err: any, _req: any, reply: any) => reply.status(err.status ?? 500).send({ error: err.message, code: err.code ?? "server_error" }));
  await app.register(catalogRoutes);
  return app;
}

describe("similar laptops: 5570 fallback (QA-1 F3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fallbackCalls = 0;
    /* The live shape: 5570 at 248,999 is a price outlier — the next
       in-stock laptop (165,000) sits below the ±25% band floor
       (186,749), so the strict rule returns nothing for it. */
    products = [
      { id: 1, slug: "dell-precision-5570", name: "Dell Precision 5570", brand: "Dell", sale_price: 248999, category_id: 3, category_name: "Workstation", available: 1 },
      { id: 2, slug: "dell-precision-7550", name: "Dell Precision 7550", brand: "Dell", sale_price: 165000, category_id: 3, category_name: "Workstation", available: 1 },
      { id: 3, slug: "dell-latitude-5420", name: "Dell Latitude 5420", brand: "Dell", sale_price: 129999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 4, slug: "hp-elitebook-840-g7", name: "HP EliteBook 840 G7", brand: "HP", sale_price: 74999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 5, slug: "dell-latitude-7300-i5", name: "Dell Latitude 7300 i5", brand: "Dell", sale_price: 47999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 6, slug: "hp-elitebook-840-g7-2", name: "HP EliteBook 840 G7 (2)", brand: "HP", sale_price: 76999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 7, slug: "dell-latitude-5430", name: "Dell Latitude 5430", brand: "Dell", sale_price: 78999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 8, slug: "hp-probook-440", name: "HP ProBook 440", brand: "HP", sale_price: 71999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 9, slug: "dell-latitude-7400", name: "Dell Latitude 7400", brand: "Dell", sale_price: 79999, category_id: 1, category_name: "Laptop", available: 1 },
      { id: 10, slug: "dell-latitude-5530", name: "Dell Latitude 5530", brand: "Dell", sale_price: 55999, category_id: 1, category_name: "Laptop", available: 1 },
    ];
    installCatalogFakeDb();
  });

  it("5570: strict band is empty, fallback fills 4 — same-brand workstation first", async () => {
    const app = await makeCatalogApp();
    const res = await app.inject({ method: "GET", url: "/catalog/products/dell-precision-5570" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.similar).toHaveLength(4);
    expect(fallbackCalls).toBe(1);
    /* Same-brand workstation (7550) first, then nearest same-brand. */
    expect(body.similar[0].id).toBe(2);
    expect(body.similar.map((s: any) => s.id)).toEqual([2, 3, 9, 7]);
    expect(body.similar.some((s: any) => s.id === 1)).toBe(false); // never itself
    expect(new Set(body.similar.map((s: any) => s.id)).size).toBe(4); // no dupes
    await app.close();
  });

  it("840 G7: already gets 4 strict matches — fallback never runs, behaviour unchanged", async () => {
    const app = await makeCatalogApp();
    const res = await app.inject({ method: "GET", url: "/catalog/products/hp-elitebook-840-g7" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.similar).toHaveLength(4);
    expect(fallbackCalls).toBe(0);
    expect(body.similar.map((s: any) => s.id)).toEqual([6, 8, 7, 9]); // nearest by price
    await app.close();
  });

  it("partial strict match: 7300 i5 gets 1 strict + 3 fallback, no dupes, no self", async () => {
    const app = await makeCatalogApp();
    const res = await app.inject({ method: "GET", url: "/catalog/products/dell-latitude-7300-i5" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.similar).toHaveLength(4);
    expect(fallbackCalls).toBe(1);
    expect(body.similar[0].id).toBe(10); // the one strict match, kept first
    /* fallback: same-brand nearest first (5430, 7400, 5420) — HP is
       further down the brand tier despite being nearer in price. */
    expect(body.similar.map((s: any) => s.id)).toEqual([10, 7, 9, 3]);
    expect(new Set(body.similar.map((s: any) => s.id)).size).toBe(4);
    await app.close();
  });
});
