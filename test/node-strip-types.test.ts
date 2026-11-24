import { describe, it, expect } from "vitest";
import { stripTypeScriptTypes } from "node:module";
import fs from "node:fs";
import path from "node:path";

/* The live server runs the .ts sources through Node's type stripping
   (no compile step). Syntax that needs a real compile (constructor
   parameter properties, enums, namespaces) crashes the API at startup
   even though vitest runs it fine. This test fails first instead. */
function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("API sources run under Node type stripping (live server)", () => {
  const root = path.join(__dirname, "..");
  for (const f of [...tsFiles(path.join(root, "src")), ...tsFiles(path.join(root, "scripts"))]) {
    it(path.relative(root, f), () => {
      expect(() => stripTypeScriptTypes(fs.readFileSync(f, "utf8"), { mode: "strip" })).not.toThrow();
    });
  }
});
