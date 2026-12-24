import { describe, expect, it } from "vitest";
import { admitCheckpoint } from "./compaction-admission.js";

describe("admitCheckpoint", () => {
  it("accepts a smaller checkpoint below both automatic limits", () => {
    expect(admitCheckpoint({ reason: "threshold", before: 90, after: 60, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: true });
  });

  it("rejects an equal or larger checkpoint before it can be persisted", () => {
    expect(admitCheckpoint({ reason: "manual", before: 60, after: 60, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: false, code: "not_smaller" });
    expect(admitCheckpoint({ reason: "manual", before: 60, after: 61, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: false, code: "not_smaller" });
  });

  it("requires a threshold-triggered checkpoint to return below its trigger", () => {
    expect(admitCheckpoint({ reason: "threshold", before: 90, after: 90, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: false, code: "not_smaller" });
    expect(admitCheckpoint({ reason: "threshold", before: 100, after: 95, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: false, code: "over_auto_threshold" });
  });

  it("uses the provider's overflow verdict as the pre-compaction floor", () => {
    expect(admitCheckpoint({ reason: "overflow", before: 40, after: 90, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: true });
    expect(admitCheckpoint({ reason: "overflow", before: 40, after: 100, hardLimit: 100, autoThreshold: 90 }))
      .toEqual({ ok: false, code: "over_hard_limit" });
  });
});
