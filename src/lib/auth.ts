import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import type { FastifyRequest } from "fastify";
import { config } from "../config.js";
import { q } from "../db.js";
import { HttpError } from "./errors.js";

/* ============================================================
   Same login as the CRM: JWT signed with the CRM's JWT_SECRET,
   payload { userId, email }, and the token must have a live row
   in the CRM's `sessions` table. A CRM login works here and a
   login here works in the CRM (cookie name technox_session).
============================================================ */
export const SESSION_COOKIE = "technox_session";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 7;

export interface Access {
  userId: number; companyId: number; branchId: number | null; name: string;
  isSuperAdmin: boolean; roleId: number | null; roleName: string | null; perms: Set<string>;
}

export function signSession(userId: number, email: string) {
  return jwt.sign({ userId, email }, config.JWT_SECRET, { expiresIn: SESSION_MAX_AGE });
}

export async function login(identifier: string, password: string, ip?: string, ua?: string) {
  const id = identifier.trim();
  const rows = await q<any[]>(
    `SELECT id, email, password_hash, status FROM users
      WHERE company_id = ? AND (email = ? OR username = ? OR phone = ?) LIMIT 1`,
    [config.COMPANY_ID, id, id, id]
  );
  const u = rows[0];
  if (!u || u.status !== "active" || !(await bcrypt.compare(password, u.password_hash))) {
    throw new HttpError(401, "Wrong login or password", "bad_login");
  }
  const token = signSession(u.id, u.email || "");
  await q(
    `INSERT INTO sessions (user_id, token, ip_address, user_agent, expires_at)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))`,
    [u.id, token, ip ?? null, ua ? ua.slice(0, 500) : null, SESSION_MAX_AGE]
  );
  return { token, userId: Number(u.id) };
}

export async function logout(token: string) {
  await q(`DELETE FROM sessions WHERE token = ?`, [token]);
}

function tokenFrom(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7);
  return (req.cookies as Record<string, string | undefined>)?.[SESSION_COOKIE] ?? null;
}

const cache = new Map<string, { at: number; access: Access | null }>();
const TTL = 5_000;
export function clearAccessCache() { cache.clear(); }

/* Mirrors loadAccess() in the CRM's src/lib/access.ts */
export async function loadAccess(userId: number): Promise<Access | null> {
  const rows = await q<any[]>(
    `SELECT u.id, u.company_id, u.branch_id, u.name, u.status,
            r.id AS role_id, r.name AS role_name, r.is_system_role,
            COALESCE(a.custom, 0) AS custom
       FROM users u
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       LEFT JOIN roles r ON r.id = ur.role_id
       LEFT JOIN crm_user_access a ON a.user_id = u.id
      WHERE u.id = ? ORDER BY r.is_system_role DESC LIMIT 1`,
    [userId]
  );
  const u = rows[0];
  if (!u || u.status !== "active") return null;
  const isSuperAdmin = Number(u.is_system_role) === 1;
  let keys: string[] = [];
  if (!isSuperAdmin) {
    if (Number(u.custom) === 1) {
      keys = (await q<any[]>(`SELECT permission_key FROM crm_user_permissions WHERE user_id = ?`, [userId])).map((r) => r.permission_key);
    } else if (u.role_id) {
      keys = (await q<any[]>(
        `SELECT p.permission_key FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?`,
        [u.role_id]
      )).map((r) => r.permission_key);
    }
  }
  return {
    userId: Number(u.id), companyId: Number(u.company_id), branchId: u.branch_id ?? null,
    name: String(u.name || ""), isSuperAdmin, roleId: u.role_id ? Number(u.role_id) : null,
    roleName: u.role_name || null, perms: new Set(keys),
  };
}

export async function accessFromRequest(req: FastifyRequest): Promise<Access | null> {
  const token = tokenFrom(req);
  if (!token) return null;
  const hit = cache.get(token);
  if (hit && Date.now() - hit.at < TTL) return hit.access;
  let access: Access | null = null;
  try {
    const p = jwt.verify(token, config.JWT_SECRET) as { userId: number };
    const live = await q<any[]>(
      `SELECT 1 FROM sessions WHERE user_id = ? AND token = ? AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
      [p.userId, token]
    );
    if (live.length) access = await loadAccess(Number(p.userId));
  } catch { access = null; }
  if (cache.size > 5000) cache.clear();
  cache.set(token, { at: Date.now(), access });
  return access;
}

export function can(a: Access | null, ...keys: string[]) {
  if (!a) return false;
  if (a.isSuperAdmin) return true;
  return keys.some((k) => a.perms.has(k));
}

/* Route guard: const a = await requirePerm(req, "orders.online"); */
export async function requirePerm(req: FastifyRequest, ...keys: string[]): Promise<Access> {
  const a = await accessFromRequest(req);
  if (!a) throw new HttpError(401, "Please sign in", "unauthorized");
  if (a.companyId !== config.COMPANY_ID) throw new HttpError(403, "Wrong company", "forbidden");
  if (keys.length && !can(a, ...keys)) throw new HttpError(403, "You don't have permission for this.", "forbidden");
  return a;
}
