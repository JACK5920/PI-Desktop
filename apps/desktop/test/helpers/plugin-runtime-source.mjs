import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The plugin runtime source was split into plugin-runtime.ts (PluginRuntime)
// and plugin-runtime-support.ts (top-level helpers, constants and types).
// Source-contract tests read this merged view so they keep covering both.
const here = dirname(fileURLToPath(import.meta.url));
const electronMain = join(here, "..", "..", "electron", "main");

export function readPluginRuntimeSource() {
  return ["plugin-runtime.ts", "plugin-runtime-support.ts"]
    .map((name) => readFileSync(join(electronMain, name), "utf8"))
    .join("\n");
}
