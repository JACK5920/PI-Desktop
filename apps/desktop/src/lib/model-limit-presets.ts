/**
 * Preset ladders for the model binding's context-window and max-output
 * fields (Settings → Agent → a model's Advanced sheet, #202). Clicking a
 * preset writes the token count into the numeric input; the input stays
 * hand-editable, and the chip matching the current value highlights.
 */

export type LimitPreset = {
  label: string;
  tokens: number;
  /** This stop is the model directory's exact published value. */
  source?: "catalog";
};

export const CONTEXT_WINDOW_PRESETS: readonly LimitPreset[] = [
  { label: "128k", tokens: 128_000 },
  { label: "256k", tokens: 256_000 },
  { label: "312k", tokens: 312_000 },
  { label: "500k", tokens: 500_000 },
  { label: "1M", tokens: 1_000_000 },
];

export const MAX_OUTPUT_PRESETS: readonly LimitPreset[] = [
  { label: "4k", tokens: 4_000 },
  { label: "8k", tokens: 8_000 },
  { label: "16k", tokens: 16_000 },
  { label: "32k", tokens: 32_000 },
  { label: "128k", tokens: 128_000 },
];

/**
 * Keep the familiar preset ladder, but add the model directory's precise limit
 * when it is not already one of the common values. The numeric field remains
 * editable; this is a one-click way to choose the model's published limit.
 */
export function presetsIncludingModelLimit(
  presets: readonly LimitPreset[],
  modelLimit: number | null | undefined,
  formatLabel: (tokens: number) => string = (tokens) => String(tokens),
): readonly LimitPreset[] {
  if (
    typeof modelLimit !== "number" ||
    !Number.isSafeInteger(modelLimit) ||
    modelLimit <= 0
  ) {
    return presets;
  }
  const tokens = modelLimit;
  if (presets.some((preset) => preset.tokens === tokens)) return presets;
  const label = formatLabel(tokens).trim();
  if (!label) return presets;
  return [...presets, { label, tokens, source: "catalog" as const }].sort(
    (left, right) => left.tokens - right.tokens,
  );
}

/** Index of the preset whose token count equals `value`; -1 when none does. */
export function matchPresetIndex(
  presets: readonly LimitPreset[],
  value: number | null | undefined,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return -1;
  }
  return presets.findIndex((preset) => preset.tokens === value);
}
