/* Unit tests for scripts/migrate.ts — no database needed.
   The pool is faked in memory; the migration FILES are the real ones in
   db/migrations, so these tests also prove the directory resolution works
   (the old "../../../db/migrations" path never found any file).
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/migrate.test.ts */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db.js", () => ({ getPool: vi.fn(), closePool: vi.fn() }));

import { getPool } from "../src/db.js";
import { migrate, migrateSafe } from "../scripts/migrate.js";

type FakePool = { pool: { query: ReturnType<typeof vi.fn> }; applied: Set<string>; seen: string[] };

function makePool(failOn?: (sql: string) => (Error & { code?: string }) | null, hang = false): FakePool {
  const applied = new Set<string>();
  const seen: string[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    seen.push(sql);
    if (hang) return new Promise<never>(() => {});
    const err = failOn?.(sql);
    if (err) throw err;
    if (sql.includes("CREATE TABLE IF NOT EXISTS tx_schema_migrations")) return [[]];
    if (sql.startsWith("SELECT name FROM tx_schema_migrations")) return [[...applied].map((name) => ({ name }))];
    if (sql.startsWith("INSERT INTO tx_schema_migrations")) { applied.add(params[0] as string); return [[]]; }
    return [[]]; // migration statements + permission sync: pretend success
  });
  return { pool: { query }, applied, seen };
}

const ALL = ["001_init.sql", "002_catalog.sql", "003_orders.sql", "004_analytics.sql", "005_chat.sql", "006_accounts_resellers_rewards.sql", "007_cms.sql", "008_chat_seen.sql", "009_chat_delivery.sql", "010_media_conversation.sql", "011_rate_limits.sql", "012_advisor.sql", "013_qa3.sql", "014_tradein_upgrade_to.sql", "015_designv3.sql", "016_finder_answers.sql", "017_inspection_report.sql", "018_same_day_delivery.sql", "019_cms_links.sql", "020_cms_settings.sql", "021_reservation_expiry.sql", "022_tradein_review_payout.sql", "023_lead_reservations.sql", "024_cms_link_label_fix.sql", "025_reaudit_fixround2.sql", "026_presence_last_seen.sql", "027_product_badge_compare_price.sql", "028_audit_logs.sql", "029_fixround14.sql", "030_sellflow_r15.sql", "031_payfirst_r16.sql", "032_calls.sql", "033_account_signout_delete.sql", "034_tradein_client_figures.sql", "035_device_claims.sql", "036_message_reply_react_delete.sql", "037_order_chat_receipt.sql", "038_addons_coupons_tables.sql"];

describe("migrate()", () => {
  beforeEach(() => vi.clearAllMocks());

  it("applies every pending migration in filename order and records them", async () => {
    const f = makePool();
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const applied = await migrate(false);
    expect(applied).toEqual(ALL);
    expect([...f.applied].sort()).toEqual(ALL);
  });

  it("is a no-op on the second run", async () => {
    const f = makePool();
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    await migrate(false);
    const n = f.seen.length; // only statements issued by the second run count
    expect(await migrate(false)).toEqual([]);
    // Second run issues no migration statements at all (the tracking-table
    // CREATE itself still runs — that is migrate()'s first query, not a migration).
    expect(f.seen.slice(n).filter((s) => s.startsWith("CREATE TABLE IF NOT EXISTS tx_") && !s.includes("tx_schema_migrations"))).toEqual([]);
  });

  it("tolerates a duplicate-column error (006 was hand-applied on live) and still applies 008/009", async () => {
    const dup = new Error("Duplicate column name 'account_id'") as Error & { code?: string };
    dup.code = "ER_DUP_FIELDNAME";
    const f = makePool((sql) => (sql.includes("ALTER TABLE tx_online_orders") ? dup : null));
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const applied = await migrate(false);
    expect(applied).toEqual(ALL); // 006 recorded as satisfied, 008 + 009 applied after it
  });

  it("skips a file that fails for another reason, still applies the later ones, and never throws", async () => {
    const bad = new Error("You have an error in your SQL syntax") as Error & { code?: string };
    bad.code = "ER_PARSE_ERROR";
    const f = makePool((sql) => (sql.includes("CREATE TABLE IF NOT EXISTS tx_conversations") ? bad : null));
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const applied = await migrate(false);
    expect(applied).not.toContain("005_chat.sql");
    expect(applied).toContain("008_chat_seen.sql");
    expect(applied).toContain("009_chat_delivery.sql");
    expect(f.applied.has("005_chat.sql")).toBe(false); // failed file is NOT recorded: retried next boot
  });
});

describe("migrateSafe()", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the applied list with status 'applied'", async () => {
    const f = makePool();
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const r = await migrateSafe();
    expect(r.status).toBe("applied");
    expect(r.applied).toEqual(ALL);
  });

  /* F-10 (QA-3, 12 Nov 2026): boot must FAIL LOUDLY when migrations
     cannot run — serving against a half-migrated DB is worse than not
     serving. migrateSafe no longer returns "skipped"; it calls onFatal
     (process.exit(1) in production). Tests inject a throwing onFatal
     so the worker survives. */
  it("fails loudly (onFatal) when the database is unreachable — boot must NOT continue", async () => {
    const down = new Error("connect ECONNREFUSED 127.0.0.1:3306") as Error & { code?: string };
    down.code = "ECONNREFUSED";
    const f = makePool(() => down);
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const onFatal = vi.fn(() => { throw new Error("FATAL:exit(1)"); });
    await expect(migrateSafe(2500, onFatal as never)).rejects.toThrow("FATAL:exit(1)");
    expect(onFatal).toHaveBeenCalledWith(1);
  });

  it("fails loudly (onFatal) when the watchdog timeout fires", async () => {
    const f = makePool(undefined, true); // every query hangs forever
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const onFatal = vi.fn(() => { throw new Error("FATAL:exit(1)"); });
    const t0 = Date.now();
    await expect(migrateSafe(50, onFatal as never)).rejects.toThrow("FATAL:exit(1)");
    expect(onFatal).toHaveBeenCalledWith(1);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  /* 21 Nov 2026: hitting Hostinger's 500-connections-per-hour cap made
     the API restart about twice a second, each restart connecting again.
     A connection-limit error now waits before exiting. */
  it("waits before exiting when the MySQL connection limit is reached (no restart storm)", async () => {
    const capped = new Error("User 'u1' has exceeded the 'max_connections_per_hour' resource (current value: 500)") as Error & { code?: string; errno?: number };
    capped.code = "ER_USER_LIMIT_REACHED"; capped.errno = 1226;
    const f = makePool(() => capped);
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const onFatal = vi.fn(() => { throw new Error("FATAL:exit(1)"); });
    const t0 = Date.now();
    await expect(migrateSafe(2500, onFatal as never, 300)).rejects.toThrow("FATAL:exit(1)");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(onFatal).toHaveBeenCalledWith(1);
  });

  it("does not wait for other failures", async () => {
    const down = new Error("connect ECONNREFUSED") as Error & { code?: string };
    down.code = "ECONNREFUSED";
    const f = makePool(() => down);
    vi.mocked(getPool).mockReturnValue(f.pool as never);
    const onFatal = vi.fn(() => { throw new Error("FATAL:exit(1)"); });
    const t0 = Date.now();
    await expect(migrateSafe(2500, onFatal as never, 5000)).rejects.toThrow("FATAL:exit(1)");
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
