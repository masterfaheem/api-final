import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/* Downloads the free DB-IP city database (CC BY 4.0) from npm into data/geoip.
   Re-run monthly to refresh. */
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../data/geoip");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "geoip-"));
console.log("downloading @ip-location-db/dbip-city-mmdb (about 60 MB compressed)...");
const file = execSync("npm pack @ip-location-db/dbip-city-mmdb --silent", { cwd: tmp }).toString().trim().split("\n").pop()!;
execSync(`tar -xzf "${file}"`, { cwd: tmp });
fs.mkdirSync(out, { recursive: true });
for (const f of ["dbip-city-ipv4.mmdb", "dbip-city-ipv6.mmdb", "DBIP-LICENSE"]) fs.copyFileSync(path.join(tmp, "package", f), path.join(out, f));
fs.rmSync(tmp, { recursive: true, force: true });
console.log("saved to", out);
