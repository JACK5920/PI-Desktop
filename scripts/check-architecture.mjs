#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";

const root = process.cwd();
const sourceRoots = ["apps", "packages", "crates", "scripts"];
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx", ".rs"]);
const excludedSegments = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "release",
  "target",
  "coverage",
]);

const limits = {
  mainIndex: {
    path: "apps/desktop/electron/main/index.ts",
    max: 1_500,
  },
  appStore: {
    path: "apps/desktop/src/stores/app-store.ts",
    max: 1_000,
  },
  newTypeScript: {
    extension: ".ts/.tsx",
    max: 800,
  },
  rust: {
    extension: ".rs",
    max: 1_000,
  },
};

// Frozen growth ceilings for existing hotspots. These files may shrink, never
// grow: a split lowers the ceiling for the next change instead of reopening
// the budget. When one is split or renamed, update this list in the same
// change so the protection follows the responsibility, not the old path.
const hotspotCeilings = {
  "packages/agent-runtime/src/runtime.ts": 3_361,
  "packages/agent-runtime/src/runtime-extensions.ts": 451,
  "packages/agent-runtime/src/runtime-compaction.ts": 667,
  "packages/agent-runtime/src/runtime-compaction-checkpoint.ts": 451,
  "packages/agent-runtime/src/runtime-subagent-tools.ts": 689,
  "packages/agent-runtime/src/runtime-tool-definitions.ts": 520,
  "packages/agent-runtime/src/runtime-delegations.ts": 437,
  "packages/agent-runtime/src/runtime-delegation-resume.ts": 414,
  "packages/agent-runtime/src/runtime-events.ts": 756,
  "packages/agent-runtime/src/runtime-recovery.ts": 424,
  "packages/agent-runtime/src/runtime-tool-catalog.ts": 772,
  "packages/agent-runtime/src/runtime-tool-parameters.ts": 134,
  "packages/agent-runtime/src/runtime-support.ts": 1_958,
  "apps/desktop/electron/main/plugin-runtime.ts": 4_902,
  "apps/desktop/electron/main/plugin-runtime-support.ts": 1_660,
  "apps/desktop/electron/main/plugin-runtime-lifecycle.ts": 717,
  "apps/desktop/src/components/Sidebar.tsx": 2_816,
  "apps/desktop/src/components/sidebar-helpers.ts": 112,
  "apps/desktop/src/components/Composer.tsx": 915,
  "apps/desktop/src/lib/api.ts": 14,
  "apps/desktop/src/lib/api/shared.ts": 927,
  "apps/desktop/src/lib/api/app-session.ts": 694,
  "apps/desktop/src/lib/api/settings-engine.ts": 678,
  "apps/desktop/src/lib/api/providers-projects.ts": 666,
  "apps/desktop/src/lib/api/plugins-market.ts": 657,
  "apps/desktop/src/lib/api/browser-window-events.ts": 636,
  "packages/agent-runtime/src/runtime.projection-transcript.test.ts": 1_666,
  "packages/agent-runtime/src/runtime.configuration.test.ts": 2_306,
  "packages/agent-runtime/src/runtime.plan-thinking.test.ts": 2_687,
  "packages/agent-runtime/src/runtime.history-events.test.ts": 2_681,
  "packages/agent-runtime/src/runtime.compaction.test.ts": 2_383,
  "packages/agent-runtime/src/runtime.subagents.test.ts": 2_787,
  "packages/agent-runtime/src/runtime.compaction-tail.test.ts": 1_963,
  "packages/agent-runtime/src/runtime.ui-transport.test.ts": 1_601,
  "crates/host-core/src/rpc/mod.rs": 2_192,
  "crates/host-core/src/rpc/dispatch.rs": 83,
  "crates/host-core/src/rpc/handshake_rpc.rs": 50,
  "crates/host-core/src/rpc/operations_rpc.rs": 842,
  "crates/host-core/src/rpc/settings_projects_rpc.rs": 539,
  "crates/host-core/src/rpc/plugins_rpc.rs": 457,
  "crates/host-core/src/rpc/session_rpc.rs": 859,
  "crates/host-core/src/rpc/session_read_params.rs": 60,
  "crates/host-core/src/rpc/plugin_session_rpc.rs": 197,
  "crates/host-core/src/rpc/plans_rpc.rs": 513,
  "crates/host-core/src/rpc/tools_execute_rpc.rs": 862,
  "crates/host-core/src/sessions.rs": 4_676,
  "crates/host-core/src/tools/mod.rs": 3_296,
  "crates/host-core/src/rpc/tests.rs": 5_652,
  "crates/host-core/src/sessions/tests.rs": 4_823,
  "crates/host-core/src/tools/tests.rs": 2_730,
  "crates/host-core/src/transcripts.rs": 2_912,
  "apps/desktop/electron/main/bootstrap/window.ts": 2_313,
  "apps/desktop/electron/main/omp/rpc-runtime.ts": 2_286,
  "packages/agent-runtime/src/native-pi-session.ts": 1_432,
};

function git(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function isSourcePath(filePath) {
  const segments = filePath.split("/");
  if (
    segments.some((segment) => excludedSegments.has(segment)) ||
    !sourceRoots.some(
      (sourceRoot) => filePath === sourceRoot || filePath.startsWith(sourceRoot + "/"),
    )
  ) {
    return false;
  }
  return sourceExtensions.has(extname(filePath));
}

function trackedSourceFiles() {
  return git(["ls-files", "-co", "--exclude-standard"])
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath);
}

function locFor(filePath) {
  const text = readFileSync(resolve(root, filePath), "utf8");
  const newlineCount = (text.match(/\n/g) || []).length;
  return newlineCount + (text.length > 0 && !text.endsWith("\n") ? 1 : 0);
}

function collectMetrics(filePaths) {
  return filePaths
    .map((path) => ({ path, loc: locFor(path) }))
    .sort((left, right) => right.loc - left.loc || left.path.localeCompare(right.path));
}

function parseArgs() {
  const args = process.argv.slice(2);
  let base = process.env.ARCHITECTURE_BASE || "main";
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--base") {
      base = args[index + 1];
      index += 1;
    }
  }
  return { base };
}

function revisionExists(revision) {
  try {
    git(["rev-parse", "--verify", revision]);
    return true;
  } catch {
    return false;
  }
}

function fallbackBase() {
  try {
    return git(["rev-parse", "HEAD^"]);
  } catch {
    return null;
  }
}

function addedSourceFiles(base) {
  if (!base) return [];
  return git(["diff", "--name-only", "--diff-filter=A", base + "...HEAD"])
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath);
}

function readAllowlist() {
  const path = resolve(root, "docs/architecture/allowlist.json");
  if (!existsSync(path)) return { typescript: {}, rust: {} };
  const value = JSON.parse(readFileSync(path, "utf8"));
  return {
    typescript: value.typescript || {},
    rust: value.rust || {},
  };
}

function allowlistReason(entries, path) {
  const value = entries[path];
  if (typeof value === "string") return value;
  if (value && typeof value.reason === "string") return value.reason;
  return null;
}

function formatEntry(entry) {
  return entry.path + " (" + entry.loc + " LOC)";
}

const { base: requestedBase } = parseArgs();
const base = revisionExists(requestedBase) ? requestedBase : fallbackBase();
if (requestedBase && requestedBase !== base) {
  console.warn(
    "Architecture base " +
      requestedBase +
      " is unavailable; comparing added files with " +
      (base || "no base") +
      ".",
  );
}

const metrics = collectMetrics(trackedSourceFiles());
const byPath = new Map(metrics.map((entry) => [entry.path, entry]));
const allowlist = readAllowlist();
const failures = [];

const counts = new Map([
  [">500", metrics.filter((entry) => entry.loc > 500).length],
  [">1000", metrics.filter((entry) => entry.loc > 1_000).length],
  [">2000", metrics.filter((entry) => entry.loc > 2_000).length],
]);

for (const { path, max } of [limits.mainIndex, limits.appStore]) {
  const entry = byPath.get(path);
  if (!entry) {
    failures.push(path + " is missing");
  } else if (entry.loc > max) {
    failures.push(path + " is " + entry.loc + " LOC; maximum is " + max);
  }
}

const largeRust = metrics.filter(
  (entry) => extname(entry.path) === ".rs" && entry.loc > limits.rust.max,
);
for (const entry of largeRust) {
  if (!allowlistReason(allowlist.rust, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " exceeds the Rust limit; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

const addedFiles = addedSourceFiles(base);
const largeNewTypeScript = addedFiles
  .map((path) => byPath.get(path))
  .filter(
    (entry) =>
      entry &&
      [".ts", ".tsx"].includes(extname(entry.path)) &&
      entry.loc > limits.newTypeScript.max &&
      !entry.path.endsWith(".d.ts"),
  );
for (const entry of largeNewTypeScript) {
  if (!allowlistReason(allowlist.typescript, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " is a new TypeScript source file over " +
        limits.newTypeScript.max +
        " LOC; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

// Hotspot ceilings apply to existing files on every run, not only to new
// files: this is the part the previous new-file-only check left unguarded.
for (const [hotspotPath, max] of Object.entries(hotspotCeilings)) {
  const entry = byPath.get(hotspotPath);
  if (!entry) {
    failures.push(
      hotspotPath +
        " is a frozen hotspot but is missing; update hotspotCeilings in scripts/check-architecture.mjs when it is split or renamed",
    );
    continue;
  }
  if (entry.loc > max) {
    failures.push(
      formatEntry(entry) +
        " exceeds its frozen hotspot ceiling of " +
        max +
        " LOC (grew by " +
        (entry.loc - max) +
        ")",
    );
  }
}

console.log("Architecture metrics");
console.log("Source files: " + metrics.length);
console.log("Total LOC: " + metrics.reduce((total, entry) => total + entry.loc, 0));
console.log("");
console.log("Largest 30 source files");
for (const entry of metrics.slice(0, 30)) {
  console.log("  " + formatEntry(entry));
}
console.log("");
console.log("LOC thresholds");
for (const threshold of [">500", ">1000", ">2000"]) {
  console.log("  " + threshold + ": " + counts.get(threshold));
}
console.log("");
console.log("Enforced limits");
console.log(
  "  " +
    limits.mainIndex.path +
    ": " +
    byPath.get(limits.mainIndex.path)?.loc +
    " / " +
    limits.mainIndex.max,
);
console.log(
  "  " +
    limits.appStore.path +
    ": " +
    byPath.get(limits.appStore.path)?.loc +
    " / " +
    limits.appStore.max,
);
console.log("  New TS/TSX limit: " + limits.newTypeScript.max + " LOC");
console.log("  Rust limit: " + limits.rust.max + " LOC");
console.log(
  "  Rust exemptions: " +
    largeRust.filter((entry) => allowlistReason(allowlist.rust, entry.path)).length,
);
console.log(
  "  New TS/TSX files checked: " +
    (base ? addedFiles.length : "skipped; no usable base"),
);
console.log("");
console.log("Frozen hotspot ceilings");
for (const [hotspotPath, max] of Object.entries(hotspotCeilings)) {
  const entry = byPath.get(hotspotPath);
  const current = entry ? entry.loc : "missing";
  const note =
    entry && entry.loc < max
      ? " (can be lowered to " + entry.loc + ")"
      : "";
  console.log("  " + hotspotPath + ": " + current + " / " + max + note);
}

if (largeNewTypeScript.length > 0) {
  console.log("");
  console.log("New large TS/TSX files");
  for (const entry of largeNewTypeScript) console.log("  " + formatEntry(entry));
}

if (failures.length > 0) {
  console.error("");
  console.error("Architecture check failed");
  for (const failure of failures) console.error("  " + failure);
  process.exitCode = 1;
} else {
  console.log("");
  console.log("Architecture check passed");
}
