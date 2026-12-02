export function readCompactionSummary(
  session: { compaction?: unknown; compactions?: unknown[] } | null | undefined,
  compactionId: string,
): string | null;
