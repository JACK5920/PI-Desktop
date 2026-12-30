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

export const apiBrowserWindowEvents = {
onMenuCommand: (listener: (command: AppMenuCommand) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.menuCommand, (payload) =>
      listener((payload as { command: AppMenuCommand }).command),
    );
  },

onBrowserState: (listener: (state: BrowserState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserState, (payload) =>
      listener(payload as BrowserState),
    );
  },

onBrowserPreview: (
    listener: (event: {
      sessionId: string;
      path?: string;
      url?: string;
      tabId?: string;
      revealOnly?: boolean;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserPreview, (payload) =>
      listener(payload as {
        sessionId: string;
        path?: string;
        url?: string;
        tabId?: string;
        revealOnly?: boolean;
      }),
    );
  },

/**
   * A plugin asked to show one of its own views in a session's work panel
   * (`pi.ui.revealView`). The shell owns tabs, so it opens the tab for the
   * session the main process already validated as the active one.
   */
  onPluginViewReveal: (
    listener: (event: {
      pluginId: string;
      viewId: string;
      sessionId: string;
      location?: string;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginViewReveal, (payload) => {
      const event = payload as {
        pluginId?: unknown;
        viewId?: unknown;
        sessionId?: unknown;
        location?: unknown;
      };
      if (
        typeof event?.pluginId !== "string" ||
        typeof event?.viewId !== "string" ||
        typeof event?.sessionId !== "string"
      ) {
        return;
      }
      listener({
        pluginId: event.pluginId,
        viewId: event.viewId,
        sessionId: event.sessionId,
        ...(typeof event.location === "string" && event.location ? { location: event.location } : {}),
      });
    });
  },

/** Shell-only composer target, offer and clear messages. */
  onPluginComposerSuggestion: (listener: (event: ComposerSuggestionMessage) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginComposerSuggestion, (payload) => {
      const event = payload as {
        kind?: unknown;
        requestId?: unknown;
        pluginId?: unknown;
        sessionId?: unknown;
        turnId?: unknown;
        text?: unknown;
        candidates?: unknown;
        revision?: unknown;
        validUntil?: unknown;
        expiresAt?: unknown;
      };
      if (event?.kind === "clear") {
        listener({
          kind: "clear",
          ...(typeof event.pluginId === "string" && event.pluginId ? { pluginId: event.pluginId } : {}),
          ...(typeof event.sessionId === "string" && event.sessionId ? { sessionId: event.sessionId } : {}),
        });
        return;
      }
      if (typeof event?.requestId !== "string" || typeof event.sessionId !== "string") return;
      if (event.kind === "target") {
        listener({ kind: "target", requestId: event.requestId, sessionId: event.sessionId });
        return;
      }
      if (event.kind !== "offer" || typeof event.pluginId !== "string" ||
          typeof event.expiresAt !== "number" || !Number.isFinite(event.expiresAt)) return;
      const offer = {
        kind: "offer" as const,
        requestId: event.requestId,
        pluginId: event.pluginId,
        sessionId: event.sessionId,
        ...(typeof event.turnId === "string" && event.turnId ? { turnId: event.turnId } : {}),
        expiresAt: event.expiresAt,
      };
      if (event.candidates !== undefined) {
        if (!Array.isArray(event.candidates) || event.candidates.length < 1 ||
            event.candidates.length > 3 || !event.candidates.every((text) => typeof text === "string" && text) ||
            typeof event.revision !== "string" || !event.revision ||
            typeof event.validUntil !== "number" || !Number.isFinite(event.validUntil)) return;
        listener({ ...offer, candidates: event.candidates, revision: event.revision, validUntil: event.validUntil });
      } else if (typeof event.text === "string") {
        listener({ ...offer, text: event.text });
      }
    });
  },

pluginComposerSuggestionResult: (input: ComposerSuggestionAnswer) =>
    invoke<{ ok: boolean }>(IPC.invoke.pluginComposerSuggestionResult, input),

onBrowserOpenFile: (listener: (event: { path: string }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserOpenFile, (payload) => {
      const event = payload as { path?: unknown };
      if (typeof event?.path === "string") listener({ path: event.path });
    });
  },

onAgentEvent: (listener: (event: AgentEventEnvelope) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.agentMessage, (payload) =>
      listener(payload as AgentEventEnvelope),
    );
  },

onAgentQueueChanged: (listener: (event: AgentQueueChangedEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.agentQueueChanged, (payload) =>
      listener(payload as AgentQueueChangedEvent),
    );
  },

onPlansChanged: (listener: (event: PlanningStateEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.plansChanged, (payload) =>
      listener(normalizePlansChangedEvent(payload)),
    );
  },

onGoalProgress: (listener: (event: GoalProgressEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.goalProgress, (payload) => {
      if (isGoalProgressEvent(payload)) listener(payload);
    });
  },

getTodos: (sessionId: string) =>
    invoke<SessionTodoSnapshot>(IPC.invoke.todosGet, { sessionId }),

onTodosChanged: (listener: (snapshot: SessionTodoSnapshot) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.todosChanged, (payload) =>
      listener(payload as SessionTodoSnapshot),
    );
  },

onOauthLogin: (listener: (event: OAuthLoginEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.providersOauth, (payload) =>
      listener(payload as OAuthLoginEvent),
    );
  },

onMcpOAuth: (listener: (event: McpOAuthLoginEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.mcpOauth, (payload) =>
      listener(payload as McpOAuthLoginEvent),
    );
  },

onExtensionPrompt: (listener: (prompt: TrustedExtensionUiPrompt) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.extensionsUiPrompt, (payload) =>
      listener(payload as TrustedExtensionUiPrompt),
    );
  },

onExtensionStatus: (listener: (event: TrustedExtensionStatusEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.extensionsStatus, (payload) =>
      listener(payload as TrustedExtensionStatusEvent),
    );
  },

onToast: (listener: (message: string) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.toast, (payload) =>
      listener((payload as { message: string }).message),
    );
  },

onInsecureEndpointNotice: (listener: (payload: { host: string }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.insecureEndpointNotice, (payload) =>
      listener(payload as { host: string }),
    );
  },

onHostStatus: (listener: (status: HostStatusEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.hostStatus, (payload) =>
      listener(payload as HostStatusEvent),
    );
  },

onNotificationChanged: (
    listener: (notification: AppNotification) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationChanged, (payload) =>
      listener((payload as { notification: AppNotification }).notification),
    );
  },

onNotificationSound: (listener: () => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationSound, () => listener());
  },

// --- Remote hosts (R2b pairing UX) -----------------------------------------
  /** Paired remote `pi-host` list, redacted so no device token reaches here. */
  listRemoteHosts: () =>
    invoke<{ hosts: RemoteHostSummary[] }>(IPC.invoke.remoteHostList),

/** Exchange `ppt1.` pairing token for a durable device token and connect. */
  pairRemoteHost: (request: RemoteHostPairRequest) =>
    invoke<RemoteHostPairResult>(IPC.invoke.remoteHostPair, request),

/**
   * Install and pair a `pi-host` over SSH on a machine the user already
   * reaches, then bring it online (spec §5.2). Credentials come from the
   * user's own SSH configuration and agent.
   */
  bootstrapRemoteHost: (request: RemoteHostBootstrapRequest) =>
    invoke<RemoteHostBootstrapResult>(IPC.invoke.remoteHostBootstrap, request),

/** Close and drop a paired host by its stable routing key. */
  removeRemoteHost: (hostKey: string) =>
    invoke<{ ok: true }>(IPC.invoke.remoteHostRemove, { hostKey }),

reconnectRemoteHost: (hostKey: string) =>
    invoke<{ host: RemoteHostSummary }>(IPC.invoke.remoteHostReconnect, { hostKey }),

remoteHostBrowseProjects: (hostKey: string, path?: string) =>
    invoke<RemoteHostBrowseProjectsResult>(IPC.invoke.remoteHostBrowseProjects, { hostKey, ...(path === undefined ? {} : { path }) }),

remoteHostProjects: (hostKey: string) =>
    invoke<RemoteHostProjectsResult>(IPC.invoke.remoteHostProjects, { hostKey }),

registerRemoteProject: (hostKey: string, path: string) =>
    invoke<RemoteHostRegisterProjectResult>(IPC.invoke.remoteHostRegisterProject, { hostKey, path }),

remoteHostSessions: (hostKey: string) =>
    invoke<RemoteHostSessionsResult>(IPC.invoke.remoteHostSessions, { hostKey }),

createRemoteSession: (request: RemoteHostCreateSessionRequest) =>
    invoke<RemoteHostCreateSessionResult>(IPC.invoke.remoteHostCreateSession, request),

syncRemoteProviders: (request: RemoteHostSyncProvidersRequest) =>
    invoke<RemoteHostSyncProvidersResult>(IPC.invoke.remoteHostSyncProviders, request),

remoteWorkspaceList: (sessionId: string, path = "") =>
    invoke<{ entries: FsEntry[] }>(IPC.invoke.fsList, { sessionId, path }),

remoteWorkspaceRead: (sessionId: string, path: string) =>
    invoke<FsReadResult>(IPC.invoke.fsRead, { sessionId, path }),

remoteWorkspaceDiff: (sessionId: string) =>
    invoke<WorkspaceDiff>(IPC.invoke.workspaceDiff, { sessionId }),

onRemoteInteractions: (listener: (event: RemoteInteractionUpdate) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.remoteInteractions, (payload) => listener(payload as RemoteInteractionUpdate));
  },

onSessionsChanged: (
    listener: (event: {
      reason?: string;
      pluginId?: string;
      projectPath?: string | null;
      selectSessionId?: string;
      /**
       * The one session whose transcript changed. A plugin message write names
       * it so the shell can repaint an already open transcript (ADR 0339).
       */
      sessionId?: string;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.sessionsChanged, (payload) =>
      listener(
        (payload ?? {}) as {
          reason?: string;
          pluginId?: string;
          projectPath?: string | null;
          selectSessionId?: string;
          sessionId?: string;
        },
      ),
    );
  },

onNotificationActivated: (
    listener: (event: { id: string; sessionId: string }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationActivated, (payload) =>
      listener(payload as { id: string; sessionId: string }),
    );
  },

onUpdateState: (listener: (state: UpdateState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.updatesState, (payload) =>
      listener(payload as UpdateState),
    );
  },

onPluginInstallProgress: (listener: (event: PluginInstallProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginInstallProgress, (payload) =>
      listener(payload as PluginInstallProgress),
    );
  },

onPluginChanged: (
    listener: (event: { reason?: string; pluginId?: string }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginChanged, (payload) =>
      listener((payload ?? {}) as { reason?: string; pluginId?: string }),
    );
  },

onSettingsChanged: (listener: (patch: Record<string, unknown>) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.settingsChanged, (payload) =>
      listener((payload ?? {}) as Record<string, unknown>),
    );
  },

onConfigSyncChanged: (listener: (state: ConfigSyncState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.configSyncChanged, (payload) =>
      listener(payload as ConfigSyncState),
    );
  },

onConfigSyncProgress: (listener: (progress: ConfigSyncProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.configSyncProgress, (payload) =>
      listener(payload as ConfigSyncProgress),
    );
  },

onPluginLauncherShown: (listener: () => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginLauncherShown, () => listener());
  },
};
