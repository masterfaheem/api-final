/* QA Round 3 follow-up — API (fix/qa3-api-followup, 13 Nov 2026).
   (1) P1-15: POST /admin/inbox/:id/media — staff photo upload from
       the admin panel (the button is already built and expects
       exactly this contract: multipart `file`, 201 { url, type, bytes }).
   (2) P1-14: GET /admin/orders returns h.courier + h.tracking_no, so
       the admin Orders Courier column stops rendering "—".
   (3) P2-W6: POST /trade-ins accepts optional upgradeTo, stored in
       upgrade_to (migration 014) and returned by tradeinShape.
   The DB is faked (sql-sniffing mock of q); the server tests build
   the REAL server (src/server.ts) and inject.
Run: JWT_SECRET=<redacted>
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-that-is-long-enough";
process.env.DB_PASSWORD = "test-password";
process.env.APP_ENV = "test";
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "technox-qa3-followup-"));

const { q } = await import("../src/db.js");
const { signSession, clearAccessCache } = await import("../src/lib/auth.js");

const PNG_70 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

type Part = { name: string; value?: string; filename?: string; mime?: string; bytes?: Buffer };
function multipartBody(parts: Part[]) {
  const boundary = "----technox-qa3-followup-boundary";
  const chunks: Buffer[] = [];
  for (const p of parts) {
    if (p.filename) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.mime}\r\n\r\n`, "utf8"), p.bytes!, Buffer.from("\r\n", "utf8"));
    } else {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`, "utf8"));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return { payload: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

const CONV = { id: 74, company_id: 1, channel: "website", customer_token: "a".repeat(32), status: "open", handled_by: "ai" };
const ORDER_ROW = {
  tracking_code: "TXX29MJ4SR", channel: "website", total: 47999, city: "Lahore", created_at: new Date(),
  payment_method: "bank_transfer", payment_status: "submitted", order_number: "SO-2026-0009",
  so_status: "confirmed", status: "confirmed", courier: "TCS", tracking_no: "TCS123456",
  customer: "Ali", phone: "03001234567",
};

let rateLimits: Map<string, { current: number; window_start_ms: number }>;
let lastInsertId: number;
let lastSql: string;
let lastParams: unknown[];
let mediaInserts: unknown[][];
let tradeinInsertParams: unknown[] | null;
let convExists: boolean;
let staffRow: any;
let rolePerms: string[];

function tradeinRowFrom(params: unknown[]) {
  return {
    id: 9, company_id: 1, account_id: null, name: params[2], phone: params[3], company: params[4], model: params[5],
    processor: params[6], generation: params[7], ram: params[8], ssd: params[9], gpu: params[10], upgrade_to: params[11],
    condition_score: params[12], battery_percent: params[13], is_repaired: params[14], is_damaged: params[15],
    is_faulty: params[16], pictures: params[17], matched_product_id: params[18], purchase_price: params[19],
    eligible: params[20], eligibility_notes: params[21], estimate_percent: params[22], estimate_amount: params[23],
    status: params[24], final_price: null, final_condition: null, final_battery_percent: null,
    final_battery_report: null, final_testing_report: null, final_percent: null, final_at: null, created_at: new Date(),
  };
}

describe("server — QA Round 3 follow-up", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;
  let staffToken: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearAccessCache();
    rateLimits = new Map(); lastInsertId = 0; lastSql = ""; lastParams = [];
    mediaInserts = []; tradeinInsertParams = null; convExists = true;
    staffRow = { id: 1, company_id: 1, branch_id: null, name: "Faheem", status: "active", role_id: null, role_name: null, is_system_role: 1, custom: 0 };
    rolePerms = [];
    staffToken = signSession(1, "faheem@technox.test");
    for (const f of fs.readdirSync(process.env.UPLOAD_DIR!)) fs.unlinkSync(path.join(process.env.UPLOAD_DIR!, f));
    vi.mocked(q).mockImplementation(async (sql: string, params: unknown[] = []) => {
      lastSql = sql; lastParams = params;
      if (sql.startsWith("INSERT INTO tx_rate_limits")) {
        const [k, now, timeWindow] = params as [string, number, number];
        const row = rateLimits.get(k);
        if (!row || row.window_start_ms + timeWindow <= now) { rateLimits.set(k, { current: 1, window_start_ms: now }); lastInsertId = 1; }
        else { row.current += 1; lastInsertId = row.current; }
        return [] as never;
      }
      if (sql.startsWith("SELECT LAST_INSERT_ID()")) return [{ n: lastInsertId }] as never;
      if (sql.startsWith("SELECT current, window_start_ms FROM tx_rate_limits")) {
        const row = rateLimits.get(params[0] as string);
        return (row ? [{ current: row.current, window_start_ms: row.window_start_ms }] : []) as never;
      }
      if (sql.startsWith("SELECT 1 FROM sessions")) return [{ "1": 1 }] as never;
      if (sql.startsWith("SELECT u.id, u.company_id")) return [staffRow] as never;
      if (sql.includes("FROM role_permissions rp")) return rolePerms.map((permission_key) => ({ permission_key })) as never;
      if (sql.startsWith("SELECT * FROM tx_conversations WHERE id = ?")) return (convExists ? [CONV] : []) as never;
      if (sql.startsWith("SELECT value FROM tx_settings")) return [] as never;
      if (sql.startsWith("INSERT INTO tx_tradeins")) { tradeinInsertParams = [...params]; return { insertId: 9 } as never; }
      if (sql.startsWith("SELECT * FROM tx_tradeins WHERE id = ?")) return [tradeinRowFrom(tradeinInsertParams ?? [])] as never;
      if (sql.startsWith("INSERT INTO tx_media")) { mediaInserts.push([...params]); return [] as never; }
      if (sql.startsWith("SELECT o.tracking_code, o.channel, o.total - o.discount")) return [ORDER_ROW] as never;
      return [] as never;
    });
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  /* ---------- P1-15: staff media upload ---------- */
  describe("P1-15 — POST /admin/inbox/:id/media", () => {
    it("no Bearer token is 401", async () => {
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.png", mime: "image/png", bytes: PNG_70 }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { "content-type": contentType }, payload });
      expect(res.statusCode).toBe(401);
      expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
    });

    it("a staff member without inbox.reply is 403", async () => {
      staffRow = { ...staffRow, id: 2, is_system_role: 0, role_id: 5, custom: 0 };
      rolePerms = [];
      const token = signSession(2, "seller@technox.test");
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.png", mime: "image/png", bytes: PNG_70 }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${token}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(403);
      expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
    });

    it("staff PNG upload is 201 { url, type, bytes }, file on disk, tx_media bound to the conversation", async () => {
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.png", mime: "image/png", bytes: PNG_70 }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.url).toMatch(/^\/media\/[a-f0-9]{24}\.png$/);
      expect(body.type).toBe("image");
      expect(body.bytes).toBe(PNG_70.length);
      const files = fs.readdirSync(process.env.UPLOAD_DIR!);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[a-f0-9]{24}\.png$/);
      expect(mediaInserts).toHaveLength(1);
      /* INSERT INTO tx_media (id, company_id, kind, mime, bytes, path, conversation_id) */
      expect(mediaInserts[0][2]).toBe("image");
      expect(mediaInserts[0][3]).toBe("image/png");
      expect(mediaInserts[0][6]).toBe(74);
    });

    it("unknown conversation is 404 and stores no file", async () => {
      convExists = false;
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.png", mime: "image/png", bytes: PNG_70 }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(404);
      expect(mediaInserts).toHaveLength(0);
      expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
    });

    it("a PDF is accepted as a file attachment", async () => {
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF-") }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(201);
      expect(res.json().type).toBe("file");
      expect(res.json().url).toMatch(/\.pdf$/);
    });

    it("a recorded voice note (audio/webm;codecs=opus) is stored as a voice note with the plain type", async () => {
      const { payload, contentType } = multipartBody([{ name: "file", filename: "note.webm", mime: "audio/webm;codecs=opus", bytes: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webmdata")]) }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(201);
      expect(res.json().type).toBe("voice");
      expect(res.json().url).toMatch(/\.webm$/);
      expect(mediaInserts[0][2]).toBe("voice");
      expect(mediaInserts[0][3]).toBe("audio/webm");
    });

    /* QA 21 Nov 2026 (checklist 1.9): the content must match the claimed type */
    it("a program disguised as a photo or voice note is refused and nothing is stored", async () => {
      const fakeJpg = multipartBody([{ name: "file", filename: "evil.jpg", mime: "image/jpeg", bytes: Buffer.from("MZ\x90\x00 this is an exe") }]);
      const r1 = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": fakeJpg.contentType }, payload: fakeJpg.payload });
      expect(r1.statusCode).toBe(400);
      expect(r1.json().error).toMatch(/does not look like/);
      const fakeVoice = multipartBody([{ name: "file", filename: "note.webm", mime: "audio/webm", bytes: Buffer.from("<script>alert(1)</script>") }]);
      const r2 = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": fakeVoice.contentType }, payload: fakeVoice.payload });
      expect(r2.statusCode).toBe(400);
      expect(mediaInserts).toHaveLength(0);
    });

    it("an unsupported type is 400 and stores no file", async () => {
      const { payload, contentType } = multipartBody([{ name: "file", filename: "a.txt", mime: "text/plain", bytes: Buffer.from("hi") }]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/Only photos/);
      expect(mediaInserts).toHaveLength(0);
      expect(fs.readdirSync(process.env.UPLOAD_DIR!)).toHaveLength(0);
    });

    it("no file part is 400", async () => {
      const { payload, contentType } = multipartBody([]);
      const res = await app.inject({ method: "POST", url: "/admin/inbox/74/media", headers: { authorization: `Bearer ${staffToken}`, "content-type": contentType }, payload });
      expect(res.statusCode).toBe(400);
    });
  });

  /* ---------- P1-14: admin orders courier ---------- */
  describe("P1-14 — GET /admin/orders carries the courier", () => {
    it("returns h.courier and h.tracking_no per row", async () => {
      const res = await app.inject({ method: "GET", url: "/admin/orders", headers: { authorization: `Bearer ${staffToken}` } });
      expect(res.statusCode).toBe(200);
      expect(lastSql).toContain("h.courier");
      expect(lastSql).toContain("h.tracking_no");
      const rows = res.json();
      expect(rows).toHaveLength(1);
      expect(rows[0].courier).toBe("TCS");
      expect(rows[0].tracking_no).toBe("TCS123456");
    });

    it("no Bearer token is 401", async () => {
      const res = await app.inject({ method: "GET", url: "/admin/orders" });
      expect(res.statusCode).toBe(401);
    });
  });

  /* ---------- P2-W6: trade-in upgradeTo ---------- */
  describe("P2-W6 — POST /trade-ins upgradeTo", () => {
    const base = { name: "Ali", phone: "03001234567", company: "Dell", model: "Latitude 7300", generation: 8, ram: "8GB", conditionScore: 9, batteryPercent: 85,
      /* POST /trade-ins requires 2 photos (Faheem 18 Nov); 4 still pass. */
      pictures: ["/media/" + "a".repeat(24) + ".jpg", "/media/" + "b".repeat(24) + ".jpg", "/media/" + "c".repeat(24) + ".jpg", "/media/" + "d".repeat(24) + ".jpg"] };

    it("stores upgradeTo and returns it", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins", payload: { ...base, upgradeTo: "Editing laptop, 16GB RAM" } });
      expect(res.statusCode).toBe(201);
      expect(res.json().upgradeTo).toBe("Editing laptop, 16GB RAM");
      /* INSERT INTO tx_tradeins (…, gpu, upgrade_to, condition_score, …): index 11 is upgrade_to */
      expect(tradeinInsertParams?.[11]).toBe("Editing laptop, 16GB RAM");
    });

    it("omitted upgradeTo stores null and returns null", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins", payload: base });
      expect(res.statusCode).toBe(201);
      expect(res.json().upgradeTo).toBeNull();
      expect(tradeinInsertParams?.[11]).toBeNull();
    });

    it("upgradeTo over 200 chars is 400", async () => {
      const res = await app.inject({ method: "POST", url: "/trade-ins", payload: { ...base, upgradeTo: "x".repeat(201) } });
      expect(res.statusCode).toBe(400);
      expect(tradeinInsertParams).toBeNull();
    });
  });
});
