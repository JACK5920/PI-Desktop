import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Source-contract tests read a host-core module together with its sibling
// tests.rs after the embedded #[cfg(test)] modules were moved out.
const here = dirname(fileURLToPath(import.meta.url));
const hostSrc = join(here, "..", "..", "..", "..", "crates", "host-core", "src");

export function readHostCoreSource(relPath) {
  const main = join(hostSrc, relPath);
  const parts = [readFileSync(main, "utf8")];
  const tests = main.replace(/\.rs$/, "/tests.rs");
  if (existsSync(tests)) parts.push(readFileSync(tests, "utf8"));
  return parts.join("\n");
}
