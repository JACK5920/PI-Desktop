export function normalizeOmpSessionControlState(value) {
  const raw = value && typeof value === "object" ? value : {};
  const queues = raw.queuedMessages && typeof raw.queuedMessages === "object" ? raw.queuedMessages : {};
  const loop = normalizeOmpLoopState(raw.loop);
  return {
    ...(typeof raw.isStreaming === "boolean" ? { isStreaming: raw.isStreaming } : {}),
    ...(typeof raw.isCompacting === "boolean" ? { isCompacting: raw.isCompacting } : {}),
    ...(typeof raw.hasPendingAsyncWork === "boolean" ? { hasPendingAsyncWork: raw.hasPendingAsyncWork } : {}),
    ...(typeof raw.fastModeEnabled === "boolean" ? { fastModeEnabled: raw.fastModeEnabled } : {}),
    ...(typeof raw.fastModeActive === "boolean" ? { fastModeActive: raw.fastModeActive } : {}),
    ...(typeof raw.fastModeSupported === "boolean" ? { fastModeSupported: raw.fastModeSupported } : {}),
    ...(typeof raw.slowModeEnabled === "boolean" ? { slowModeEnabled: raw.slowModeEnabled } : {}),
    ...(typeof raw.slowModeSupported === "boolean" ? { slowModeSupported: raw.slowModeSupported } : {}),
    ...(raw.slowModeScope === "session" || raw.slowModeScope === "global" ? { slowModeScope: raw.slowModeScope } : {}),
    ...(typeof raw.planModeEnabled === "boolean" ? { planModeEnabled: raw.planModeEnabled } : {}),
    ...(typeof raw.extendedContextEnabled === "boolean" ? { extendedContextEnabled: raw.extendedContextEnabled } : {}),
    ...(typeof raw.computerActive === "boolean" ? { computerActive: raw.computerActive } : {}),
    ...(typeof raw.dictationAvailable === "boolean" ? { dictationAvailable: raw.dictationAvailable } : {}),
    ...(typeof raw.advisorEnabled === "boolean" ? { advisorEnabled: raw.advisorEnabled } : {}),
    ...(Array.isArray(raw.advisors) ? { advisors: raw.advisors.slice(0, 12).flatMap((advisor) => {
      if (!advisor || typeof advisor !== "object") return [];
      const name = typeof advisor.name === "string" ? advisor.name.trim().slice(0, 100) : "";
      const status = typeof advisor.status === "string" ? advisor.status.trim().slice(0, 80) : "";
      if (!name || !status) return [];
      const model = advisor.model && typeof advisor.model === "object" ? advisor.model : null;
      const provider = typeof model?.provider === "string" ? model.provider.trim().slice(0, 80) : "";
      const id = typeof model?.id === "string" ? model.id.trim().slice(0, 120) : "";
      return [{
        name,
        status,
        ...(provider && id ? { model: { provider, id } } : {}),
        ...(typeof advisor.yielded === "boolean" ? { yielded: advisor.yielded } : {}),
        ...(Number.isSafeInteger(advisor.backlog) && advisor.backlog >= 0 ? { backlog: advisor.backlog } : {}),
        ...(typeof advisor.isPaused === "boolean" ? { isPaused: advisor.isPaused } : {}),
      }];
    }) } : {}),
    ...(raw.steeringMode === "all" || raw.steeringMode === "one-at-a-time" ? { steeringMode: raw.steeringMode } : {}),
    ...(raw.followUpMode === "all" || raw.followUpMode === "one-at-a-time" ? { followUpMode: raw.followUpMode } : {}),
    ...(raw.interruptMode === "immediate" || raw.interruptMode === "wait" ? { interruptMode: raw.interruptMode } : {}),
    ...(typeof raw.autoCompactionEnabled === "boolean" ? { autoCompactionEnabled: raw.autoCompactionEnabled } : {}),
    ...(typeof raw.desktopRpcCapabilities?.supportsBashExcludeFromContext === "boolean" ? { supportsBashExcludeFromContext: raw.desktopRpcCapabilities.supportsBashExcludeFromContext } : {}),
    ...(typeof raw.sessionName === "string" ? { sessionName: raw.sessionName } : {}),
    ...(typeof raw.sessionFile === "string" ? { sessionFile: raw.sessionFile } : {}),
    ...(Number.isSafeInteger(raw.messageCount) && raw.messageCount >= 0 ? { messageCount: raw.messageCount } : {}),
    ...(Number.isSafeInteger(raw.queuedMessageCount) && raw.queuedMessageCount >= 0 ? { queuedMessageCount: raw.queuedMessageCount } : {}),
    ...(typeof raw.tokensPerSecond === "number" && Number.isFinite(raw.tokensPerSecond) && raw.tokensPerSecond >= 0 ? { tokensPerSecond: raw.tokensPerSecond } : {}),
    ...(typeof raw.isSettled === "boolean" ? { isSettled: raw.isSettled } : {}),
    ...(loop !== undefined ? { loop } : {}),
    queuedMessages: {
      steering: Array.isArray(queues.steering) ? queues.steering.filter((message) => typeof message === "string") : [],
      followUp: Array.isArray(queues.followUp) ? queues.followUp.filter((message) => typeof message === "string") : [],
    },
  };
}

/** Normalize only the public, non-secret loop state OMP exposes over RPC. */
export function normalizeOmpLoopState(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || !["waiting", "running", "paused"].includes(value.state)) return undefined;
  const limit = value.limit && typeof value.limit === "object" ? value.limit : null;
  let safeLimit;
  if (limit?.kind === "iterations" && Number.isSafeInteger(limit.initial) && limit.initial > 0 && Number.isSafeInteger(limit.remaining) && limit.remaining >= 0) {
    safeLimit = { kind: "iterations", initial: limit.initial, remaining: limit.remaining };
  } else if (limit?.kind === "duration" && Number.isSafeInteger(limit.durationMs) && limit.durationMs > 0 && Number.isSafeInteger(limit.deadlineMs) && limit.deadlineMs >= 0) {
    safeLimit = { kind: "duration", durationMs: limit.durationMs, deadlineMs: limit.deadlineMs };
  }
  return { state: value.state, ...(safeLimit ? { limit: safeLimit } : {}) };
}

/** The native spill resolver accepts only numeric session-owned OMP artifact IDs. */
export function ompBashArtifactReference(value) {
  const rawId = typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,16}$/.test(rawId)) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id >= 0 ? `local://${id}.log` : null;
}

/** Dictation level frames are capture-scoped and should never update a later recording. */
export function normalizeOmpDictationLevel(frame, captureId) {
  if (!frame || frame.type !== "dictation_levels" || typeof captureId !== "string" || frame.captureId !== captureId) return null;
  const level = Number(frame.level);
  return Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : null;
}

/** Only the capture started by this composer may update its dictation state. */
export function normalizeOmpDictationState(frame, captureId) {
  if (!frame || frame.type !== "dictation_state" || typeof captureId !== "string" || frame.captureId !== captureId) return null;
  return ["starting", "recording", "transcribing"].includes(frame.state) ? frame.state : null;
}

export function normalizeOmpBashResult(value, fallback = value) {
  const data = value && typeof value === "object" ? value : {};
  let output;
  if (typeof data.output === "string") output = data.output;
  else {
    try { output = JSON.stringify(fallback ?? {}, null, 2) ?? ""; }
    catch { output = String(fallback ?? ""); }
  }
  const artifactRef = ompBashArtifactReference(data.artifactId);
  const artifactElidedBytes = Number.isSafeInteger(data.artifactElidedBytes) && data.artifactElidedBytes > 0 ? data.artifactElidedBytes : null;
  const outputElided = data.truncated === true || (Number.isSafeInteger(data.columnDroppedBytes) && data.columnDroppedBytes > 0) || artifactElidedBytes !== null;
  return {
    output,
    artifactRef,
    artifactElidedBytes: artifactRef ? artifactElidedBytes : null,
    truncated: data.truncated === true,
    artifactUnavailable: outputElided && !artifactRef,
  };
}

export function ompQueueRemovalPayload(queue, message) {
  if (queue !== "steering" && queue !== "followUp") throw new TypeError("Invalid OMP queue");
  if (typeof message !== "string" || message.length === 0) throw new TypeError("OMP queue message is required");
  return { queue, message };
}

export function ompQueuePromotionPayload(message) {
  if (typeof message !== "string" || message.length === 0) throw new TypeError("OMP queue message is required");
  return { message };
}

/** Flatten OMP's native session tree for read-only GUI inspection. This helper
 * deliberately returns entry ids and summaries only; it never changes OMP's
 * active leaf or PI's transcript mirror. */
export function flattenOmpSessionTree(value, limit = 300) {
  const raw = value && typeof value === "object" ? value : {};
  const roots = Array.isArray(raw.tree) ? raw.tree : [];
  const rows = [];
  const visit = (nodes, depth) => {
    for (const node of nodes) {
      if (rows.length >= limit) return;
      const entry = node && typeof node === "object" && node.entry && typeof node.entry === "object" ? node.entry : null;
      if (!entry || typeof entry.id !== "string") continue;
      const message = entry.message && typeof entry.message === "object" ? entry.message : null;
      const content = Array.isArray(message?.content) ? message.content : [];
      const text = content.filter((part) => part && part.type === "text" && typeof part.text === "string").map((part) => part.text).join(" ").trim();
      rows.push({
        id: entry.id,
        parentId: typeof entry.parentId === "string" ? entry.parentId : null,
        type: typeof entry.type === "string" ? entry.type : "entry",
        role: typeof message?.role === "string" ? message.role : null,
        depth,
        active: entry.id === raw.leafId,
        label: typeof node.label === "string" ? node.label : null,
        summary: (text || (typeof entry.summary === "string" ? entry.summary : "")).replace(/\s+/g, " ").slice(0, 240),
      });
      if (Array.isArray(node.children)) visit(node.children, depth + 1);
    }
  };
  visit(roots, 0);
  return { leafId: typeof raw.leafId === "string" ? raw.leafId : null, rows, truncated: rows.length >= limit };
}

/** Normalize the native list of user entries that OMP allows the TUI to fork from. */
export function normalizeOmpForkableMessages(value, limit = 200) {
  const raw = value && typeof value === "object" ? value : {};
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  return messages.slice(-limit).flatMap((message) => {
    if (!message || typeof message !== "object") return [];
    const entryId = typeof message.entryId === "string" ? message.entryId : typeof message.id === "string" ? message.id : null;
    const text = typeof message.text === "string" ? message.text : "";
    return entryId ? [{ entryId, text: text.replace(/\s+/g, " ").trim().slice(0, 400) }] : [];
  });
}
