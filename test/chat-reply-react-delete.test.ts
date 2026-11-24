/* WhatsApp-style reply / reactions / delete for everyone (migration 036,
   23 Nov 2026). The DB is faked (sql-sniffing mock of q) and io is a
   capturing fake, as in chat-v7.test.ts.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-reply-react-delete.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import { q } from "../src/db.js";
import { ChatActionError, decorateMessages, deleteMessage, publicMessage, reactToMessage, setIO } from "../src/lib/chat.js";

const NOW = new Date();
const CONV = { id: 42, company_id: 1, channel: "website", status: "open", handled_by: "staff" };

function fakeIO() {
  const sent: { room: string; event: string; payload: any }[] = [];
  const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => { sent.push({ room, event, payload }); } }) };
  setIO(io as never);
  return sent;
}

function install(opts: { conv?: Record<string, unknown>; msg?: Record<string, unknown> | null; missingTable?: boolean; reactions?: { who: string; emoji: string }[] }) {
  const seen: { sql: string; params: unknown[] }[] = [];
  vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
    seen.push({ sql, params });
    if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return [opts.conv ?? CONV] as never;
    if (sql.startsWith("SELECT * FROM tx_messages WHERE id = ? AND conversation_id = ?")) return (opts.msg ? [opts.msg] : []) as never;
    if (opts.missingTable && sql.includes("tx_message_reactions")) throw Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE" });
    if (sql.startsWith("SELECT who, emoji FROM tx_message_reactions")) return (opts.reactions ?? []) as never;
    if (sql.startsWith("SELECT id FROM tx_messages WHERE conversation_id = ? AND sender <> 'system'")) return [{ id: opts.msg?.id }] as never;
    return [] as never;
  });
  return seen;
}

describe("publicMessage hides deleted content", () => {
  it("a deleted message goes out with no body or media, flagged deleted", () => {
    const m = publicMessage({ id: 1, sender: "customer", body: "secret", media_type: "image", media_url: "/media/x.jpg", created_at: NOW, deleted_at: NOW });
    expect(m.deleted).toBe(true);
    expect(m.body).toBeNull();
    expect(m.mediaUrl).toBeNull();
    expect(m.mediaType).toBeNull();
  });
  it("an ordinary message is unchanged and carries empty reply/reactions", () => {
    const m = publicMessage({ id: 2, sender: "staff", body: "Salam", media_type: null, media_url: null, created_at: NOW });
    expect(m.body).toBe("Salam");
    expect(m.deleted).toBe(false);
    expect(m.replyTo).toBeNull();
    expect(m.reactions).toEqual([]);
  });
});

describe("decorateMessages", () => {
  beforeEach(() => vi.clearAllMocks());
  it("attaches the quoted message and reactions in two batched queries", async () => {
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.includes("WHERE m.id IN")) return [{ id: 10, sender: "customer", body: null, media_type: "image", deleted_at: null, staff_name: null }] as never;
      if (sql.includes("FROM tx_message_reactions")) return [{ message_id: 11, who: "customer", emoji: "👍" }] as never;
      return [] as never;
    });
    const rows = await decorateMessages([{ id: 11, sender: "staff", body: "Yes", reply_to_id: 10, created_at: NOW }]);
    const m = publicMessage(rows[0]);
    expect(m.replyTo).toEqual({ id: 10, sender: "customer", staffName: null, body: "Photo", deleted: false });
    expect(m.reactions).toEqual([{ who: "customer", emoji: "👍" }]);
  });
  it("is a no-op on a database without migration 036", async () => {
    vi.mocked(q).mockRejectedValue(Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE" }));
    const rows = await decorateMessages([{ id: 11, sender: "staff", body: "Yes", created_at: NOW }]);
    expect(publicMessage(rows[0]).reactions).toEqual([]);
  });
});

describe("reactToMessage", () => {
  beforeEach(() => vi.clearAllMocks());
  it("upserts one reaction per person and emits the full list", async () => {
    const sent = fakeIO();
    const seen = install({ msg: { id: 5, conversation_id: 42, sender: "staff", created_at: NOW }, reactions: [{ who: "customer", emoji: "❤️" }] });
    const out = await reactToMessage(42, 5, { who: "customer" }, "❤️");
    expect(out.reactions).toEqual([{ who: "customer", emoji: "❤️" }]);
    const ins = seen.find((s) => s.sql.startsWith("INSERT INTO tx_message_reactions"));
    expect(ins?.params).toEqual([5, "customer", "customer", "❤️"]);
    expect(sent.some((e) => e.event === "reaction" && e.room === "staff" && e.payload.conversationId === 42)).toBe(true);
  });
  it("staff reactions are keyed per team member; null removes", async () => {
    fakeIO();
    const seen = install({ msg: { id: 5, conversation_id: 42, sender: "customer", created_at: NOW } });
    await reactToMessage(42, 5, { who: "staff", staffUserId: 7 }, null);
    const del = seen.find((s) => s.sql.startsWith("DELETE FROM tx_message_reactions"));
    expect(del?.params).toEqual([5, "staff:7"]);
  });
  it("refuses WhatsApp / Meta threads, system messages and deleted messages", async () => {
    install({ conv: { ...CONV, channel: "whatsapp" }, msg: { id: 5, sender: "customer", created_at: NOW } });
    await expect(reactToMessage(42, 5, { who: "staff", staffUserId: 1 }, "👍")).rejects.toMatchObject({ code: "channel_unsupported" });
    install({ msg: { id: 5, sender: "system", created_at: NOW } });
    await expect(reactToMessage(42, 5, { who: "customer" }, "👍")).rejects.toMatchObject({ code: "system_message" });
    install({ msg: { id: 5, sender: "staff", created_at: NOW, deleted_at: NOW } });
    await expect(reactToMessage(42, 5, { who: "customer" }, "👍")).rejects.toMatchObject({ code: "deleted" });
  });
  it("answers 503 not_migrated before migration 036", async () => {
    install({ msg: { id: 5, sender: "staff", created_at: NOW }, missingTable: true });
    const e = await reactToMessage(42, 5, { who: "customer" }, "👍").catch((x) => x);
    expect(e).toBeInstanceOf(ChatActionError);
    expect(e.status).toBe(503);
  });
});

describe("deleteMessage (delete for everyone)", () => {
  beforeEach(() => vi.clearAllMocks());
  it("customer deletes their own recent message; preview updated; event emitted", async () => {
    const sent = fakeIO();
    const seen = install({ msg: { id: 9, conversation_id: 42, sender: "customer", created_at: NOW } });
    expect(await deleteMessage(42, 9, { who: "customer" })).toEqual({ ok: true, messageId: 9 });
    expect(seen.find((s) => s.sql.startsWith("UPDATE tx_messages SET deleted_at"))?.params).toEqual(["customer", 9]);
    expect(seen.some((s) => s.sql.startsWith("UPDATE tx_conversations SET last_message"))).toBe(true);
    expect(sent.some((e) => e.event === "deleted" && e.payload.messageId === 9)).toBe(true);
  });
  it("customer cannot delete the team's message; staff cannot delete the customer's or the AI's", async () => {
    install({ msg: { id: 9, sender: "staff", created_at: NOW } });
    await expect(deleteMessage(42, 9, { who: "customer" })).rejects.toMatchObject({ status: 403 });
    install({ msg: { id: 9, sender: "customer", created_at: NOW } });
    await expect(deleteMessage(42, 9, { who: "staff", staffUserId: 3 })).rejects.toMatchObject({ status: 403 });
    install({ msg: { id: 9, sender: "ai", created_at: NOW } });
    await expect(deleteMessage(42, 9, { who: "staff", staffUserId: 3 })).rejects.toMatchObject({ status: 403 });
  });
  it("refuses after 2 days", async () => {
    install({ msg: { id: 9, sender: "staff", created_at: new Date(Date.now() - 49 * 3600 * 1000) } });
    await expect(deleteMessage(42, 9, { who: "staff", staffUserId: 3 })).rejects.toMatchObject({ code: "too_old" });
  });
  it("deleting twice is harmless", async () => {
    const seen = install({ msg: { id: 9, sender: "customer", created_at: NOW, deleted_at: NOW } });
    expect(await deleteMessage(42, 9, { who: "customer" })).toEqual({ ok: true, messageId: 9 });
    expect(seen.some((s) => s.sql.startsWith("UPDATE tx_messages SET deleted_at"))).toBe(false);
  });
});
