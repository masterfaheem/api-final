/* HTTP Range parsing for media streaming (C-4: CRM voice-note playback).
   Browsers' <audio>/<video> players request byte ranges to seek; without
   Accept-Ranges + 206 partial responses playback can fail outright.
   Pure function — no I/O — so it is unit-testable on its own. */

export type ParsedRange = { start: number; end: number } | null | "invalid";

/**
 * Parse a single `Range: bytes=<start>-<end>` header against a file of
 * `size` bytes. Returns null when there is no (or no usable) Range header,
 * {start, end} (inclusive) for a satisfiable range, or "invalid" when the
 * header is present but unsatisfiable (caller answers 416).
 */
export function parseRangeHeader(header: string | undefined, size: number): ParsedRange {
  if (!header || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "invalid";
  const [, startStr, endStr] = m;
  if (startStr === "" && endStr === "") return "invalid";
  let start: number;
  let end: number;
  if (startStr === "") {
    // Suffix range: bytes=-N means the last N bytes.
    const n = Number(endStr);
    if (!Number.isFinite(n) || n <= 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? size - 1 : Number(endStr);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
    return "invalid";
  }
  return { start, end: Math.min(end, size - 1) };
}
