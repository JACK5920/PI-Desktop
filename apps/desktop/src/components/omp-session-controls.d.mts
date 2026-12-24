export function normalizeOmpSessionControlState(value: unknown): Record<string, unknown>;
export function normalizeOmpLoopState(value: unknown):
  | null
  | undefined
  | { state: "waiting" | "running" | "paused"; limit?: { kind: "iterations"; initial: number; remaining: number } | { kind: "duration"; durationMs: number; deadlineMs: number } };
export function ompBashArtifactReference(value: unknown): string | null;
export function normalizeOmpBashResult(value: unknown, fallback?: unknown): {
  output: string;
  artifactRef: string | null;
  artifactElidedBytes: number | null;
  truncated: boolean;
  artifactUnavailable: boolean;
};
export function normalizeOmpDictationLevel(frame: unknown, captureId: string | null): number | null;
export function normalizeOmpDictationState(frame: unknown, captureId: string | null): "starting" | "recording" | "transcribing" | null;
export function flattenOmpSessionTree(value: unknown, limit?: number): {
  leafId: string | null;
  rows: Array<{ id: string; parentId: string | null; type: string; role: string | null; depth: number; active: boolean; label: string | null; summary: string }>;
  truncated: boolean;
};
export function normalizeOmpForkableMessages(value: unknown, limit?: number): Array<{ entryId: string; text: string }>;
export function ompQueueRemovalPayload(queue: "steering" | "followUp", message: string): { queue: "steering" | "followUp"; message: string };
export function ompQueuePromotionPayload(message: string): { message: string };
