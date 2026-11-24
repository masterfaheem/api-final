import { config } from "../config.js";
import { q } from "../db.js";
import { type Access, can } from "./auth.js";
import { safeJson } from "./safeJson.js";

/* ============================================================
   Chat departments and teams (24 Nov 2026, client brief).

   Every website / app customer gets ONE chat per department —
   Buy, Sell, Trade-in, Support — instead of one mixed thread.
   A department is the conversation's chat type (lead_type):
     support  -> Support      sell -> Sell      trade-in -> Trade-in
     anything else (buy, order, none yet) -> Buy

   Teams decide who in the CRM sees which chats. They live in
   tx_settings under the key "chat_teams" and are edited by the
   owner in the CRM (Settings > Chat teams): a team handles some
   chat types and has members; a person can be in several teams.
   Rules:
   - People with "inbox.all" (and super admins) see every chat.
   - A person who is in at least one team sees only the chat types
     of their teams ("general" = chats with no type yet).
   - A person in no team keeps seeing everything (so nothing changes
     for anyone until the owner puts them in a team).
   The CRM mirrors this in src/lib/chatTeams.ts.
============================================================ */

export const DEPTS = ["buy", "sell", "trade-in", "support"] as const;
export type Dept = (typeof DEPTS)[number];
export const TEAM_TYPES = ["buy", "order", "sell", "trade-in", "support", "general"] as const;

export interface ChatTeam { id: string; name: string; types: string[]; members: number[]; active?: boolean }

export const DEFAULT_TEAMS: ChatTeam[] = [
  { id: "sales", name: "Sales", types: ["buy", "order", "general"], members: [], active: true },
  { id: "buyback", name: "Buy-back", types: ["sell", "trade-in"], members: [], active: true },
  { id: "support", name: "Support", types: ["support"], members: [], active: true },
];

/* the department a conversation belongs to, from its chat type */
export function deptOfType(leadType: string | null | undefined): Dept {
  if (leadType === "support") return "support";
  if (leadType === "sell") return "sell";
  if (leadType === "trade-in") return "trade-in";
  return "buy";
}

export async function getTeams(): Promise<ChatTeam[]> {
  try {
    const [r] = await q<any[]>(`SELECT value FROM tx_settings WHERE company_id = ? AND skey = 'chat_teams'`, [config.COMPANY_ID]);
    const v = r ? safeJson<{ teams?: ChatTeam[] }>(r.value, {}, "chat_teams") : {};
    const list = Array.isArray(v.teams) && v.teams.length ? v.teams : DEFAULT_TEAMS;
    return list.filter((t) => t && t.active !== false).map((t) => ({
      ...t,
      types: Array.isArray(t.types) ? t.types.map(String) : [],
      members: Array.isArray(t.members) ? t.members.map(Number).filter((n) => n > 0) : [],
    }));
  } catch { return DEFAULT_TEAMS; }
}

/* the chat types this person may see; null = everything */
export async function visibleTypes(a: Access): Promise<Set<string> | null> {
  if (can(a, "inbox.all")) return null;
  const mine = (await getTeams()).filter((t) => t.members.includes(a.userId));
  if (!mine.length) return null;
  return new Set(mine.flatMap((t) => t.types));
}

/* the chat type used for team routing: the stored type, else "general" */
export function routingType(leadType: string | null | undefined): string {
  return leadType && (TEAM_TYPES as readonly string[]).includes(leadType) ? leadType : "general";
}

export async function canSeeConversation(a: Access, conv: { lead_type?: string | null }): Promise<boolean> {
  const types = await visibleTypes(a);
  return types == null || types.has(routingType(conv.lead_type));
}
