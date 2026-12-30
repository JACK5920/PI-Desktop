import test from "node:test";
import assert from "node:assert/strict";
import { commandFields, nativeRoster, forkEntry, sessionKey } from "../electron/main/ipc/omp-input.ts";

test("OMP IPC input preserves valid fields and rejects malformed session and command shapes", () => {
  assert.equal(sessionKey({ sessionId: "chat" }), "chat");
  for (const value of [null, [], { sessionId: 3 }, { sessionId: "  " }]) assert.equal(sessionKey(value), "");
  assert.deepEqual(commandFields(undefined), {});
  assert.deepEqual(commandFields({ fromByte: 0 }), { fromByte: 0 });
  for (const value of [true, [], 0, "text"]) assert.throws(() => commandFields(value), /fields/);
});

test("only identified agents and valid native message nodes reach the adapter", () => {
  const agent = { id: "child", status: "running" };
  assert.deepEqual(nativeRoster([null, 2, {}, { id: " " }, agent]), [agent]);
  const entry = { id: "node", message: { role: "assistant" } };
  let tree = [{ entry }];
  for (let i = 0; i < 12000; i++) tree = [{ children: tree }];
  assert.equal(forkEntry(tree, "node"), entry);
  assert.equal(forkEntry(tree, "stale"), null);
  assert.equal(forkEntry([{ entry: { id: "bad", message: "broken" } }], "bad"), null);
  const cycle = {};
  cycle.children = [cycle];
  assert.equal(forkEntry([cycle], "missing"), null);
});
