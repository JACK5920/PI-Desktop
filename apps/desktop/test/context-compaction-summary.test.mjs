import assert from "node:assert/strict";
import test from "node:test";
import { readCompactionSummary } from "../src/components/context-compaction-summary.mjs";

test("reads the requested summary from a compaction chain", () => {
  assert.equal(readCompactionSummary({ compactions: [
    { id: "old", summary: "Earlier summary" },
    { id: "new", summary: "Latest summary" },
  ] }, "new"), "Latest summary");
});

test("supports hosts that return only the newest compaction", () => {
  assert.equal(readCompactionSummary({ compaction: { id: "new", summary: "Newest summary" } }, "new"), "Newest summary");
});

test("does not expose a different checkpoint summary or a blank marker", () => {
  assert.equal(readCompactionSummary({ compactions: [{ id: "other", summary: "Not this one" }] }, "new"), null);
  assert.equal(readCompactionSummary({ compaction: { id: "new", summary: "  " } }, "new"), null);
});
