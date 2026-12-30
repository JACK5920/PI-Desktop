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

export const apiSettingsEngine = {
listArtifacts: (sessionId: string, limit = 200, turnId?: string, offset = 0) =>
    invoke<ArtifactsListResult>(IPC.invoke.artifactList, { sessionId, limit, offset, ...(turnId ? { turnId } : {}) }),

backgroundTasksOutput: (id: string) =>
    invoke<BackgroundTaskOutput>(IPC.invoke.backgroundTasksOutput, { id }),

backgroundTasksStop: (id: string) =>
    invoke<{ ok: boolean; found: boolean }>(IPC.invoke.backgroundTasksStop, { id }),

onBackgroundTasksChanged: (listener: (payload: { version?: number }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.backgroundTasksChanged, (payload) =>
      listener((payload ?? {}) as { version?: number }),
    );
  },

configSyncGetState: () => invoke<ConfigSyncState>(IPC.invoke.configSyncGetState),

configSyncConfigure: (input: ConfigSyncConfigureInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncConfigure, input),

configSyncTest: (input: ConfigSyncTestInput) =>
    invoke<ConfigSyncTestResult>(IPC.invoke.configSyncTest, input),

configSyncSyncNow: () => invoke<ConfigSyncState>(IPC.invoke.configSyncSyncNow),

configSyncPause: (paused: boolean) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncPause, { paused }),

configSyncUnlock: (backupPassword: string) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncUnlock, { backupPassword }),

configSyncApprove: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncApprove, input),

configSyncReject: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncReject, input),

configSyncMapProject: (input: ConfigSyncMapProjectInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncMapProject, input),

configSyncListHistory: () =>
    invoke<ConfigSyncHistoryEntry[]>(IPC.invoke.configSyncListHistory),

configSyncRestore: (input: ConfigSyncRestoreInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncRestore, input),

configSyncChangePassword: (input: ConfigSyncChangePasswordInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncChangePassword, input),

configSyncDisconnect: () => invoke<ConfigSyncState>(IPC.invoke.configSyncDisconnect),

testNetworkProxy: (settings: unknown) =>
    invoke<{ ok: boolean; error?: string }>(IPC.invoke.networkProxyTest, settings),

/** Installed system font families (Electron main, cached briefly). */
  listSystemFonts: () => invoke<string[]>(IPC.invoke.systemFontsList),

listCommandShells: () =>
    invoke<CommandShellCatalog>(IPC.invoke.commandShellList),

reorderProviders: (input: ProviderReorderInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersReorder, input),

listProviders: () =>
    invoke<{ providers: ProviderPublic[] }>(IPC.invoke.providersList),

createProvider: (input: ProviderCreateInput) =>
    invoke<{ provider: ProviderPublic }>(IPC.invoke.providersCreate, input),

updateProvider: (input: ProviderUpdateInput) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersUpdate,
      input,
    ),

deleteProvider: (id: string) => invoke(IPC.invoke.providersDelete, id),

/**
   * Set or clear one provider's API key. The only write a plugin-declared row
   * accepts from the user path, since `updateProvider` refuses it.
   */
  setProviderSecret: (input: { id: string; secretValue?: string }) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersSetSecret,
      input,
    ),

testProvider: (id: string) => invoke(IPC.invoke.providersTest, id),

/**
   * Discover models from the provider's own endpoint. Saved providers pass
   * providerId (stored secret is reused); the setup form may pass raw config
   * before the provider exists.
   *
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * used instead, `cache` is the local table, `fallback` is just the configured
   * model id.
   *
   * The resolution fields let the form show what the probe actually did:
   * `effectiveBaseUrl` is the address that answered (which may be a completed
   * candidate rather than the typed URL), `discoveryStyle` is how it was asked,
   * and `evidence` is the reason the candidate was chosen.
   */
  listProviderModels: (input: {
    providerId?: string;
    baseUrl?: string;
    apiKey?: string;
    apiStyle?: string;
    headers?: Record<string, string>;
    source?: "cache" | "refresh";
  }) =>
    invoke<{
      models: ModelInfo[];
      source: "cache" | "remote" | "catalog" | "fallback";
      error?: string;
      effectiveBaseUrl?: string;
      discoveryStyle?: string;
      apiStyleHint?: string;
      evidence?: string;
    }>(IPC.invoke.providersListModels, input),

/**
   * Look one hand-typed model id up in the local models.dev snapshot.
   *
   * The discovered list only describes ids a service already serves, so this is
   * the only way a custom id reaches its published limits before the provider
   * is saved. Snapshot read only: no provider network access and no host call.
   * `info` is null when the catalog does not publish the id.
   */
  lookupProviderModel: (input: {
    modelId: string;
    baseUrl?: string;
    providerId?: string;
    vendorKey?: string;
  }) =>
    invoke<{ info: ModelInfo | null }>(IPC.invoke.providersLookupModel, input),

/** Force-refresh models.dev for the running process; release snapshots are bundled. */
  refreshModelCatalog: () =>
    invoke<{
      refreshed: boolean;
      status: {
        loaded: boolean;
        source: "bundled" | "remote" | "empty";
        catalogPath: string;
        fetchedAt?: string;
        providerCount: number;
        modelCount: number;
        lastError?: string;
      };
    }>(IPC.invoke.providersRefreshModelCatalog),

/** models.dev snapshot status for the settings footer; performs no network I/O. */
  modelCatalogStatus: () =>
    invoke<{
      status: {
        loaded: boolean;
        source: "bundled" | "remote" | "empty";
        catalogPath: string;
        fetchedAt?: string;
        providerCount: number;
        modelCount: number;
        lastError?: string;
      };
    }>(IPC.invoke.providersModelCatalogStatus),

/** Vendor catalog plus every locally configured account for each vendor. */
  listOauthVendors: () =>
    invoke<{ vendors: OAuthVendor[] }>(IPC.invoke.providersOauthVendors),

/** Begin a login; progress arrives through `onOauthLogin`. */
  startOauthLogin: (vendorId: string) =>
    invoke<OAuthStartResult>(IPC.invoke.providersOauthStart, vendorId),

/** Answer a prompt; omitting the value cancels the login. */
  respondOauthLogin: (input: OAuthRespondInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthRespond, input),

cancelOauthLogin: (loginId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthCancel, loginId),

deleteOauthAccount: (providerId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthDelete, providerId),

getProject: () =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectGet),

listProjects: () =>
    invoke<{ projects: ProjectRecord[] }>(IPC.invoke.projectList),

listProjectGroups: () =>
    invoke<{ groups: ProjectGroupRecord[] }>(IPC.invoke.projectGroupList),

createRemoteProjectGroup: (name: string, hostKey: string, path: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreateRemote, { name, hostKey, path }),

createProjectGroup: (name: string, folders: string[]) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreate, { name, folders }),

renameProjectGroup: (groupId: string, name: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupRename, { groupId, name }),

// `primary` names the folder that becomes the group's primary root; the host
  // keeps the stored one when it is omitted.
  updateProjectGroup: (
    groupId: string,
    name: string,
    folders: string[],
    primary?: string,
  ) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupUpdate, {
      groupId,
      name,
      folders,
      ...(primary ? { primary } : {}),
    }),

getProjectGroupMemory: (groupId: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemoryGet, { groupId }),

saveProjectGroupMemory: (groupId: string, entries: ProjectMemory["entries"]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemorySave, { groupId, entries }),

getProjectGroupInstructions: (groupId: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsGet, { groupId }),

saveProjectGroupInstructions: (groupId: string, content: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsSave, { groupId, content }),

openProject: () =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectOpen,
    ),

pickProjectFolders: () =>
    invoke<{ folders: string[]; canceled?: boolean }>(IPC.invoke.projectPickFolders),

getProjectMemory: (projectPath: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemoryGet, { projectPath }),

saveProjectMemory: (projectPath: string, entries: ProjectMemoryEntry[]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemorySave, {
      projectPath,
      entries,
    }),

cloneProject: (url: string) =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectClone,
      { url },
    ),

cloneProjectInto: (url: string, parentPath: string) =>
    invoke<{ path: string; name: string }>(IPC.invoke.projectCloneCheckout, {
      url,
      parentPath,
    }),

pickFiles: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickFiles),

readClipboardDirectories: () => invoke<ClipboardDirectoryPaste | null>(IPC.invoke.composerReadClipboardDirectories),

getDroppedFilePath: (file: File) =>
    window.piDesktop?.getDroppedFilePath?.(file) ?? null,

pickPhotos: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickPhotos),

importFiles: (sessionId: string, token: string) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerImportFiles, {
      sessionId,
      token,
    }),

pasteFiles: (sessionId: string, files: ComposerPasteFile[]) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerPasteFiles, {
      sessionId,
      files,
    }),

recordClipboardPaste: (text: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.clipboardRecordPaste, { text }),

clearProject: () => invoke(IPC.invoke.projectClear),

removeProject: (path: string) =>
    invoke<{ removed: boolean; sessionsRemoved: number }>(
      IPC.invoke.projectRemove,
      { path },
    ),

setProject: (path: string) =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectSet, path),

listScheduled: () =>
    invoke<{ tasks: ScheduledTask[] }>(IPC.invoke.scheduledList),

createScheduled: (input: {
    title?: string;
    prompt: string;
    cadence?: ScheduledTask["cadence"];
    enabled?: boolean;
    schedule?: ScheduledTask["schedule"];
    workspacePath?: string;
    permissionMode?: ScheduledTask["permissionMode"];
    thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
    providerId?: string | null;
    modelId?: string | null;
  }) => invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledCreate, input),

updateScheduled: (
    input: Omit<Partial<ScheduledTask>, "providerId" | "modelId" | "thinkingLevel"> & {
      id: string;
      thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
      providerId?: string | null;
      modelId?: string | null;
    },
  ) =>
    invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledUpdate, input),

deleteScheduled: (id: string) => invoke(IPC.invoke.scheduledDelete, id),

executeScheduled: (id: string) => invoke<{ sessionId: string }>(IPC.invoke.scheduledExecute, id),

listScheduledRuns: (options: {
    taskId?: string;
    limit?: number;
    /** One newest run per task, for the task column's own outcomes. */
    latestPerTask?: boolean;
  } = {}) => invoke<{ runs: ScheduledTaskRun[] }>(IPC.invoke.scheduledListRuns, options),

runScheduled: (id: string) =>
    invoke<{ sessionId: string; prompt: string; task: ScheduledTask }>(
      IPC.invoke.scheduledRun,
      id,
    ),

replaceSessionMessages: (sessionId: string, messages: UiMessage[]) =>
    invoke(IPC.invoke.sessionReplaceMessages, { sessionId, messages }),

deleteSessionMessage: (input: { sessionId: string; messageId: string }) =>
    invoke<{ ok: true; deleted: boolean; deletedCount: number }>(IPC.invoke.sessionDeleteMessage, input),

retractPendingSessionPrompt: (input: {
    sessionId: string;
    userMessageId: string;
    turnId?: string;
  }) =>
    invoke<{ ok: true; retracted: boolean; removedCount: number; reason?: string }>(
      IPC.invoke.sessionRetractPendingPrompt, input,
    ),

saveSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    messages: UiMessage[];
    makeActive?: boolean;
  }) =>
    invoke<{ revision: MessageRevisionSummary }>(IPC.invoke.sessionSaveRevision, input),

listSessionRevisions: (sessionId: string, rootUserId: string) =>
    invoke<{ revisions: MessageRevisionSummary[] }>(IPC.invoke.sessionListRevisions, {
      sessionId,
      rootUserId,
    }),

activateSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    revisionIndex: number;
    prefix?: UiMessage[];
    requireCanonicalPrefix?: boolean;
  }) =>
    invoke<{ messages: UiMessage[] }>(IPC.invoke.sessionActivateRevision, input),

steer: (req: AgentSteerRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentSteer, req),

prompt: (req: AgentPromptRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentPrompt, req),

speechStatus: () => invoke<SpeechStatus>(IPC.invoke.speechGetStatus),

speechTranscribe: (req: SpeechTranscribeRequest) =>
    invoke<{ text: string }>(IPC.invoke.speechTranscribe, req),

speechSynthesize: (req: SpeechSynthesizeRequest) =>
    invoke<SpeechSynthesizeResult>(IPC.invoke.speechSynthesize, req),

compact: (req: AgentCompactRequest) =>
    invoke<AgentCompactResponse>(IPC.invoke.agentCompact, req),

abort: (sessionId: string) =>
    invoke(IPC.invoke.agentAbort, { sessionId }),

stopSubagents: (req: AgentStopSubagentsRequest) =>
    invoke<AgentStopSubagentsResponse>(IPC.invoke.agentStopSubagents, req),

stop: (sessionId: string, turnId?: string) =>
    invoke<AgentStopResponse>(IPC.invoke.agentStop, { sessionId, ...(turnId ? { turnId } : {}) }),

queuePrompt: (req: AgentQueuePushRequest) =>
    invoke<QueuedTurnSummary>(IPC.invoke.agentQueuePush, req),

listQueuedPrompts: (sessionId: string) =>
    invoke<{ entries: QueuedTurnSummary[] }>(IPC.invoke.agentQueueList, { sessionId }),

removeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueueRemove, { turnId }),

prioritizeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueuePrioritize, { turnId }),
};
