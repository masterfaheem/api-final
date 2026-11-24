/* F-06 (QA-3, 12 Nov 2026): safe JSON.parse for DB columns. A corrupt
   JSON value in a row used to throw and 500 the whole endpoint. Parse
   defensively, log the row id, fall back to the given default. */
export function safeJson<T>(v: unknown, fallback: T, rowId?: unknown): T {
  if (v == null) return fallback;
  if (typeof v !== "string") return v as T;
  try {
    return JSON.parse(v) as T;
  } catch (e) {
    console.warn("[json] invalid JSON in row", rowId ?? "?", (e as Error).message);
    return fallback;
  }
}
