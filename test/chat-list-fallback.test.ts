/* Route-level test for the GET /chat/conversations fallback (v5).
   Simulates the live bug: the primary query selects the 008 columns
   (staff_seen_id / customer_seen_id) and MySQL throws ER_BAD_FIELD_ERROR
   because the migration has not run. The list must still return 200.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-list-fallback.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { q } from "../src/db.js";
import { chatRoutes } from "../src/routes/chat.js";

const ROW = {
  id: 7, channel: "website", context_title: null, last_message: "Salam, price?",
  last_message_at: new Date("2026-11-12T10:00:00.000Z"), status: "open", handled_by: "ai",
  staff_seen_id: 4, unread: 2,
};

async function buildApp() {
  const app = Fastify();
  await app.register(chatRoutes);
  return app;
}

function badField(): Error & { code?: string } {
  const e = new Error("Unknown column 'c.staff_seen_id' in 'field list'") as Error & { code?: string };
  e.code = "ER_BAD_FIELD_ERROR";
  return e;
}

describe("GET /chat/conversations", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 from the primary query when the 008 columns exist", async () => {
    vi.mocked(q).mockResolvedValue([ROW]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversations).toHaveLength(1);
    expect(body.conversations[0].staffSeenId).toBe(4);
    expect(body.conversations[0].unread).toBe(2);
    expect(vi.mocked(q).mock.calls[0][0]).toContain("staff_seen_id");
    await app.close();
  });

  it("returns 200 via the migration-free fallback when the 008 columns are missing", async () => {
    const fallbackRow = { ...ROW, staff_seen_id: undefined, unread: 3 };
    delete (fallbackRow as Record<string, unknown>).staff_seen_id;
    vi.mocked(q).mockRejectedValueOnce(badField()).mockResolvedValueOnce([fallbackRow]);
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversations).toHaveLength(1);
    expect(body.conversations[0].staffSeenId).toBe(0); // fallback rows carry no seen mark
    expect(body.conversations[0].unread).toBe(3); // every non-customer message, until 008 runs
    const calls = vi.mocked(q).mock.calls.map((c) => c[0] as string);
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain("staff_seen_id");
    expect(calls[1]).not.toContain("customer_seen_id");
    await app.close();
  });

  it("still 500s when the database itself is down (only the missing-column case falls back)", async () => {
    vi.mocked(q).mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:3306"));
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(500);
    expect(vi.mocked(q).mock.calls).toHaveLength(1); // no fallback retry for a down DB
    await app.close();
  });
});
