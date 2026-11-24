/* P0-2 (QA 14 Nov 2026): CORS_EXTRA_ORIGINS is env-gated.
   Default (no extra var) = exactly CORS_ORIGINS, so live behaviour
   is unchanged; with the var set, the listed localhost origins are
   allowed too — and nothing else is. Each case re-imports the
   server with a fresh module registry so config re-reads env.
Run: JWT_SECRET=<redacted>
*/
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET="qa-fixes-secret-2026";
process.env.DB_PASSWORD="x";
process.env.APP_ENV = "test";

async function buildWithEnv(origins: string, extra: string | undefined) {
  vi.resetModules();
  process.env.CORS_ORIGINS = origins;
  if (extra === undefined) delete process.env.CORS_EXTRA_ORIGINS;
  else process.env.CORS_EXTRA_ORIGINS = extra;
  const { q } = await import("../src/db.js");
  vi.mocked(q).mockImplementation(async () => [] as never);
  const { buildServer } = await import("../src/server.js");
  return buildServer();
}

async function preflight(app: any, origin: string) {
  return app.inject({ method: "OPTIONS", url: "/health", headers: { origin, "access-control-request-method": "POST" } });
}

describe("CORS_EXTRA_ORIGINS — P0-2", () => {
  let app: any;
  afterEach(async () => { if (app) { await app.close(); app = null; } });

  it("no extra var: live origin allowed, localhost NOT allowed", async () => {
    app = await buildWithEnv("https://technox.atechsole.com", undefined);
    const live = await preflight(app, "https://technox.atechsole.com");
    expect(live.headers["access-control-allow-origin"]).toBe("https://technox.atechsole.com");
    const local = await preflight(app, "http://localhost:3001");
    expect(local.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("extra var set: localhost:3000/3001/3003 + 127.0.0.1 allowed, other origins still blocked", async () => {
    app = await buildWithEnv(
      "https://technox.atechsole.com",
      "http://localhost:3000,http://localhost:3001,http://localhost:3003,http://127.0.0.1:3001");
    for (const o of ["http://localhost:3000", "http://localhost:3001", "http://localhost:3003", "http://127.0.0.1:3001"]) {
      const r = await preflight(app, o);
      expect(r.headers["access-control-allow-origin"]).toBe(o);
    }
    const evil = await preflight(app, "https://evil.example.com");
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
    const live = await preflight(app, "https://technox.atechsole.com");
    expect(live.headers["access-control-allow-origin"]).toBe("https://technox.atechsole.com");
  });
});
