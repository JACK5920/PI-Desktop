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

export const apiProvidersProjects = {
reorderQueuedPrompt: (turnId: string, direction: "up" | "down") =>
    invoke<{ moved: boolean }>(IPC.invoke.agentQueueReorder, { turnId, direction }),

getStatus: (sessionId: string) =>
    invoke<{ status: AgentStatus }>(IPC.invoke.agentGetStatus, sessionId),

getAgentInstructions: (projectPath?: string) =>
    invoke<{ global: AgentInstructionFile; project?: AgentInstructionFile }>(
      IPC.invoke.agentInstructionsGet,
      projectPath === undefined ? {} : { projectPath },
    ),

saveAgentInstructions: (
    scope: AgentInstructionFile["scope"],
    content: string,
    projectPath?: string,
  ) =>
    invoke<{ file: AgentInstructionFile }>(IPC.invoke.agentInstructionsSave, {
      scope,
      content,
      ...(projectPath === undefined ? {} : { projectPath }),
    }),

resolvePermission: (resolution: ToolPermissionResolution) =>
    invoke(IPC.invoke.toolResolvePermission, resolution),

resolveAskTool: (resolution: AskToolResolution) =>
    invoke(IPC.invoke.askToolResolve, resolution),

pendingInteractive: (sessionId: string) =>
    invoke<PendingInteractiveRequests>(IPC.invoke.pendingInteractive, { sessionId }),

pendingPlans: (sessionId?: string) =>
    invoke<PlansPendingResult>(
      IPC.invoke.plansPending,
      sessionId ? { sessionId } : {},
    ).then(normalizePendingPlans),

resolvePlan: (resolution: PlanResolveRequest) =>
    invoke<PlanResolutionResult>(IPC.invoke.plansResolve, resolution),

controlGoal: (request: GoalControlRequest) =>
    invoke<GoalControlResult>(IPC.invoke.goalControl, request),

updateGoalBudget: (request: GoalBudgetUpdateRequest) =>
    invoke<GoalBudgetUpdateResult>(IPC.invoke.goalBudgetUpdate, request),

listPlugins: () =>
    invoke<{ plugins: PluginSummary[] }>(IPC.invoke.pluginList),

/** One renderer slot component asking its own plugin for one JSON answer. */
  pluginRendererCall: (pluginId: string, method: string, args?: unknown) =>
    invoke(IPC.invoke.pluginRendererCall, pluginId, method, args),

/**
   * Picking a folder only reports what it declares; the load happens in
   * `confirmLoadDevPlugin` once the user has seen that.
   */
  loadDevPlugin: () =>
    invoke<{ canceled?: boolean; review?: PluginPermissionReview }>(
      IPC.invoke.pluginLoadDev,
    ),

confirmLoadDevPlugin: (input: { path: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginLoadDevConfirm, input),

/**
   * A manifest that asks for more than the current approval comes back as a
   * `review` instead of a reload, so the page asks before anything is granted.
   */
  reloadPlugin: (id: string) =>
    invoke<{ review?: PluginPermissionReview }>(IPC.invoke.pluginReload, id),

confirmReloadPlugin: (input: { id: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginReloadConfirm, input),

createPluginFromTemplate: (template: string) =>
    invoke<{
      canceled?: boolean;
      id?: string;
      name?: string;
      dir?: string;
      files?: string[];
      review?: PluginPermissionReview;
    }>(IPC.invoke.pluginCreateFromTemplate, { template }),

installPluginFromPath: () => invoke(IPC.invoke.pluginInstallFromPath),

installPluginFromPackage: () => invoke(IPC.invoke.pluginInstallFromPackage),

enablePlugin: (id: string) => invoke(IPC.invoke.pluginEnable, id),

disablePlugin: (id: string) => invoke(IPC.invoke.pluginDisable, id),

uninstallPlugin: (id: string) => invoke(IPC.invoke.pluginUninstall, id),

setPluginAutoUpdate: (id: string, enabled: boolean) =>
    invoke(IPC.invoke.pluginSetAutoUpdate, { id, enabled }),

getPluginSettings: (id: string) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsGet, id),

runPluginComposerTransform: (input: {
    pluginId: string;
    id: string;
    text: string;
    modelKey?: string;
  }) => invoke<string>(IPC.invoke.pluginComposerTransform, input),

setPluginSettings: (id: string, settings: Record<string, unknown>) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsSet, {
      id,
      settings,
    }),

/**
   * Where a plugin's contributions apply. Separate from enable/disable so
   * narrowing a plugin to two projects and then switching it off keeps the list.
   */
  setPluginScope: (id: string, scope: ActivationScope) =>
    invoke<{ plugin?: PluginSummary }>(IPC.invoke.pluginSetScope, { id, scope }),

// --- MCP servers the user owns -------------------------------------------
  listMcpServers: (query?: AgentCapabilityQuery) =>
    invoke<{ servers: McpServerRecord[]; statuses: McpServerStatus[] }>(
      IPC.invoke.mcpList,
      query,
    ),

/** Create or replace a server; the id decides which level-local file. */
  upsertMcpServer: (server: McpServerInput) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpUpsert, server),

removeMcpServer: (
    id: string,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpRemove, { id, ...query }),

setMcpServerEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpSetEnabled, { id, enabled, ...query }),

setMcpServerScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.mcpSetScope, { id, scope }),

/**
   * Move one server to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or name renames the arriving server.
   */
  transferMcpServer: (move: AgentCapabilityMove) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpTransfer, move),

/** Force one handshake and report what happened, for the editor's test button. */
  testMcpServer: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ status: McpServerStatus }>(IPC.invoke.mcpTest, { id, ...query }),

/** Launch browser-based OAuth 2.1 authorization flow for an HTTP MCP server. */
  startMcpOAuth: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ ok: boolean; loginId: string }>(IPC.invoke.mcpOauthStart, { id, ...query }),

cancelMcpOAuth: (payload: { loginId?: string; id?: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.mcpOauthCancel, payload),

/** Accept a pasted `mcpServers` block; bad entries are reported, not fatal. */
  importMcpServers: (text: string) =>
    invoke<{
      imported: McpServerRecord[];
      failed: Array<{ id: string; reason: string }>;
    }>(IPC.invoke.mcpImport, { text }),

/**
   * Scan third-party AI-tool config files for MCP server definitions. The
   * scanner never throws; a source that failed to read is reported with an
   * `error` on its row and a zero count.
   */
  scanExternalMcp: (query?: { projectPath?: string }) =>
    invoke<ExternalMcpScanResult>(IPC.invoke.mcpImportScan, query ?? {}),

/**
   * Import each candidate through `mcp.upsert` one at a time; a `disabled`
   * item is turned off with `mcp.setEnabled` after it is written. One failure
   * never aborts the batch.
   */
  runExternalMcpImport: (payload: ExternalMcpImportPayload) =>
    invoke<ExternalMcpImportRunResult>(IPC.invoke.mcpImportRun, payload),

/** Query the configured market sources; `failedSources` names dead ones. */
  searchMcpMarketRegistry: (query: string, sources: MarketSource[], options?: { more?: boolean }) =>
    invoke<{ entries: McpCatalogEntry[]; failedSources?: string[]; exhausted?: boolean }>(
      IPC.invoke.mcpMarketSearch,
      { query, sources, ...options },
    ),

// --- Skill market ----------------------------------------------------------
  searchSkillMarket: (query: string, sources: { id: string; name: string; url: string }[]) =>
    invoke<{
      entries: SkillCatalogEntry[];
      failedSources?: string[];
      /**
       * Why each named source failed, so the market can explain a policy/DNS
       * refusal instead of reporting every source as merely unreachable.
       */
      failureKinds?: Record<string, "policy" | "fake-ip" | "unresolved" | "network">;
      /**
       * The host, the address it resolved to, and the guard's own reason behind
       * each failed source. Without them the panel can say a source was refused
       * but not *what* was refused — and `198.18.0.1` is what tells a user their
       * proxy is in fake-IP mode. `route` adds which route the guard judged that
       * address on, so a fake-IP refusal on a direct route reads apart from one
       * on a proxied route (issue #419, ADR 0272).
       */
      failureDetails?: Record<
        string,
        { host?: string; address?: string; reason?: string; addressKind?: string; route?: string }
      >;
    }>(IPC.invoke.skillMarketSearch, { query, sources }),

/** Fetch one catalog document (frontmatter split off) for preview/install. */
  fetchSkillMarketDocument: (entry: SkillCatalogEntry) =>
    invoke<{ name?: string; description?: string; body: string; resources?: Array<{ path: string; body: string }> }>(
      IPC.invoke.skillMarketFetch,
      { entry },
    ),

// --- Skills the user owns -------------------------------------------------
  listBuiltinSkills: () =>
    invoke<{ builtins: BuiltinSkillRecord[] }>(IPC.invoke.skillBuiltinList),

setBuiltinSkillEnabled: (id: string, enabled: boolean) =>
    invoke<{ id: string; enabled: boolean }>(IPC.invoke.skillBuiltinSetEnabled, { id, enabled }),

listUserSkills: (query?: AgentCapabilityQuery) =>
    invoke<{ skills: UserSkillRecord[] }>(IPC.invoke.skillList, query),

createUserSkill: (skill: UserSkillInput) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillCreate, skill),

/**
   * Opens a native picker for one file or multiple skill folders.
   * Folder results report successful and failed imports independently.
   */
  importUserSkill: (
    query?: AgentCapabilityQuery & {
      sourceKind?: "file" | "dir";
      mode?: "copy" | "link";
    },
  ) => invoke<{
    canceled?: boolean;
    skill?: UserSkillRecord;
    imported?: UserSkillRecord[];
    failed?: Array<{ path: string; error: string }>;
  }>(IPC.invoke.skillImport, query),

/**
   * Scan third-party AI-tool skill directories. The scanner never throws;
   * a source that failed to read is reported with an `error` on its row.
   */
  scanExternalSkills: (query?: { projectPath?: string }) =>
    invoke<ExternalSkillScanResult>(IPC.invoke.skillImportScan, query ?? {}),

/**
   * Import each candidate through `skills.import` one at a time. `mode`
   * defaults to `"copy"`; a `dir` shape sends its `rootDir` as the source
   * path so host-core knows it is a `<name>/SKILL.md` skill.
   */
  runExternalSkillsImport: (payload: ExternalSkillImportPayload) =>
    invoke<ExternalSkillImportRunResult>(IPC.invoke.skillImportRun, payload),

updateUserSkill: (id: string, skill: Omit<UserSkillInput, "id">) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillUpdate, { id, ...skill }),

/** The record plus the document body, for the editor. */
  readUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ skill: UserSkillRecord | null; body?: string }>(IPC.invoke.skillRead, {
      id,
      ...query,
    }),

removeUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillRemove, { id, ...query }),

setUserSkillEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.skillSetEnabled, { id, enabled, ...query }),

setUserSkillScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.skillSetScope, { id, scope }),

/**
   * Move one skill to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or display name renames the arriving skill.
   */
  transferUserSkill: (move: AgentCapabilityMove) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillTransfer, move),

/**
   * Level and project must travel with the id: a project skill has no global
   * counterpart to fall back to, so resolving by id alone would miss it.
   */
  revealUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillReveal, { id, ...query }),

// --- Subagents the user owns ----------------------------------------------
  listUserSubagents: (query?: Pick<AgentCapabilityQuery, "level">) =>
    invoke<{ subagents: UserSubagentRecord[] }>(IPC.invoke.subagentList, query),

/**
   * What `Task` would offer right now, merged across the shipped builtins and
   * the registry. `builtins` keeps a switched-off default in the list, flagged
   * `enabled: false`, so Settings can still show that row and its switch.
   */
  subagentCatalog: () =>
    invoke<{
      subagents: SubagentDefinition[];
      builtins: Array<SubagentDefinition & { enabled: boolean }>;
      diagnostics: string[];
      projectPath: string | null;
    }>(IPC.invoke.subagentCatalog),

createUserSubagent: (subagent: UserSubagentInput) =>
    invoke<{ subagent: UserSubagentRecord }>(IPC.invoke.subagentCreate, subagent),

updateUserSubagent: (id: string, subagent: Omit<UserSubagentInput, "id">) =>
    invoke<{ subagent: UserSubagentRecord }>(IPC.invoke.subagentUpdate, {
      id,
      ...subagent,
    }),

/** The record plus the document body, for the editor. */
  readUserSubagent: (id: string) =>
    invoke<{ subagent: UserSubagentRecord | null; body?: string }>(
      IPC.invoke.subagentRead,
      id,
    ),

removeUserSubagent: (id: string) => invoke(IPC.invoke.subagentRemove, id),

setUserSubagentEnabled: (id: string, enabled: boolean) =>
    invoke(IPC.invoke.subagentSetEnabled, { id, enabled }),

/**
   * Turn one shipped default off, or back on. The id is the `Task` handle
   * (`explorer`), never a document id: a builtin has no file to switch.
   */
  setBuiltinSubagentEnabled: (id: string, enabled: boolean) =>
    invoke<{ id: string; enabled: boolean }>(IPC.invoke.subagentSetBuiltinEnabled, {
      id,
      enabled,
    }),

setUserSubagentScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.subagentSetScope, { id, scope }),

/** Registry entries reveal by id; project documents pass their own path. */
  revealSubagent: (target: { id?: string; path?: string }) =>
    invoke(IPC.invoke.subagentReveal, target),

openPluginPanel: (id: string) => invoke(IPC.invoke.pluginOpenPanel, id),

togglePluginLauncher: () => invoke(IPC.invoke.pluginLauncherToggle),

dismissPluginLauncher: () => invoke(IPC.invoke.pluginLauncherDismiss),

/** Everything the launcher can show: launchable plugins plus installed apps. */
  launcherCatalog: () => invoke<LauncherCatalog>(IPC.invoke.pluginLauncherCatalog),

launcherOpenApp: (appId: string) =>
    invoke(IPC.invoke.pluginLauncherOpenApp, { appId }),

launcherOpenPlugin: (request: LauncherOpenPluginRequest) =>
    invoke(IPC.invoke.pluginOpenPanel, request),

/**
   * Ask for a window height that fits what the panel currently renders. The
   * host clamps the value into the supported range and ignores nonsense.
   */
  launcherSetContentHeight: (height: number) =>
    invoke(IPC.invoke.pluginLauncherContentHeight, { height }),

/** Leave the panel, focus the main window, and open the plugin market page. */
  launcherOpenPluginMarket: () =>
    invoke(IPC.invoke.pluginLauncherOpenMarket),

listPluginThemes: () => invoke<PluginTheme[]>(IPC.invoke.pluginThemes),

listPluginProviderCatalog: () =>
    invoke<PluginProviderCatalogMeta[]>(IPC.invoke.pluginProviderCatalog),

listPluginScenicThemesDestinations: () => invoke<PluginScenicThemesDestinationMeta[]>(IPC.invoke.pluginScenicThemesDestinations),

setPluginScenicThemeBlur: (pluginId: string, themeId: string, blur: number) => invoke(IPC.invoke.pluginScenicThemesSetBlur, { pluginId, themeId, blur }),

listPluginServices: () => invoke<PluginServiceStatus[]>(IPC.invoke.pluginServices),

/**
   * Work panel views, already filtered by permission, activation scope, and
   * entry existence, with titles resolved for the active locale (ADR 0104).
   */
  listPluginViews: () => invoke<PluginViewMeta[]>(IPC.invoke.pluginViews),
};
