import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Source-contract tests read a host-core module together with its sibling
// tests.rs after the embedded #[cfg(test)] modules were moved out. The rpc
// module was split into per-domain handler files, so rpc/mod.rs is read with
// the files that were extracted from it.
const here = dirname(fileURLToPath(import.meta.url));
const hostSrc = join(here, "..", "..", "..", "..", "crates", "host-core", "src");
const RPC_SPLIT_FILES = [
  "dispatch.rs",
  "handshake_rpc.rs",
  "session_read_params.rs",
  "operations_rpc.rs",
  "plans_rpc.rs",
  "plugin_session_rpc.rs",
  "plugins_rpc.rs",
  "session_rpc.rs",
  "settings_projects_rpc.rs",
  "tools_execute_rpc.rs",
];

export function readHostCoreSource(relPath) {
  const main = join(hostSrc, relPath);
  const parts = [readFileSync(main, "utf8")];
  const tests = main.replace(/\.rs$/, "/tests.rs");
  if (existsSync(tests)) parts.push(readFileSync(tests, "utf8"));
  if (relPath === "rpc/mod.rs") {
    const dir = join(hostSrc, "rpc");
    for (const name of RPC_SPLIT_FILES) parts.push(readFileSync(join(dir, name), "utf8"));
  }
  return parts.join("\n");
}
