type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function frameData(value: unknown): RecordValue {
  return isRecord(value) ? value : {};
}

export function sessionKey(input: unknown): string {
  const { sessionId } = frameData(input);
  return typeof sessionId === "string" && sessionId.trim() ? sessionId : "";
}

export function commandFields(value: unknown): RecordValue {
  if (value == null) return {};
  if (!isRecord(value)) throw new Error("OMP RPC fields must be an object");
  return value;
}

export function nativeRoster(value: unknown): Array<RecordValue & { id: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter((agent): agent is RecordValue & { id: string } =>
    isRecord(agent) && typeof agent.id === "string" && !!agent.id.trim(),
  );
}

type Entry = { id: string; message: { role: string } };

function isEntry(value: unknown): value is Entry {
  return isRecord(value) && typeof value.id === "string" &&
    isRecord(value.message) && typeof value.message.role === "string";
}

// Preserve depth-first order without using one JS call frame per history node.
export function forkEntry(nodes: unknown, id: string): Entry | null {
  if (!Array.isArray(nodes)) return null;
  const pending: unknown[] = nodes.slice().reverse();
  const visited = new Set<object>();
  while (pending.length) {
    const node = pending.pop();
    if (!isRecord(node) || visited.has(node)) continue;
    visited.add(node);
    if (isRecord(node.entry) && node.entry.id === id) return isEntry(node.entry) ? node.entry : null;
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; --i) pending.push(node.children[i]);
    }
  }
  return null;
}
