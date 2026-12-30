import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { readHostCoreSource } from "../apps/desktop/test/helpers/host-core-source.mjs";

test("JEV command includes the runtime test after the suite split", () => {
  const command = JSON.parse(readFileSync("package.json")).scripts["test:e2e:jev"];
  assert.match(command, /runtime\.plan-thinking\.test\.ts/);
  for (const file of command.match(/\S+\.test\.(?:ts|mjs)/g)) {
    assert.match(readFileSync(file, "utf8"), /jev/i);
  }
});

test("host source contracts include every extracted RPC handler", () => {
  const src = readHostCoreSource("rpc/mod.rs");
  for (const name of ["dispatch", "handshake_rpc", "session_read_params"]) {
    assert.ok(src.includes(readFileSync("crates/host-core/src/rpc/" + name + ".rs", "utf8")), name);
  }
});
