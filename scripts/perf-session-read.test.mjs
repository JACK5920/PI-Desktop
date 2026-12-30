import assert from "node:assert/strict";
import test from "node:test";
import { collectTiming } from "./perf-session-read.mjs";

const line = id => "pi.rpc.lock_timing method=session.get probe=" + id +
  " wait_ms=1.000 read_ms=2.000 decorate_ms=3.000 total_ms=6.000";

test("probes preserve over 50 requests, ignore warmups and group out of order", () => {
  const groups = ["warmup", ...Array(60).fill("serial"), "batch"];
  const stderr = groups.map((_, i) => line(i)).reverse().join("\n");
  const timing = collectTiming(stderr, groups);
  assert.equal(timing.serial.total.count, 60);
  assert.equal(timing.batch.wait.p95Ms, 1);
  assert.equal(timing.serial.decorate.p50Ms, 3);
  assert.equal(timing.warmup, undefined);
});

test("missing, malformed, repeated and unknown probes fail closed", () => {
  for (const sample of ["", line(1), line(0) + "\n" + line(0), line(0).replace("2.000","NaN")]) {
    assert.throws(() => collectTiming(sample, ["serial"]), /probe/);
  }
});
