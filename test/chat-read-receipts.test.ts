/* Read receipts + delivery timestamps (v6, 12 Nov 2026).
   Live QA found two server-side gaps:
   (1) an AI reply never marked the customer's earlier messages read, so
       their ticks stayed grey double-checks forever even after the
       assistant replied — a reply implies read, like WhatsApp;
   (2) Message info showed "Delivered —" (no time) while the bubble said
       Delivered — the widget's local copy never learned delivered_at.
   The DB is faked (sql-sniffing mock of q); io is never attached, so all
   socket emits are no-ops.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-read-receipts.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import { q } from "../src/db.js";
import { addMessage } from "../src/lib/chat.js";

const CONV = {
  id: 1, company_id: 1, channel: "website", handled_by: "ai", status: "open",
  phone: null, topic: "general", customer_token: "x".repeat(32), visitor_id: "wtest123",
  staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
};

function installMock() {
  let nextId = 100;
  let lastInsert: { sender: string; body: string | null } = { sender: "", body: null };
  const seen: string[] = [];
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    if (sql.startsWith("INSERT INTO tx_messages")) {
      const id = nextId++;
      lastInsert = { sender: params[1] as string, body: (params[3] as string | null) ?? null };
      return { insertId: id } as never;
    }
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [CONV] as never;
    if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.id = ?")) {
      return [{
        id: nextId - 1, sender: lastInsert.sender, body: lastInsert.body, media_type: null, media_url: null,
        staff_name: null, created_at: new Date("2026-11-12T12:00:00.000Z"),
        delivery: null, delivered_at: null, read_at: null, starred: 0,
      }] as never;
    }
    if (sql.includes("WHERE id IN") && sql.includes("delivery = 'sent'")) return [{ id: nextId - 1 }] as never;
    if (sql.startsWith("SELECT MAX(id) AS mx FROM tx_messages")) return [{ mx: 7 }] as never;
    if (sql.includes("read_at IS NULL") && sql.startsWith("SELECT id FROM tx_messages")) return [{ id: 5 }, { id: 7 }] as never;
    return [] as never;
  });
  return { seen, nextId: () => nextId };
}

describe("reply implies read (v6)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("an AI reply marks the customer's earlier messages read (blue ticks)", async () => {
    const { seen } = installMock();
    const out = await addMessage(1, "ai", { body: "Jee, batao — kis kaam ke liye chahiye?" }, null);
    expect(out.message).not.toBeNull();
    expect(out.message!.sender).toBe("ai");
    // high-water mark moves to the latest customer message
    expect(seen.some((s) => s.includes("staff_seen_id = GREATEST"))).toBe(true);
    // ...and the messages themselves flip to 'read' with read_at set
    expect(seen.some((s) => s.includes("SET delivery = 'read', read_at = NOW(3)"))).toBe(true);
  });

  it("a staff reply marks the customer's earlier messages read too", async () => {
    const { seen } = installMock();
    await addMessage(1, "staff", { body: "Salam, main Faheem — bataiye." }, 3);
    expect(seen.some((s) => s.includes("staff_seen_id = GREATEST"))).toBe(true);
    expect(seen.some((s) => s.includes("SET delivery = 'read', read_at = NOW(3)"))).toBe(true);
  });

  it("a system message does NOT mark anything read", async () => {
    const { seen } = installMock();
    await addMessage(1, "system", { body: "Passed to staff: AI was not sure" }, null, { runAgent: false });
    expect(seen.some((s) => s.includes("staff_seen_id = GREATEST"))).toBe(false);
  });
});

describe("delivered_at is set when a message is delivered (v6)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a customer message handled by the AI flips to delivered with delivered_at", async () => {
    const { seen } = installMock();
    const out = await addMessage(1, "customer", { body: "Salam, price?" }, null, { runAgent: false });
    expect(out.message).not.toBeNull();
    // the transition UPDATE stamps delivered_at (this is what Message
    // info reads; without it the dialog showed "Delivered —")
    expect(seen.some((s) => s.includes("SET delivery = 'delivered', delivered_at = NOW(3)"))).toBe(true);
    // ...and the POST response already carries the delivered state + time
    expect(out.message!.delivery).toBe("delivered");
    expect(out.message!.deliveredAt).toBeTruthy();
    expect(() => new Date(out.message!.deliveredAt as string)).not.toThrow();
  });
});
