import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-architecture.mjs", import.meta.url));

// Every frozen hotspot must exist for the check to pass; tests create them
// empty and only grow the one under test.
const HOTSPOTS = [
  "packages/agent-runtime/src/runtime-internal.ts",
  "apps/desktop/src/components/use-sidebar-resize.ts",
  "crates/host-core/src/rpc/session_read_timing.rs",
  "apps/desktop/electron/main/plugin-runtime-internal.ts",
  "apps/desktop/electron/main/plugin-runtime-dispatch.ts",
  "apps/desktop/electron/main/plugin-host-interface.ts",
  "apps/desktop/electron/main/plugin-host-files.ts",
  "apps/desktop/electron/main/plugin-host-system.ts",
  "apps/desktop/electron/main/index.ts",
  "apps/desktop/src/stores/app-store.ts",
  "apps/desktop/src/components/Composer.tsx",
  "apps/desktop/src/components/Sidebar.tsx",
  "apps/desktop/src/components/sidebar-helpers.ts",
  "apps/desktop/src/lib/api.ts",
  "apps/desktop/src/lib/api/shared.ts",
  "apps/desktop/src/lib/api/app-session.ts",
  "apps/desktop/src/lib/api/settings-engine.ts",
  "apps/desktop/src/lib/api/providers-projects.ts",
  "apps/desktop/src/lib/api/plugins-market.ts",
  "apps/desktop/src/lib/api/browser-window-events.ts",
  "apps/desktop/electron/main/plugin-runtime.ts",
  "apps/desktop/electron/main/plugin-runtime-support.ts",
  "apps/desktop/electron/main/plugin-runtime-lifecycle.ts",
  "apps/desktop/electron/main/bootstrap/window.ts",
  "apps/desktop/electron/main/omp/rpc-runtime.ts",
  "packages/agent-runtime/src/runtime.ts",
  "packages/agent-runtime/src/runtime-support.ts",
  "packages/agent-runtime/src/runtime-extensions.ts",
  "packages/agent-runtime/src/runtime-compaction.ts",
  "packages/agent-runtime/src/runtime-compaction-checkpoint.ts",
  "packages/agent-runtime/src/runtime-subagent-tools.ts",
  "packages/agent-runtime/src/runtime-tool-definitions.ts",
  "packages/agent-runtime/src/runtime-delegations.ts",
  "packages/agent-runtime/src/runtime-delegation-resume.ts",
  "packages/agent-runtime/src/runtime-events.ts",
  "packages/agent-runtime/src/runtime-recovery.ts",
  "packages/agent-runtime/src/runtime-tool-catalog.ts",
  "packages/agent-runtime/src/runtime-tool-parameters.ts",
  "packages/agent-runtime/src/runtime.projection-transcript.test.ts",
  "packages/agent-runtime/src/runtime.configuration.test.ts",
  "packages/agent-runtime/src/runtime.plan-thinking.test.ts",
  "packages/agent-runtime/src/runtime.history-events.test.ts",
  "packages/agent-runtime/src/runtime.compaction.test.ts",
  "packages/agent-runtime/src/runtime.subagents.test.ts",
  "packages/agent-runtime/src/runtime.compaction-tail.test.ts",
  "packages/agent-runtime/src/runtime.ui-transport.test.ts",
  "packages/agent-runtime/src/native-pi-session.ts",
  "crates/host-core/src/rpc/mod.rs",
  "crates/host-core/src/rpc/dispatch.rs",
  "crates/host-core/src/rpc/handshake_rpc.rs",
  "crates/host-core/src/rpc/tools_execute_rpc.rs",
  "crates/host-core/src/rpc/plans_rpc.rs",
  "crates/host-core/src/rpc/plugin_session_rpc.rs",
  "crates/host-core/src/rpc/session_rpc.rs",
  "crates/host-core/src/rpc/session_read_params.rs",
  "crates/host-core/src/rpc/plugins_rpc.rs",
  "crates/host-core/src/rpc/settings_projects_rpc.rs",
  "crates/host-core/src/rpc/operations_rpc.rs",
  "crates/host-core/src/rpc/tests.rs",
  "crates/host-core/src/sessions.rs",
  "crates/host-core/src/sessions/tests.rs",
  "crates/host-core/src/tools/mod.rs",
  "crates/host-core/src/tools/tests.rs",
  "crates/host-core/src/transcripts.rs",
];

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), "arch-check-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  return dir;
}

function writeFile(dir, relPath, content = "") {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function seedHotspots(dir, omit = []) {
  for (const relPath of HOTSPOTS) {
    if (omit.includes(relPath)) continue;
    writeFile(dir, relPath, "\n");
  }
}

function runCheck(cwd, extra = []) {
  try {
    const stdout = execFileSync("node", [script, ...extra], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      code: error.status ?? 1,
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? "",
    };
  }
}

test("passes when every frozen hotspot is at or below its ceiling", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir);
    const result = runCheck(dir);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Frozen hotspot ceilings/);
    assert.match(result.stdout, /Architecture check passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when an existing hotspot grows past its ceiling", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir);
    writeFile(
      dir,
      "packages/agent-runtime/src/runtime.ts",
      "x\n".repeat(3_351),
    );
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /packages\/agent-runtime\/src\/runtime\.ts \(3351 LOC\) exceeds its frozen hotspot ceiling of 3350 LOC \(grew by 1\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when a frozen hotspot is removed or renamed without updating the list", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir, ["apps/desktop/src/lib/api.ts"]);
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /apps\/desktop\/src\/lib\/api\.ts is a frozen hotspot but is missing/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("still rejects a new TypeScript file above the 800 LOC budget", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir);
    writeFile(dir, "README.md", "# test\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFile(
      dir,
      "packages/agent-runtime/src/new-big.ts",
      "export const x = 1;\n".repeat(801),
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "add big file"]);
    const result = runCheck(dir, ["--base", base]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      /new-big\.ts \(801 LOC\) is a new TypeScript source file over 800 LOC/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit invalid bases cannot silently fall back to another revision", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir);
    const result = runCheck(dir, ["--base", "missing-base"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /base .*unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ratchet the previous size and reject unbounded exemptions and renderer imports", () => {
  const dir = initRepo();
  try {
    seedHotspots(dir);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    writeFile(dir, "apps/desktop/src/components/Sidebar.tsx", "x\nx\n");
    writeFile(dir, "apps/desktop/electron/main/test.ts", 'import { foo } from "../../src/lib/private";');
    writeFile(dir, "docs/architecture/allowlist.json", JSON.stringify({ typescript: {
      "apps/desktop/electron/main/test.ts": "temporary",
    }}));
    const result = runCheck(dir, ["--base", "HEAD"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Sidebar.tsx.*baseline/);
    assert.match(result.stderr, /imports renderer/);
    assert.match(result.stderr, /unbounded exemption/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
