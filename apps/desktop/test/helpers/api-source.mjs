import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The renderer API source was split into apps/desktop/src/lib/api/*.ts with
// api.ts as the barrel. Source-contract tests that assert on the API surface
// read this merged view so they keep covering every method body.
const here = dirname(fileURLToPath(import.meta.url));
const libDir = join(here, "..", "..", "src", "lib");

export function readApiSource() {
  const parts = [join(libDir, "api.ts")];
  const apiDir = join(libDir, "api");
  for (const name of readdirSync(apiDir).sort()) {
    if (name.endsWith(".ts")) parts.push(join(apiDir, name));
  }
  return parts.map((file) => readFileSync(file, "utf8")).join("\n");
}
