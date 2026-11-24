/* 24 Nov 2026: Word / Excel documents in chat + WhatsApp-style list previews.
   Run: JWT_SECRET=test-secret-12345678 APP_ENV=test npx vitest run test/chat-docs-preview.test.ts */
import { describe, it, expect, vi } from "vitest";

vi.mock("../src/db.js", () => ({ q: vi.fn(), getPool: vi.fn(), tx: vi.fn(), closePool: vi.fn() }));

import { contentMatchesType, DOC, DOCX, resolveUploadMime, XLS, XLSX } from "../src/lib/fileSniff.js";
import { forCustomer, isInternalNote, mediaPreview, publicMessage } from "../src/lib/chat.js";

const zip = (entry: string) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(26), Buffer.from(`[Content_Types].xml...${entry}document.xml`, "latin1")]);
const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);

describe("Office documents pass the content check only when they really are one", () => {
  it("docx / xlsx are ZIPs with word/ or xl/ inside", () => {
    expect(contentMatchesType(DOCX, zip("word/"))).toBe(true);
    expect(contentMatchesType(XLSX, zip("xl/"))).toBe(true);
    expect(contentMatchesType(DOCX, zip("xl/"))).toBe(false);
    expect(contentMatchesType(XLSX, Buffer.from("MZ\x90\x00 this is a program", "latin1"))).toBe(false);
  });
  it("doc / xls are OLE2 files", () => {
    expect(contentMatchesType(DOC, ole)).toBe(true);
    expect(contentMatchesType(XLS, ole)).toBe(true);
    expect(contentMatchesType(DOC, Buffer.from("%PDF-1.7"))).toBe(false);
  });
});

describe("resolveUploadMime", () => {
  it("keeps a real browser type as is", () => {
    expect(resolveUploadMime("image/jpeg", "a.xlsx")).toBe("image/jpeg");
    expect(resolveUploadMime("audio/webm;codecs=opus", "v.webm")).toBe("audio/webm");
  });
  it("uses the extension only for octet-stream / zip / empty types", () => {
    expect(resolveUploadMime("application/octet-stream", "Quote.XLSX")).toBe(XLSX);
    expect(resolveUploadMime("", "letter.docx")).toBe(DOCX);
    expect(resolveUploadMime("application/zip", "sheet.xls")).toBe(XLS);
    expect(resolveUploadMime("application/octet-stream", "setup.exe")).toBe("application/octet-stream");
  });
});

describe("mediaPreview (chat list line)", () => {
  it("names the attachment like WhatsApp", () => {
    expect(mediaPreview("voice", null)).toBe("🎤 Voice message");
    expect(mediaPreview("image", null)).toBe("📷 Photo");
    expect(mediaPreview("image", "Front side")).toBe("📷 Front side");
    expect(mediaPreview("video", null)).toBe("🎥 Video");
    expect(mediaPreview("file", "Quotation.pdf")).toBe("📄 Quotation.pdf");
    expect(mediaPreview("file", null)).toBe("📄 Document");
    expect(mediaPreview(null, "Salam")).toBe("Salam");
  });
});

describe("team-only notes never reach the customer", () => {
  it("handoff / context / handback / lost notes are internal; customer-facing ones are not", () => {
    expect(isInternalNote({ sender: "system", kind: "handoff:unsure", body: "Passed to staff: AI was not sure" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Passed to staff: AI was not sure" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Customer is asking about: Dell 7490 (Rs 80,000)" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Handed back to the AI assistant" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Marked lost — reason: price" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Moved to the Support team by Faheem" })).toBe(true);
    expect(isInternalNote({ sender: "system", body: "Order SO-1 placed. Payment screenshot received" })).toBe(false);
    expect(isInternalNote({ sender: "system", kind: "takeback", body: "Team 2 minute mein jawab nahi de saki — assistant ne chat wapas le li hai." })).toBe(false);
    expect(isInternalNote({ sender: "staff", body: "Passed to staff: trick" })).toBe(false);
  });
  it("forCustomer drops them from a message list", () => {
    const now = new Date();
    const list = [
      publicMessage({ id: 1, sender: "customer", body: "Salam", created_at: now }),
      publicMessage({ id: 2, sender: "system", kind: "handoff:unsure", body: "Passed to staff: AI was not sure", created_at: now }),
      publicMessage({ id: 3, sender: "ai", body: "Main team se confirm karta hoon", created_at: now }),
    ];
    expect(forCustomer(list).map((m) => m.id)).toEqual([1, 3]);
  });
});
