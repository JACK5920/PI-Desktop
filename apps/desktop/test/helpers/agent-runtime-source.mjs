import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The agent runtime source was split into runtime.ts (DesktopAgentRuntime),
// runtime-support.ts (top-level helpers, constants and types),
// runtime-extensions.ts (extension bridge hooks), runtime-compaction.ts
// (compaction execution), runtime-compaction-checkpoint.ts (checkpoint
// build/persist/install), runtime-subagent-tools.ts (subagent tool
// definitions), runtime-tool-definitions.ts (tool builders and batch guards)
// runtime-delegations.ts (delegation lifecycle) and runtime-delegation-resume.ts
// (delegation resume and model resolution) and runtime-events.ts (agent event
// handling) and runtime-recovery.ts (provider/turn recovery). Source-contract
// tests
// read this merged view so they keep covering the whole runtime module.
const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = join(here, "..", "..", "..", "..", "packages", "agent-runtime", "src");

export function readAgentRuntimeSource() {
  return [
    "runtime.ts",
    "runtime-support.ts",
    "runtime-extensions.ts",
    "runtime-compaction.ts",
    "runtime-compaction-checkpoint.ts",
    "runtime-subagent-tools.ts",
    "runtime-tool-definitions.ts",
    "runtime-delegations.ts",
    "runtime-delegation-resume.ts",
    "runtime-events.ts",
    "runtime-recovery.ts",
  ]
    .map((name) => readFileSync(join(runtimeDir, name), "utf8"))
    .join("\n");
}
