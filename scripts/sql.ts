import fs from "node:fs";
/* Split a .sql file into statements (no stored procedures in our files). */
export function statements(file: string): string[] {
  return fs.readFileSync(file, "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    .split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
}
