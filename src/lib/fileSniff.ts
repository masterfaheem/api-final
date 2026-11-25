/* QA 21 Nov 2026 (checklist 1.9): uploads were accepted on the type the
   browser *claimed* (Content-Type). A Windows program renamed evil.jpg
   and sent as image/jpeg was stored and served. Every upload is now
   checked against the file's real first bytes ("magic number"), so the
   stored file is what its type says. Returns false when the content does
   not match the claimed type. */

const at = (buf: Buffer, offset: number, bytes: number[]) =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);
const ascii = (buf: Buffer, offset: number, text: string) =>
  at(buf, offset, Array.from(text, (ch) => ch.charCodeAt(0)));

/* ISO base media (MP4 / M4A / MOV / 3GP / HEIC): "ftyp" at byte 4 */
const isoBmff = (buf: Buffer) => ascii(buf, 4, "ftyp");

/* Office documents (24 Nov 2026 — Word / Excel in chat).
   .docx / .xlsx are ZIP files ("PK\x03\x04") whose entries live under
   word/ or xl/ — the entry names are stored as plain text in the ZIP,
   so a renamed program or a random ZIP does not pass.
   .doc / .xls are OLE2 compound files (D0 CF 11 E0 A1 B1 1A E1). */
const isZip = (buf: Buffer) => at(buf, 0, [0x50, 0x4b, 0x03, 0x04]);
const zipHas = (buf: Buffer, prefix: string) => isZip(buf) && buf.includes(Buffer.from(prefix, "latin1"));
/* HEIC / HEIF photos (iPhone, newer Samsung): ISO box with a heic/heif brand */
const HEIC_BRANDS = ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif"];
const isHeic = (buf: Buffer) => isoBmff(buf) && HEIC_BRANDS.includes(buf.subarray(8, 12).toString("latin1"));
const isOle = (buf: Buffer) => at(buf, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DOC = "application/msword";
export const XLS = "application/vnd.ms-excel";

const CHECKS: Record<string, (buf: Buffer) => boolean> = {
  "image/jpeg": (b) => at(b, 0, [0xff, 0xd8, 0xff]),
  "image/png": (b) => at(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/webp": (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP"),
  "application/pdf": (b) => ascii(b, 0, "%PDF-"),
  "audio/ogg": (b) => ascii(b, 0, "OggS"),
  "audio/webm": (b) => at(b, 0, [0x1a, 0x45, 0xdf, 0xa3]),
  "video/webm": (b) => at(b, 0, [0x1a, 0x45, 0xdf, 0xa3]),
  /* MP3: an ID3 tag, or an MPEG audio frame sync (11 set bits) */
  "audio/mpeg": (b) => ascii(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  /* AAC: ADTS frame sync (0xFFF), or AAC inside an MP4/M4A container */
  "audio/aac": (b) => (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) || isoBmff(b),
  "audio/mp4": isoBmff,
  "video/mp4": isoBmff,
  [DOCX]: (b) => zipHas(b, "word/"),
  [XLSX]: (b) => zipHas(b, "xl/"),
  [DOC]: isOle,
  [XLS]: isOle,
  "image/heic": (b) => isHeic(b),
};

export function contentMatchesType(mime: string, buf: Buffer): boolean {
  const check = CHECKS[mime];
  return check ? check(buf) : false;
}

/* Some browsers (Windows without Office, older Android) label Word /
   Excel files "application/octet-stream" or send no type at all. For
   those only, the type is taken from the file name's extension — and
   still has to pass the content check above. */
const BY_EXT: Record<string, string> = { docx: DOCX, xlsx: XLSX, doc: DOC, xls: XLS, pdf: "application/pdf" };
/* 25 Nov 2026 (mobile payment screenshots failed): phones often label a
   photo wrongly (a PNG screenshot sent as image/jpeg, no type at all, or
   HEIC from the camera roll). For a PHOTO the real type is taken from
   the bytes, so a genuine photo is never refused for its label; any
   other file keeps the strict label-must-match check. */
export function sniffPhotoMime(buf: Buffer): string | null {
  if (CHECKS["image/jpeg"](buf)) return "image/jpeg";
  if (CHECKS["image/png"](buf)) return "image/png";
  if (CHECKS["image/webp"](buf)) return "image/webp";
  if (isHeic(buf)) return "image/heic";
  return null;
}
export function resolveUploadMimeFromContent(claimed: string, filename: string | undefined, buf: Buffer): string {
  const resolved = resolveUploadMime(claimed, filename);
  const photo = sniffPhotoMime(buf);
  if (photo && (!resolved || resolved.startsWith("image/") || resolved === "application/octet-stream")) return photo;
  return resolved;
}
export function resolveUploadMime(claimed: string, filename: string | undefined): string {
  const base = String(claimed || "").split(";")[0].trim().toLowerCase();
  if (base && base !== "application/octet-stream" && base !== "application/zip" && base !== "application/x-zip-compressed") return base;
  const ext = String(filename || "").toLowerCase().split(".").pop() || "";
  return BY_EXT[ext] ?? base;
}
