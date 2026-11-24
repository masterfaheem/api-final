/* 24 Nov 2026 (owner): an order's screenshot, confirmation and receipt
   reach only the person who placed it. matchPaymentOrder: the order
   linked to the chat first; the phone fallback only for an UNPAID order
   no other chat owns, so an older or someone else's order is never
   marked paid by a new screenshot. */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));
process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "dummy";
process.env.APP_ENV = "test";

const { q } = await import("../src/db.js");
const { matchPaymentOrder } = await import("../src/lib/chat.js");

describe("matchPaymentOrder", () => {
  beforeEach(() => vi.mocked(q).mockReset());

  it("returns the order linked to this chat, without a phone lookup", async () => {
    const seen: string[] = [];
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (typeof sql !== "string") return [] as never; // unrelated background reads
      seen.push(sql);
      if (sql.includes("o.conversation_id = ?")) return [{ id: 51, order_number: "SO-2026-0001" }] as never;
      return [] as never;
    });
    expect(await matchPaymentOrder(5, "03001234567")).toEqual({ id: 51, order_number: "SO-2026-0001" });
    expect(seen).toHaveLength(1);
  });

  it("phone fallback only for an unpaid order that no other chat owns", async () => {
    let fallback = "";
    let args: unknown[] = [];
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (typeof sql !== "string") return [] as never;
      if (sql.includes("o.conversation_id = ? AND")) return [] as never;
      fallback = sql; args = params;
      return [{ id: 52, order_number: "SO-2026-0002" }] as never;
    });
    expect(await matchPaymentOrder(5, "+92 300 1234567")).toEqual({ id: 52, order_number: "SO-2026-0002" });
    expect(fallback).toContain("o.payment_status = 'awaiting'");
    expect(fallback).not.toContain("'submitted'");
    expect(fallback).toContain("(o.conversation_id IS NULL OR o.conversation_id = ?)");
    expect(args.slice(1)).toEqual(["3001234567", 5]);
  });

  it("no link and no phone: no match (the chat asks for the order number)", async () => {
    vi.mocked(q).mockImplementation(async () => [] as never);
    expect(await matchPaymentOrder(5, null)).toBeNull();
  });

  it("pre-037 database (no link column): phone fallback without the link condition", async () => {
    let fallback = "";
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (typeof sql !== "string") return [] as never;
      if (sql.includes("o.conversation_id = ? AND")) throw Object.assign(new Error("Unknown column"), { code: "ER_BAD_FIELD_ERROR" });
      fallback = sql;
      return [] as never;
    });
    expect(await matchPaymentOrder(5, "03001234567")).toBeNull();
    expect(fallback).not.toContain("conversation_id");
  });
});
