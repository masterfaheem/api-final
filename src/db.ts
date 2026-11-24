import mysql, { type Pool, type PoolConnection } from "mysql2/promise";
import { config } from "./config.js";

/* Same pool settings as the CRM (src/lib/db.ts): utf8mb4 and UTC time.
   Timezone (v7, 12 Nov 2026): this used to be "+05:00", which made every
   TIMESTAMP read 5h behind true UTC. mysql2's `timezone` option is
   CLIENT-SIDE ONLY — the driver never issues SET time_zone (verified in
   the installed mysql2: no such statement anywhere), so the option must
   match the MySQL server's session time_zone, which on Hostinger is UTC.
   With "+05:00" the driver read the server's UTC wall-clock strings
   ("13:57") as if they were PKT, producing Date objects 5h early — live
   QA showed Sent 13:57 vs Delivered 18:57 for the SAME message (the
   delivered time came from a JS Date, the sent time from the DB round
   trip). With "Z", NOW()/TIMESTAMP round-trips are true UTC end-to-end
   and the widget — which formats in the visitor's own timezone — shows
   correct PKT times. This also fixes every other raw created_at the API
   returns (orders placedAt, points history, …), which had the same shift. */

/* 21 Nov 2026 (2): MySQL closes a connection after it sits idle for
   wait_timeout seconds, whatever the pool is willing to keep. On Hostinger
   that made the apps reconnect all the time, which used up the user's
   500-new-connections-per-hour allowance (API and CRM down at :41 past the
   hour). Each open connection now pings itself every 8 s (Hostinger wait_timeout is 20 s) so the server
   never drops it, and the server's real limits are logged once. */
function keepConnectionsAlive(p: any, tag: string) {
  let logged = false;
  p.on("connection", (conn: any) => {
    const t = setInterval(() => { try { conn.ping(() => {}); } catch { /* closed */ } }, 8_000);
    (t as any).unref?.();
    const stop = () => clearInterval(t);
    conn.once?.("end", stop); conn.once?.("error", stop);
    if (!logged) {
      logged = true;
      conn.query("SELECT @@wait_timeout AS wait_timeout, @@max_user_connections AS max_user_connections, @@max_connections AS max_connections",
        (err: unknown, rows: unknown) => { if (!err) console.log(`[db:${tag}] server limits`, JSON.stringify(rows)); });
    }
  });
}

let pool: Pool | null = null;
export function getPool(): Pool {
  if (!pool) {
    pool = mysql.createPool({
      host: config.DB_HOST, port: config.DB_PORT, user: config.DB_USER,
      password: config.DB_PASSWORD, database: config.DB_NAME,
      /* 21 Nov 2026: Hostinger allows 500 NEW MySQL connections per
         hour per user. mysql2 closes idle pool connections after 60 s by
         default and reopens them on the next request, which uses that
         allowance up quickly. Keep a smaller pool and keep idle
         connections for 30 minutes so they are reused. */
      waitForConnections: true, connectionLimit: 5, maxIdle: 5, idleTimeout: 30 * 60_000, queueLimit: 0,
      enableKeepAlive: true, keepAliveInitialDelay: 10_000, charset: "utf8mb4", timezone: "Z",
      decimalNumbers: true, multipleStatements: false,
      dateStrings: ["DATE"], // calendar dates stay "YYYY-MM-DD" (no timezone shift)
    });
    keepConnectionsAlive(pool, "api");
  }
  return pool;
}

export async function q<T = any>(sql: string, params: unknown[] = []): Promise<T> {
  const [rows] = await getPool().query(sql, params);
  return rows as T;
}

export async function tx<T>(fn: (c: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

export async function closePool() {
  if (pool) { await pool.end(); pool = null; }
}
