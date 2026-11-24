// TechnoX API entry for the Hostinger (LiteSpeed lsnode) runner.
// The runner require()s this file and only honours the FIRST listen()
// call per process, which must happen within ~3 seconds of start.
// So this file builds the Fastify app and calls app.listen() directly
// on API_PORT (4000) -- no placeholder server, no extra binds, and no
// routing hack. TypeScript sources are loaded through hooks.mjs
// (Node type stripping + a .js -> .ts resolve hook), so no tsx/npx
// is needed. This file IS part of the deploy zip (api/server.js, kept
// in the repo): each deploy re-extracts the zip, so keep it in the
// repo and in the zip — never only on the server.
import { register } from "node:module";

const bootTime = Date.now();
console.log("[server.js] starting API (direct listen) via hooks.mjs");

let apiReady = false;
let loading = false;
let hooksRegistered = false;
let registerAttempts = 0;

console.log("[server.js] env PORT=" + JSON.stringify(process.env.PORT) + " API_PORT=" + process.env.API_PORT);

/* F-12 (QA-3): an uncaught exception used to be logged and the process
   kept running in an unknown state. Exit loudly instead — the lsnode
   runner restarts the app, which is the only safe recovery. Same for
   an unhandled rejection. */
process.on("uncaughtException", (err) => {
  console.error("[server.js] uncaughtException — exiting for a clean restart:", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("[server.js] unhandledRejection — exiting for a clean restart:", reason);
  process.exit(1);
});
process.on("exit", (code) => {
  console.log("[server.js] exit code=" + code + " apiReady=" + apiReady + " uptimeMs=" + (Date.now() - bootTime));
});
/* Tester #32 (22 Nov 2026): graceful shutdown. On SIGTERM/SIGINT
   (redeploy, restart) the server stops taking new requests, lets
   in-flight ones finish (Fastify close waits for them), closes the
   socket.io server and the MySQL pool, then exits. A 10 s cap
   guarantees the process still exits if something hangs. */
let liveApp = null;
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[server.js] " + signal + " received apiReady=" + apiReady + " — graceful shutdown");
  const hardExit = setTimeout(() => { console.error("[server.js] shutdown timed out after 10s — forcing exit"); process.exit(0); }, 10_000);
  hardExit.unref?.();
  try {
    if (liveApp) await liveApp.close();
    console.log("[server.js] http closed");
  } catch (err) { console.error("[server.js] app.close failed:", err); }
  try {
    if (apiReady) { const db = await import("./src/db.ts"); await db.closePool?.(); console.log("[server.js] db pool closed"); }
  } catch (err) { console.error("[server.js] closePool failed:", err); }
  process.exit(0);
}
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });

// ---- Real app: register the TS hook, stage the modules, build Fastify
// and call app.listen() directly (the one listen() this runner allows). ----
function tryRegister() {
  if (hooksRegistered) return true;
  registerAttempts++;
  try {
    register("./hooks.mjs", import.meta.url);
    hooksRegistered = true;
    console.log("[server.js] hooks registered (attempt " + registerAttempts + ")");
    return true;
  } catch (err) {
    console.error("[server.js] register() failed (attempt " + registerAttempts + "):", err);
    return false;
  }
}

/* F-12 (QA-3): route files are AUTO-DISCOVERED from src/routes instead
   of a hand-kept STAGES list — a new route file used to be silently
   skipped from staging (and a typo'd entry crashed boot) because the
   list drifted from the directory. Staging is only a warm-up for the
   lsnode 3-second listen window; the real registration happens in
   src/server.ts (buildServer imports every route module itself), so a
   file missing here costs warm-up time, never a route. Core modules
   still stage first, in dependency order. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CORE_STAGES = [
  "./src/config.ts",
  "./src/lib/errors.ts",
  "./src/lib/realtime.ts",
  "./src/lib/settle.ts",
  "./src/db.ts",
];
function discoverRouteStages() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "src", "routes");
  return fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort().map((f) => `./src/routes/${f}`);
}
const STAGES = [...CORE_STAGES, ...discoverRouteStages(), "./src/server.ts"];

async function startRealApp() {
  if (apiReady || loading) return;
  loading = true;
  try {
    if (!hooksRegistered && !tryRegister()) {
      console.log("[server.js] hooks not ready, will retry");
      setTimeout(startRealApp, 2000);
      return;
    }
    const start = bootTime;
    for (const mod of STAGES) {
      console.log("[server.js] staging " + mod);
      await import(mod);
      console.log("[server.js] staged OK " + mod + " +" + (Date.now() - start) + "ms");
    }
    const serverModule = await import("./src/server.ts");
    const app = await serverModule.buildServer();
    liveApp = app;
    console.log("[server.js] built app, server.listening=" + app.server.listening);
    await app.ready();
    const address = await app.listen({ port: Number(process.env.API_PORT || 4000), host: "0.0.0.0" });
    apiReady = true;
    console.log("[server.js] API ready (direct listen) " + address);
    // Warm the DB pool so the first public request does not pay the
    // first-connection cost. Hard 8s timeout: a hanging query must
    // log, not hang silently.
    setTimeout(async () => {
      console.log("[server.js] db probe starting");
      try {
        const db = await import("./src/db.ts");
        const t0 = Date.now();
        const probe = db.q("SELECT 1 AS one");
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("db probe timeout after 8000ms")), 8000));
        await Promise.race([probe, timeout]);
        console.log("[server.js] db probe OK in " + (Date.now() - t0) + "ms");
      } catch (err) {
        console.error("[server.js] db probe FAILED:", err);
      }
    }, 1000);
  } catch (err) {
    console.error("[server.js] startRealApp failed:", err);
  } finally {
    loading = false;
  }
}

startRealApp();
setInterval(() => {
  if (!apiReady) startRealApp();
}, 30000);
setInterval(() => {
  console.log("[server.js] heartbeat loading=" + loading + " apiReady=" + apiReady + " hooks=" + hooksRegistered + " t=" + (Date.now() - bootTime) + "ms");
}, 10000);
