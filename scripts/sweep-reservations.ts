import { sweepExpiredOrderReservations } from "../src/routes/orders.js";
import { sweepExpiredLeadReservations } from "../src/lib/reservations.js";
import { closePool } from "../src/db.js";

/* PDF re-audit: runnable reservation release. Run manually after a
   big dispatch day, or from cron — NOT scheduled here (server.ts
   runs both sweeps every 15 minutes). Idempotent, safe to run any
   time. Usage: npm run sweep:reservations (DB_PASSWORD must be set
   in the environment) */
const orders = await sweepExpiredOrderReservations();
const leads = await sweepExpiredLeadReservations();
console.log(`[sweep:reservations] orders released: ${orders.released} (checked ${orders.checked}); lead reservations expired: ${leads.expired} (checked ${leads.checked})`);
await closePool();
