import { describe, it, expect } from "vitest";
import { resolveUploadMimeFromContent, sniffPhotoMime, contentMatchesType } from "../src/lib/fileSniff.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic", "latin1"), Buffer.alloc(8)]);
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(8)]);
const exe = Buffer.from("MZ\x90\x00", "latin1");

describe("mobile photo uploads (25 Nov 2026)", () => {
  it("takes a photo's real type from its bytes", () => {
    expect(resolveUploadMimeFromContent("image/jpeg", "shot.jpg", png)).toBe("image/png");
    expect(resolveUploadMimeFromContent("", "shot.png", png)).toBe("image/png");
    expect(resolveUploadMimeFromContent("application/octet-stream", "x", jpg)).toBe("image/jpeg");
    expect(resolveUploadMimeFromContent("image/heic", "IMG_1.HEIC", heic)).toBe("image/heic");
    expect(contentMatchesType("image/heic", heic)).toBe(true);
  });
  it("keeps the strict check for everything else", () => {
    expect(resolveUploadMimeFromContent("image/jpeg", "evil.jpg", exe)).toBe("image/jpeg");
    expect(contentMatchesType("image/jpeg", exe)).toBe(false);
    expect(resolveUploadMimeFromContent("video/mp4", "v.mp4", mp4)).toBe("video/mp4");
    expect(sniffPhotoMime(mp4)).toBe(null);
    expect(resolveUploadMimeFromContent("application/pdf", "a.pdf", png)).toBe("application/pdf");
  });
});
