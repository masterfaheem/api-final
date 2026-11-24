import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import maxmind, { type Reader } from "maxmind";
import { config } from "../config.js";

/* ============================================================
   IP -> city on our own server. Data: DB-IP "IP to City Lite"
   (free, CC BY 4.0: credit "IP Geolocation by DB-IP" on the
   privacy page). Cloudflare's cf-ipcity header wins when present.
============================================================ */
export interface Geo { city: string | null; region: string | null; country: string | null }
const NONE: Geo = { city: null, region: null, country: null };

const dir = config.GEOIP_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../data/geoip");
type Rec = { city?: string; state1?: string; country_code?: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Reader<any>;
let readers: Promise<{ v4: R | null; v6: R | null }> | null = null;

async function open(file: string) {
  const f = path.join(dir, file);
  return fs.existsSync(f) ? ((await maxmind.open(f)) as R) : null;
}
export function geoAvailable() { return fs.existsSync(path.join(dir, "dbip-city-ipv4.mmdb")); }

/* "Lahore (Faisal Town)" -> "Lahore", "Islamabad (H 9/1)" -> "Islamabad" */
export const cleanCity = (c?: string | null) => (c ? c.replace(/\s*\(.*\)\s*$/, "").trim() || null : null);

function isPrivate(ip: string) {
  return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80)/i.test(ip);
}

export async function lookup(ip: string | undefined, headers: Record<string, unknown> = {}): Promise<Geo> {
  const cfCity = headers["cf-ipcity"];
  if (typeof cfCity === "string" && cfCity) {
    return { city: cleanCity(cfCity), region: (headers["cf-region"] as string) || null, country: ((headers["cf-ipcountry"] as string) || "").slice(0, 2) || null };
  }
  if (!ip || !net.isIP(ip) || isPrivate(ip)) return NONE;
  readers ??= (async () => ({ v4: await open("dbip-city-ipv4.mmdb"), v6: await open("dbip-city-ipv6.mmdb") }))();
  const r = await readers;
  const rec = (net.isIPv4(ip) ? r.v4 : r.v6)?.get(ip) as Rec | null | undefined;
  if (!rec) return NONE;
  return { city: cleanCity(rec.city), region: rec.state1 || null, country: rec.country_code || null };
}
