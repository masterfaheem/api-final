/* Product-cards sheet round (15 Nov 2026): staff-set badge (Best Seller /
   Value Pick) + strikethrough old price (comparePrice) on tx_product_web.
   Route tests with a mocked db (same pattern as pdf-finish.test.ts);
   staff auth is mocked at the requirePerm boundary.
Run: JWT_SECRET=<16+ chars> DB_PASSWORD=<any> npx vitest run test/product-badge.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));
vi.mock("../src/lib/auth.js", () => ({ requirePerm: vi.fn(async () => ({ userId: 1, name: "Faheem" })) }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

/* Dynamic imports AFTER the env above: config.ts parses process.env
   at import time, and static imports are hoisted above the assignments. */
const { q } = await import("../src/db.js");
const { catalogRoutes } = await import("../src/routes/catalog.js");
import Fastify from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../src/lib/errors.js";

async function buildApp() {
  const app = Fastify();
  /* Same error mapping as src/server.ts (bare Fastify would 500 an HttpError). */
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
  sale_price: 47999, cpu: "Intel Core i5 (8th Gen)", ram: "8GB DDR4", storage: "256GB SSD",
  screen: "14-inch Full HD", grade: null, battery_health: null, warranty_days: 100,
  images: "[]", featured: 0, badge: null, compare_price: null,
  inspection_date: null, inspection_checks: null, category_name: "Dell Laptops", available: 1,
  ...over,
});

describe("catalog — badge + comparePrice (product-cards sheet)", () => {
  beforeEach(() => vi.mocked(q).mockReset());

  it("GET /catalog/products maps badge + comparePrice, null when unset", async () => {
    const app = await buildApp();
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (String(sql).trimStart().startsWith("SELECT COUNT(*)")) return [{ n: 2 }];
      return [ROW({ badge: "best_seller", compare_price: "89999" }), ROW({ id: 12 })];
    });
    const res = await app.inject({ method: "GET", url: "/catalog/products" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items[0].badge).toBe("best_seller");
    expect(body.items[0].comparePrice).toBe(89999);
    expect(body.items[1].badge).toBeNull();
    expect(body.items[1].comparePrice).toBeNull();
  });

  it("GET maps an unknown badge value to null (never invents a badge)", async () => {
    const app = await buildApp();
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (String(sql).trimStart().startsWith("SELECT COUNT(*)")) return [{ n: 1 }];
      return [ROW({ badge: "hot_deal" })];
    });
    const res = await app.inject({ method: "GET", url: "/catalog/products" });
    expect(res.json().items[0].badge).toBeNull();
  });

  it("PUT /admin/products/:id/web stores badge + comparePrice via the upsert", async () => {
    const app = await buildApp();
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM products WHERE id")) return [{ id: 11, name: "Dell Latitude 7300" }];
      if (String(sql).includes("SELECT product_id FROM tx_product_web")) return [];
      return {};
    });
    const res = await app.inject({
      method: "PUT", url: "/admin/products/11/web",
      payload: { published: true, badge: "value_pick", comparePrice: 89999 },
    });
    expect(res.statusCode).toBe(200);
    const upsert = vi.mocked(q).mock.calls.find(([sql]) => String(sql).includes("INSERT INTO tx_product_web"));
    expect(upsert).toBeDefined();
    const args = upsert![1] as unknown[];
    expect(args).toContain("value_pick");
    expect(args).toContain(89999);
  });

  it("PUT rejects an unknown badge and a non-positive comparePrice with 400", async () => {
    const app = await buildApp();
    vi.mocked(q).mockImplementation(async () => [{ id: 11, name: "Dell Latitude 7300" }]);
    for (const payload of [
      { published: true, badge: "hot" },
      { published: true, comparePrice: 0 },
      { published: true, comparePrice: -100 },
    ]) {
      const res = await app.inject({ method: "PUT", url: "/admin/products/11/web", payload });
      expect(res.statusCode).toBe(400);
    }
  });
});
