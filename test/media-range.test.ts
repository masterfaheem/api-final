/* GET /media/:name — HTTP Range support (C-4: CRM voice-note playback).
   <audio>/<video> players seek with Range requests; without Accept-Ranges
   + 206 partial responses playback can fail outright.
   Real server (src/server.ts) + sql-sniffing q mock, same pattern as
   test/reaudit-fixes.test.ts. A real 1000-byte mp3 file is written into a
   temp UPLOAD_DIR and a tx_media row is mocked for it.
Run: JWT_SECRET=<redacted> */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const UPLOAD_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "technox-media-range-"));
process.env.UPLOAD_DIR = UPLOAD_TMP;

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

process.env.JWT_SECRET = "test-secret-12345678";
process.env.DB_PASSWORD = "test";
process.env.APP_ENV = "test";

const { q } = await import("../src/db.js");
const { parseRangeHeader } = await import("../src/lib/range.js");

const NAME = `${"a".repeat(24)}.mp3`;
const BODY = Buffer.alloc(1000, 0x61); // 1000 bytes of "a"

describe("GET /media/:name — range support", () => {
  let app: Awaited<ReturnType<typeof import("../src/server.js")["buildServer"]>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    fs.writeFileSync(path.join(UPLOAD_TMP, NAME), BODY);
    vi.mocked(q).mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT mime FROM tx_media WHERE path = ?")) {
        return [{ mime: "audio/mpeg" }] as never;
      }
      return [] as never;
    });
    const { buildServer } = await import("../src/server.js");
    app = await buildServer();
  });
  afterEach(async () => { await app.close(); });

  it("full request returns 200 with content-length + accept-ranges + full body", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${NAME}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers["content-type"]).toContain("audio/mpeg");
    expect(res.body.length).toBe(1000);
  });

  it("bytes=0-99 returns 206 with content-range + exactly 100 bytes", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${NAME}`, headers: { range: "bytes=0-99" } });
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-range"]).toBe("bytes 0-99/1000");
    expect(res.headers["content-length"]).toBe("100");
    expect(res.body.length).toBe(100);
  });

  it("suffix range bytes=-50 returns the last 50 bytes", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${NAME}`, headers: { range: "bytes=-50" } });
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-range"]).toBe("bytes 950-999/1000");
    expect(res.body.length).toBe(50);
  });

  it("open range bytes=900- returns to the end of the file", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${NAME}`, headers: { range: "bytes=900-" } });
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-range"]).toBe("bytes 900-999/1000");
    expect(res.body.length).toBe(100);
  });

  it("unsatisfiable range returns 416", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${NAME}`, headers: { range: "bytes=1000-2000" } });
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe("bytes */1000");
  });

  it("missing file returns 404", async () => {
    const res = await app.inject({ method: "GET", url: `/media/${"b".repeat(24)}.mp3` });
    expect(res.statusCode).toBe(404);
  });
});

describe("parseRangeHeader — unit cases", () => {
  it("no header → null; empty range → invalid; end < start → invalid", () => {
    expect(parseRangeHeader(undefined, 1000)).toBeNull();
    expect(parseRangeHeader("bytes=-", 1000)).toBe("invalid");
    expect(parseRangeHeader("bytes=50-10", 1000)).toBe("invalid");
    expect(parseRangeHeader("bytes=abc-def", 1000)).toBe("invalid");
    expect(parseRangeHeader("bytes=0-999", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRangeHeader("bytes=0-9999", 1000)).toEqual({ start: 0, end: 999 });
  });
});
