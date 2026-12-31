import { api } from "./api";

// The controls and picker mount together. Share only that render's read,
// never a settled snapshot or a pending request from a previous visit.
const mounting = new Map<string, Promise<unknown>>();

export function readOmpToolbarState(sessionId: string): Promise<unknown> {
  const pending = mounting.get(sessionId);
  if (pending) return pending;
  const request = api.ompRpcCommand({ sessionId, command: "get_state" });
  mounting.set(sessionId, request);
  queueMicrotask(() => mounting.delete(sessionId));
  return request;
}
