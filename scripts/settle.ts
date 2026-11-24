import { settle } from "../src/lib/settle.js";
import { closePool } from "../src/db.js";

/* F-23 (QA-3): runnable settlement. Run manually after a big dispatch
   day, or from cron — NOT scheduled here, and never on account reads.
   Idempotent (INSERT IGNORE / uq_once), safe to run any time.
   Usage: npm run settle   (DB_PASSWORD must be set in the environment) */
await settle();
console.log("[settle] done");
await closePool();
