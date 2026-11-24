import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPool, closePool } from "../src/db.js";
import { PLATFORM_PERMISSIONS } from "../src/lib/permissions.js";
import { statements } from "./sql.js";

/* Applies db/migrations/*.sql once each, in order. Only creates or alters
   tx_* tables of our own, plus adds permission rows. Never touches CRM tables.

   Migrations live in db/migrations next to this script's package root
   (api/db/migrations in the repo, nodejs/db/migrations on Hostinger).
   The old "../../../db/migrations" pointed one level too high, so
   `npm run migrate` could never find the files; resolve by searching
   upward from this file for a db/migrations directory instead. */
function resolveMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let dir = here;
  for (let i = 0; i < 5; i++) {
    const cand = path.join(dir, "db", "migrations");
    if (fs.existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(here, "..", "db", "migrations"); // canonical spot; a missing dir errors naming it
}
const dir = resolveMigrationsDir();

/* MySQL errors that mean "this statement's end state already holds", so the
   file's intent is satisfied and applying it again is a no-op instead of a
   failure. This matters on live: migration 006 was applied by hand (its
   tx_online_orders columns are live — every order inserts into them) but
   was never recorded in tx_schema_migrations, so a naive re-run would die
   on "Duplicate column name" and block every later migration. */
const ALREADY_EXISTS = new Set(["ER_DUP_FIELDNAME", "ER_TABLE_EXISTS_ERROR", "ER_DUP_KEYNAME"]);

/* Returns the filenames applied by this run (in order). A file that fails
   for any other reason is logged loudly, NOT recorded, and does NOT stop
   the later files — a stuck old migration must never block a new one
   (that is how the live list endpoint 500'd until 008 ran). Only a
   failure to reach the database at all (tracking-table setup) throws. */
export async function migrate(log = true): Promise<string[]> {
  const applied: string[] = [];
  const pool = getPool();
  await pool.query(`CREATE TABLE IF NOT EXISTS tx_schema_migrations (
    name VARCHAR(190) NOT NULL PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  const [done] = await pool.query("SELECT name FROM tx_schema_migrations");
  const have = new Set((done as { name: string }[]).map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (have.has(f)) continue;
    try {
      for (const s of statements(path.join(dir, f))) {
        try {
          await pool.query(s);
        } catch (e) {
          if (ALREADY_EXISTS.has((e as { code?: string }).code ?? "")) {
            if (log) console.log(`[migrate] ${f}: already applied (${(e as Error).message}), continuing`);
            continue;
          }
          throw e;
        }
      }
      await pool.query("INSERT INTO tx_schema_migrations (name) VALUES (?)", [f]);
      applied.push(f);
      if (log) console.log("applied", f);
    } catch (err) {
      console.error(`[migrate] FAILED ${f} — not recorded, will retry next boot:`, err);
    }
  }
  try {
    for (const p of PLATFORM_PERMISSIONS) {
      const [module, action] = p.key.split(".");
      await pool.query(
        `INSERT INTO permissions (module, action, permission_key, description)
         SELECT ?, ?, ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE permission_key = ?)`,
        [module, action, p.key, p.label, p.key]
      );
    }
  } catch (err) {
    console.error("[migrate] permissions sync failed (migrations above still applied):", err);
  }
  return applied;
}

/* Boot-safe wrapper (auto-migrate on boot, v5, 12 Nov 2026; hardened
   F-10, QA-3, 12 Nov 2026). Runs migrate() BEFORE the server listens and
   BLOCKS serving until it finishes: the old version gave up after
   2.5 s and booted anyway, so a deploy could serve traffic against a
   half-migrated database (that is how the live list endpoint 500'd
   until 008 ran). Now the 2.5 s timeout is only a watchdog: if
   migrations have not finished by then, or migrate() throws (DB
   unreachable, tracking-table setup failed), boot FAILS LOUDLY via
   onFatal — by default process.exit(1), so the runner restarts and
   retries instead of serving broken. Per-file failures are still
   tolerated inside migrate() itself (a bad file is skipped, not
   recorded, and retried next boot) — only a total failure, or a
   timeout, kills the boot. `onFatal` is injectable so tests can
   observe the exit without killing the test worker. */
export async function migrateSafe(
  timeoutMs = 2500,
  onFatal: (code: number) => never = (code) => process.exit(code),
  limitBackoffMs = 60_000,
): Promise<{ applied: string[]; status: "up-to-date" | "applied" }> {
  let timer: NodeJS.Timeout | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`auto-migrate did not finish within ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    const applied = await Promise.race([migrate(), watchdog]);
    if (timer) clearTimeout(timer);
    if (applied.length) console.log(`[migrate] migrations applied: ${applied.join(", ")}`);
    else console.log("[migrate] migrations up to date");
    return { applied, status: applied.length ? "applied" : "up-to-date" };
  } catch (err) {
    if (timer) clearTimeout(timer);
    console.error("[migrate] auto-migrate FAILED — refusing to serve with unapplied/unknown migrations:", err);
    /* 21 Nov 2026: Hostinger caps each MySQL user at 500 NEW connections
       per hour. When that cap is hit, exiting at once made the runner
       restart the API about twice a second, and every restart tried to
       connect again, so the outage fed itself. On a connection-limit
       error, wait before exiting so restarts stay slow. */
    if (isConnectionLimitError(err)) {
      console.error(`[migrate] database connection limit reached — waiting ${Math.round(limitBackoffMs / 1000)}s before restarting`);
      await new Promise((r) => setTimeout(r, limitBackoffMs));
    }
    return onFatal(1);
  }
}

export function isConnectionLimitError(err: unknown): boolean {
  const e = err as { code?: string; errno?: number; message?: string } | null;
  if (!e) return false;
  return e.code === "ER_USER_LIMIT_REACHED" || e.errno === 1226 || e.code === "ER_CON_COUNT_ERROR" || e.errno === 1040
    || /max_connections_per_hour|max_user_connections|Too many connections/i.test(e.message ?? "");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await migrate();
  await closePool();
}
