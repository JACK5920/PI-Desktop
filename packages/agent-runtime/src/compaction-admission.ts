import type { ContextCompactionReason } from "@pi-desktop/shared";

export type CheckpointAdmissionFailure = "over_hard_limit" | "not_smaller" | "over_auto_threshold";
export type CheckpointAdmission =
  | { ok: true }
  | { ok: false; code: CheckpointAdmissionFailure };

/** Use one model-context estimate before and after a checkpoint is projected. */
export function admitCheckpoint(input: {
  reason: ContextCompactionReason;
  before: number;
  after: number;
  hardLimit: number;
  autoThreshold: number;
}): CheckpointAdmission {
  // Provider overflow is direct evidence that the measured request was not
  // below the safe boundary, even if the local estimator said otherwise.
  const before = input.reason === "overflow"
    ? Math.max(input.before, input.hardLimit)
    : input.before;
  if (input.after >= input.hardLimit) return { ok: false, code: "over_hard_limit" };
  if (input.after >= before) return { ok: false, code: "not_smaller" };
  if (input.reason === "threshold" && input.after >= input.autoThreshold) {
    return { ok: false, code: "over_auto_threshold" };
  }
  return { ok: true };
}
