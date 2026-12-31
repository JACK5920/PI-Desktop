import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { api } from "../lib/api";
import { readOmpToolbarState } from "../lib/omp-toolbar-state";
import { useAppStore } from "../stores/app-store";
import { formatToolDuration } from "../lib/tool-display";
import { flattenOmpSessionTree, normalizeOmpBashResult, normalizeOmpForkableMessages, normalizeOmpLoopState, normalizeOmpSessionControlState, ompQueuePromotionPayload, ompQueueRemovalPayload } from "./omp-session-controls.mjs";
import { IconChevronDown, IconMore, IconRefresh, IconX } from "./icons";
import { Button, TooltipButton } from "./ui";
import { useTransientOverlay } from "../hooks/use-transient-overlay";
import { useOpenPreviewTarget } from "../hooks/use-preview-target";

type QueueSnapshot = { steering: string[]; followUp: string[] };
type CacheWarmingMode = "off" | "streaming" | "idle";
type CacheWarmingEvent = {
  type: "cache_warming_start" | "cache_warming_end";
  phase?: "streaming" | "idle";
  provider?: string;
  model?: string;
  outcome?: "hit" | "miss" | "error" | "aborted";
  warmingStopReason?: string;
};
type OmpState = {
  isStreaming?: boolean;
  isCompacting?: boolean;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  fastModeSupported?: boolean;
  planModeEnabled?: boolean;
  extendedContextEnabled?: boolean;
  computerActive?: boolean;
  dictationAvailable?: boolean;
  advisorEnabled?: boolean;
  advisors?: Array<{ name: string; status: string; model?: { provider: string; id: string }; yielded?: boolean; backlog?: number; isPaused?: boolean }>;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  interruptMode?: "immediate" | "wait";
  autoCompactionEnabled?: boolean;
  supportsBashExcludeFromContext?: boolean;
  hasPendingAsyncWork?: boolean;
  isSettled?: boolean;
  slowModeEnabled?: boolean;
  slowModeSupported?: boolean;
  slowModeScope?: "session" | "global";
  queuedMessages?: QueueSnapshot;
  sessionName?: string;
  sessionFile?: string;
  sessionId?: string;
  leaseState?: "held" | "free" | "unknown";
  messageCount?: number;
  loop?: { state: "waiting" | "running" | "paused"; limit?: { kind: "iterations"; initial: number; remaining: number } | { kind: "duration"; durationMs: number; deadlineMs: number } } | null;
};
type OmpStats = {
  totalMessages?: number;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  premiumRequests?: number;
  tokens?: { total?: number };
  cost?: number;
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null };
};

type SessionSectionKey = "queue" | "tree" | "stats" | "behavior" | "actions" | "bash" | "activity";
type SessionPanelMode = "overview" | "advanced";

type OmpChoiceOption = { value: string; label: string; hint?: string };

function OmpChoice({ value, options, onChange, disabled, ariaLabel }: { value: string; options: OmpChoiceOption[]; onChange: (value: string) => void; disabled?: boolean; ariaLabel: string }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const active = options[activeIndex] ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !triggerRef.current?.parentElement?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    requestAnimationFrame(() => optionRefs.current[activeIndex]?.focus());
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeIndex, open]);

  const commit = (next: string) => {
    onChange(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return <div className="omp-session-choice">
    <button ref={triggerRef} type="button" className="omp-session-choice-trigger" disabled={disabled} aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((current) => !current)} onKeyDown={(event) => {
      if ((event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") && !open) {
        event.preventDefault();
        setOpen(true);
      }
    }}><span>{active?.label ?? value}</span><IconChevronDown size={13} aria-hidden="true" /></button>
    {open ? <div className="omp-session-choice-menu" role="listbox" aria-label={ariaLabel}>
      {options.map((option, index) => <button key={option.value} ref={(element) => { optionRefs.current[index] = element; }} type="button" role="option" aria-selected={option.value === value} className={option.value === value ? "is-selected" : ""} onClick={() => commit(option.value)} onKeyDown={(event) => {
        if (event.key === "ArrowDown") { event.preventDefault(); optionRefs.current[Math.min(options.length - 1, index + 1)]?.focus(); }
        if (event.key === "ArrowUp") { event.preventDefault(); optionRefs.current[Math.max(0, index - 1)]?.focus(); }
        if (event.key === "Home") { event.preventDefault(); optionRefs.current[0]?.focus(); }
        if (event.key === "End") { event.preventDefault(); optionRefs.current[options.length - 1]?.focus(); }
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); commit(option.value); }
      }}><span>{option.label}</span>{option.hint ? <small>{option.hint}</small> : null}</button>)}
    </div> : null}
  </div>;
}

async function stageOmpTreeImages(sessionId: string, images: Array<{ dataUrl: string; mimeType: string }>) {
  if (!images.length) return [];
  const payload = images.map((image, index) => {
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/]+=*)$/i.exec(image.dataUrl);
    if (!match || match[1].toLowerCase() !== image.mimeType.toLowerCase()) throw new Error("OMP 图片无法安全恢复到输入框");
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let offset = 0; offset < binary.length; offset += 1) bytes[offset] = binary.charCodeAt(offset);
    const ext = image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.slice("image/".length);
    return { name: `omp-tree-input-${index + 1}.${ext}`, mimeType: image.mimeType, data: bytes.buffer };
  });
  const saved = await api.pasteFiles(sessionId, payload);
  if (saved.files.length !== images.length) throw new Error("OMP 图片没有全部恢复到输入框");
  return saved.files.map((file) => ({ path: file.path, name: file.name, kind: "image" as const, mimeType: file.mimeType }));
}

/** OMP-owned session controls. Queue/settings/status are read from and mutated
 * through OMP RPC; this panel never uses PI's queue or permission state. */
export function OmpSessionControls({ sessionId, t }: { sessionId: string | null; t: TFunction }) {
  const showToast = useAppStore((state) => state.showToast);
  const openPreviewTarget = useOpenPreviewTarget();
  const [open, setOpen] = useState(false);
  const sessionRootRef = useRef<HTMLDivElement>(null);
  const sessionTriggerRef = useRef<HTMLButtonElement>(null);
  const sessionOverlay = useTransientOverlay({ id: "omp-session", open, setOpen, rootRef: sessionRootRef, triggerRef: sessionTriggerRef });
  const [state, setState] = useState<OmpState>({});
  const [busy, setBusy] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [autoRetrySelection, setAutoRetrySelection] = useState<boolean | null>(null);
  const [cacheWarmingMode, setCacheWarmingMode] = useState<CacheWarmingMode | null>(null);
  const [cacheWarmingEvent, setCacheWarmingEvent] = useState<CacheWarmingEvent | null>(null);
  const [bash, setBash] = useState("");
  const [bashExcludeFromContext, setBashExcludeFromContext] = useState(false);
  const [bashOutput, setBashOutput] = useState("");
  const [bashArtifactRef, setBashArtifactRef] = useState<string | null>(null);
  const [bashArtifactElidedBytes, setBashArtifactElidedBytes] = useState<number | null>(null);
  const [bashArtifactUnavailable, setBashArtifactUnavailable] = useState(false);
  const [compactInstructions, setCompactInstructions] = useState("");
  const [sessionName, setSessionName] = useState("");
  const [treeRows, setTreeRows] = useState<Array<{ id: string; parentId: string | null; type: string; role: string | null; depth: number; active: boolean; label: string | null; summary: string }>>([]);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [treeLoading, setTreeLoading] = useState(false);
  const [showRawTreeEvents, setShowRawTreeEvents] = useState(false);
  const [selectedTreeEntry, setSelectedTreeEntry] = useState<string | null>(null);
  const [branchLabel, setBranchLabel] = useState("");
  const [forkableMessages, setForkableMessages] = useState<Array<{ entryId: string; text: string }>>([]);
  const [forkableMessagesLoading, setForkableMessagesLoading] = useState(false);
  const [stats, setStats] = useState<OmpStats>({});
  const [statsLoading, setStatsLoading] = useState(false);
  const [panelMode, setPanelMode] = useState<SessionPanelMode>("overview");
  const [activeSection, setActiveSection] = useState<SessionSectionKey>("queue");
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const sectionContentRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef(sessionId);
  const refreshGenerationRef = useRef(0);
  const treeGenerationRef = useRef(0);
  const statsGenerationRef = useRef(0);
  const forkableMessagesGenerationRef = useRef(0);
  sessionRef.current = sessionId;

  const refresh = async (id = sessionId) => {
    if (!id) return;
    const generation = ++refreshGenerationRef.current;
    const response: any = await readOmpToolbarState(id);
    if (generation !== refreshGenerationRef.current || sessionRef.current !== id) return;
    const nativeSessionId = typeof response?.data?.sessionId === "string" ? response.data.sessionId : "";
    let leaseState: OmpState["leaseState"] = "unknown";
    if (nativeSessionId) {
      try {
        const lease: any = await api.ompRpcCommand({ sessionId: id, command: "get_session_lease", fields: { sessionIds: [nativeSessionId] } });
        if (generation !== refreshGenerationRef.current || sessionRef.current !== id) return;
        const held = Array.isArray(lease?.data?.held) ? lease.data.held : [];
        const unknown = Array.isArray(lease?.data?.unknown) ? lease.data.unknown : [];
        leaseState = held.includes(nativeSessionId) ? "held" : unknown.includes(nativeSessionId) ? "unknown" : "free";
      } catch {
        leaseState = "unknown";
      }
    }
    const next = { ...normalizeOmpSessionControlState(response?.data), sessionId: nativeSessionId, leaseState } as OmpState;
    setState(next);
    setSessionName(String(next.sessionName ?? ""));
  };

  const refreshTree = async (id = sessionId) => {
    if (!id || treeLoading) return;
    const generation = ++treeGenerationRef.current;
    setTreeLoading(true);
    try {
      const response: any = await api.ompRpcCommand({ sessionId: id, command: "get_tree" });
      if (sessionRef.current !== id || generation !== treeGenerationRef.current) return;
      const tree = flattenOmpSessionTree(response?.data);
      setTreeRows(tree.rows);
      setTreeTruncated(tree.truncated);
    } finally {
      if (generation === treeGenerationRef.current) setTreeLoading(false);
    }
  };

  const refreshStats = async (id = sessionId) => {
    if (!id || statsLoading) return;
    const generation = ++statsGenerationRef.current;
    setStatsLoading(true);
    try {
      const response: any = await api.ompRpcCommand({ sessionId: id, command: "get_session_stats" });
      if (sessionRef.current !== id || generation !== statsGenerationRef.current) return;
      const data = response?.data && typeof response.data === "object" ? response.data : {};
      setStats({
        ...(Number.isSafeInteger(data.totalMessages) ? { totalMessages: data.totalMessages } : {}),
        ...(Number.isSafeInteger(data.userMessages) ? { userMessages: data.userMessages } : {}),
        ...(Number.isSafeInteger(data.assistantMessages) ? { assistantMessages: data.assistantMessages } : {}),
        ...(Number.isSafeInteger(data.toolCalls) ? { toolCalls: data.toolCalls } : {}),
        ...(Number.isSafeInteger(data.premiumRequests) ? { premiumRequests: data.premiumRequests } : {}),
        ...(Number.isSafeInteger(data.tokens?.total) ? { tokens: { total: data.tokens.total } } : {}),
        ...(typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0 ? { cost: data.cost } : {}),
        ...(data.contextUsage && typeof data.contextUsage === "object" ? { contextUsage: {
          ...(Number.isFinite(data.contextUsage.tokens) ? { tokens: data.contextUsage.tokens } : {}),
          ...(Number.isFinite(data.contextUsage.contextWindow) && data.contextUsage.contextWindow > 0 ? { contextWindow: data.contextUsage.contextWindow } : {}),
          ...(Number.isFinite(data.contextUsage.percent) ? { percent: data.contextUsage.percent } : {}),
        } } : {}),
      });
    } finally {
      if (generation === statsGenerationRef.current) setStatsLoading(false);
    }
  };

  const refreshForkableMessages = async (id = sessionId) => {
    if (!id || forkableMessagesLoading) return;
    const generation = ++forkableMessagesGenerationRef.current;
    setForkableMessagesLoading(true);
    try {
      const response: any = await api.ompRpcCommand({ sessionId: id, command: "get_branch_messages" });
      if (sessionRef.current !== id || generation !== forkableMessagesGenerationRef.current) return;
      setForkableMessages(normalizeOmpForkableMessages(response?.data));
    } finally { if (generation === forkableMessagesGenerationRef.current) setForkableMessagesLoading(false); }
  };

  const refreshAll = async (id = sessionId) => {
    if (!id) return;
    setRefreshError(null);
    try {
      await Promise.all([refresh(id), refreshTree(id), refreshStats(id), refreshForkableMessages(id)]);
      if (sessionRef.current === id) setLastSyncedAt(Date.now());
    } catch (error) {
      if (sessionRef.current === id) setRefreshError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const saveBranchLabel = async () => {
    if (!sessionId || !selectedTreeEntry || busy) return;
    const label = branchLabel.trim().slice(0, 120);
    setBusy(true);
    try {
      await api.ompRpcCommand({ sessionId, command: "set_label", fields: { entryId: selectedTreeEntry, label } });
      await refreshTree(sessionId);
      showToast(t("settings.omp.branchLabelSaved"), { variant: "success" });
    } catch (error) { showToast(error instanceof Error ? error.message : String(error), { variant: "error" }); }
    finally { setBusy(false); }
  };

  const forkSelectedEntry = async () => {
    if (!sessionId || !selectedTreeEntry || busy || isBusy || state.hasPendingAsyncWork === true || !selectedTreeRow || !["user", "assistant"].includes(selectedTreeRow.role ?? "")) return;
    setBusy(true);
    try {
      const result = await api.forkOmpSession({ sessionId, entryId: selectedTreeEntry });
      useAppStore.getState().syncNativeSessionTranscript(sessionId, result.parentMessages);
      await useAppStore.getState().refreshSessions();
      await useAppStore.getState().selectSession(result.session.id);
      showToast(t("settings.omp.sessionForkCreated"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally { setBusy(false); }
  };

  const navigateSelectedEntry = async () => {
    if (!sessionId || !selectedTreeEntry || busy || isBusy || state.hasPendingAsyncWork === true || !selectedTreeRow || !["user", "assistant"].includes(selectedTreeRow.role ?? "")) return;
    setBusy(true);
    try {
      const result = await api.navigateOmpTree({ sessionId, entryId: selectedTreeEntry });
      if (result.cancelled) return;
      useAppStore.getState().syncNativeSessionTranscript(sessionId, result.messages);
      if (typeof result.editorText === "string") {
        let fileReferences: Array<{ path: string; name: string; kind: "image"; mimeType: string }> = [];
        try {
          fileReferences = await stageOmpTreeImages(sessionId, result.editorImages ?? []);
        } catch (error) {
          if (result.previousLeafId) {
            const rollback = await api.navigateOmpTree({ sessionId, entryId: result.previousLeafId });
            if (!rollback.cancelled) useAppStore.getState().syncNativeSessionTranscript(sessionId, rollback.messages);
          }
          throw error;
        }
        useAppStore.setState({ composerPrefill: { sessionId, text: result.editorText, fileReferences } });
      }
      await Promise.all([refresh(sessionId), refreshTree(sessionId)]);
      showToast(t("settings.omp.branchNavigationSaved"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally { setBusy(false); }
  };

  useEffect(() => {
    refreshGenerationRef.current += 1;
    treeGenerationRef.current += 1;
    statsGenerationRef.current += 1;
    forkableMessagesGenerationRef.current += 1;
    setOpen(false); setState({}); setBashOutput(""); setBashArtifactRef(null); setBashArtifactElidedBytes(null); setBashArtifactUnavailable(false); setBash(""); setBashExcludeFromContext(false); setBashRunning(false); setAutoRetrySelection(null); setCacheWarmingMode(null); setCacheWarmingEvent(null); setTreeRows([]); setTreeTruncated(false); setTreeLoading(false); setShowRawTreeEvents(false); setStats({}); setStatsLoading(false); setPanelMode("overview"); setSelectedTreeEntry(null); setBranchLabel(""); setForkableMessages([]); setForkableMessagesLoading(false); setActiveSection("queue"); setLastSyncedAt(null); setRefreshError(null);
    if (sessionId) void refreshAll(sessionId).catch(() => undefined);
  }, [sessionId]);

  useEffect(() => {
    if (!open || !sessionId) return;
    return api.onOmpRpcEvent((event) => {
      if (event.sessionId !== sessionId) return;
      const frame = event.frame as Record<string, any>;
      if (frame.type === "queue_update") {
        setState((current) => ({ ...current, queuedMessages: {
          steering: Array.isArray(frame.steering) ? frame.steering : [],
          followUp: Array.isArray(frame.followUp) ? frame.followUp : [],
        } }));
      }
      if (frame.type === "loop_updated") {
        const loop = normalizeOmpLoopState(frame.loop);
        if (loop !== undefined) setState((current) => ({ ...current, loop }));
      }
      if (frame.type === "cache_warming_start" || frame.type === "cache_warming_end") {
        setCacheWarmingEvent({
          type: frame.type,
          ...(frame.phase === "streaming" || frame.phase === "idle" ? { phase: frame.phase } : {}),
          ...(typeof frame.provider === "string" ? { provider: frame.provider } : {}),
          ...(typeof frame.model === "string" ? { model: frame.model } : {}),
          ...(frame.outcome === "hit" || frame.outcome === "miss" || frame.outcome === "error" || frame.outcome === "aborted" ? { outcome: frame.outcome } : {}),
          ...(typeof frame.warmingStopReason === "string" ? { warmingStopReason: frame.warmingStopReason } : {}),
        });
      }
      if (frame.type === "agent_start" || frame.type === "agent_end" || frame.type === "session_settled" || frame.type === "manual_compaction_start" || frame.type === "manual_compaction_end") {
        void refresh(sessionId).catch(() => undefined);
      }
    });
  }, [open, sessionId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    sectionContentRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [activeSection, open, panelMode]);

  const run = async (command: string, fields: Record<string, unknown> = {}) => {
    if (!sessionId || busy) return null;
    setBusy(true);
    try {
      const response: any = await api.ompRpcCommand({ sessionId, command, fields });
      await refresh(sessionId);
      return response?.data ?? {};
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
      return null;
    } finally { setBusy(false); }
  };

  const removeQueued = async (queue: "steering" | "followUp", message: string) => {
    // OMP matches the first exact user-authored text in the selected queue.
    // Keep this action explicit because duplicate queue text removes one item.
    const result = await run("remove_queued_message", ompQueueRemovalPayload(queue, message));
    if (result?.removed === false) showToast(t("settings.omp.queuedMessageAlreadyDelivered"), { variant: "info" });
  };

  const deliverQueuedAndContinue = async () => {
    const result = await run("abort_and_deliver_queue");
    if (result?.aborted === false) showToast(t("settings.omp.noQueuedMessageToDeliver"), { variant: "info" });
  };

  const toggle = async (command: string, value: string | boolean) => {
    await run(command, typeof value === "boolean" ? { enabled: value } : { mode: value });
  };

  const setAutoRetry = async (enabled: boolean) => {
    if (busy) return;
    const result = await run("set_auto_retry", { enabled });
    if (result !== null) setAutoRetrySelection(enabled);
  };

  const setCacheWarming = async (mode: CacheWarmingMode) => {
    const result = await run("set_cache_warming", { mode });
    if (result && (result.mode === "off" || result.mode === "streaming" || result.mode === "idle")) {
      setCacheWarmingMode(result.mode);
    }
  };

  const executeBash = async () => {
    const command = bash.trim();
    if (!command || !sessionId || busy) return;
    setBashRunning(true);
    setBashOutput("");
    try {
      const response: any = await api.ompRpcCommand({ sessionId, command: "bash", fields: {
        command,
        ...(bashExcludeFromContext && state.supportsBashExcludeFromContext === true ? { excludeFromContext: true } : {}),
      } });
      const data = response?.data;
      const result = normalizeOmpBashResult(data, response);
      setBashOutput(result.output);
      setBashArtifactRef(result.artifactRef);
      setBashArtifactElidedBytes(result.artifactElidedBytes);
      setBashArtifactUnavailable(result.artifactUnavailable);
      setBash("");
    } catch (error) { showToast(error instanceof Error ? error.message : String(error), { variant: "error" }); }
    finally { setBashRunning(false); void refresh(sessionId).catch(() => undefined); }
  };

  const exportSession = async () => {
    const result = await run("export_html");
    const savedPath = typeof result?.savedPath === "string" ? result.savedPath : null;
    showToast(savedPath ? t("settings.omp.sessionExported", { path: savedPath }) : t("settings.omp.sessionExportNoPath"), { variant: savedPath ? "success" : "info" });
  };

  const handoff = async () => {
    const result = await run("handoff", { local: true });
    if (result === null) return;
    showToast(typeof result?.savedPath === "string" ? t("settings.omp.sessionHandoffSaved", { path: result.savedPath }) : t("settings.omp.sessionHandoffEmpty"), { variant: "info" });
  };

  const togglePlanMode = async () => {
    if (typeof state.planModeEnabled !== "boolean" || busy || isBusy || state.hasPendingAsyncWork === true) return;
    await run("prompt", { message: state.planModeEnabled ? "/plan off" : "/plan on" });
  };

  const queue = state.queuedMessages ?? { steering: [], followUp: [] };
  const isBusy = state.isStreaming === true || state.isCompacting === true;
  const selectedTreeRow = treeRows.find((row) => row.id === selectedTreeEntry);
  const canForkSelectedTreeRow = !!selectedTreeRow && ["user", "assistant"].includes(selectedTreeRow.role ?? "");

  const copyLastAssistantText = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      const response: any = await api.ompRpcCommand({ sessionId, command: "get_last_assistant_text" });
      const text = typeof response?.data?.text === "string" ? response.data.text : "";
      if (!text) { showToast(t("settings.omp.noLastAssistantText"), { variant: "info" }); return; }
      await navigator.clipboard.writeText(text);
      showToast(t("settings.omp.lastAssistantCopied"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally { setBusy(false); }
  };

  const clearContext = async () => {
    if (!sessionId || busy || isBusy || bashRunning || state.hasPendingAsyncWork === true) return;
    const queuedCount = queue.steering.length + queue.followUp.length;
    if (!window.confirm(t("settings.omp.clearContextConfirm", { count: queuedCount }))) return;
    setBusy(true);
    try {
      const result = await api.clearOmpContext({ sessionId });
      useAppStore.getState().syncNativeSessionTranscript(sessionId, result.messages);
      const refreshResults = await Promise.allSettled([refresh(sessionId), refreshTree(sessionId), refreshStats(sessionId), refreshForkableMessages(sessionId)]);
      const refreshFailed = refreshResults.some((item) => item.status === "rejected");
      showToast(refreshFailed
        ? t("settings.omp.clearContextRefreshFailed")
        : t("settings.omp.clearContextSuccess", { droppedCount: result.droppedCount, queuedCount }), { variant: refreshFailed ? "info" : "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally { setBusy(false); }
  };

  const selectSection = (key: SessionSectionKey) => {
    setActiveSection(key);
  };

  const syncedLabel = lastSyncedAt
    ? t("settings.omp.lastSynced", { time: new Date(lastSyncedAt).toLocaleTimeString() })
    : t("settings.omp.neverSynced");
  const statusLabel = isBusy ? t("settings.omp.sessionBusy") : t("settings.omp.sessionIdle");
  const statusTone = isBusy ? "busy" : state.sessionId ? "idle" : "unknown";
  const totalTokens = Number(stats.tokens?.total);
  const contextPercent = typeof stats.contextUsage?.percent === "number" ? Math.max(0, Math.min(100, stats.contextUsage.percent)) : null;
  const queuedCount = queue.steering.length + queue.followUp.length;
  const currentTaskLabel = isBusy
    ? t("settings.omp.currentTaskRunning")
    : queuedCount > 0
      ? t("settings.omp.currentTaskQueued", { count: queuedCount })
      : state.hasPendingAsyncWork
        ? t("settings.omp.currentTaskPending")
        : t("settings.omp.currentTaskIdle");
  const formatTreeRowTitle = (row: { type: string; role: string | null; label: string | null }) => {
    if (row.label) return row.label;
    const fallback = row.role ? `${row.role} · ${row.type.replaceAll("_", " ")}` : row.type.replaceAll("_", " ");
    return t(`settings.omp.treeEvent.${row.type}`, { defaultValue: fallback });
  };
  const readableTreeRows = treeRows.filter((row) => row.role === "user" || row.role === "assistant" || Boolean(row.label));
  const displayedTreeRows = showRawTreeEvents ? treeRows : readableTreeRows;
  const hiddenTreeEventCount = Math.max(0, treeRows.length - readableTreeRows.length);
  const sectionItems: Array<{ key: SessionSectionKey; label: string; meta?: string }> = [
    { key: "queue", label: t("settings.omp.sessionQueue"), meta: String(queuedCount || "") },
    { key: "tree", label: t("settings.omp.sessionTree"), meta: String(treeRows.length || "") },
    { key: "stats", label: t("settings.omp.sessionStats"), meta: statsLoading ? t("common.loading") : undefined },
    { key: "behavior", label: t("settings.omp.sessionBehavior") },
    { key: "actions", label: t("settings.omp.sessionActions") },
    { key: "bash", label: t("settings.omp.nativeBash"), meta: bashRunning ? t("settings.omp.bashRunning") : undefined },
    { key: "activity", label: t("settings.omp.sessionRecentActivity") },
  ];

  return <div ref={sessionRootRef} className="omp-native-command-picker omp-session-controls">
    <TooltipButton ref={sessionTriggerRef} type="button" className="icon-btn icon-btn-square" tooltip={t("settings.omp.sessionControls")} ariaLabel={t("settings.omp.sessionControls")} aria-expanded={open} onClick={() => { const next = sessionOverlay.toggle(); if (next) void refreshAll().catch((error) => showToast(error instanceof Error ? error.message : String(error), { variant: "error" })); }}><IconMore size={15} aria-hidden="true" /></TooltipButton>
    {open ? <>
      <button type="button" className="omp-session-backdrop" aria-label={t("settings.omp.closeSessionControls")} onClick={() => sessionOverlay.close()} />
      <section className="omp-session-panel" aria-label={t("settings.omp.sessionControls")}>
      <header className="omp-session-panel-header">
        <div className="omp-session-panel-heading"><span>{t("settings.omp.sessionControls")}</span><strong>{state.sessionName || t("settings.omp.unnamedSession")}</strong><small>{syncedLabel}</small></div>
        <div className="omp-session-panel-actions">
          <button type="button" className="omp-session-icon-action" disabled={busy} onClick={() => void refreshAll().catch((error) => showToast(error instanceof Error ? error.message : String(error), { variant: "error" }))} aria-label={t("settings.omp.refreshAll")} title={t("settings.omp.refreshAll")}><IconRefresh size={14} aria-hidden="true" /></button>
          <button type="button" className="omp-session-icon-action" onClick={() => sessionOverlay.close()} aria-label={t("settings.omp.closeSessionControls")} title={t("settings.omp.closeSessionControls")}><IconX size={15} aria-hidden="true" /></button>
        </div>
      </header>
      <div className="omp-session-panel-body">
      <section className="omp-session-overview" aria-label={t("settings.omp.sessionOverview")}>
        <div className="omp-session-overview-status"><span className={`omp-session-status-dot is-${statusTone}`} aria-hidden="true" /><strong>{statusLabel}</strong><small>{t("settings.omp.sessionMessageCount", { count: Number(state.messageCount) || 0 })}</small></div>
        <div className="omp-session-metrics">
          <div><span>{t("settings.omp.sessionMessagesLabel")}</span><strong>{Number(stats.totalMessages ?? state.messageCount) || 0}</strong></div>
          <div><span>{t("settings.omp.sessionTokensLabel")}</span><strong>{Number.isFinite(totalTokens) ? totalTokens.toLocaleString() : "—"}</strong></div>
          <div><span>{t("settings.omp.sessionCostLabel")}</span><strong>{typeof stats.cost === "number" ? `$${stats.cost.toFixed(4)}` : "—"}</strong></div>
        </div>
        {state.loop ? <div className="omp-session-loop-status" role="status"><span>{t("settings.omp.loopStatus")}</span><strong>{t(`settings.omp.loopState.${state.loop.state}`)}{state.loop.limit?.kind === "iterations" ? ` · ${t("settings.omp.loopIterationsRemaining", { count: state.loop.limit.remaining, total: state.loop.limit.initial })}` : state.loop.limit?.kind === "duration" ? ` · ${t("settings.omp.loopDurationLimit", { duration: formatToolDuration(Math.max(1, Math.ceil(state.loop.limit.durationMs / 1_000))) })}` : ""}</strong></div> : null}
        {contextPercent !== null ? <div className="omp-session-context-meter"><span>{t("settings.omp.sessionContextUsage", { percent: contextPercent.toFixed(1), tokens: Number(stats.contextUsage?.tokens) || 0, window: Number(stats.contextUsage?.contextWindow) || 0 })}</span><progress max={100} value={contextPercent} /></div> : null}
      </section>
      {refreshError ? <div className="omp-session-refresh-error" role="alert"><span>{refreshError}</span><button type="button" disabled={busy} onClick={() => void refreshAll().catch(() => undefined)}>{t("common.refresh")}</button></div> : null}
      <div className="omp-session-mode-tabs" role="tablist" aria-label={t("settings.omp.sessionViews")}>
        <button type="button" role="tab" aria-selected={panelMode === "overview"} className={panelMode === "overview" ? "is-active" : ""} onClick={() => setPanelMode("overview")}>{t("settings.omp.overviewTab")}</button>
        <button type="button" role="tab" aria-selected={panelMode === "advanced"} className={panelMode === "advanced" ? "is-active" : ""} onClick={() => setPanelMode("advanced")}>{t("settings.omp.advancedTab")}</button>
      </div>
      {panelMode === "overview" ? <div className="omp-session-default-view">
        <section className="omp-session-task-card" aria-label={t("settings.omp.currentTask")}>
          <div className="omp-session-task-heading"><strong>{currentTaskLabel}</strong><small>{t("settings.omp.currentTaskHint")}</small></div>
          <div className="omp-session-task-grid">
            <div><span>{t("settings.omp.taskQueueLabel")}</span><strong>{queuedCount > 0 ? t("settings.omp.taskQueueCount", { count: queuedCount }) : t("settings.omp.taskQueueEmpty")}</strong></div>
            <div><span>{t("settings.omp.taskSessionLabel")}</span><strong>{state.sessionId ? t(`settings.omp.sessionLeaseState.${state.leaseState ?? "unknown"}`) : t("settings.omp.capabilityUnavailable")}</strong></div>
            <div><span>{t("settings.omp.taskActivityLabel")}</span><strong>{cacheWarmingEvent ? t("settings.omp.activityAvailable") : t("settings.omp.noRecentActivity")}</strong></div>
          </div>
        </section>
        <section className="omp-session-common-actions" aria-label={t("settings.omp.commonActions")}>
          <div className="omp-session-section-heading"><strong>{t("settings.omp.commonActions")}</strong><small>{t("settings.omp.commonActionsHint")}</small></div>
          <div className="omp-session-action-grid">
            {isBusy && queuedCount > 0 ? <button type="button" disabled={busy} onClick={() => void deliverQueuedAndContinue()}>{t("settings.omp.abortAndDeliverQueued")}</button> : null}
            {!isBusy && (Number(state.messageCount) || 0) > 0 ? <button type="button" disabled={busy} onClick={() => void run("resume")}>{t("settings.omp.resumeNativeSession")}</button> : null}
            <button type="button" disabled={busy || isBusy} onClick={() => void run("compact", compactInstructions.trim() ? { customInstructions: compactInstructions.trim() } : {})}>{state.isCompacting ? t("settings.omp.compacting") : t("settings.omp.compactNow")}</button>
            {(Number(state.messageCount) > 0 || queuedCount > 0) ? <button type="button" className="omp-session-clear-context" disabled={busy || isBusy || bashRunning || state.hasPendingAsyncWork === true} onClick={() => void clearContext()}>{t("settings.omp.clearContext")}</button> : null}
            <button type="button" disabled={busy || isBusy} onClick={() => void exportSession()}>{t("settings.omp.exportSession")}</button>
            <button type="button" disabled={busy || isBusy} onClick={() => void handoff()}>{t("settings.omp.createHandoff")}</button>
          </div>
        </section>
        <button type="button" className="omp-session-advanced-link" onClick={() => setPanelMode("advanced")}>{t("settings.omp.openAdvanced")}</button>
      </div> : null}
      {panelMode === "advanced" ? <div className="omp-session-main-layout">
      <nav className="omp-session-section-nav" aria-label={t("settings.omp.sessionSections") }>
        <span className="omp-session-section-nav-title">{t("settings.omp.sessionSections")}</span>
        {sectionItems.map((item) => <button key={item.key} type="button" className={activeSection === item.key ? "is-active" : ""} aria-current={activeSection === item.key ? "page" : undefined} onClick={() => selectSection(item.key)}><span>{item.label}</span>{item.meta ? <small>{item.meta}</small> : null}</button>)}
      </nav>
      <div ref={sectionContentRef} className="omp-session-section-content">
      <details hidden={activeSection !== "queue"} className="omp-session-section" open>
        <summary><span>{t("settings.omp.sessionQueue")}</span><span className="omp-session-section-summary-meta">{queue.steering.length + queue.followUp.length || ""}<IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
        {([ ["steering", queue.steering], ["followUp", queue.followUp] ] as const).map(([queueName, items]) => items.map((message, index) => <div className="omp-session-queue-item" key={`${queueName}-${index}-${message}`}><span><small>{queueName === "steering" ? t("settings.omp.steeringQueue") : t("settings.omp.followUpQueue")}</small>{message}</span><button type="button" disabled={busy} onClick={() => void removeQueued(queueName, message)}>{t("settings.omp.removeQueuedMessage")}</button>{queueName === "followUp" ? <button type="button" disabled={busy} onClick={() => void run("promote_queued_message", ompQueuePromotionPayload(message))}>{t("settings.omp.promoteQueuedMessage")}</button> : null}</div>))}
        {!queue.steering.length && !queue.followUp.length ? <small>{t("settings.omp.queueEmpty")}</small> : null}
        </div>
      </details>
      <details hidden={activeSection !== "tree"} className="omp-session-section omp-session-tree" aria-label={t("settings.omp.sessionTree")} open>
        <summary><span>{t("settings.omp.sessionTree")}</span><span className="omp-session-section-summary-meta">{treeRows.length || ""}<IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
        <small>{t("settings.omp.sessionTreeReadOnly")}</small>
        {treeRows.length ? <>
          <div className="omp-session-tree-toolbar"><small>{hiddenTreeEventCount > 0 && !showRawTreeEvents ? t("settings.omp.rawTreeEventsHidden", { count: hiddenTreeEventCount }) : t("settings.omp.sessionTreeReadOnly")}</small>{hiddenTreeEventCount > 0 ? <button type="button" onClick={() => setShowRawTreeEvents((current) => !current)}>{showRawTreeEvents ? t("settings.omp.hideRawTreeEvents") : t("settings.omp.showRawTreeEvents", { count: hiddenTreeEventCount })}</button> : null}</div>
          {displayedTreeRows.length ? <ol>{displayedTreeRows.map((row) => <li key={row.id} className={row.active ? "is-active" : ""} data-depth={Math.min(row.depth, 2)}><button type="button" title={row.id} aria-current={selectedTreeEntry === row.id ? "true" : undefined} onClick={() => { setSelectedTreeEntry(row.id); setBranchLabel(row.label ?? ""); }}><span>{row.active ? "● " : ""}{formatTreeRowTitle(row)}</span><small>{row.summary || t("settings.omp.treeEventNoSummary")}</small></button></li>)}</ol> : <small>{t("settings.omp.sessionTreeEmpty")}</small>}
        </> : <small>{treeLoading ? t("common.loading") : t("settings.omp.sessionTreeEmpty")}</small>}
        {treeTruncated ? <small>{t("settings.omp.sessionTreeTruncated")}</small> : null}
        {selectedTreeEntry ? <>
          <span className="omp-session-inline"><input aria-label={t("settings.omp.branchLabel")} value={branchLabel} onChange={(event) => setBranchLabel(event.target.value)} maxLength={120} placeholder={t("settings.omp.branchLabelPlaceholder")} /><button type="button" disabled={busy} onClick={() => void saveBranchLabel()}>{t("common.save")}</button></span>
          <span className="omp-session-inline omp-session-tree-actions">
            <button type="button" disabled={busy || treeLoading || isBusy || state.hasPendingAsyncWork === true || selectedTreeRow?.active === true || !canForkSelectedTreeRow} title={!canForkSelectedTreeRow ? t("settings.omp.sessionTreeActionsUnavailable") : undefined} onClick={() => void navigateSelectedEntry()}>{t("settings.omp.navigateToEntry")}</button>
            <button type="button" disabled={busy || treeLoading || isBusy || state.hasPendingAsyncWork === true || !canForkSelectedTreeRow} title={!canForkSelectedTreeRow ? t("settings.omp.sessionForkUnavailable") : undefined} onClick={() => void forkSelectedEntry()}>{t("settings.omp.forkFromEntry")}</button>
          </span>
        </> : null}
        <div className="omp-session-forkable-messages" aria-live="polite"><strong>{t("settings.omp.forkableMessages")}</strong>{forkableMessagesLoading ? <small>{t("common.loading")}</small> : forkableMessages.length ? forkableMessages.map((message) => <p key={message.entryId} title={message.entryId}>{message.text || t("settings.omp.treeEventNoSummary")}</p>) : <small>{t("settings.omp.noForkableMessages")}</small>}</div>
        </div>
      </details>
      <details hidden={activeSection !== "stats"} className="omp-session-section" aria-label={t("settings.omp.sessionStats")} open>
        <summary><span>{t("settings.omp.sessionStats")}</span><span className="omp-session-section-summary-meta">{statsLoading ? t("common.loading") : ""}<IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
        <div className="omp-session-stats-grid">
          <div><small>{t("settings.omp.sessionMessagesLabel")}</small><strong>{Number(stats.totalMessages ?? state.messageCount) || 0}</strong></div>
          <div><small>{t("settings.omp.toolCallsLabel")}</small><strong>{Number(stats.toolCalls) || 0}</strong></div>
          <div><small>{t("settings.omp.sessionTokensLabel")}</small><strong>{Number(stats.tokens?.total) || 0}</strong></div>
          <div><small>{t("settings.omp.sessionCostLabel")}</small><strong>{typeof stats.cost === "number" ? `$${stats.cost.toFixed(4)}` : "—"}</strong></div>
        </div>
        <button type="button" disabled={busy} onClick={() => void copyLastAssistantText()}>{t("settings.omp.copyLastAssistantText")}</button>
        {typeof stats.contextUsage?.percent === "number" ? <small>{t("settings.omp.sessionContextUsage", { percent: Math.max(0, Math.min(100, stats.contextUsage.percent)).toFixed(1), tokens: Number(stats.contextUsage.tokens) || 0, window: Number(stats.contextUsage.contextWindow) || 0 })}</small> : null}
        </div>
      </details>
      <details hidden={activeSection !== "behavior"} className="omp-session-section" open>
        <summary><span>{t("settings.omp.sessionBehavior")}</span><span className="omp-session-section-summary-meta"><IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
        <div className="omp-session-native-capabilities" aria-label={t("settings.omp.nativeCapabilities")}>
          {typeof state.planModeEnabled === "boolean" ? <div className="omp-session-native-capability">
            <span>{t("settings.omp.planMode")}</span>
            <Button type="button" size="sm" variant={state.planModeEnabled ? "secondary" : "primary"} aria-pressed={state.planModeEnabled} disabled={busy || isBusy || state.hasPendingAsyncWork === true} onClick={() => void togglePlanMode()}>
              {state.planModeEnabled ? t("settings.omp.planModeOn") : t("settings.omp.planModeOff")}
            </Button>
          </div> : null}
          {typeof state.extendedContextEnabled === "boolean" ? <small role="status">{t("settings.omp.extendedContextStatus", { state: t(state.extendedContextEnabled ? "settings.omp.capabilityOn" : "settings.omp.capabilityOff") })}</small> : null}
          {typeof state.computerActive === "boolean" ? <small role="status">{t("settings.omp.computerUseStatus", { state: t(state.computerActive ? "settings.omp.capabilityOn" : "settings.omp.capabilityOff") })}</small> : null}
          {typeof state.dictationAvailable === "boolean" ? <small role="status">{t("settings.omp.dictationAvailability", { state: t(state.dictationAvailable ? "settings.omp.capabilityReady" : "settings.omp.capabilityUnavailable") })}</small> : null}
          {typeof state.advisorEnabled === "boolean" ? <small role="status">{state.advisorEnabled
            ? t("settings.omp.advisorStatus", { status: t("settings.omp.capabilityOn"), advisors: state.advisors?.map((advisor) => `${advisor.name}: ${advisor.status}${advisor.model ? ` (${advisor.model.provider}/${advisor.model.id})` : ""}${advisor.isPaused ? ` · ${t("settings.omp.advisorPaused")}` : ""}${advisor.backlog ? ` · ${t("settings.omp.advisorBacklog", { count: advisor.backlog })}` : ""}`).join(" · ") || t("settings.omp.advisorNoneResolved") })
            : t("settings.omp.advisorStatus", { status: t("settings.omp.capabilityOff"), advisors: "" })}</small> : null}
          {typeof state.isSettled === "boolean" ? <small role="status">{t("settings.omp.sessionSettledStatus", { state: t(state.isSettled ? "settings.omp.capabilityReady" : "settings.omp.capabilityOn") })}</small> : null}
        </div>
        <label>{t("settings.omp.steeringMode")}<OmpChoice ariaLabel={t("settings.omp.steeringMode")} value={state.steeringMode ?? "one-at-a-time"} disabled={busy} options={[{ value: "one-at-a-time", label: t("settings.omp.oneAtATime") }, { value: "all", label: t("settings.omp.deliverAll") }]} onChange={(value) => void toggle("set_steering_mode", value)} /></label>
        <label>{t("settings.omp.followUpMode")}<OmpChoice ariaLabel={t("settings.omp.followUpMode")} value={state.followUpMode ?? "one-at-a-time"} disabled={busy} options={[{ value: "one-at-a-time", label: t("settings.omp.oneAtATime") }, { value: "all", label: t("settings.omp.deliverAll") }]} onChange={(value) => void toggle("set_follow_up_mode", value)} /></label>
        <label>{t("settings.omp.interruptMode")}<OmpChoice ariaLabel={t("settings.omp.interruptMode")} value={state.interruptMode ?? "immediate"} disabled={busy} options={[{ value: "immediate", label: t("settings.omp.interruptImmediately") }, { value: "wait", label: t("settings.omp.interruptAfterStep") }]} onChange={(value) => void toggle("set_interrupt_mode", value)} /></label>
        <label className="omp-session-checkbox"><input type="checkbox" checked={state.autoCompactionEnabled !== false} disabled={busy} onChange={(event) => void toggle("set_auto_compaction", event.target.checked)} />{t("settings.omp.autoCompaction")}</label>
        <label>{t("settings.omp.cacheWarming")}<OmpChoice ariaLabel={t("settings.omp.cacheWarming")} value={cacheWarmingMode ?? ""} disabled={busy} options={[{ value: "", label: t("settings.omp.cacheWarmingUnreported") }, { value: "off", label: t("settings.omp.cacheWarmingOff") }, { value: "streaming", label: t("settings.omp.cacheWarmingStreaming") }, { value: "idle", label: t("settings.omp.cacheWarmingIdle") }]} onChange={(value) => { if (value === "off" || value === "streaming" || value === "idle") void setCacheWarming(value); }} /></label>
        <small>{t("settings.omp.cacheWarmingHint")}</small>
        {cacheWarmingEvent ? <small role="status">{cacheWarmingEvent.type === "cache_warming_start"
          ? t("settings.omp.cacheWarmingRunning", { phase: t(`settings.omp.cacheWarmingPhase.${cacheWarmingEvent.phase ?? "streaming"}`), provider: cacheWarmingEvent.provider ?? "—", model: cacheWarmingEvent.model ?? "—" })
          : t("settings.omp.cacheWarmingFinished", { phase: t(`settings.omp.cacheWarmingPhase.${cacheWarmingEvent.phase ?? "streaming"}`), outcome: t(`settings.omp.cacheWarmingOutcome.${cacheWarmingEvent.outcome ?? "error"}`), provider: cacheWarmingEvent.provider ?? "—", model: cacheWarmingEvent.model ?? "—", reason: cacheWarmingEvent.warmingStopReason ? ` — ${cacheWarmingEvent.warmingStopReason}` : "" })}</small> : null}
        <div className="omp-session-retry"><span>{t("settings.omp.autoRetry")}</span><small>{autoRetrySelection === null ? t("settings.omp.retryStateUnreported") : autoRetrySelection ? t("settings.omp.retryEnabledForSession") : t("settings.omp.retryDisabledForSession")}</small><span className="omp-session-inline"><button type="button" disabled={busy} aria-pressed={autoRetrySelection === true} onClick={() => void setAutoRetry(true)}>{t("settings.omp.enableAutoRetry")}</button><button type="button" disabled={busy} aria-pressed={autoRetrySelection === false} onClick={() => void setAutoRetry(false)}>{t("settings.omp.disableAutoRetry")}</button></span></div>
        </div>
      </details>
      <details hidden={activeSection !== "actions"} className="omp-session-section" open>
        <summary><span>{t("settings.omp.sessionActions")}</span><span className="omp-session-section-summary-meta"><IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
        {state.sessionId ? <small role="status">{t("settings.omp.sessionLease", { state: t(`settings.omp.sessionLeaseState.${state.leaseState ?? "unknown"}`) })}</small> : null}
        {isBusy && (queue.steering.length > 0 || queue.followUp.length > 0) ? <button type="button" disabled={busy} onClick={() => void deliverQueuedAndContinue()}>{t("settings.omp.abortAndDeliverQueued")}</button> : null}
        {!isBusy && (Number(state.messageCount) || 0) > 0 ? <button type="button" disabled={busy} onClick={() => void run("resume")}>{t("settings.omp.resumeNativeSession")}</button> : null}
        <label>{t("settings.omp.renameNativeSession")}<span className="omp-session-inline"><input value={sessionName} onChange={(event) => setSessionName(event.target.value)} maxLength={120} /><button type="button" disabled={busy || !sessionName.trim()} onClick={() => void run("set_session_name", { name: sessionName.trim() })}>{t("common.save")}</button></span></label>
        <label>{t("settings.omp.compactInstructions")}<input value={compactInstructions} onChange={(event) => setCompactInstructions(event.target.value)} placeholder={t("settings.omp.compactInstructionsOptional")} /></label>
        <button type="button" disabled={busy || isBusy} onClick={() => void run("compact", compactInstructions.trim() ? { customInstructions: compactInstructions.trim() } : {})}>{state.isCompacting ? t("settings.omp.compacting") : t("settings.omp.compactNow")}</button>
        {state.hasPendingAsyncWork ? <button type="button" disabled={busy} onClick={() => void run("abort_retry")}>{t("settings.omp.abortRetry")}</button> : null}
        {(Number(state.messageCount) > 0 || queue.steering.length > 0 || queue.followUp.length > 0) ? <button type="button" className="omp-session-clear-context" disabled={busy || isBusy || bashRunning || state.hasPendingAsyncWork === true} onClick={() => void clearContext()}>{t("settings.omp.clearContext")}</button> : null}
        <div className="omp-session-inline"><button type="button" disabled={busy || isBusy} onClick={() => void exportSession()}>{t("settings.omp.exportSession")}</button><button type="button" disabled={busy || isBusy} onClick={() => void handoff()}>{t("settings.omp.createHandoff")}</button></div>
        </div>
      </details>
      <details hidden={activeSection !== "bash"} className="omp-session-section" open>
        <summary><span>{t("settings.omp.nativeBash")}</span><span className="omp-session-section-summary-meta">{bashRunning ? t("settings.omp.bashRunning") : ""}<IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">
          <small>{t("settings.omp.nativeBashHint")}</small><label className="omp-session-checkbox"><input type="checkbox" checked={bashExcludeFromContext} disabled={state.supportsBashExcludeFromContext !== true || busy || bashRunning} onChange={(event) => setBashExcludeFromContext(event.target.checked)} />{t("settings.omp.bashExcludeFromContext")}</label>{state.supportsBashExcludeFromContext !== true ? <small>{t("settings.omp.bashExcludeFromContextUnsupported")}</small> : null}<span className="omp-session-inline"><input value={bash} onChange={(event) => setBash(event.target.value)} placeholder={t("settings.omp.nativeBashPlaceholder")} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void executeBash(); } }} /><button type="button" disabled={bashRunning || !bash.trim()} onClick={() => void executeBash()}>{bashRunning ? t("settings.omp.bashRunning") : t("settings.omp.runBash")}</button></span>{bashRunning ? <button type="button" disabled={busy} onClick={() => void run("abort_bash")}>{t("settings.omp.abortBash")}</button> : null}{bashOutput ? <pre className="omp-session-bash-output">{bashOutput}</pre> : null}{bashArtifactRef ? <button type="button" className="omp-session-bash-artifact" onClick={() => openPreviewTarget({ kind: "file", path: bashArtifactRef })}>{t("settings.omp.openSavedBashOutput")}</button> : null}{bashArtifactElidedBytes !== null ? <small role="status">{t("settings.omp.bashArtifactElided", { bytes: bashArtifactElidedBytes.toLocaleString() })}</small> : null}{bashArtifactUnavailable ? <small role="status">{t("settings.omp.bashArtifactUnavailable")}</small> : null}
        </div>
      </details>
      <details hidden={activeSection !== "activity"} className="omp-session-section" open>
        <summary><span>{t("settings.omp.sessionRecentActivity")}</span><span className="omp-session-section-summary-meta"><IconChevronDown size={14} aria-hidden="true" /></span></summary>
        <div className="omp-session-section-body">{cacheWarmingEvent ? <div className="omp-session-activity-item"><strong>{cacheWarmingEvent.type === "cache_warming_start" ? t("settings.omp.cacheWarmingRunning", { phase: t(`settings.omp.cacheWarmingPhase.${cacheWarmingEvent.phase ?? "streaming"}`), provider: cacheWarmingEvent.provider ?? "—", model: cacheWarmingEvent.model ?? "—" }) : t("settings.omp.cacheWarmingFinished", { phase: t(`settings.omp.cacheWarmingPhase.${cacheWarmingEvent.phase ?? "streaming"}`), outcome: t(`settings.omp.cacheWarmingOutcome.${cacheWarmingEvent.outcome ?? "error"}`), provider: cacheWarmingEvent.provider ?? "—", model: cacheWarmingEvent.model ?? "—", reason: cacheWarmingEvent.warmingStopReason ? ` — ${cacheWarmingEvent.warmingStopReason}` : "" })}</strong></div> : <small>{t("settings.omp.noRecentActivity")}</small>}</div>
      </details>
      </div>
      </div> : null}
      </div>
      </section>
    </> : null}
  </div>;
}
