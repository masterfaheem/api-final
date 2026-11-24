/* 20e (live test 15 Nov 2026): /shop showed "Core i5 (3)" while 4 i5
   laptops were listed. There was NO facet-count query in the API —
   the website panel counted from its own second fetch (a different
   15s cache entry), so a stock change left count and list disagreeing.
   GET /catalog/products now returns `facets` computed over the SAME
   filtered row set as the list, in the SAME response. These tests are
   the regression test: the facet count for a value must equal the
   number of listed items in that bucket, and out-of-stock rows must
   count in neither.
Run: JWT_SECRET=<16+ chars> DB_PASSWORD=<any> npx vitest run test/catalog-facets.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

const { q } = await import("../src/db.js");
const { catalogRoutes } = await import("../src/routes/catalog.js");
const { facetCounts, cpuFamily } = await import("../src/lib/shopFacets.js");
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

async function buildApp() {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: "Please check the details", code: "invalid" });
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    return reply.status(500).send({ error: "Something went wrong", code: "server_error" });
  });
  await app.register(catalogRoutes);
  return app;
}

const ROW = (over: Record<string, unknown> = {}) => ({
  id: 11, slug: "dell-latitude-7300", name: "Dell Latitude 7300", brand: "Dell",
  sale_price: 47999, cpu: "Intel Core i5-8350U (8th Gen)", ram: "8GB DDR4", storage: "256GB SSD",
  screen: "14-inch Full HD", grade: null, battery_health: null, warranty_days: 100,
  images: "[]", featured: 0, badge: null, compare_price: null,
  inspection_date: null, inspection_checks: null, category_name: "Dell Laptops", available: 1,
  ...over,
});

/* 4 in stock (2× i5, 1× i7, 1× Ryzen). The live 3-vs-4 shape was a 5th
   i5 row that was out of stock (available 0): the DB filters it out of
   BOTH the list and the facet set, so it counts in neither. */
const IN_STOCK = [
  ROW({ id: 11, slug: "dell-latitude-7300", name: "Dell Latitude 7300" }),
  ROW({ id: 12, slug: "dell-latitude-7400", name: "Dell Latitude 7400", cpu: "Intel Core i5-8365U (8th Gen)" }),
  ROW({ id: 13, slug: "dell-latitude-7300-i7", name: "Dell Latitude 7300", cpu: "Intel Core i7-8665U (8th Gen)", ram: "16GB DDR4", screen: "13.3-inch Full HD" }),
  ROW({ id: 14, slug: "hp-elitebook-840-g8", name: "HP EliteBook 840 G8", brand: "HP", cpu: "AMD Ryzen 5 PRO 5650U", ram: "16GB DDR4", storage: "512GB NVMe SSD" }),
];

describe("catalog — facets (20e)", () => {
  beforeEach(() => vi.mocked(q).mockReset());

  function mockCatalog() {
    vi.mocked(q).mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.trimStart().startsWith("SELECT COUNT(*)")) return [{ n: IN_STOCK.length }];
      /* The facet query runs the same filtered subquery (same WHERE +
         available > 0): the DB returns the in-stock rows only. */
      if (s.includes("catalog-facets")) return IN_STOCK;
      return IN_STOCK;
    });
  }

  it("facets.cpu counts equal the listed items per bucket (the 3-vs-4 regression)", async () => {
    const app = await buildApp();
    mockCatalog();
    const res = await app.inject({ method: "GET", url: "/catalog/products" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(4);
    expect(body.items).toHaveLength(4);
    const listedI5 = body.items.filter((x: any) => cpuFamily(x.specs.cpu) === "Core i5").length;
    expect(listedI5).toBe(2);
    expect(body.facets.cpu["Core i5"]).toBe(listedI5);
    expect(body.facets.cpu).toEqual({ "Core i5": 2, "Core i7": 1, "AMD Ryzen": 1 });
    /* The out-of-stock i5 is in neither the list nor the facets. */
    expect(body.facets.cpu["Core i5"]).not.toBe(3);
    expect(body.facets.gen).toEqual({ "8": 3 });
    expect(body.facets.brand).toEqual({ Dell: 3, HP: 1 });
    expect(body.facets.ram).toEqual({ "8": 2, "16": 2 });
    expect(body.facets.storage).toEqual({ "256GB": 3, "512GB": 1 });
    expect(body.facets.storageType).toEqual({ ssd: 3, nvme: 1 });
    expect(body.facets.screen).toEqual({ "14": 3, "13.3": 1 });
  });

  it("facets are computed over the same filtered set as the list (?brand=)", async () => {
    const app = await buildApp();
    mockCatalog();
    const res = await app.inject({ method: "GET", url: "/catalog/products?brand=Dell" });
    expect(res.statusCode).toBe(200);
    const facetSql = vi.mocked(q).mock.calls.map(([sql]) => String(sql)).find((s) => s.includes("catalog-facets"));
    expect(facetSql).toBeDefined();
    /* Same WHERE as the list query: the brand filter applies to the
       facet set too, so the counts can never drift from the list. */
    expect(facetSql).toContain("w.brand = ?");
    expect(facetSql).toContain("x.available > 0");
  });

  it("facetCounts buckets match the website parsers; unparsable specs count nowhere", () => {
    expect(facetCounts([
      { brand: "Dell", cpu: "Intel Core i5-8350U (8th Gen)", ram: "8GB DDR4", storage: "256GB SSD", screen: "14-inch Full HD" },
      { brand: "HP", cpu: "Intel Celeron N4020", ram: "4GB", storage: "128GB eMMC", screen: null },
      { brand: null, cpu: null, ram: null, storage: null, screen: null },
    ])).toEqual({
      brand: { Dell: 1, HP: 1 },
      cpu: { "Core i5": 1 },
      gen: { "8": 1 },
      ram: { "8": 1, "4": 1 },
      storage: { "256GB": 1, "128GB": 1 },
      storageType: { ssd: 1 },
      screen: { "14": 1 },
    });
  });
});
