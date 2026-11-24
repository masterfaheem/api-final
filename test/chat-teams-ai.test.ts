/* 24 Nov 2026 — chat departments + teams, and the owner-trained assistant.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-teams-ai.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import { q } from "../src/db.js";
import { canSeeConversation, deptOfType, routingType, visibleTypes } from "../src/lib/teams.js";
import { createConversation, plainPunctuation, setIO } from "../src/lib/chat.js";
import { faqAnswer, parseBudget, parseWorkload } from "../src/lib/agent.js";
import type { Access } from "../src/lib/auth.js";

const access = (userId: number, perms: string[] = [], isSuperAdmin = false): Access => ({ userId, companyId: 1, branchId: null, name: "x", isSuperAdmin, roleId: null, roleName: null, perms: new Set(perms) });
const teamsRow = (teams: unknown) => [{ value: JSON.stringify({ teams }) }];

describe("departments", () => {
  it("maps chat types to departments", () => {
    expect(deptOfType("support")).toBe("support");
    expect(deptOfType("sell")).toBe("sell");
    expect(deptOfType("trade-in")).toBe("trade-in");
    expect(deptOfType("order")).toBe("buy");
    expect(deptOfType(null)).toBe("buy");
    expect(routingType(null)).toBe("general");
    expect(routingType("order")).toBe("order");
  });
});

describe("team visibility", () => {
  beforeEach(() => vi.clearAllMocks());
  const TEAMS = [
    { id: "sales", name: "Sales", types: ["buy", "order", "general"], members: [1, 3] },
    { id: "support", name: "Support", types: ["support"], members: [2, 3] },
  ];
  it("a member sees only their teams' types; someone in two teams sees both", async () => {
    vi.mocked(q).mockResolvedValue(teamsRow(TEAMS) as never);
    expect(await canSeeConversation(access(2), { lead_type: "support" })).toBe(true);
    expect(await canSeeConversation(access(2), { lead_type: "buy" })).toBe(false);
    expect(await canSeeConversation(access(1), { lead_type: null })).toBe(true); // general -> Sales
    expect(await canSeeConversation(access(1), { lead_type: "sell" })).toBe(false);
    const both = await visibleTypes(access(3));
    expect(both && [...both].sort()).toEqual(["buy", "general", "order", "support"]);
  });
  it("inbox.all, super admins and people in no team see everything", async () => {
    vi.mocked(q).mockResolvedValue(teamsRow(TEAMS) as never);
    expect(await visibleTypes(access(2, ["inbox.all"]))).toBeNull();
    expect(await visibleTypes(access(2, [], true))).toBeNull();
    expect(await visibleTypes(access(9))).toBeNull();
  });
  it("no saved teams = the three default teams with no members (nobody restricted)", async () => {
    vi.mocked(q).mockResolvedValue([] as never);
    expect(await visibleTypes(access(5))).toBeNull();
  });
});

describe("one open chat per department", () => {
  beforeEach(() => { vi.clearAllMocks(); setIO({ to: () => ({ emit: () => {} }) } as never); });
  function install(open: Record<string, unknown>[]) {
    const seen: { sql: string; params: unknown[] }[] = [];
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE company_id = ? AND channel = ? AND visitor_id = ?")) return open as never;
      if (sql.startsWith("INSERT INTO tx_conversations")) return { insertId: 500 } as never;
      return [] as never;
    });
    return seen;
  }
  it("a Support start reuses the open Support chat, not the Buy one", async () => {
    install([{ id: 11, lead_type: "buy", customer_token: "a".repeat(32) }, { id: 12, lead_type: "support", customer_token: "b".repeat(32) }]);
    const out = await createConversation({ channel: "website", visitorId: "v1", dept: "support" });
    expect(out.id).toBe(12);
  });
  it("a Support start with only a Buy chat open creates a new chat typed support", async () => {
    const seen = install([{ id: 11, lead_type: null, customer_token: "a".repeat(32) }]);
    const out = await createConversation({ channel: "website", visitorId: "v1", dept: "support" });
    expect(out.id).toBe(500);
    expect(seen.some((s) => s.sql.startsWith("UPDATE tx_conversations SET lead_type = ?") && s.params[0] === "support")).toBe(true);
  });
  it("an untyped (old) chat still counts as the Buy chat", async () => {
    install([{ id: 11, lead_type: null, customer_token: "a".repeat(32) }]);
    const out = await createConversation({ channel: "website", visitorId: "v1" });
    expect(out.id).toBe(11);
  });
  it("Sell and Trade-in are separate chats too", async () => {
    install([{ id: 21, lead_type: "sell", customer_token: "a".repeat(32) }]);
    expect((await createConversation({ channel: "website", visitorId: "v1", dept: "trade-in" })).id).toBe(500);
  });
});

describe("assistant wording", () => {
  it("removes long dashes and spaced slashes", () => {
    expect(plainPunctuation("Ji bilkul — aap bech sakte hain")).toBe("Ji bilkul, aap bech sakte hain");
    expect(plainPunctuation("Mon–Sat 11:00 AM – 11:00 PM")).toBe("Mon-Sat 11:00 AM to 11:00 PM");
    expect(plainPunctuation("mint / excellent / good")).toBe("mint, excellent, good");
    expect(plainPunctuation("https://technox.pk/laptop/x and 1/2")).toBe("https://technox.pk/laptop/x and 1/2");
  });
  it("reads budget and workload from a message", () => {
    expect(parseBudget("budget 60k hai")).toBe(60000);
    expect(parseBudget("Rs 85,000 tak")).toBe(85000);
    expect(parseBudget("1.5 lakh")).toBe(150000);
    expect(parseBudget("i7 8th gen")).toBeNull();
    expect(parseWorkload("coding ke liye chahiye")).toBe("Coding and business");
    expect(parseWorkload("university student hoon")).toBe("Office and study");
    expect(parseWorkload("salam")).toBeNull();
  });
  it("answers from the owner's trained FAQs", () => {
    const faqs = [{ keywords: "installment, qist", answer: "Abhi qiston par sale nahi hai." }];
    expect(faqAnswer("Kya installment par mil sakta hai?", faqs)).toBe("Abhi qiston par sale nahi hai.");
    expect(faqAnswer("salam", faqs)).toBeNull();
  });
});
