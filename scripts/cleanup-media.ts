import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { q, closePool } from "../src/db.js";
import { UPLOAD_DIR } from "../src/routes/chat.js";

/* F-20 (QA-3): orphan media cleanup. Deletes uploaded files (and
   their tx_media rows) that are older than 7 days and referenced by NO
   tx_messages row — i.e. uploaded but never sent, or sent in a
   conversation whose messages are gone. Files younger than 7 days are
   kept: a customer may still be composing the message.
   NOTHING is scheduled live — run it by hand (or from cron, team
   decision):  npm run cleanup-media [--dry-run]
   --dry-run only lists what would be deleted. */
const DRY = process.argv.includes("--dry-run");
const AGE_DAYS = 7;

const rows = await q<any[]>(
  `SELECT id, path FROM tx_media WHERE created_at < NOW() - INTERVAL ? DAY
     AND NOT EXISTS (SELECT 1 FROM tx_messages m WHERE m.media_url LIKE CONCAT('%', tx_media.id, '%'))`,
  [AGE_DAYS]);
let deleted = 0, missing = 0;
for (const r of rows) {
  const file = path.join(UPLOAD_DIR, r.path);
  if (DRY) { console.log("[cleanup-media] would delete", r.id, r.path); continue; }
  try { if (fs.existsSync(file)) fs.unlinkSync(file); else missing++; } catch (e) { console.error("[cleanup-media] unlink failed", r.path, e); continue; }
  await q(`DELETE FROM tx_media WHERE id = ?`, [r.id]);
  deleted++;
}
console.log(`[cleanup-media] ${DRY ? "would delete" : "deleted"} ${DRY ? rows.length : deleted} orphan media rows older than ${AGE_DAYS} days${missing ? ` (${missing} files already gone from disk)` : ""}`);
await closePool();
