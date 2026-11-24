import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (!specifier.endsWith(".js") || !context.parentURL) return nextResolve(specifier, context);
  const jsPath = fileURLToPath(new URL(specifier, context.parentURL));
  const tsPath = jsPath.replace(/\.js$/, ".ts");
  if (!existsSync(tsPath)) return nextResolve(specifier, context);
  return { url: pathToFileURL(tsPath).href, shortCircuit: true };
}
