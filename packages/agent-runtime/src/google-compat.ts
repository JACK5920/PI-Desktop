import { THINKING_LEVELS, type ThinkingLevel } from "@pi-desktop/shared";
import type { ModelConfig } from "./thinking-level.js";

const GOOGLE_WIRE_APIS = new Set(["google-generative-ai", "google-vertex"]);
const BASE_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
];
const PRO_LEVEL_MODEL_ID =
  /(?:^|[^a-z0-9])gemini-(?:3(?:\.\d+)?|(?:[4-9]|[1-9]\d+)(?:\.\d+)?)-pro(?:$|[^a-z0-9])/;
const PRO_LATEST_MODEL_ID = /(?:^|\/)gemini-pro-latest$/;
const GEMINI_3_LEVEL_MODEL_ID =
  /(?:^|[^a-z0-9])gemini-3(?:\.\d+)?-(?:pro|flash)(?:$|[^a-z0-9])/;
const GEMINI_4_PLUS_MODEL_ID =
  /(?:^|[^a-z0-9])gemini-(?:[4-9]|[1-9]\d+)(?:$|[^a-z0-9])/;
const GEMINI_LATEST_LEVEL_MODEL_ID = /(?:^|\/)gemini-(?:pro|flash(?:-lite)?)-latest$/;

function normalizeThinkingValue(value: unknown): ThinkingLevel | undefined {
  if (value === "none") return "off";
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as ThinkingLevel)
    : undefined;
}

function isGeminiProLevelId(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return PRO_LEVEL_MODEL_ID.test(id) || PRO_LATEST_MODEL_ID.test(id);
}

function isGeminiThinkingLevelId(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return (
    GEMINI_3_LEVEL_MODEL_ID.test(id) ||
    GEMINI_4_PLUS_MODEL_ID.test(id) ||
    GEMINI_LATEST_LEVEL_MODEL_ID.test(id)
  );
}

/**
 * Pin unsupported Google levels to null. pi-ai otherwise treats an omitted
 * base level as supported and can clamp an explicit `off` choice to Gemini
 * Pro's unsupported `minimal` level (or send a zero thinking budget).
 *
 * This intentionally changes only native Google wire APIs. Explicit model
 * mappings remain authoritative, and budget-token models keep their existing
 * behavior.
 */
export function googleThinkingLevelMap(
  model: Pick<
    ModelConfig,
    "reasoning" | "reasoningOptions" | "supportedThinkingLevels" | "thinkingLevelMap" | "compat"
  >,
  modelId: string,
  api: string,
): Partial<Record<ThinkingLevel, string | null>> | undefined {
  if (
    !GOOGLE_WIRE_APIS.has(api) ||
    model.reasoning !== true ||
    model.compat?.thinkingConfig === "budget"
  ) {
    return model.thinkingLevelMap;
  }

  const options = model.reasoningOptions ?? [];
  const hasEffort = options.some(
    (option) => option.type === "effort" && (option.values?.length ?? 0) > 0,
  );
  const hasBudget = options.some((option) => option.type === "budget_tokens");
  if (hasBudget && !hasEffort) return model.thinkingLevelMap;

  const map: Partial<Record<ThinkingLevel, string | null>> = {
    ...(model.thinkingLevelMap ?? {}),
  };
  let changed = false;
  const pinNull = (level: ThinkingLevel): void => {
    if (map[level] === undefined) {
      map[level] = null;
      changed = true;
    }
  };

  if (hasEffort && !hasBudget) {
    const published = new Set<ThinkingLevel>();
    for (const option of options) {
      if (option.type === "toggle") {
        published.add("off");
        published.add("medium");
      }
      for (const value of option.values ?? []) {
        const level = normalizeThinkingValue(value);
        if (level) published.add(level);
      }
    }
    const hasUsablePublished = [...published].some(
      (level) =>
        map[level] !== null &&
        (level === "xhigh" || level === "max" ? typeof map[level] === "string" : true),
    );
    if (hasUsablePublished) {
      for (const level of BASE_THINKING_LEVELS) {
        if (!published.has(level)) pinNull(level);
      }
    }
    return changed ? map : model.thinkingLevelMap;
  }

  const isProLevelId = isGeminiProLevelId(modelId);
  const isLevelModel =
    model.compat?.thinkingConfig === "level" ||
    isProLevelId ||
    isGeminiThinkingLevelId(modelId);
  if (!isLevelModel) return model.thinkingLevelMap;

  pinNull("off");
  if (isProLevelId) pinNull("minimal");
  if (model.supportedThinkingLevels?.length) {
    const hasUsableLevel = model.supportedThinkingLevels.some(
      (level) =>
        level !== "off" &&
        (!isProLevelId || level !== "minimal") &&
        map[level] !== null &&
        (level === "xhigh" || level === "max" ? typeof map[level] === "string" : true),
    );
    if (hasUsableLevel) {
      for (const level of BASE_THINKING_LEVELS) {
        if (!model.supportedThinkingLevels.includes(level)) pinNull(level);
      }
    }
  }
  return changed ? map : model.thinkingLevelMap;
}
