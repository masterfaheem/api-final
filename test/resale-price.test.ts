import { describe, it, expect } from "vitest";
import { resaleInput, scoreResaleCandidate } from "../src/routes/phase2.js";

describe("resale price matcher (tester #7/#10)", () => {
  it("matches Dell Latitude 7400 to a sold-out Latitude 7400 product", () => {
    const inp = resaleInput("Dell", "Latitude 7400", "Core i5");
    expect(scoreResaleCandidate(inp, "Dell Latitude 7400 Core i5 8th Gen 16GB 256GB")).toBeGreaterThan(0);
  });
  it("skips a conflicting processor tier", () => {
    const inp = resaleInput("Dell", "Latitude 7400", "Core i5");
    expect(scoreResaleCandidate(inp, "Dell Latitude 7400 Core i7 8th Gen")).toBe(-1);
  });
  it("never matches on a single token", () => {
    const inp = resaleInput("Dell", "Latitude 7400");
    expect(scoreResaleCandidate(inp, "HP EliteBook 7400")).toBe(-1);
  });
  it("skips a conflicting G-series", () => {
    const inp = resaleInput("HP", "EliteBook 840 G5");
    expect(scoreResaleCandidate(inp, "HP EliteBook 840 G9 i5")).toBe(-1);
    expect(scoreResaleCandidate(inp, "HP EliteBook 840 G5 i5")).toBeGreaterThan(0);
  });
});

describe("trade-in basis never takes a rejected model (1 Dec 2026)", () => {
  it("840 G5 does not match an 840 G8 row", () => {
    const i = resaleInput("HP", "EliteBook 840 G5", "Core i5");
    expect(scoreResaleCandidate(i, "HP EliteBook 840 G8 Core i7-1185G7 · 16GB · 512GB SSD")).toBeLessThan(0);
  });
});
