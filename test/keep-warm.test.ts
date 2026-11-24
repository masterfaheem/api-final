import { describe, it, expect } from "vitest";
process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";
const { keepWarmUrls } = await import("../src/server.js");

describe("keepWarmUrls (24 Nov 2026)", () => {
  it("derives the CRM and website pings from the live API address", () => {
    expect(keepWarmUrls({}, "https://api-technox.atechsole.com")).toEqual([
      "https://crm-technox.atechsole.com/api/ping", "https://technox.atechsole.com/api/ping"]);
  });
  it("does nothing locally", () => {
    expect(keepWarmUrls({}, "http://localhost:4000")).toEqual([]);
  });
  it("KEEP_WARM_URLS overrides, and empty turns it off", () => {
    expect(keepWarmUrls({ KEEP_WARM_URLS: "https://a.test/ping, nope" }, "https://api-x.com")).toEqual(["https://a.test/ping"]);
    expect(keepWarmUrls({ KEEP_WARM_URLS: "" }, "https://api-x.com")).toEqual([]);
  });
});
