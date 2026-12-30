import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The plugin runtime source was split into plugin-runtime.ts (PluginRuntime),
// plugin-runtime-support.ts (top-level helpers, constants and types) and
// plugin-runtime-lifecycle.ts (load/unload/service lifecycle).
// Source-contract tests read this merged view so they keep covering them all.
const here = dirname(fileURLToPath(import.meta.url));
const electronMain = join(here, "..", "..", "electron", "main");

export function readPluginRuntimeSource() {
  return ["plugin-runtime.ts", "plugin-runtime-support.ts", "plugin-runtime-lifecycle.ts",
    "plugin-runtime-dispatch.ts", "plugin-host-interface.ts", "plugin-host-files.ts", "plugin-host-system.ts"]
    .map((name) => readFileSync(join(electronMain, name), "utf8"))
    .join("\n");
}
