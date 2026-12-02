export function readCompactionSummary(session, compactionId) {
  if (!session || typeof session !== "object" || typeof compactionId !== "string") return null;
  const records = Array.isArray(session.compactions)
    ? session.compactions
    : session.compaction && typeof session.compaction === "object"
      ? [session.compaction]
      : [];
  const record = records.find((item) => item && typeof item === "object" && item.id === compactionId);
  return typeof record?.summary === "string" && record.summary.trim()
    ? record.summary
    : null;
}
