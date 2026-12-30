// api domain slice split from api.ts; keep property order and bodies unchanged.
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
import type {
  ModelConfigImportCandidate,
  ModelConfigImportSource,
} from "@pi-desktop/shared";
import {
  ClipboardDirectoryPaste,
  ImportSource,
  OmpEngineProgress,
  OmpEngineOperation,
  PiEngineProgress,
  PiEngineOperation,
  PiEngineManifest,
  PiEngineStatus,
  ImportCandidate,
  ImportRunResult,
  ExternalSkillSourceKind,
  ExternalSkillCandidate,
  ExternalSkillSourceReport,
  ExternalSkillScanResult,
  ExternalSkillImportItem,
  ExternalSkillImportPayload,
  ExternalSkillImportRunResult,
  ExternalMcpSourceKind,
  ExternalMcpCandidate,
  ExternalMcpSourceReport,
  ExternalMcpScanResult,
  ExternalMcpImportItem,
  ExternalMcpImportPayload,
  ExternalMcpImportRunResult,
  invoke,
  BackgroundTaskSummary,
  BackgroundTasksListResult,
  ArtifactSummary,
  ArtifactsListResult,
  BackgroundTaskOutput,
  CreateSessionInput,
  normalizeSession,
  normalizeSessionDetail,
  SessionHistoryReadOptions,
  TranscriptDisplayMode,
  isTranscriptDisplayModeValue,
  normalizeSettings,
  validateSettingsWrite,
  normalizePlanProposal,
  normalizePendingPlans,
  normalizePlansChangedEvent,
  isGoalProgressEvent,
  OMP_THINKING_LEVELS,
  OmpThinkingLevel,
  OMP_RPC_THINKING_LEVELS,
  OmpRpcThinkingLevel,
  OmpModelOverride,
  OmpModelOverrideInput,
  OmpCustomModelApiStyle,
  OmpToolInterceptorRule,
  OmpCustomModelEntry,
  OmpCustomModelProvider,
  OmpCustomModelSaveInput,
  ompModelOverrideKey,
} from "./shared";

export const apiPluginsMarket = {
/** Create or reuse the view's web contents. Does not show it. */
  pluginViewOpen: (
    pluginId: string,
    viewId: string,
    extra?: { sessionId?: string; location?: string; tabId?: string },
  ) => invoke(IPC.invoke.pluginViewOpen, { pluginId, viewId, ...extra }),

pluginViewClose: (pluginId: string, viewId: string, extra?: { sessionId: string; tabId?: string }) =>
    invoke(IPC.invoke.pluginViewClose, { pluginId, viewId, ...extra }),

pluginViewSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.pluginViewSetBounds, bounds),

pluginViewSetVisible: (
    pluginId: string,
    viewId: string,
    visible: boolean,
    sessionId?: string,
  ) =>
    invoke(IPC.invoke.pluginViewSetVisible, {
      pluginId,
      viewId,
      visible,
      sessionId,
    }),

marketRefresh: (force = true) =>
    invoke<{
      providerId: string;
      name?: string;
      homepage?: string;
      updatedAt?: string;
      pluginCount: number;
      sourceUrl: string;
    }>(IPC.invoke.marketRefresh, { force }),

marketSearch: (query = "", category = "") =>
    invoke<{
      plugins: MarketPluginSummary[];
      providerId: string;
      sourceUrl: string;
    }>(IPC.invoke.marketSearch, { query, category }),

marketGetDetail: (id: string) =>
    invoke<{ plugin: MarketPluginDetail }>(IPC.invoke.marketGetDetail, id),

marketInstall: (input: {
    id: string;
    version?: string;
    enable?: boolean;
    autoUpdate?: boolean;
    grantedPermissions?: string[];
  }) =>
    invoke<{ result: PluginInstallResult }>(IPC.invoke.marketInstall, input),

marketCheckUpdates: (refreshRemote = true) =>
    invoke<{ updates: unknown[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketCheckUpdates,
      { refreshRemote },
    ),

marketApplyUpdates: (onlyAuto = true) =>
    invoke<{ results: PluginInstallResult[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketApplyUpdates,
      { onlyAuto },
    ),

/** Ask the running install to stop. Only a download can be interrupted. */
  marketCancelInstall: (id: string) =>
    invoke<{ cancelled: boolean; id: string }>(IPC.invoke.marketCancelInstall, { id }),

/**
   * Public rating summaries for plugin ids, keyed by id. Anonymous read
   * through the host; an unreachable or older center rejects instead of
   * answering fabricated zeros, so callers show an unavailable state.
   */
  marketReviewSummaries: (pluginIds: string[]) =>
    invoke<{ summaries: Record<string, PluginReviewSummary> }>(
      IPC.invoke.marketReviewSummaries,
      { pluginIds },
    ).then((result) => result.summaries),

/** One page of public reviews, its summary, and the trusted review URL. */
  marketReviews: (query: PluginReviewQuery) =>
    invoke<PluginReviewPage>(IPC.invoke.marketReviews, query),

/**
   * The center's selected review line for plugin ids, keyed by id. Anonymous
   * read through the host, stable for a UTC day. An older center rejects; the
   * card then simply has no review line.
   */
  marketReviewTickers: (pluginIds: string[]) =>
    invoke<{ tickers: Record<string, PluginReviewTicker> }>(
      IPC.invoke.marketReviewTickers,
      { pluginIds },
    ).then((result) => result.tickers),

/** Import a pi CLI extension file or directory as a development plugin (spec 16 §3). */
  importPiExtension: () =>
    invoke<
      | { canceled: true }
      | {
          canceled: false;
          id: string;
          path: string;
          entries: string[];
          dependencies:
            | { state: "skipped"; reason: "no-package-json" | "no-dependencies" }
            | { state: "installed" }
            | { state: "failed"; error: string; reason?: "npm-unavailable" };
        }
    >(IPC.invoke.pluginImportExtension),

runExtensionCommand: (input: { sessionId: string; name: string; args: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsCommandRun, input),

respondExtensionPrompt: (response: TrustedExtensionUiPromptResponse) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsUiRespond, response),

searchCommands: (query: string) =>
    invoke<{ commands: CommandItem[] }>(
      IPC.invoke.commandPaletteSearch,
      query,
    ),

executeCommand: (commandId: string) =>
    invoke(IPC.invoke.commandPaletteExecute, commandId),

openLogs: () => invoke(IPC.invoke.logOpenFolder),

/**
   * Quit the application. Used by the surfaces that own the window before the
   * shell has data; the main process runs the same ordered shutdown as the Quit
   * menu item, so the answer may never arrive — callers must not depend on it.
   */
  quitApp: () => invoke<{ ok: boolean }>(IPC.invoke.appQuit),

/** Toggles the devtools console; rejects unless developer mode is on. */
  toggleDevTools: (open?: boolean) =>
    invoke<{ open: boolean }>(IPC.invoke.devtoolsToggle, { open }),

workspaceDiff: (request?: string | {
    sessionId?: string;
    baseRef?: string;
    includeBases?: boolean;
  }) => {
    const input = typeof request === "string" ? { sessionId: request } : request ?? {};
    return invoke<WorkspaceDiff>(IPC.invoke.workspaceDiff, input);
  },

githubPullRequestList: (sessionId: string) =>
    invoke<GitHubPullRequestListResult>(IPC.invoke.githubPullRequestList, { sessionId }),

githubPullRequestDetail: (input: { sessionId: string; number: number }) =>
    invoke<GitHubPullRequestDetailResult>(IPC.invoke.githubPullRequestDetail, input),

githubPrReviewAuthStatus: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthStatus),

githubPrReviewAuthConfigure: (input: GitHubPrReviewAppCredentials) =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthConfigure, input),

githubPrReviewAuthStart: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthStart),

githubPrReviewAuthWait: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthWait),

githubPrReviewAuthCancel: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthCancel),

githubPrReviewAuthDisconnect: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthDisconnect),

githubPrReviewAuthClearConfiguration: () =>
    invoke<GitHubPrReviewAuthStatus>(IPC.invoke.githubPrReviewAuthClearConfiguration),

githubPrReviewComment: (input: GitHubPrReviewLineCommentInput) =>
    invoke<GitHubPrReviewWriteResult>(IPC.invoke.githubPrReviewComment, input),

githubPrReviewSubmit: (input: GitHubPrReviewSubmissionInput) =>
    invoke<GitHubPrReviewWriteResult>(IPC.invoke.githubPrReviewSubmit, input),

workspaceReviewRollback: (input: {
    sessionId: string;
    snapshotId: string;
  }) => invoke<ReviewRollbackResult>(IPC.invoke.workspaceReviewRollback, input),

browserNavigate: (url: string, sessionId?: string) =>
    invoke<BrowserState>(IPC.invoke.browserNavigate, { url, sessionId }),

browserAction: (action: BrowserAction) =>
    invoke(IPC.invoke.browserAction, { action }),

browserSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.browserSetBounds, bounds),

browserSetVisible: (visible: boolean) =>
    invoke(IPC.invoke.browserSetVisible, { visible }),

browserOpenExternal: (url?: string) =>
    invoke(IPC.invoke.browserOpenExternal, url ? { url } : {}),

browserGetState: () =>
    invoke<BrowserState | null>(IPC.invoke.browserGetState),

browserGetPages: (sessionId: string) =>
    invoke<BrowserState[]>(IPC.invoke.browserGetPages, { sessionId }),

fsList: (path?: string, sessionId?: string) =>
    invoke<{ entries: FsEntry[] }>(IPC.invoke.fsList, { path: path ?? "", ...(sessionId ? { sessionId } : {}) }),

fsRead: (path: string, mimeType?: string, sessionId?: string) =>
    invoke<FsReadResult>(IPC.invoke.fsRead, {
      path,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),

fsReadImageDataUrl: (ref: string, mimeType?: string, sessionId?: string) =>
    invoke<FsImageDataUrlResult>(IPC.invoke.fsReadImageDataUrl, {
      ref,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),

fsReveal: (path: string, sessionId?: string) => invoke(IPC.invoke.fsReveal, { path, ...(sessionId ? { sessionId } : {}) }),

fsRevealDirectory: (path: string, sessionId: string) =>
    invoke(IPC.invoke.fsReveal, { path, sessionId, directory: true }),

fsOpen: (path: string, mimeType?: string, sessionId?: string) =>
    invoke(IPC.invoke.fsOpen, { path, mimeType, ...(sessionId ? { sessionId } : {}) }),

fsIndex: (sessionId?: string) => invoke<FsIndexResult>(IPC.invoke.fsIndex, { ...(sessionId ? { sessionId } : {}) }),

fsSearch: (sessionId: string | undefined, query: string) =>
    invoke<FsIndexResult>(IPC.invoke.fsSearch, { ...(sessionId ? { sessionId } : {}), query }),

/**
   * Complete a file reference from chat text to a real file (D320 follow-up).
   * The main process owns the root order — project, session scratch,
   * attachments — because only it can see the scratch store. `allowDirectory`
   * lets an exact reference name a real directory (issue #2113); shorthand
   * resolution keeps answering files only.
   */
  fsResolveRef: (
    ref: string,
    sessionId?: string,
  ) =>
    invoke<FsChatRefResolveResult>(IPC.invoke.fsResolveRef, {
      ref,
      ...(sessionId ? { sessionId } : {}),
    }),

composerCommands: () =>
    invoke<{ commands: ComposerCommand[] }>(IPC.invoke.composerCommands),

setWorkPanelReservation: (width: number) =>
    invoke<{ requested: number; reserved: number }>(
      IPC.invoke.windowSetWorkPanelReservation,
      { width },
    ),

setWorkPanelChatWidth: (width: number) =>
    invoke<{ requested: number; applied: number }>(
      IPC.invoke.windowSetWorkPanelChatWidth,
      { width },
    ),

setWindowBackgroundColor: (theme: "light" | "dark", color?: string, cornerRadius?: number) =>
    invoke<{ applied: boolean; theme: "light" | "dark"; color?: string; cornerRadius?: number | null }>(
      IPC.invoke.windowSetBackgroundColor,
      { theme, color, cornerRadius },
    ),

windowControl: (action: WindowControlAction) =>
    invoke<WindowControlState>(
      IPC.invoke.windowControl,
      { action },
    ),

getCloseBehavior: () =>
    invoke<{ behavior: CloseBehavior; supported: boolean }>(
      IPC.invoke.closeBehaviorGet,
    ),

setCloseBehavior: (behavior: CloseBehavior) =>
    invoke<{ behavior: CloseBehavior }>(IPC.invoke.closeBehaviorSet, {
      behavior,
    }),

markLifecycleDialogRendererReady: () =>
    invoke<{ ready: boolean }>(IPC.invoke.lifecycleDialogReady),

respondLifecycleDialog: (requestId: string, choice: LifecycleDialogChoice) =>
    invoke<{ accepted: boolean }>(IPC.invoke.lifecycleDialogRespond, { requestId, choice }),

onLifecycleDialogRequest: (listener: (request: LifecycleDialogRequest) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.lifecycleDialogRequest, (payload) => {
      if (!payload || typeof payload !== "object") return;
      const value = payload as Record<string, unknown>;
      if (
        typeof value.requestId !== "string" ||
        !value.requestId ||
        (value.kind !== "quit-confirmation" && value.kind !== "close-behavior")
      ) return;
      listener({ requestId: value.requestId, kind: value.kind as LifecycleDialogKind });
    });
  },

onLifecycleDialogDismiss: (listener: (requestId: string) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.lifecycleDialogDismiss, (payload) => {
      if (!payload || typeof payload !== "object") return;
      const requestId = (payload as Record<string, unknown>).requestId;
      if (typeof requestId === "string" && requestId) listener(requestId);
    });
  },

getTokenUsageHistory: (query?: { startDate?: number; endDate?: number; bucket?: "day" | "week" | "month" }) =>
    invoke<import("@pi-desktop/shared").TokenUsageHistoryResult>(
      IPC.invoke.statsGetTokenUsageHistory,
      query,
    ),

menuRendererReady: () =>
    invoke<{ ready: boolean }>(IPC.invoke.menuRendererReady),

setTraySessionPreferences: (preferences: TraySessionPreferences) =>
    invoke<{ ok: boolean }>(IPC.invoke.traySetSessionPreferences, preferences),

onTraySessionActivated: (listener: (sessionId: string | null) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.traySessionActivated, (payload) => {
      const sessionId = (payload as { sessionId?: unknown })?.sessionId;
      if (sessionId === null || (typeof sessionId === "string" && sessionId)) listener(sessionId);
    });
  },

nativeMenuAction: (action: NativeMenuAction) =>
    invoke<{ maximized: boolean; fullScreen: boolean }>(
      IPC.invoke.nativeMenuAction,
      { action },
    ),

openWorkPanelTabMenu: (request: WorkPanelTabMenuRequest) =>
    invoke<WorkPanelTabMenuAction | null>(IPC.invoke.workPanelTabMenu, request),

onWindowModeChanged: (listener: (event: WindowControlState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowModeChanged, (payload) => {
      if (!payload || typeof payload !== "object") return;
      listener(payload as WindowControlState);
    });
  },

onWindowMaximized: (listener: (event: { maximized: boolean }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowMaximized, (payload) =>
      listener(payload as { maximized: boolean }),
    );
  },

onWindowFullScreen: (listener: (event: { fullScreen: boolean }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowFullScreen, (payload) =>
      listener(payload as { fullScreen: boolean }),
    );
  },

onWorkPanelResize: (
    listener: (event: {
      phase: "preview" | "commit";
      panelWidth: number;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowWorkPanelResize, (payload) =>
      listener(
        payload as {
          phase: "preview" | "commit";
          panelWidth: number;
        },
      ),
    );
  },
};
