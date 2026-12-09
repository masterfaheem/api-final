import { describe, expect, it } from "vitest";
import { productWarrantyPrice } from "../src/lib/settings.js";

/* 25 Nov 2026: a laptop's own extended-warranty price (CRM Laptop setup) */
const shop = { ram: [], ssd: [], warranty6m: 2999, warranty12m: 5999 } as never;

describe("productWarrantyPrice", () => {
  it("uses the shop's flat price when the laptop has no own price", () => {
    expect(productWarrantyPrice(6, shop, null)).toBe(2999);
    expect(productWarrantyPrice(12, shop, { warranty_custom: 0, warranty_12m_price: 100 })).toBe(5999);
    expect(productWarrantyPrice(12, shop, { warranty_12m_price: 100 })).toBe(5999); // older row, no column
  });
  it("uses the laptop's own price when set", () => {
    expect(productWarrantyPrice(6, shop, { warranty_custom: 1, warranty_6m_price: "4500.00" })).toBe(4500);
    expect(productWarrantyPrice(12, shop, { warranty_custom: 1, warranty_12m_price: 8000 })).toBe(8000);
  });
  it("falls back to the shop price for a blank own price", () => {
    expect(productWarrantyPrice(12, shop, { warranty_custom: 1, warranty_6m_price: 4500, warranty_12m_price: null })).toBe(5999);
  });
});

/* 9 Dec 2026: percent of the laptop's sale price (default 5% / 10%) */
describe("warranty as a percent of the laptop price", () => {
  const pct = { ram: [], ssd: [], warranty6m: 2999, warranty12m: 5999, warrantyMode: "percent", warranty6mPct: 5, warranty12mPct: 10 } as never;
  it("5% / 10% of the sale price, to the nearest Rs 10", () => {
    expect(productWarrantyPrice(6, pct, null, 75000)).toBe(3750);
    expect(productWarrantyPrice(12, pct, null, 75000)).toBe(7500);
    expect(productWarrantyPrice(6, pct, null, 63499)).toBe(3170);
  });
  it("the laptop's own price still wins", () => {
    expect(productWarrantyPrice(6, pct, { warranty_custom: 1, warranty_6m_price: 4500 }, 75000)).toBe(4500);
  });
  it("flat mode and a missing price use the flat amounts", () => {
    expect(productWarrantyPrice(6, { ...(pct as object), warrantyMode: "flat" } as never, null, 75000)).toBe(2999);
    expect(productWarrantyPrice(12, pct, null, null)).toBe(5999);
  });
});
