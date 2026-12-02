import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CONTEXT_WINDOW_PRESETS,
  MAX_OUTPUT_PRESETS,
  matchPresetIndex,
  presetsIncludingModelLimit,
} from "../src/lib/model-limit-presets.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("preset ladders carry the requested token values in ascending order", () => {
  assert.deepEqual(
    CONTEXT_WINDOW_PRESETS.map((preset) => preset.tokens),
    [128_000, 256_000, 312_000, 500_000, 1_000_000],
  );
  assert.deepEqual(
    CONTEXT_WINDOW_PRESETS.map((preset) => preset.label),
    ["128k", "256k", "312k", "500k", "1M"],
  );
  assert.deepEqual(
    MAX_OUTPUT_PRESETS.map((preset) => preset.tokens),
    [4_000, 8_000, 16_000, 32_000, 128_000],
  );
  assert.deepEqual(
    MAX_OUTPUT_PRESETS.map((preset) => preset.label),
    ["4k", "8k", "16k", "32k", "128k"],
  );
});

test("preset labels stay language-neutral tokens", () => {
  for (const preset of [...CONTEXT_WINDOW_PRESETS, ...MAX_OUTPUT_PRESETS]) {
    assert.match(preset.label, /^\d+(k|M)$/);
  }
});

test("matchPresetIndex highlights only an exact token count", () => {
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 128_000), 0);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 1_000_000), 4);
  assert.equal(matchPresetIndex(MAX_OUTPUT_PRESETS, 8_000), 1);
  // Free-form defaults (131,072 context / 8,192 output) and hand-typed
  // values keep every chip unhighlighted.
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 131_072), -1);
  assert.equal(matchPresetIndex(MAX_OUTPUT_PRESETS, 8_192), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, 0), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, null), -1);
  assert.equal(matchPresetIndex(CONTEXT_WINDOW_PRESETS, undefined), -1);
});

test("model catalog limits become exact selectable presets without replacing the generic ladder", () => {
  const format = (tokens) => `${tokens} tokens`;
  const presets = presetsIncludingModelLimit(CONTEXT_WINDOW_PRESETS, 196_608, format);

  assert.deepEqual(presets.map((preset) => preset.tokens), [
    128_000, 196_608, 256_000, 312_000, 500_000, 1_000_000,
  ]);
  assert.equal(presets[1].label, "196608 tokens");
  assert.equal(presets[1].source, "catalog");
  assert.equal(presetsIncludingModelLimit(CONTEXT_WINDOW_PRESETS, 256_000, format), CONTEXT_WINDOW_PRESETS);
});

test("invalid catalog limits do not create presets", () => {
  for (const value of [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(presetsIncludingModelLimit(CONTEXT_WINDOW_PRESETS, value, String), CONTEXT_WINDOW_PRESETS);
  }
});

test("both limit fields wire a preset ladder above their numeric input", async () => {
  const pane = await read("../src/components/settings/ModelSelectionPanes.tsx");
  // One ladder group per field, each chip applying its preset to the binding.
  assert.equal(pane.split("provider-limit-presets").length - 1, 2);
  assert.match(pane, /contextLimitPresets\.map\(\(preset, index\) =>/);
  assert.match(pane, /outputLimitPresets\.map\(\(preset, index\) =>/);
  assert.match(
    pane,
    /presetsIncludingModelLimit\(\s*CONTEXT_WINDOW_PRESETS,\s*publishedContextWindow/,
  );
  assert.match(
    pane,
    /presetsIncludingModelLimit\(\s*MAX_OUTPUT_PRESETS,\s*publishedMaxTokens/,
  );
  assert.match(pane, /contextWindow: preset\.tokens/);
  assert.match(pane, /maxTokens: preset\.tokens/);
  // The current value highlights (aria-pressed) via the shared match helper.
  assert.match(
    pane,
    /matchPresetIndex\(\s*contextLimitPresets,\s*binding\.contextWindow,\s*\)/,
  );
  assert.match(
    pane,
    /matchPresetIndex\(\s*outputLimitPresets,\s*binding\.maxTokens,\s*\)/,
  );
  // Chips reuse the thinking controls' segmented-track style.
  assert.match(pane, /"provider-thinking-chip",\s*on && "selected"/);
});

test("the preset track styles reuse the segmented-track tokens", async () => {
  const css = await read("../src/styles/model-config.css");
  assert.match(css, /\.provider-limit-presets \{/);
  assert.match(css, /grid-template-columns: repeat\(auto-fit, minmax\(42px, 1fr\)\)/);
});
