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

export const apiAppSession = {
getVersion: () => invoke<AppVersionInfo>(IPC.invoke.appGetVersion),

health: () => invoke<HostHealth>(IPC.invoke.appHealth),

getOnboarding: () => invoke<OnboardingState>(IPC.invoke.appGetOnboarding),

dismissOnboarding: () => invoke(IPC.invoke.appDismissOnboarding),

updatesGetState: () => invoke<UpdateState>(IPC.invoke.updatesGetState),

updatesCheck: () => invoke<UpdateState>(IPC.invoke.updatesCheck),

updatesDownload: () => invoke<UpdateState>(IPC.invoke.updatesDownload),

updatesInstall: () => invoke(IPC.invoke.updatesInstall),

updatesOpenReleases: () => invoke(IPC.invoke.updatesOpenReleases),

updatesDismiss: () => invoke(IPC.invoke.updatesDismiss),

openFeedback: () => invoke(IPC.invoke.appOpenFeedback),

listNotifications: (input?: { unreadOnly?: boolean; limit?: number }) =>
    invoke<NotificationListResult>(IPC.invoke.notificationList, input ?? {}),

markNotificationRead: (id: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkRead, { id }),

markAllNotificationsRead: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkAllRead),

clearNotifications: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationClear),

showNativeNotification: (input: {
    id: string;
    sessionId: string;
    kind: "task" | "interactive";
    title: string;
    body: string;
    /** Durable task timestamp used by Main to reject pre-dismissal replays. */
    createdAt?: string;
  }) => invoke<{ shown: boolean }>(IPC.invoke.notificationShowNative, input),

setNotificationViewingSession: (sessionId: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationSetViewingSession, {
      sessionId,
    }),

/**
   * Report the session on screen to the main process. Plugin
   * `pi.session.getActive()` and the `session:activated` event answer from it,
   * so the shell — not a plugin — is what decides which session is active.
   */
  setPluginActiveSession: (input: {
    sessionId: string | null;
    projectPath?: string | null;
    /** Renderer-side counter: a slower push must never undo a newer one. */
    seq?: number;
    /** Identifies the renderer load: a reload restarts the counter, and the
     * main-side high-water mark restarts with it (#1753). */
    bootId?: string;
  }) => invoke<{ ok: boolean }>(IPC.invoke.pluginSessionActive, input),

listSessions: () =>
    invoke<{ sessions: SessionSummary[]; runningSessionIds?: string[] }>(IPC.invoke.sessionList).then((result) => ({
      ...result,
      sessions: result.sessions.map(normalizeSession),
    })),

createSession: (input?: CreateSessionInput) =>
    invoke<{ session: SessionSummary; worktree?: CreatedSessionWorktree }>(
      IPC.invoke.sessionCreate,
      input ?? {},
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),

/** Isolated sessions in git worktrees (ADR 0329). No call returns a path. */
  probeWorktree: (projectPath: string) =>
    invoke<WorktreeProbeResult>(IPC.invoke.worktreeProbe, { projectPath }),

previewWorktreeMerge: (sessionId: string) =>
    invoke<WorktreeMergePreview>(IPC.invoke.worktreePreview, { sessionId }),

mergeWorktree: (sessionId: string, previewToken: string) =>
    invoke<WorktreeMergeOutcome>(IPC.invoke.worktreeMerge, { sessionId, previewToken }),

getWorktreeBehind: (sessionId: string) =>
    invoke<number>(IPC.invoke.worktreeBehind, { sessionId }),

/** Project commits each isolated session lacks, keyed by session id. */
  getWorktreeBehindAll: () => invoke<WorktreeBehindCounts>(IPC.invoke.worktreeBehindAll),

syncWorktree: (sessionId: string) =>
    invoke<WorktreeSyncOutcome>(IPC.invoke.worktreeSync, { sessionId }),

getWorktreePendingWork: (sessionId: string) =>
    invoke<WorktreePendingWork>(IPC.invoke.worktreePendingWork, { sessionId }),

getWorktreeSetupLog: (sessionId: string) =>
    invoke<WorktreeSetupLog>(IPC.invoke.worktreeSetupLog, { sessionId }),

revealWorktree: (sessionId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeReveal, { sessionId }),

getWorktreeSetupCommand: (projectPath: string) =>
    invoke<{ command: string | null }>(IPC.invoke.worktreeSetupCommandGet, { projectPath }),

setWorktreeSetupCommand: (projectPath: string, command: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeSetupCommandSet, { projectPath, command }),

forkSession: (
    sessionId: string,
    title?: string,
    throughMessageId?: string,
    sideChatExcerpt?: string,
    sideChat = false,
  ) =>
    invoke<{ session: SessionDetail }>(IPC.invoke.sessionFork, {
      sessionId,
      title,
      throughMessageId,
      sideChatExcerpt,
      sideChat,
    }).then((result) => ({ ...result, session: normalizeSessionDetail(result.session)! })),

promoteSideChat: (sessionId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.sessionPromoteSideChat, { sessionId }),

searchSessions: (query: string, offset = 0) =>
    invoke<SessionSearchPage>(IPC.invoke.sessionSearch, { query, offset }),

getSearchContext: (request: SessionSearchContextRequest) =>
    invoke<SessionSearchContext>(IPC.invoke.sessionSearchContext, request),

getSession: (id: string, options?: SessionHistoryReadOptions) =>
    invoke<{ session: SessionDetail | null }>(IPC.invoke.sessionGet, {
      id,
      ...(options ?? {}),
    }).then((result) => ({
      ...result,
      session: normalizeSessionDetail(result.session),
    })),

getSessionCollaboration: (sessionId: string) =>
    invoke<SessionCollaborationSummary>(IPC.invoke.sessionCollaboration, { sessionId }),

getSessionUsageCost: (sessionId: string) =>
    invoke<import("@pi-desktop/shared").SessionUsageCost>(IPC.invoke.sessionUsageCost, { sessionId }),

deleteSession: (id: string) => invoke(IPC.invoke.sessionDelete, id),

getSessionScratchPath: (sessionId: string) =>
    invoke<{ path: string }>(IPC.invoke.sessionGetScratchPath, { sessionId }),

openSessionScratchPath: (sessionId: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.sessionOpenScratchPath, {
      sessionId,
    }),

openProjectFolder: (path: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.projectOpenFolder, path),

renameSession: (id: string, title: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.sessionRename, id, title),

/** Ask the host for a first-prompt title; it refuses a renamed session. */
  deriveSessionTitle: (id: string, title: string) =>
    invoke<{ updated: boolean }>(IPC.invoke.sessionDeriveTitle, id, title),

moveSessionProject: (sessionId: string, projectPath: string) =>
    invoke<{ session: SessionSummary }>(IPC.invoke.sessionMoveProject, {
      sessionId,
      projectPath,
    }).then((result) => ({ ...result, session: normalizeSession(result.session) })),

configureSession: (
    id: string,
    config: Pick<SessionSummary, "mode"> &
      Partial<
        Pick<
          SessionSummary,
          | "providerId"
          | "modelId"
          | "thinkingLevel"
          | "permissionMode"
          | "fastMode"
          | "agentEngine"
        >
      >,
  ) =>
    invoke<{ session: SessionSummary }>(
      IPC.invoke.sessionConfigure,
      id,
      config,
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),

scanImportSessions: () =>
    invoke<{
      sessions: ImportCandidate[];
      truncated?: Partial<Record<ImportSource, number>>;
    }>(IPC.invoke.sessionImportScan),

runImportSessions: (items: ImportCandidate[]) =>
    invoke<ImportRunResult>(IPC.invoke.sessionImportRun, items),

scanImportModelConfigs: () =>
    invoke<{ providers: ModelConfigImportCandidate[] }>(
      IPC.invoke.modelConfigImportScan,
    ),

runImportModelConfigs: (items: ModelConfigImportCandidate[]) =>
    invoke<ImportRunResult>(IPC.invoke.modelConfigImportRun, items),

getSettings: () => invoke<AppSettings>(IPC.invoke.settingsGet).then(normalizeSettings),

getOmpEngineStatus: () => invoke<{
    supported: boolean;
    installedVersion?: string | null;
    previousVersion?: string | null;
    latestVersion?: string | null;
    canRollback?: boolean;
    operation?: OmpEngineOperation | null;
  }>(IPC.invoke.ompEngineStatus),

getOmpCustomModels: () => invoke<{
    providers: OmpCustomModelProvider[];
  }>(IPC.invoke.ompCustomModelGet),

saveOmpCustomModel: (input: OmpCustomModelSaveInput) =>
    invoke<OmpCustomModelProvider>(IPC.invoke.ompCustomModelSave, input),

deleteOmpCustomModel: (id: string) => invoke<{ ok: boolean }>(IPC.invoke.ompCustomModelDelete, { id }),

probeOmpCustomModels: (input: {
    baseUrl: string;
    api: OmpCustomModelApiStyle;
    auth: "apiKey" | "none";
    apiKey?: string;
    id?: string;
  }) => invoke<{ models: Array<{ id: string; name?: string; contextWindow?: number }> }>(IPC.invoke.ompCustomModelProbe, input),

getOmpSelectedModel: () =>
    invoke<{ provider: string; modelId: string } | null>(IPC.invoke.ompSelectedModelGet),

getOmpHiddenModels: () => invoke<{ hiddenModels: string[] }>(IPC.invoke.ompModelVisibilityGet),

setOmpHiddenModels: (hiddenModels: string[]) => invoke<{ hiddenModels: string[] }>(IPC.invoke.ompModelVisibilitySet, { hiddenModels }),

getOmpModelOverrides: () => invoke<{ overrides: Record<string, OmpModelOverride> }>(IPC.invoke.ompModelOverrideGet),

setOmpModelOverride: (input: OmpModelOverrideInput) => invoke<{ overrides: Record<string, OmpModelOverride> }>(IPC.invoke.ompModelOverrideSet, input),

getOmpProfileSettings: () => invoke<{
    defaultThinkingLevel: string | null;
    worktreeOnExit: "keep" | "ask" | "remove" | "force" | null;
    toolInterceptorEnabled: boolean | null;
    toolInterceptorRules: OmpToolInterceptorRule[] | null;
    configPath: string;
  }>(IPC.invoke.ompProfileSettingsGet),

setOmpProfileSettings: (input: {
    defaultThinkingLevel?: string | null;
    worktreeOnExit?: "keep" | "ask" | "remove" | "force" | null;
    toolInterceptorEnabled?: boolean | null;
    toolInterceptorRules?: OmpToolInterceptorRule[] | null;
  }) => invoke<{
    defaultThinkingLevel: string | null;
    worktreeOnExit: "keep" | "ask" | "remove" | "force" | null;
    toolInterceptorEnabled: boolean | null;
    toolInterceptorRules: OmpToolInterceptorRule[] | null;
    configPath: string;
  }>(IPC.invoke.ompProfileSettingsSet, input),

stopOmpManagement: () => invoke<{ ok: boolean }>(IPC.invoke.ompManagementStop),

onOmpEngineProgress: (listener: (progress: OmpEngineProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.ompEngineProgress, (payload) => listener(payload as OmpEngineProgress));
  },

installOrUpdateOmpEngine: () => invoke<{
    installedVersion: string | null;
    previousVersion: string | null;
    latestVersion: string | null;
    canRollback: boolean;
    operation: OmpEngineOperation | null;
  }>(IPC.invoke.ompEngineInstallOrUpdate),

cancelOmpEngineOperation: () => invoke<{
    cancelled: boolean;
    operation: OmpEngineOperation | null;
  }>(IPC.invoke.ompEngineCancel),

openOmpReleases: () => invoke<{ ok: boolean }>(IPC.invoke.ompEngineOpenReleases),

openOmpEngineStorageFolder: () => invoke<{ ok: boolean }>(IPC.invoke.ompEngineOpenStorageFolder),

importLocalOmpEngine: () => invoke<{
    cancelled?: boolean;
    installedVersion?: string | null;
    previousVersion?: string | null;
    latestVersion?: string | null;
    canRollback?: boolean;
    operation?: OmpEngineOperation | null;
  }>(IPC.invoke.ompEngineImportLocal),

rollbackOmpEngine: () => invoke<{
    installedVersion: string | null;
    previousVersion: string | null;
    latestVersion: string | null;
    canRollback: boolean;
    operation: OmpEngineOperation | null;
  }>(IPC.invoke.ompEngineRollback),

getPiEngineStatus: () => invoke<PiEngineStatus>(IPC.invoke.piEngineStatus),

installOrUpdatePiEngine: () => invoke<PiEngineStatus>(IPC.invoke.piEngineInstallOrUpdate),

cancelPiEngineOperation: () => invoke<{
    cancelled: boolean;
    operation: PiEngineOperation | null;
  }>(IPC.invoke.piEngineCancel),

openPiEngineReleases: () => invoke<{ ok: boolean }>(IPC.invoke.piEngineOpenReleases),

openPiDependencyRepository: () => invoke<{ ok: boolean }>(IPC.invoke.piEngineOpenDependencyRepository),

rollbackPiEngine: () => invoke<PiEngineStatus>(IPC.invoke.piEngineRollback),

onPiEngineProgress: (listener: (progress: PiEngineProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.piEngineProgress, (payload) => listener(payload as PiEngineProgress));
  },

attachOmpRpc: (input: { sessionId: string; skipMessages?: boolean }) =>
    invoke<{ runId: string; state: unknown; messages: unknown }>(IPC.invoke.ompRpcAttach, input),

clearOmpContext: (input: { sessionId: string }) =>
    invoke<{ droppedCount: number; messages: UiMessage[] }>(IPC.invoke.ompRpcClearContext, input),

forkOmpSession: (input: { sessionId: string; entryId: string }) =>
    invoke<{ session: SessionSummary; parentMessages: UiMessage[] }>(IPC.invoke.ompRpcForkSession, input)
      .then((result) => ({ ...result, session: normalizeSession(result.session) })),

navigateOmpTree: (input: { sessionId: string; entryId: string }) =>
    invoke<{
      cancelled: boolean;
      leafId: string | null;
      previousLeafId: string | null;
      messages: UiMessage[];
      editorText?: string;
      editorImages?: Array<{ dataUrl: string; mimeType: string }>;
    }>(IPC.invoke.ompRpcNavigateTree, input),

ompRpcCommand: (input: { sessionId: string; command: string; fields?: Record<string, unknown> }) =>
    invoke<unknown>(IPC.invoke.ompRpcCommand, input),

reopenOmpRpcWithModel: (input: { sessionId: string; provider: string; modelId: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.ompRpcReopenWithModel, input),

respondOmpRpcUi: (input: { sessionId: string; response: Record<string, unknown> }) =>
    invoke<{ ok: boolean }>(IPC.invoke.ompRpcUiResponse, input),

acquireOmpMicrophone: (input: { sessionId: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.ompMicrophoneAcquire, input),

releaseOmpMicrophone: (input: { sessionId: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.ompMicrophoneRelease, input),

onOmpRpcEvent: (listener: (event: {
    sessionId: string; runId: string; frame: Record<string, unknown>;
  }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.ompRpcEvent, (payload) => listener(payload as {
      sessionId: string; runId: string; frame: Record<string, unknown>;
    }));
  },

computerCapabilities: () => invoke<ComputerCapabilities>(IPC.invoke.computerCapabilities),

computerGrantDescribe: () => invoke<{ grant: ComputerGrantView | null }>(IPC.invoke.computerGrantDescribe),

computerGrantRevoke: (input: { sessionId: string; grantId: string }) =>
    invoke<{ revoked: boolean; requested: boolean }>(IPC.invoke.computerGrantRevoke, input),

onComputerGrantChanged: (listener: (grant: ComputerGrantView | null) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.computerGrantChanged, (payload) =>
      listener((payload ?? null) as ComputerGrantView | null),
    );
  },

onComputerActivityChanged: (listener: (activity: ComputerRunActivity | null) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.computerActivityChanged, (payload) =>
      listener((payload ?? null) as ComputerRunActivity | null),
    );
  },

getStorageInfo: () => invoke<StorageInfo>(IPC.invoke.storageGet),

chooseStorageDirectory: () => invoke<string | null>(IPC.invoke.storageChoose),

migrateStorage: (input: { path: string; language: string }) =>
    invoke<void>(IPC.invoke.storageMigrate, input),

clearStorageCache: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageClearCache, input),

removeStorageBackup: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageRemoveBackup, input),

setSettings: (settings: AppSettings) =>
    invoke(IPC.invoke.settingsSet, validateSettingsWrite(settings)),

/** Store the Jev key in Host secure storage; it is never returned to renderer state. */
  setJevApiKey: (value: string) =>
    invoke<void>(IPC.invoke.secretsSet, { secretRef: JEV_API_KEY_SECRET_REF, value }),

deleteJevApiKey: () => invoke<void>(IPC.invoke.secretsDelete, JEV_API_KEY_SECRET_REF),

hasJevApiKey: () =>
    invoke<{ has: boolean }>(IPC.invoke.secretsHas, JEV_API_KEY_SECRET_REF).then((result) => result.has),

/**
   * Ask TypeSafe whether this key works, without storing anything. Jev keeps
   * a key only after this answered it; the check text is TypeSafe's own.
   */
  testJevApiKey: (value: string) =>
    invoke<JevKeyCheckResult>(IPC.invoke.jevTest, value),

backgroundTasksList: () =>
    invoke<BackgroundTasksListResult>(IPC.invoke.backgroundTasksList),
};
