import { describe, expect, it } from "vitest";
import { googleThinkingLevelMap } from "./google-compat.js";
import type { ModelConfig } from "./thinking-level.js";

const model = (overrides: Partial<ModelConfig> = {}): ModelConfig => ({
  source: "models.dev",
  name: "Gemini test model",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  reasoning: true,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192,
  supportedThinkingLevels: ["off", "minimal", "low", "medium", "high"],
  ...overrides,
});

describe("Google thinking-level compatibility", () => {
  it("prevents Gemini Pro from mapping off to unsupported minimal", () => {
    const levels = googleThinkingLevelMap(model(), "gemini-3.8-pro-preview", "google-generative-ai");

    expect(levels).toMatchObject({ off: null, minimal: null });
    expect(levels?.low).toBeUndefined();
  });

  it("keeps minimal available for Gemini Flash and excludes off on level-based models", () => {
    const levels = googleThinkingLevelMap(model(), "gemini-3.8-flash", "google-generative-ai");

    expect(levels).toMatchObject({ off: null });
    expect(levels?.minimal).toBeUndefined();
  });

  it("pins levels omitted by a published effort ladder without excluding its supported levels", () => {
    const levels = googleThinkingLevelMap(
      model({
        reasoningOptions: [{ type: "effort", values: ["low", "high"] }],
        supportedThinkingLevels: ["low", "high"],
      }),
      "custom-gemini",
      "google-vertex",
    );

    expect(levels).toMatchObject({ off: null, minimal: null, medium: null });
    expect(levels?.low).toBeUndefined();
    expect(levels?.high).toBeUndefined();
  });

  it("keeps explicit mappings and budget-token models unchanged", () => {
    const explicitMap = { off: "minimal", minimal: "low" } as const;
    const explicit = model({ thinkingLevelMap: explicitMap });
    expect(googleThinkingLevelMap(explicit, "gemini-3.8-pro", "google-generative-ai")).toBe(explicitMap);

    const budget = model({ reasoningOptions: [{ type: "budget_tokens" }] });
    expect(googleThinkingLevelMap(budget, "gemini-2.5-pro", "google-generative-ai")).toBeUndefined();
  });

  it("does not change non-Google wires or non-reasoning models", () => {
    const levels = { off: null, high: "high" } as const;
    const configured = model({ thinkingLevelMap: levels });
    expect(googleThinkingLevelMap(configured, "gemini-3.8-pro", "openai-completions")).toBe(levels);
    expect(googleThinkingLevelMap(model({ reasoning: false, thinkingLevelMap: levels }), "gemini-3.8-pro", "google-vertex")).toBe(levels);
  });
});
