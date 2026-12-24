import { describe, expect, it } from "vitest";
import { formatFileOperations, previousSummaryBody } from "./pi-runtime-compaction-summary.js";

describe("compaction summary convergence helpers", () => {
  it("removes a persisted host appendix using its exact body offset", () => {
    const body = "## Goal\n\nKeep the verified task state.";
    const appendix = formatFileOperations(["src/read.ts"], ["src/changed.ts"]);
    expect(previousSummaryBody(`${body}${appendix}`, { summaryBodyLength: body.length })).toBe(body);
  });

  it("recognizes the exact appendix on older checkpoints that have no offset", () => {
    const body = "## Progress\n\nA concise handoff.";
    const appendix = formatFileOperations(["src/a.ts"], ["src/b.ts"]);
    expect(previousSummaryBody(`${body}${appendix}`, {
      readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"],
    })).toBe(body);
  });

  it("bounds file paths without cutting any path in half", () => {
    const paths = Array.from({ length: 600 }, (_, index) => `src/deep/module-${index.toString().padStart(4, "0")}.ts`);
    const appendix = formatFileOperations(paths, []);
    expect(appendix).toContain("[file list truncated:");
    for (const line of appendix.split("\n")) {
      if (line.startsWith("src/")) expect(paths).toContain(line);
    }
    expect(appendix.length).toBeLessThan(4_000);
  });
});
