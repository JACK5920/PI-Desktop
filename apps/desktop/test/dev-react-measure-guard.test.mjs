import assert from "node:assert/strict";
import test from "node:test";
import {
  ENABLE_REACT_PERF_MEASURES_FLAG,
  installDevReactMeasureGuard,
  isReactDevToolsMeasure,
} from "../src/lib/dev-react-measure-guard.ts";

function fakePerformance() {
  const calls = [];
  const perf = {
    measure(...args) {
      calls.push([this, args]);
      return { name: args[0], count: args.length };
    },
  };
  return { perf, calls };
}

test("matches React DevTools tracks without suppressing unrelated measure calls", () => {
  assert.equal(isReactDevToolsMeasure("\u200bMessage", {
    start: 0, end: 1, detail: { devtools: { track: "Components \u269b" } },
  }), true);
  assert.equal(isReactDevToolsMeasure("Task", {
    start: 0, end: 1, detail: { devtools: { trackGroup: "Scheduler \u269b" } },
  }), true);
  assert.equal(isReactDevToolsMeasure("custom", {
    start: 0, end: 1, detail: { custom: true },
  }), false);
  assert.equal(isReactDevToolsMeasure("plain", "start"), false);
});

test("suppresses only React measures by default and restores the original method", () => {
  const { perf, calls } = fakePerformance();
  const original = perf.measure;
  const restore = installDevReactMeasureGuard(perf, {});
  try {
    assert.equal(perf.measure("\u200bTranscript", {
      start: 0, end: 2, detail: { devtools: { track: "Components \u269b" } },
    }), undefined);
    assert.deepEqual(perf.measure("application-work", "start", "end"), {
      name: "application-work", count: 3,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], perf);
  } finally {
    restore();
  }
  assert.equal(perf.measure, original);
});

test("supports explicit React performance-track opt-in and is idempotent", () => {
  const { perf, calls } = fakePerformance();
  const env = { [ENABLE_REACT_PERF_MEASURES_FLAG]: true };
  const firstRestore = installDevReactMeasureGuard(perf, env);
  const wrapped = perf.measure;
  const secondRestore = installDevReactMeasureGuard(perf, env);
  assert.equal(firstRestore, secondRestore);
  try {
    assert.deepEqual(perf.measure("\u200bTranscript", {
      start: 0, end: 2, detail: { devtools: { track: "Components \u269b" } },
    }), { name: "\u200bTranscript", count: 2 });
    assert.equal(calls.length, 1);
  } finally {
    firstRestore();
  }
  assert.notEqual(perf.measure, wrapped);
});
