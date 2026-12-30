export type ClipboardDirectoryPaste = {
  items: Array<{ kind: "directory"; path: string; name: string } | { kind: "file"; name: string }>;
  token: string | null;
};
import { projectPlanHistory } from "../plan-history";
import { guardRemoteInvocation } from "../remote-ipc-safety";
import { isRemoteSession, safeSessionSummary } from "../remote-session-safety";
import type {
  ConfigSyncTestInput,
  ConfigSyncTestResult,
  ScheduledTaskRun,
  ActivationScope,
  AgentCapabilityMove,
  AgentCapabilityQuery,
  AgentEventEnvelope,
  AgentCompactRequest,
  AgentCompactResponse,
  AgentPromptRequest,
  AgentSteerRequest,
  UiMessage,
  MessageRevisionSummary,
  AgentPromptResponse,
  SpeechStatus,
  SpeechSynthesizeRequest,
  SpeechSynthesizeResult,
  SpeechTranscribeRequest,
  AgentStopResponse,
  AgentStopSubagentsRequest,
  AgentStopSubagentsResponse,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  QueuedTurnSummary,
  AgentStatus,
  AskToolResolution,
  PendingInteractiveRequests,
  AgentInstructionFile,
  AppSettings,
  JevKeyCheckResult,
  CommandShellCatalog,
  ComputerCapabilities,
  ComputerGrantView,
  ComputerRunActivity,
  AppVersionInfo,
  BrowserAction,
  BrowserState,
  CommandItem,
  ComposerCommand,
  ComposerPasteFile,
  ComposerPastedFile,
  ComposerSuggestionAnswer,
  ComposerSuggestionMessage,
  FsChatRefResolveResult,
  FsEntry,
  FsImageDataUrlResult,
  FsIndexResult,
  FsReadResult,
  HostHealth,
  HostStatusEvent,
  MarketSource,
  McpCatalogEntry,
  SkillCatalogEntry,
  ModelInfo,
  McpServerInput,
  McpServerRecord,
  McpServerStatus,
  McpOAuthLoginEvent,
  OnboardingState,
  OAuthLoginEvent,
  OAuthRespondInput,
  OAuthVendor,
  OAuthStartResult,
  PluginSummary,
  LauncherCatalog,
  LauncherOpenPluginRequest,
  PluginPermissionReview,
  PluginSettingDefinition,
  PluginServiceStatus,
  PluginProviderCatalogMeta,
  PluginViewMeta,
  PluginScenicThemesDestinationMeta,
  PluginTheme,
  MarketPluginSummary,
  MarketPluginDetail,
  PluginInstallResult,
  PluginInstallProgress,
  PluginReviewPage,
  PluginReviewQuery,
  PluginReviewSummary,
  PluginReviewTicker,
  ProjectRecord,
  ProjectGroupRecord,
  ProjectMemory,
  ProjectMemoryEntry,
  ProjectWorkspace,
  ScheduledTask,
  ProviderCreateInput,
  ProviderPublic,
  ProviderReorderInput,
  ProviderUpdateInput,
  Result,
  SessionDetail,
  SessionSearchPage,
  SessionSearchContext,
  SessionSearchContextRequest,
  SessionSummary,
  CreatedSessionWorktree,
  WorktreeMergeOutcome,
  WorktreeMergePreview,
  WorktreePendingWork,
  WorktreeSyncOutcome,
  WorktreeBehindCounts,
  WorktreeProbeResult,
  WorktreeSetupLog,
  SessionCollaborationSummary,
  TraySessionPreferences,
  ToolPermissionResolution,
  BuiltinSkillRecord,
  UserSkillInput,
  UserSkillRecord,
  UserSubagentInput,
  UserSubagentRecord,
  SubagentDefinition,
  WorkspaceDiff,
  AppMenuCommand,
  AppNotification,
  NativeMenuAction,
  WorkPanelTabMenuAction,
  WorkPanelTabMenuRequest,
  NotificationListResult,
  ReviewRollbackResult,
  GitHubPrReviewAppCredentials,
  GitHubPrReviewAuthStatus,
  GitHubPrReviewLineCommentInput,
  GitHubPrReviewSubmissionInput,
  GitHubPrReviewWriteResult,
  GitHubPullRequestDetailResult,
  GitHubPullRequestListResult,
  PlanProposal,
  GoalControlRequest,
  GoalControlResult,
  GoalProgressEvent,
  GoalBudgetUpdateRequest,
  GoalBudgetUpdateResult,
  PlanResolveRequest,
  PlanResolutionResult,
  PlanningStateEvent,
  PlansPendingResult,
  RemoteHostProjectsResult,
  RemoteHostBrowseProjectsResult,
  RemoteHostRegisterProjectResult,
  RemoteHostSessionsResult,
  RemoteHostCreateSessionRequest,
  RemoteHostCreateSessionResult,
  RemoteHostSyncProvidersRequest,
  RemoteHostSyncProvidersResult,
  RemoteHostBootstrapRequest,
  RemoteHostBootstrapResult,
  RemoteHostPairRequest,
  RemoteHostPairResult,
  RemoteHostSummary,
  RemoteInteractionUpdate,
  UpdateState,
  WindowControlAction,
  WindowControlState,
  CloseBehavior,
  LifecycleDialogChoice,
  LifecycleDialogKind,
  LifecycleDialogRequest,
  ConfigSyncApprovalInput,
  ConfigSyncChangePasswordInput,
  ConfigSyncHistoryEntry,
  ConfigSyncMapProjectInput,
  ConfigSyncConfigureInput,
  ConfigSyncRestoreInput,
  ConfigSyncProgress,
  ConfigSyncState,
  TrustedExtensionStatusEvent,
  TrustedExtensionUiPrompt,
  TrustedExtensionUiPromptResponse,
  SessionTodoSnapshot,
  StorageInfo,
} from "@pi-desktop/shared";
import {
  defaultCommandShellForPlatform,
  isGoalBudget,
  normalizeGoalBudgetDefaults,
  IPC,
  isCommandShellId,
  normalizeLargePasteThreshold,
  normalizeMode,
  normalizeNetworkProxy,
  normalizeNetworkPolicy,
  normalizeRadialMenuPreferences,
  radialMenuWriteError,
  resolveFontScale,
  normalizeChatContentMaxWidth,
  validateNetworkPolicy,
  validateNetworkProxy,
  validateSpeechSettings,
  JEV_API_KEY_SECRET_REF,
} from "@pi-desktop/shared";

export type ImportSource = "claude-code" | "opencode" | "codex" | "pi";
export type OmpEngineProgress = {
  stage: "check" | "download" | "verify" | "reuse" | "activate";
  version: string;
  assetName?: string;
  downloadedBytes?: number;
  totalBytes?: number;
};
export type OmpEngineOperation = {
  state: "running" | "cancelling" | "completed" | "cancelled" | "failed";
  action: "install" | "import";
  progress: OmpEngineProgress | null;
  error?: string;
  startedAt: number;
  updatedAt: number;
};
export type PiEngineProgress = {
  stage: "check" | "download" | "verify" | "extract" | "smoke" | "activate";
  version?: string;
  assetName?: string;
  downloadedBytes?: number;
  totalBytes?: number;
};
export type PiEngineOperation = {
  state: "running" | "cancelling" | "completed" | "cancelled" | "failed";
  action: "install";
  progress: PiEngineProgress | null;
  error?: string;
  startedAt: number;
  updatedAt: number;
};
export type PiEngineManifest = {
  schemaVersion: 1;
  engine: "pi";
  desktopVersion: string;
  agentRuntimeVersion: string;
  protocolVersion: number;
  piPackages: Record<"@earendil-works/pi-agent-core" | "@earendil-works/pi-ai" | "@earendil-works/pi-coding-agent", string>;
  piPatchHashes: Record<"@earendil-works/pi-agent-core" | "@earendil-works/pi-ai" | "@earendil-works/pi-coding-agent", string>;
  files: Array<{ path: string; size: number; sha256: string }>;
};
export type PiEngineStatus = {
  supported: boolean;
  runningManifest?: PiEngineManifest | null;
  installedManifest?: PiEngineManifest | null;
  latestManifest?: PiEngineManifest | null;
  latestReleaseTag?: string | null;
  latestPackageVersions?: Partial<PiEngineManifest["piPackages"]>;
  latestReleaseNotes?: string | null;
  previousVersion?: string | null;
  canRollback?: boolean;
  restartRequired?: boolean;
  updateAvailable?: boolean;
  remoteError?: string | null;
  operation?: PiEngineOperation | null;
};
// One definition, owned by the shared package (the host and sidecar use the
// same shape); re-exported so existing renderer imports keep working.
import type {
  ModelConfigImportCandidate,
  ModelConfigImportSource,
} from "@pi-desktop/shared";
export type { ModelConfigImportCandidate, ModelConfigImportSource };

export interface ImportCandidate {
  source: ImportSource;
  externalId: string;
  title: string;
  projectPath: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  /** null when the source file was too large to scan without sampling. */
  messageCount: number | null;
}

export interface ImportRunResult {
  imported: number;
  skipped: number;
  failed: number;
}

// --- External skill / MCP scan-and-import ---------------------------------
// Renderer-side mirrors of the electron-main scanner output so the panel does
// not have to import from `electron/`. Keep the field names in sync with
// `apps/desktop/electron/main/importers/agent-*-scan.ts`.

export type ExternalSkillSourceKind =
  | "claude-user"
  | "claude-project"
  | "pi-user"
  | "pi-project";

export interface ExternalSkillCandidate {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  rootDir?: string;
  shape: "file" | "dir";
  id: string;
  name: string;
  description: string;
  bytes: number;
  warnings: string[];
}

export interface ExternalSkillSourceReport {
  kind: ExternalSkillSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalSkillScanResult {
  candidates: ExternalSkillCandidate[];
  sources: ExternalSkillSourceReport[];
}

export interface ExternalSkillImportItem {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  shape: "file" | "dir";
  rootDir?: string;
  id: string;
  name: string;
  description?: string;
}

export interface ExternalSkillImportPayload {
  level: "global" | "project";
  projectPath?: string;
  mode?: "copy" | "link";
  items: ExternalSkillImportItem[];
}

export interface ExternalSkillImportRunResult {
  imported: Array<{ item: ExternalSkillImportItem; skill: UserSkillRecord }>;
  skipped: Array<{ item: ExternalSkillImportItem; reason: string }>;
  failed: Array<{ item: ExternalSkillImportItem; error: string }>;
}

export type ExternalMcpSourceKind =
  | "claude-desktop"
  | "claude-code"
  | "cursor-global"
  | "cursor-project"
  | "codex"
  | "opencode"
  | "chatgpt-desktop";

export interface ExternalMcpCandidate {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  warnings: string[];
}

export interface ExternalMcpSourceReport {
  kind: ExternalMcpSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalMcpScanResult {
  candidates: ExternalMcpCandidate[];
  sources: ExternalMcpSourceReport[];
}

export interface ExternalMcpImportItem {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface ExternalMcpImportPayload {
  /** Defaults to global for existing callers. */
  level?: "global" | "project";
  projectPath?: string;
  items: ExternalMcpImportItem[];
}

export interface ExternalMcpImportRunResult {
  imported: Array<{ item: ExternalMcpImportItem; server: McpServerRecord }>;
  skipped: Array<{ item: ExternalMcpImportItem; reason: string }>;
  failed: Array<{ item: ExternalMcpImportItem; error: string }>;
}

declare global {
  interface Window {
    piDesktop?: {
      invoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<Result<T>>;
      on: (channel: string, listener: (...args: unknown[]) => void) => () => void;
      onLiveVoicePort?: () => () => void;
      channels: typeof IPC;
      platform: NodeJS.Platform;
      /** Authoritative OS locale passed from the main process at window creation. */
      locale?: string;
      /** Resolve a native dropped File to its source path. */
      getDroppedFilePath?: (file: File) => string | null;
    };
  }
}

export async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  guardRemoteInvocation(channel, args[0]);
  if (!window.piDesktop?.invoke) {
    throw new Error("piDesktop preload bridge unavailable");
  }
  const result = await window.piDesktop.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

/** One chat-started background command reported by host-core. */
export type BackgroundTaskSummary = {
  id: string;
  sessionId: string;
  command: string;
  commandShellId: string;
  state: "running" | "exited" | "failed" | "stopped";
  elapsedMs: number;
  exitCode?: number;
};

export type BackgroundTasksListResult = {
  tasks: BackgroundTaskSummary[];
  version: number;
};

export type ArtifactSummary = {
  id: string;
  sessionId: string;
  sessionTitle: string | null;
  path: string;
  op: string;
  turnId: string | null;
  toolCallId: string | null;
  source: string;
  confidence: string;
  existsAfter: boolean;
  existsNow: boolean;
  sizeBytes: number | null;
  sha256: string | null;
  previousPath: string | null;
  turnStatus: string | null;
  sourceMessageId?: string | null;
  updatedAt: string;
};

export type ArtifactsListResult = {
  artifacts: ArtifactSummary[];
  total: number;
  hasMore: boolean;
  offset: number;
};

export type BackgroundTaskOutput = {
  id: string;
  state: "running" | "exited" | "failed" | "stopped";
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

/** `session.create` input: summary fields plus the isolation switch. */
export type CreateSessionInput = Partial<SessionSummary> & {
  /** Run the session in its own git worktree (ADR 0329). */
  isolated?: boolean;
};

export function normalizeSession(session: SessionSummary): SessionSummary {
  return {
    ...safeSessionSummary(session),
    source: isRemoteSession(session) ? "remote" : session.source ?? "desktop",
    mode: normalizeMode((session as { mode?: unknown }).mode),
  };
}

export function normalizeSessionDetail(detail: SessionDetail | null): SessionDetail | null {
  return detail
    ? {
        ...safeSessionSummary(detail),
        messages: projectPlanHistory(detail.messages, detail.planHistory ?? [], detail.id),
        mode: normalizeMode((detail as { mode?: unknown }).mode),
      }
    : null;
}

export type SessionHistoryReadOptions = {
  /** Center a bounded read on this stable ID and retain its original text. */
  messageAround?: string;
  /** Return the newest page ending before this zero-based message offset. */
  messageBefore?: number;
  /** Maximum number of messages in the returned page. */
  messageLimit?: number;
  /** Maximum characters per displayed message/value field. */
  contentLimit?: number;
};

export type TranscriptDisplayMode = NonNullable<AppSettings["transcriptDisplayMode"]>;

export function isTranscriptDisplayModeValue(value: unknown): value is TranscriptDisplayMode {
  return value === "flat" || value === "command-first" || value === "fully-folded";
}

export function normalizeSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    sidebarRunningIndicators: settings.sidebarRunningIndicators !== false,
    sidebarRunningBadge: settings.sidebarRunningBadge !== false,
    sidebarRunningRail: settings.sidebarRunningRail === true,
    keepCommandsExpanded: settings.keepCommandsExpanded !== false,
    scheduledTasksEnabled: settings.scheduledTasksEnabled !== false,
    autoResumePausedTasks: settings.autoResumePausedTasks === true,
    pausedTaskSessionIds: Array.isArray(settings.pausedTaskSessionIds)
      ? [...new Set(settings.pausedTaskSessionIds.filter((id) => typeof id === "string" && id.length <= 256))]
      : [],
    goalBudgetDefaults: normalizeGoalBudgetDefaults(settings.goalBudgetDefaults),
    transcriptDisplayMode: isTranscriptDisplayModeValue(settings.transcriptDisplayMode)
      ? settings.transcriptDisplayMode
      : "fully-folded",
    defaultMode: normalizeMode((settings as { defaultMode?: unknown }).defaultMode),
    infiniteProviderRetry:
      (settings as { infiniteProviderRetry?: unknown }).infiniteProviderRetry === true,
    jevEnabled: (settings as { jevEnabled?: unknown }).jevEnabled === true,
    defaultCommandShell: isCommandShellId(
      (settings as { defaultCommandShell?: unknown }).defaultCommandShell,
    )
      ? (settings as { defaultCommandShell: AppSettings["defaultCommandShell"] })
          .defaultCommandShell
      : defaultCommandShellForPlatform(window.piDesktop?.platform ?? ""),
    largePasteThreshold: normalizeLargePasteThreshold(
      (settings as { largePasteThreshold?: unknown }).largePasteThreshold,
    ),
    fontScale: resolveFontScale(settings),
    radialMenu: normalizeRadialMenuPreferences(settings.radialMenu),
    networkProxy: normalizeNetworkProxy(
      (settings as { networkProxy?: unknown }).networkProxy,
    ),
    networkPolicy: normalizeNetworkPolicy(
      (settings as { networkPolicy?: unknown }).networkPolicy,
    ),
  };
}

export function validateSettingsWrite(settings: AppSettings): AppSettings {
  if (
    settings.thinkingDisplayMode !== undefined &&
    settings.thinkingDisplayMode !== "detailed" &&
    settings.thinkingDisplayMode !== "compact"
  ) {
    throw Object.assign(new Error("thinkingDisplayMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "showThinking") &&
    typeof settings.showThinking !== "boolean"
  ) {
    throw Object.assign(new Error("showThinking is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "transcriptDisplayMode") &&
    !isTranscriptDisplayModeValue(settings.transcriptDisplayMode)
  ) {
    throw Object.assign(new Error("transcriptDisplayMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "goalBudgetDefaults") &&
    !isGoalBudget(settings.goalBudgetDefaults)
  ) {
    throw Object.assign(new Error("goalBudgetDefaults is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const radialMenuProblem = radialMenuWriteError(settings.radialMenu);
  if (radialMenuProblem) {
    throw Object.assign(new Error(radialMenuProblem), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const value = settings as AppSettings & {
    defaultCommandShell?: unknown;
    largePasteThreshold?: unknown;
    fontScale?: unknown;
    chatContentMaxWidth?: unknown;
    infiniteProviderRetry?: unknown;
    jevEnabled?: unknown;
    smoothStreaming?: unknown;
    sidebarRunningIndicators?: unknown;
    sidebarRunningBadge?: unknown;
    sidebarRunningRail?: unknown;
    sidebarSessionTime?: unknown;
    updatePreference?: unknown;
    lastNotifiedUpdateVersion?: unknown;
    networkProxy?: unknown;
    networkPolicy?: unknown;
  };
  if (
    Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
    !isCommandShellId(value.defaultCommandShell)
  ) {
    throw Object.assign(new Error("defaultCommandShell is invalid"), {
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "largePasteThreshold") &&
    normalizeLargePasteThreshold(value.largePasteThreshold) !==
      value.largePasteThreshold
  ) {
    throw Object.assign(new Error("largePasteThreshold is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "fontScale") &&
    resolveFontScale({ fontScale: value.fontScale }) !== value.fontScale
  ) {
    throw Object.assign(new Error("fontScale is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "chatContentMaxWidth")) {
    const next = normalizeChatContentMaxWidth(value.chatContentMaxWidth);
    if (next === undefined || next !== value.chatContentMaxWidth) {
      throw Object.assign(new Error("chatContentMaxWidth is invalid"), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "infiniteProviderRetry") &&
    typeof value.infiniteProviderRetry !== "boolean"
  ) {
    throw Object.assign(new Error("infiniteProviderRetry is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "scheduledTasksEnabled") &&
    typeof settings.scheduledTasksEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("scheduledTasksEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "autoResumePausedTasks") &&
    typeof settings.autoResumePausedTasks !== "boolean"
  ) {
    throw Object.assign(new Error("autoResumePausedTasks is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "pausedTaskSessionIds") &&
    (!Array.isArray(settings.pausedTaskSessionIds) || settings.pausedTaskSessionIds.some(
      (id) => typeof id !== "string" || id.length > 256,
    ))
  ) {
    throw Object.assign(new Error("pausedTaskSessionIds is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "jevEnabled") &&
    typeof value.jevEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("jevEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "smoothStreaming") &&
    typeof value.smoothStreaming !== "boolean"
  ) {
    throw Object.assign(new Error("smoothStreaming is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "inlineVisualizations") &&
    typeof value.inlineVisualizations !== "boolean"
  ) {
    throw Object.assign(new Error("inlineVisualizations is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  for (const key of [
    "sidebarRunningIndicators",
    "sidebarRunningBadge",
    "sidebarRunningRail",
    "sidebarSessionTime",
    "macosWindowTranslucency",
    "keepCommandsExpanded",
  ] as const) {
    if (
      Object.prototype.hasOwnProperty.call(value, key) &&
      typeof value[key] !== "boolean"
    ) {
      throw Object.assign(new Error(`${key} is invalid`), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "updatePreference") &&
    value.updatePreference !== "automatic" &&
    value.updatePreference !== "manual"
  ) {
    throw Object.assign(new Error("updatePreference is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "lastNotifiedUpdateVersion") &&
    (typeof value.lastNotifiedUpdateVersion !== "string" ||
      value.lastNotifiedUpdateVersion.trim().length === 0 ||
      value.lastNotifiedUpdateVersion.length > 128)
  ) {
    throw Object.assign(new Error("lastNotifiedUpdateVersion is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkProxy")) {
    const proxy = validateNetworkProxy(value.networkProxy);
    if (!proxy.ok) {
      throw Object.assign(new Error(proxy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkProxy = proxy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkPolicy")) {
    const policy = validateNetworkPolicy(value.networkPolicy);
    if (!policy.ok) {
      throw Object.assign(new Error(policy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkPolicy = policy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "speech")) {
    (value as AppSettings).speech = validateSpeechSettings(
      (value as { speech?: unknown }).speech,
    );
  }
  return settings;
}

export function normalizePlanProposal(proposal: PlanProposal): PlanProposal {
  return { ...proposal };
}

export function normalizePendingPlans(result: PlansPendingResult): PlansPendingResult {
  return {
    ...result,
    plans: result.plans.map(normalizePlanProposal),
  };
}

export function normalizePlansChangedEvent(value: unknown): PlanningStateEvent {
  const raw = (value ?? {}) as PlanningStateEvent & {
    execution?: {
      id?: unknown;
      proposalId?: unknown;
      state?: unknown;
    };
  };
  const execution = raw.execution;
  if (!execution) return raw;
  const executionState =
    execution.state === "queued" ||
    execution.state === "running" ||
    execution.state === "completed" ||
    execution.state === "interrupted"
      ? execution.state
      : undefined;
  return {
    ...raw,
    ...(raw.proposalId || typeof execution.proposalId !== "string"
      ? {}
      : { proposalId: execution.proposalId }),
    ...(raw.executionId || typeof execution.id !== "string"
      ? {}
      : { executionId: execution.id }),
    ...(raw.executionState || !executionState
      ? {}
      : { executionState }),
  };
}

export function isGoalProgressEvent(value: unknown): value is GoalProgressEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<GoalProgressEvent>;
  return (
    typeof event.sessionId === "string" && event.sessionId.length > 0 &&
    typeof event.proposalId === "string" && event.proposalId.length > 0 &&
    typeof event.executionId === "string" && event.executionId.length > 0 &&
    typeof event.turnId === "string" && event.turnId.length > 0 &&
    typeof event.tokensUsed === "number" && Number.isSafeInteger(event.tokensUsed) && event.tokensUsed >= 0
  );
}

/** Explicit effort values used by app-owned custom-model settings. */
export const OMP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type OmpThinkingLevel = (typeof OMP_THINKING_LEVELS)[number];

/** OMP RPC's configured level also includes the native `auto` selector. */
export const OMP_RPC_THINKING_LEVELS = ["auto", ...OMP_THINKING_LEVELS] as const;
export type OmpRpcThinkingLevel = (typeof OMP_RPC_THINKING_LEVELS)[number];

/** Per-model settings kept app-side; only app-owned providers push them to the engine. */
export type OmpModelOverride = {
  displayName?: string;
  defaultThinkingLevel?: OmpThinkingLevel;
  contextWindow?: number;
  maxTokens?: number;
  supportsImages?: boolean;
};

export type OmpModelOverrideInput = OmpModelOverride & { key: string };

export type OmpCustomModelApiStyle = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export type OmpToolInterceptorRule = {
  path?: string;
  paths?: string[];
  pathPrefix?: string;
  pathPrefixes?: string[];
  rules?: OmpToolInterceptorRule[];
  values?: OmpToolInterceptorRule[];
  items?: OmpToolInterceptorRule[];
  tools?: string[];
  message?: string;
  pattern?: string;
  question?: string;
  flags?: string;
  threshold?: number;
  suggestedTool?: string;
  whenPolicy?: "prompt" | "allow";
};

/** One model stored under a custom OMP service, with what the picker kept. */
export type OmpCustomModelEntry = {
  id: string;
  displayName?: string;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  thinkingLevels: OmpThinkingLevel[];
  defaultThinkingLevel?: OmpThinkingLevel;
  supportsReasoningEffort?: boolean;
};

/** A saved custom service; one provider row owns every model below it. */
export type OmpCustomModelProvider = {
  id: string;
  providerId: string;
  providerName: string;
  baseUrl: string;
  api: OmpCustomModelApiStyle;
  auth: "apiKey" | "none";
  configured: boolean;
  models: OmpCustomModelEntry[];
};

export type OmpCustomModelSaveInput = {
  id?: string;
  providerName: string;
  baseUrl: string;
  api: OmpCustomModelApiStyle;
  auth: "apiKey" | "none";
  models: Array<{
    id: string;
    displayName?: string;
    contextWindow: number;
    maxTokens: number;
    supportsImages?: boolean;
    thinkingLevels?: OmpThinkingLevel[];
    defaultThinkingLevel?: OmpThinkingLevel;
    supportsReasoningEffort?: boolean;
  }>;
  apiKey?: string;
};

export function ompModelOverrideKey(provider: string, modelId: string): string {
  return `${encodeURIComponent(provider)}::${encodeURIComponent(modelId)}`;
}

