import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { q } from "../db.js";
import { login, logout, requirePerm, SESSION_COOKIE, SESSION_MAX_AGE } from "../lib/auth.js";

export async function systemRoutes(app: FastifyInstance) {
  /* Tester #28 (22 Nov 2026): /health also reports how many of the
     shipped migrations are applied on this database, so "are all
     migrations live?" is one request instead of a DB login. Names
     only — never SQL or credentials. */
  const shippedMigrations = (() => {
    try {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");
      return fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    } catch { return [] as string[]; }
  })();
  app.get("/health", async () => {
    const [r] = await q<any[]>("SELECT 1 AS ok");
    let migrations: { shipped: number; applied: number; pending: string[] } | null = null;
    try {
      const rows = await q<any[]>("SELECT name FROM tx_schema_migrations");
      const done = new Set(rows.map((x) => String(x.name)));
      migrations = { shipped: shippedMigrations.length, applied: shippedMigrations.filter((m) => done.has(m)).length,
        pending: shippedMigrations.filter((m) => !done.has(m)) };
    } catch { migrations = null; }
    return { ok: r.ok === 1, service: "technox-api", time: new Date().toISOString(), migrations };
  });

  app.post("/auth/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = z.object({ login: z.string().min(3), password: z.string().min(1) }).parse(req.body);
    const { token } = await login(body.login, body.password, req.ip, req.headers["user-agent"]);
    /* F-18 (QA-3): the session cookie is Secure — it must never travel
       over plain HTTP. Live runs HTTPS; local dev is http://localhost,
       which browsers treat as a trustworthy origin, so Secure cookies
       still work there. */
    reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: SESSION_MAX_AGE });
    return { token };
  });

  app.post("/auth/logout", async (req, reply) => {
    const h = req.headers.authorization;
    const token = h?.startsWith("Bearer ") ? h.slice(7) : req.cookies[SESSION_COOKIE];
    if (token) await logout(token);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  /* Who am I + what can I do: drives the admin sidebar and app staff mode */
  app.get("/me", async (req) => {
    const a = await requirePerm(req);
    return {
      id: a.userId, name: a.name, roleName: a.isSuperAdmin ? "Super admin" : a.roleName,
      isSuperAdmin: a.isSuperAdmin, permissions: a.isSuperAdmin ? ["*"] : [...a.perms].sort(),
    };
  });
}
