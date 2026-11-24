import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { FastifyRequest } from "fastify";
import { config } from "../config.js";
import { q } from "../db.js";
import { HttpError, badRequest } from "./errors.js";
import { normalizePhone } from "./text.js";

/* ============================================================
   Customer and reseller accounts: phone number + one-time code.
   Separate from staff (CRM) logins: tokens carry aud "customer".
   The code is sent by WhatsApp/SMS through the sender set by the
   messaging module; it is never returned in any API reply.
============================================================ */
const C = () => config.COMPANY_ID;
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

type Sender = (phone: string, code: string) => Promise<boolean>;
let otpSender: Sender | null = null;
export function setOtpSender(fn: Sender) { otpSender = fn; }

/* F-09 (QA-3): per-IP OTP cap — 20 requests/hour/IP, in addition to
   the per-phone cap (5/15 min) below. In-memory (single lsnode
   process, same as presence) and best-effort: a restart resets the
   counters, the per-phone cap still holds. `ip` is optional so
   callers without a request context keep working; without it only
   the per-phone cap applies. */
const OTP_IP_CAP = 20, OTP_IP_WINDOW_MS = 60 * 60 * 1000;
const otpByIp = new Map<string, number[]>();
export function checkOtpIpCap(ip: string | undefined): void {
  if (!ip) return;
  const now = Date.now();
  const hits = (otpByIp.get(ip) ?? []).filter((t) => now - t < OTP_IP_WINDOW_MS);
  if (hits.length >= OTP_IP_CAP) throw new HttpError(429, "Too many codes requested from this device. Try again in an hour.", "rate_limited");
  hits.push(now);
  otpByIp.set(ip, hits);
}

export async function requestOtp(rawPhone: string, ip?: string) {
  checkOtpIpCap(ip);
  const phone = normalizePhone(rawPhone);
  if (!phone) throw badRequest("Please enter a valid mobile number, e.g. 0300 1234567");
  const [recent] = await q<any[]>(`SELECT COUNT(*) AS n FROM tx_otps WHERE phone = ? AND created_at > NOW() - INTERVAL 15 MINUTE`, [phone]);
  if (Number(recent.n) >= 5) throw new HttpError(429, "Too many codes requested. Try again in 15 minutes.", "rate_limited");
  const code = String(crypto.randomInt(100000, 1000000));
  await q(`INSERT INTO tx_otps (phone, code_hash, expires_at) VALUES (?, ?, NOW() + INTERVAL 5 MINUTE)`, [phone, sha(`${phone}:${code}`)]);
  const sent = otpSender ? await otpSender(phone, code).catch(() => false) : false;
  // SECURITY (12 Nov 2026): the live OTP code is NEVER returned in any API reply.
  // It used to be returned as devCode whenever APP_ENV != "production", which let
  // anyone request an OTP for any phone number and read the code from the response.
  return { phone, sent, devCode: undefined };
}

function referralCode(name?: string | null) {
  const base = (name || "TX").replace(/[^A-Za-z]/g, "").slice(0, 5).toUpperCase() || "TX";
  return base + crypto.randomInt(100, 1000);
}

/* Checks and uses up a one-time code for this phone (5 wrong tries kill
   the code). Shared by sign-in and account deletion. */
export async function consumeOtp(phone: string, code: string) {
  const [otp] = await q<any[]>(`SELECT * FROM tx_otps WHERE phone = ? AND used = 0 AND expires_at > NOW() ORDER BY id DESC LIMIT 1`, [phone]);
  if (!otp || otp.tries >= 5) throw new HttpError(400, "Code expired. Please request a new one.", "otp_expired");
  if (!crypto.timingSafeEqual(Buffer.from(otp.code_hash), Buffer.from(sha(`${phone}:${code}`)))) {
    await q(`UPDATE tx_otps SET tries = tries + 1 WHERE id = ?`, [otp.id]);
    throw new HttpError(400, "Wrong code", "otp_wrong");
  }
  await q(`UPDATE tx_otps SET used = 1 WHERE id = ?`, [otp.id]);
}

export async function verifyOtp(rawPhone: string, code: string, extra: { name?: string; city?: string; referralCode?: string } = {}) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw badRequest("Please enter a valid mobile number");
  await consumeOtp(phone, code);
  let [acc] = await q<any[]>(`SELECT * FROM tx_accounts WHERE company_id = ? AND phone = ?`, [C(), phone]);
  let isNew = false;
  if (!acc) {
    isNew = true;
    let referredBy: number | null = null;
    if (extra.referralCode) {
      const [ref] = await q<any[]>(`SELECT id FROM tx_accounts WHERE referral_code = ?`, [extra.referralCode.toUpperCase()]);
      referredBy = ref?.id ?? null;
    }
    const [cust] = await q<any[]>(`SELECT id FROM customers WHERE company_id = ? AND RIGHT(REPLACE(REPLACE(IFNULL(phone,''),'-',''),' ',''), 10) = ? LIMIT 1`, [C(), phone.slice(-10)]);
    for (let i = 0; i < 5; i++) {
      try {
        const r = await q<any>(`INSERT INTO tx_accounts (company_id, phone, name, city, customer_id, referral_code, referred_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [C(), phone, extra.name ?? null, extra.city ?? null, cust?.id ?? null, referralCode(extra.name), referredBy]);
        [acc] = await q<any[]>(`SELECT * FROM tx_accounts WHERE id = ?`, [r.insertId]);
        break;
      } catch (e: any) { if (e.code !== "ER_DUP_ENTRY" || !String(e.message).includes("uq_ref")) throw e; }
    }
  } else if (extra.name && !acc.name) {
    await q(`UPDATE tx_accounts SET name = ? WHERE id = ?`, [extra.name, acc.id]);
  }
  if (acc.status !== "active") throw new HttpError(403, "This account is blocked", "blocked");
  /* QA-5 S10: customer JWT was 60 days with no revocation — shorten
     to 14 days for newly issued tokens (existing tokens unaffected;
     they expire on their own schedule). */
  const token = jwt.sign({ sub: String(acc.id), phone }, config.JWT_SECRET, { audience: "customer", expiresIn: "14d" });
  return { token, accountId: acc.id as number, isNew };
}

export interface AccountCtx { id: number; phone: string; name: string | null; customerId: number | null; referralCode: string; referredBy: number | null }

/* ============================================================
   Customer sign-out that really signs out (QA 21 Nov 2026, BUG-04).
   A customer token used to stay valid for its whole 14 days after
   "Sign out", so a copied token kept working. Each account now has
   tokens_valid_after (unix seconds): signing out or deleting the
   account sets it to now, and any token issued before it is refused.
   The column is added here on first use, so the live database needs
   no manual migration (db/migrations/0xx keeps the same change).
============================================================ */
let tokenColumnReady: Promise<boolean> | null = null;
export function ensureAccountTokenColumn(): Promise<boolean> {
  if (!tokenColumnReady) {
    tokenColumnReady = q(`ALTER TABLE tx_accounts ADD COLUMN tokens_valid_after BIGINT UNSIGNED NULL`)
      .then(() => true)
      .catch((e: { code?: string; errno?: number }) => {
        if (e?.code === "ER_DUP_FIELDNAME" || e?.errno === 1060) return true;
        console.warn("[accounts] could not add tokens_valid_after:", (e as Error)?.message);
        tokenColumnReady = null;
        return false;
      });
  }
  return tokenColumnReady;
}

export async function revokeAccountTokens(accountId: number) {
  if (!(await ensureAccountTokenColumn())) return false;
  /* unix seconds from this process — the same clock that stamps a token's iat */
  await q(`UPDATE tx_accounts SET tokens_valid_after = ? WHERE id = ?`, [Math.floor(Date.now() / 1000), accountId]);
  return true;
}

export async function accountFromRequest(req: FastifyRequest): Promise<AccountCtx | null> {
  const h = req.headers["x-account-token"] ?? (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined);
  if (typeof h !== "string") return null;
  try {
    const d = jwt.verify(h, config.JWT_SECRET, { audience: "customer" }) as { sub: string; iat?: number };
    const [a] = await q<any[]>(`SELECT * FROM tx_accounts WHERE id = ? AND company_id = ? AND status = 'active'`, [Number(d.sub), C()]);
    /* signed out (or deleted) after this token was issued */
    if (a && a.tokens_valid_after != null && typeof d.iat === "number" && d.iat < Number(a.tokens_valid_after)) return null;
    return a ? { id: a.id, phone: a.phone, name: a.name, customerId: a.customer_id, referralCode: a.referral_code, referredBy: a.referred_by } : null;
  } catch { return null; }
}

export async function requireAccount(req: FastifyRequest) {
  const a = await accountFromRequest(req);
  if (!a) throw new HttpError(401, "Please sign in with your phone number", "unauthorized");
  return a;
}

export async function pointsBalance(accountId: number) {
  const [r] = await q<any[]>(`SELECT COALESCE(SUM(points), 0) AS p FROM tx_points WHERE account_id = ?`, [accountId]);
  return Number(r.p);
}
