/* Chat v7 QA fixes (12 Nov 2026). Live QA of v6 found five failures:
   (1) AI silent on waiting_staff conversations with no UI state — the
       customer wrote again and staff were never re-pinged;
   (2) presence inconsistent by entry path — the widget claimed "online"
       with no staff socket connected;
   (3) product "Message us" created a SECOND conversation per visitor,
       the hero preview vanished, and tapping a list row could show
       another thread's history (one token reused for every row);
   (4) message `at` was 5h behind deliveredAt/readAt — the driver parsed
       the server's UTC wall-clock strings as PKT (see db.ts);
   (5) the system "ASKING ABOUT" message counted toward unread.
   The DB is faked (sql-sniffing mock of q); io is a capturing fake via
   setIO, never a real socket. The widget-side fixes (banner, initial
   offline presence, per-conversation tokens, cleared stale history,
   list-first hero) are not unit-testable here — they are covered by the
   live click-level re-QA after deploy.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-v7.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import Fastify from "fastify";
import { q } from "../src/db.js";
import { addMessage, createConversation, publicMessage, setIO } from "../src/lib/chat.js";
import { getStaffPresence, staffConnected, staffDisconnected } from "../src/lib/presence.js";
import { chatRoutes } from "../src/routes/chat.js";

const TOKEN = "a".repeat(32);
const INSTANT = new Date("2026-11-12T13:57:00.000Z"); // 18:57 PKT — the QA message

describe("message times agree (v7 timezone fix)", () => {
  it("at, deliveredAt and readAt are the same UTC ISO for the same instant", () => {
    const m = publicMessage({
      id: 5, sender: "customer", staff_name: null, body: "Salam", media_type: null, media_url: null,
      created_at: INSTANT, delivery: "read", delivered_at: INSTANT, read_at: INSTANT, starred: 0,
    });
    expect(m.at).toBe("2026-11-12T13:57:00.000Z");
    expect(m.deliveredAt).toBe("2026-11-12T13:57:00.000Z");
    expect(m.readAt).toBe("2026-11-12T13:57:00.000Z");
    // a widget formatting these in PKT shows 18:57 for all three — never
    // Sent 13:57 vs Delivered 18:57 for the same message again.
    expect(new Date(m.at as string).getTime()).toBe(new Date(m.deliveredAt as string).getTime());
  });

  it("at is normalised to ISO even when the driver hands back a string", () => {
    const m = publicMessage({
      id: 6, sender: "ai", staff_name: null, body: "Jee", media_type: null, media_url: null,
      created_at: "2026-11-12T13:57:00.000Z", delivery: "delivered", delivered_at: INSTANT, read_at: null, starred: 0,
    });
    expect(m.at).toBe("2026-11-12T13:57:00.000Z");
    expect(m.at).toMatch(/Z$/);
  });
});

describe("presence is truthful (v7)", () => {
  it("starts offline, goes online only while a staff socket is connected", () => {
    expect(getStaffPresence()).toEqual({ online: false, lastSeen: null });
    staffConnected("sock-a");
    expect(getStaffPresence().online).toBe(true);
    staffConnected("sock-b");
    staffDisconnected("sock-a");
    expect(getStaffPresence().online).toBe(true); // one staff socket left
    staffDisconnected("sock-b");
    const p = getStaffPresence();
    expect(p.online).toBe(false);
    expect(p.lastSeen).toBeTruthy();
    expect(() => new Date(p.lastSeen as string)).not.toThrow();
  });
});

/* ---- createConversation dedupe ---- */
const EXISTING = {
  id: 42, company_id: 1, channel: "website", status: "open", handled_by: "ai",
  visitor_id: "wtest123", customer_token: TOKEN, phone: null, topic: "buying",
  context_kind: "product", context_id: 7, context_title: "Dell Latitude 7300", context_price: 47999,
  staff_seen_id: 0, customer_seen_id: 0, staff_last_seen_at: null,
};

function installChatMock(existing: typeof EXISTING | null) {
  const seen: string[] = [];
  let nextMsgId = 900;
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    if (sql.includes("visitor_id = ? AND status <> 'closed'")) return (existing ? [existing] : []) as never;
    if (sql.startsWith("INSERT INTO tx_conversations")) return { insertId: 55 } as never;
    if (sql.startsWith("INSERT INTO tx_messages")) return { insertId: ++nextMsgId } as never;
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
      return [(existing ?? { ...EXISTING, id: 55, customer_token: "b".repeat(32) })] as never;
    }
    if (sql.startsWith("SELECT m.*, u.name AS staff_name FROM tx_messages m LEFT JOIN users u ON u.id = m.staff_user_id WHERE m.id = ?")) {
      return [{ id: nextMsgId, sender: "system", body: "Customer is asking about: HP EliteBook 840 G7", media_type: null, media_url: null, staff_name: null, created_at: INSTANT, delivery: null, delivered_at: null, read_at: null, starred: 0 }] as never;
    }
    if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never;
    return [] as never;
  });
  return { seen };
}

describe("createConversation reuses the visitor's open conversation (v7)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reuses the open conversation and retargets its context for a new laptop", async () => {
    const { seen } = installChatMock(EXISTING);
    const out = await createConversation({
      channel: "website", visitorId: "wtest123",
      context: { kind: "product", id: 9, title: "HP EliteBook 840 G7", price: 82999 },
    });
    expect(out).toEqual({ id: 42, token: TOKEN });
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(false);
    expect(seen.some((s) => s.includes("SET context_kind = ?, context_id = ?"))).toBe(true);
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_messages"))).toBe(true); // "asking about" trail
  });

  it("reuses silently when the context is unchanged (no new system message)", async () => {
    const { seen } = installChatMock(EXISTING);
    const out = await createConversation({
      channel: "website", visitorId: "wtest123",
      context: { kind: "product", id: 7, title: "Dell Latitude 7300", price: 47999 },
    });
    expect(out).toEqual({ id: 42, token: TOKEN });
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(false);
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_messages"))).toBe(false);
  });

  it("reuses with no context at all (plain open) and creates when none is open", async () => {
    const { seen } = installChatMock(EXISTING);
    expect(await createConversation({ channel: "website", visitorId: "wtest123" })).toEqual({ id: 42, token: TOKEN });
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(false);

    vi.clearAllMocks();
    const fresh = installChatMock(null);
    const out = await createConversation({
      channel: "website", visitorId: "wnew999",
      context: { kind: "product", id: 9, title: "HP EliteBook 840 G7", price: 82999 },
    });
    expect(out.id).toBe(55);
    expect(out.token).toMatch(/^[a-f0-9]{32}$/);
    expect(fresh.seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(true);
  });

  it("POST /chat/conversations reuses instead of creating a second thread", async () => {
    installChatMock(EXISTING);
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith("SELECT id, name, sale_price FROM products")) return [{ id: 9, name: "HP EliteBook 840 G7", sale_price: 82999 }] as never;
      // fall through to the shared mock behaviour for the rest
      return (await (async () => {
        if (sql.includes("visitor_id = ? AND status <> 'closed'")) return [EXISTING] as never;
        if (sql.startsWith("INSERT INTO tx_messages")) return { insertId: 901 } as never;
        if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [EXISTING] as never;
        if (sql.startsWith("SELECT m.*, u.name AS staff_name")) {
          return [{ id: 901, sender: "system", body: "Customer is asking about: HP EliteBook 840 G7", media_type: null, media_url: null, staff_name: null, created_at: INSTANT, delivery: null, delivered_at: null, read_at: null, starred: 0 }] as never;
        }
        return [] as never;
      })());
    });
    const app = Fastify();
    await app.register(chatRoutes);
    const res = await app.inject({
      method: "POST", url: "/chat/conversations",
      payload: { channel: "website", visitorId: "wtest123", context: { kind: "product", id: 9 } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().conversationId).toBe(42);
    expect(res.json().token).toBe(TOKEN);
    const seen = vi.mocked(q).mock.calls.map((c) => c[0] as string);
    expect(seen.some((s) => s.startsWith("INSERT INTO tx_conversations"))).toBe(false);
    await app.close();
  });
});

/* ---- waiting_staff re-notify ---- */
describe("a message in a waiting_staff conversation re-pings staff (v7)", () => {
  const captured: { room: string; event: string; payload: unknown }[] = [];
  const fakeIO = {
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => { captured.push({ room, event, payload }); },
    }),
  };

  beforeEach(() => { vi.clearAllMocks(); captured.length = 0; setIO(fakeIO as never); });
  afterEach(() => setIO(null));

  function installWaitingMock(status: string) {
    let nextId = 200;
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.startsWith("INSERT INTO tx_messages")) return { insertId: ++nextId } as never;
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) {
        return [{ ...EXISTING, id: 1, status, handled_by: "ai", phone: null, topic: "general" }] as never;
      }
      if (sql.startsWith("SELECT m.*, u.name AS staff_name")) {
        return [{ id: nextId, sender: "customer", body: "Hello? koi hai?", media_type: null, media_url: null, staff_name: null, created_at: INSTANT, delivery: "sent", delivered_at: null, read_at: null, starred: 0 }] as never;
      }
      if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never; // bot defaults: enabled
      return [] as never;
    });
  }

  it("customer message in waiting_staff: AI stays silent AND staff get needs_staff", async () => {
    installWaitingMock("waiting_staff");
    const out = await addMessage(1, "customer", { body: "Hello? koi hai?" }, null, { runAgent: false });
    expect(out.replies).toEqual([]); // AI silent by design
    const ping = captured.find((c) => c.event === "needs_staff");
    expect(ping).toBeTruthy();
    expect(ping!.room).toBe("staff");
    expect((ping!.payload as { reason?: string }).reason).toBe("customer_reply");
  });

  it("customer message in an open conversation does NOT ping needs_staff", async () => {
    installWaitingMock("open");
    await addMessage(1, "customer", { body: "Salam, price?" }, null, { runAgent: false });
    expect(captured.some((c) => c.event === "needs_staff")).toBe(false);
  });
});

/* ---- list: unread excludes system messages, lastSender present ---- */
describe("GET /chat/conversations (v7)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("counts only ai/staff messages as unread and returns lastSender", async () => {
    const row = {
      id: 42, channel: "website", context_title: "Dell Latitude 7300", last_message: "Salam, price?",
      last_message_at: INSTANT, status: "waiting_staff", handled_by: "ai", staff_seen_id: 0,
      last_sender: "customer", unread: 0,
    };
    vi.mocked(q).mockResolvedValue([row]);
    const app = Fastify();
    await app.register(chatRoutes);
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    expect(res.json().conversations[0].lastSender).toBe("customer");
    const sql = vi.mocked(q).mock.calls[0][0] as string;
    expect(sql).toContain("sender IN ('ai', 'staff')");
    expect(sql).not.toContain("sender <> 'customer'");
    expect(sql).toContain("last_sender");
    await app.close();
  });

  it("the migration-free fallback counts the same way", async () => {
    const bad = new Error("Unknown column 'c.staff_seen_id' in 'field list'") as Error & { code?: string };
    bad.code = "ER_BAD_FIELD_ERROR";
    const row = {
      id: 42, channel: "website", context_title: null, last_message: "Jee", last_message_at: INSTANT,
      status: "open", handled_by: "ai", last_sender: "ai", unread: 1,
    };
    vi.mocked(q).mockRejectedValueOnce(bad).mockResolvedValueOnce([row]);
    const app = Fastify();
    await app.register(chatRoutes);
    const res = await app.inject({ method: "GET", url: "/chat/conversations?visitorId=wtest123" });
    expect(res.statusCode).toBe(200);
    expect(res.json().conversations[0].lastSender).toBe("ai");
    const calls = vi.mocked(q).mock.calls.map((c) => c[0] as string);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("sender IN ('ai', 'staff')");
    expect(calls[1]).not.toContain("sender <> 'customer'");
    await app.close();
  });
});
