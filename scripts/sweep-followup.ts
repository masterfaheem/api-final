import { sweepFollowups } from "../src/lib/chat.js";
import { closePool } from "../src/db.js";

/* 24h no-reply follow-up sweep (PDF §9, fix round 14 — G10-4).
   Run on demand or from a scheduler (cron / systemd timer):
   `npm run sweep:followup` — flags open conversations whose
   customer has not replied for 24 hours, sets their stage to
   follow-up and creates one agent reminder each. Idempotent and
   safe to re-run; --dry previews without writing. The scheduling
   itself (how often, which host) is a deployment decision — this
   script is the runnable unit, not the schedule. */
const dry = process.argv.includes("--dry");
try {
  const out = await sweepFollowups(Date.now(), { dry });
  console.log(`[sweep:followup] ${dry ? "dry run — " : ""}checked ${out.checked}, flagged ${out.flagged}, reminders created ${out.remindersCreated}${out.reason ? ` — ${out.reason}` : ""}`);
  if (out.conversations.length) for (const c of out.conversations) console.log(`  #${c.id} ${c.phone ?? ""} last customer reply ${c.lastCustomerAt ?? "?"}`);
} finally {
  await closePool();
}
