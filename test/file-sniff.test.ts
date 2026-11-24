import { describe, it, expect } from "vitest";
import { contentMatchesType } from "../src/lib/fileSniff";

/* Checklist 1.9 (QA 21 Nov 2026): uploads are checked by their real
   first bytes, not the type the browser claims. */
const B = (...b: number[]) => Buffer.from(b);
describe("contentMatchesType", () => {
  it("accepts real files of each allowed type", () => {
    expect(contentMatchesType("image/jpeg", B(0xff, 0xd8, 0xff, 0xe0, 0, 0x10))).toBe(true);
    expect(contentMatchesType("image/png", B(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe(true);
    expect(contentMatchesType("image/webp", Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe(true);
    expect(contentMatchesType("application/pdf", Buffer.from("%PDF-1.7\n"))).toBe(true);
    expect(contentMatchesType("audio/webm", B(0x1a, 0x45, 0xdf, 0xa3, 0x9f))).toBe(true);
    expect(contentMatchesType("audio/ogg", Buffer.from("OggS\0"))).toBe(true);
    expect(contentMatchesType("audio/mpeg", Buffer.from("ID3\x04\0"))).toBe(true);
    expect(contentMatchesType("audio/mpeg", B(0xff, 0xfb, 0x90))).toBe(true);
    expect(contentMatchesType("audio/aac", B(0xff, 0xf1, 0x50))).toBe(true);
    expect(contentMatchesType("audio/mp4", Buffer.from("\0\0\0\x20ftypM4A "))).toBe(true);
    expect(contentMatchesType("video/mp4", Buffer.from("\0\0\0\x18ftypmp42"))).toBe(true);
  });
  it("refuses disguised or empty files", () => {
    expect(contentMatchesType("image/jpeg", Buffer.from("MZ\x90\0exe"))).toBe(false);
    expect(contentMatchesType("image/png", Buffer.from("<svg onload=alert(1)>"))).toBe(false);
    expect(contentMatchesType("application/pdf", Buffer.from("<html>"))).toBe(false);
    expect(contentMatchesType("video/mp4", Buffer.from("#!/bin/sh"))).toBe(false);
    expect(contentMatchesType("image/jpeg", Buffer.alloc(0))).toBe(false);
    expect(contentMatchesType("text/html", Buffer.from("<html>"))).toBe(false);
  });
});
