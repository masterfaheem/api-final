/* ============================================================
   Design v3.0 (§9) CRM chat labels, mirrored on conversations.
   Type: Buy / Sell / Trade-in / Order / Support.
   Stage: New / AI-qualified / Mature / Hot / Follow-up / Won / Lost.
   Stored on tx_conversations (lead_type / lead_stage, migration
   015) when staff set them; otherwise derived by the auto-label
   rules below from the row itself (topic, context, advisor data,
   last message) plus the caller-supplied reply signals
   (customerReplied / sellReady / lastCustomerAt — see deriveStage).
   Stored labels always win over derived ones.
   Won / Lost are staff-only — the auto rules never set them.
============================================================ */

export const LEAD_TYPES = ["buy", "sell", "trade-in", "order", "support"] as const;
export type LeadType = (typeof LEAD_TYPES)[number];
export const LEAD_STAGES = ["new", "ai-qualified", "mature", "hot", "follow-up", "won", "lost"] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

export interface Labels {
  type: LeadType | null;
  stage: LeadStage | null;
  auto: boolean; // true when derived by the rules below, false when staff-set
}

/* Anything in the last message that shows the customer is ready to
   buy or pay pushes the thread to Hot. PDF §9: "asked for payment
   details, reservation, store visit or inspection slot" — so the
   payment/reservation/visit/inspection concepts are matched as well
   as the buy/pay words (the old regex only approximated this with
   "book kar"). */
const HOT_RE = /\b(buy|order kar|order karna|payment|pay kar|paisa bhej|book kar|confirm kar|lena hai|le loon|le raha|payment details|bank details|reservation|reserve|visit|inspection|slot)\b/i;
const SELL_RE = /\b(sell|bechna|bech raha|bechna hai|sale karna)\b/i;
const TRADEIN_RE = /\b(trade[\s-]?in|exchange|upgrade|badalna|badal loon)\b/i;
const SUPPORT_RE = /\b(support|warranty|repair|kharab|claim|masla|problem|issue|not working|toot|broken)\b/i;

/* PDF §9 auto-label rules, fix round 14 (15 Nov 2026) — the old
   derivation was shifted one step (workload/budget known ⇒
   AI-qualified, staff takeover ⇒ Mature, waiting_staff ⇒
   Follow-up). The PDF's definitions, in stage order:
   - AI-qualified = form submitted + customer replied to the
     assistant.
   - Mature = workload+budget known (Buy) or specs+photos received
     (Sell), ready for an agent.
   - Hot = asked for payment details, reservation, store visit or
     inspection slot.
   - Follow-up = no reply for 24 hours (agent reminder created —
     see sweepFollowups in lib/chat.ts).
   The two signals the row alone cannot carry are passed in by the
   caller (admin inbox list/detail queries in routes/chat.ts):
   customerReplied (a customer message exists after the assistant's
   first reply) and sellReady (a trade-in from this phone with all
   2 photos), plus lastCustomerAt (timestamp of the last customer
   message) for the 24-hour rule. When a caller cannot supply them
   they stay undefined and the rules that need them simply do not
   fire — the stage falls through to the next rule instead of
   guessing. The CRM port (src/lib/inboxLabels.ts) mirrors these
   definitions and this shape.
   Precedence: Hot (intent in the last message) first — a stale Hot
   thread is still a Hot lead, and the follow-up sweep stores
   'follow-up' explicitly when it flags one, which wins over the
   derivation anyway. Then Follow-up (24h customer silence), then
   Mature (both workload AND budget known — one alone is only a
   submitted form, not "workload+budget known"), then AI-qualified
   (form submitted + customer replied), else New.
   Won / Lost are staff-only — the auto rules never set them. */
export const FOLLOW_UP_AFTER_MS = 24 * 60 * 60 * 1000;

export interface StageInput {
  status?: string | null; handled_by?: string | null; phone?: string | null;
  advisor_workload?: string | null; advisor_budget?: number | null;
  last_message?: string | null; unread_staff?: number | null;
  /* Caller-supplied signals (see the header comment above). */
  customerReplied?: boolean | null;
  sellReady?: boolean | null;
  lastCustomerAt?: string | Date | null;
}

export function deriveStage(c: StageInput): LeadStage {
  const text = String(c.last_message ?? "");
  if (HOT_RE.test(text)) return "hot";
  /* Follow-up: the customer has not replied for 24 hours. Only
     fires when the caller knows the last customer message time;
     closed threads are never follow-ups. (The old rule returned
     follow-up for status waiting_staff — the customer WAITING for
     staff — which is the opposite direction.) */
  if (c.status !== "closed" && c.lastCustomerAt != null) {
    const at = new Date(c.lastCustomerAt).getTime();
    if (Number.isFinite(at) && Date.now() - at >= FOLLOW_UP_AFTER_MS) return "follow-up";
  }
  /* Mature: workload AND budget known (Buy), or specs+photos
     received (Sell). */
  if ((c.advisor_workload != null && c.advisor_budget != null) || c.sellReady) return "mature";
  /* AI-qualified: the form was submitted (workload or budget given)
     and the customer replied to the assistant. */
  const formSubmitted = c.advisor_workload != null || c.advisor_budget != null;
  if (formSubmitted && c.customerReplied) return "ai-qualified";
  return "new";
}

export function deriveType(c: { topic?: string | null; context_kind?: string | null; advisor_workload?: string | null; advisor_budget?: number | null; last_message?: string | null }): LeadType | null {
  const text = String(c.last_message ?? "");
  if (TRADEIN_RE.test(text)) return "trade-in";
  if (SELL_RE.test(text)) return "sell";
  if (SUPPORT_RE.test(text)) return "support";
  /* C-3 (live test 15 Nov 2026): the A6 order chat (SO-2026-0015)
     never typed as Order, so the CRM inbox "Order" chip found no
     threads. The order link sets BOTH topic='order' and
     context_kind='order' (linkOrderToChat), but topic is a single
     mutable slot — any later AI reply overwrites it (runAgentReply
     sets the agent's topic, e.g. "general" for the payment-screenshot
     media ack after the 2-min handoff take-back), and the TX code
     scrolls out of last_message. context_kind is never touched by
     the agent, so it is the durable half of the order signal: check
     it here, alongside topic. */
  if (/\bTX[A-Z2-9]{8}\b/.test(text.toUpperCase()) || c.topic === "order" || c.context_kind === "order") return "order";
  if (c.topic === "repair" || c.topic === "support") return "support";
  /* The agent sets topic "sell" for sell enquiries (agent.ts), but
     its reply text ("bech sakte hain") does not match SELL_RE, so a
     sell thread whose last message is the AI reply derived null.
     The topic itself is the signal — same as "repair" above. */
  if (c.topic === "sell") return "sell";
  if (c.topic === "buying" || c.topic === "negotiation" || c.context_kind === "product" || c.context_kind === "listing" || c.advisor_workload != null || c.advisor_budget != null) return "buy";
  return null;
}

/* Effective labels for a conversation row: stored values win; a
   stored stage of won/lost is kept even on closed threads (the
   auto rules never produce won/lost). */
export function labelsOf(c: {
  lead_type?: string | null; lead_stage?: string | null;
  topic?: string | null; context_kind?: string | null;
  advisor_workload?: string | null; advisor_budget?: number | null;
  status?: string | null; handled_by?: string | null; phone?: string | null;
  last_message?: string | null; unread_staff?: number | null;
  customerReplied?: boolean | null; sellReady?: boolean | null; lastCustomerAt?: string | Date | null;
}): Labels {
  const storedType = (LEAD_TYPES as readonly string[]).includes(String(c.lead_type ?? "")) ? (c.lead_type as LeadType) : null;
  const storedStage = (LEAD_STAGES as readonly string[]).includes(String(c.lead_stage ?? "")) ? (c.lead_stage as LeadStage) : null;
  const type = storedType ?? deriveType(c);
  const stage = storedStage ?? deriveStage(c);
  return { type, stage, auto: storedType == null && storedStage == null };
}
