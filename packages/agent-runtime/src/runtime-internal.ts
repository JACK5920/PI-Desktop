// The runtime split must not make internal state part of the public API.
import type { DesktopAgentRuntime } from "./runtime.js";

type PublicKeys =
  | "abort"
  | "activateTrustedExtensionAgent"
  | "compactManually"
  | "dispose"
  | "executeApprovedPlan"
  | "firstMismatch"
  | "getHostToolDefinitions"
  | "getMode"
  | "getStatus"
  | "getTrustedExtensionReports"
  | "loadTrustedExtensions"
  | "matches"
  | "prompt"
  | "requestGracefulStop"
  | "resolveAskTool"
  | "runTrustedExtensionCommand"
  | "sessionId"
  | "setCompactionSettings"
  | "setFastMode"
  | "setInfiniteProviderRetry"
  | "setMode"
  | "setPluginSkills"
  | "steer"
  | "steeringContext"
  | "stopSubagents";

type AssertNever<T extends never> = T;
type NoLeaks = AssertNever<Exclude<keyof DesktopAgentRuntime, PublicKeys>>;
type NoRemovals = AssertNever<Exclude<PublicKeys, keyof DesktopAgentRuntime>>;

// Explicit union of the keys used by the extracted modules. Each module narrows it further.
export interface RuntimeInternals {
  readonly abort: DesktopAgentRuntime["abort"];
  readonly abortRunningDelegations: DesktopAgentRuntime["abortRunningDelegations"];
  acceptingSteering: DesktopAgentRuntime["acceptingSteering"];
  readonly activateDeferredTools: DesktopAgentRuntime["activateDeferredTools"];
  activeApprovedExecution: DesktopAgentRuntime["activeApprovedExecution"];
  activeCompaction: DesktopAgentRuntime["activeCompaction"];
  activeDeferredToolNames: DesktopAgentRuntime["activeDeferredToolNames"];
  activeGoalExecution: DesktopAgentRuntime["activeGoalExecution"];
  activeProviderRetryAttempt: DesktopAgentRuntime["activeProviderRetryAttempt"];
  activeToolAborts: DesktopAgentRuntime["activeToolAborts"];
  activeToolCalls: DesktopAgentRuntime["activeToolCalls"];
  activeToolProgressCleanups: DesktopAgentRuntime["activeToolProgressCleanups"];
  readonly activeTools: DesktopAgentRuntime["activeTools"];
  agent: DesktopAgentRuntime["agent"];
  agentActivity: DesktopAgentRuntime["agentActivity"];
  readonly agentSystemPromptContent: DesktopAgentRuntime["agentSystemPromptContent"];
  allowSilentCompletion: DesktopAgentRuntime["allowSilentCompletion"];
  readonly appendDelegationRow: DesktopAgentRuntime["appendDelegationRow"];
  readonly appendLiveEntry: DesktopAgentRuntime["appendLiveEntry"];
  readonly appendedDelegationRowIds: DesktopAgentRuntime["appendedDelegationRowIds"];
  readonly applyExtensionAgent: DesktopAgentRuntime["applyExtensionAgent"];
  readonly applyHostedSearch: DesktopAgentRuntime["applyHostedSearch"];
  autonomousExecution: DesktopAgentRuntime["autonomousExecution"];
  readonly availableSubagentModelKeys: DesktopAgentRuntime["availableSubagentModelKeys"];
  batchPlanner: DesktopAgentRuntime["batchPlanner"];
  readonly beginDelegationWait: DesktopAgentRuntime["beginDelegationWait"];
  readonly buildCheckpoint: DesktopAgentRuntime["buildCheckpoint"];
  readonly buildContextCompactionTool: DesktopAgentRuntime["buildContextCompactionTool"];
  readonly buildEnterModeTool: DesktopAgentRuntime["buildEnterModeTool"];
  readonly buildGoalReportTool: DesktopAgentRuntime["buildGoalReportTool"];
  readonly buildRolloverCheckpoint: DesktopAgentRuntime["buildRolloverCheckpoint"];
  readonly buildSubagentListTool: DesktopAgentRuntime["buildSubagentListTool"];
  readonly buildSubagentStopTool: DesktopAgentRuntime["buildSubagentStopTool"];
  readonly buildSubagentTool: DesktopAgentRuntime["buildSubagentTool"];
  readonly buildSubagentWaitTool: DesktopAgentRuntime["buildSubagentWaitTool"];
  readonly buildSubmitTool: DesktopAgentRuntime["buildSubmitTool"];
  builtinTools: DesktopAgentRuntime["builtinTools"];
  readonly checkpointDetails: DesktopAgentRuntime["checkpointDetails"];
  readonly checkpointDetailsWithGeneration: DesktopAgentRuntime["checkpointDetailsWithGeneration"];
  readonly claimProviderRetry: DesktopAgentRuntime["claimProviderRetry"];
  readonly clearAgentActivity: DesktopAgentRuntime["clearAgentActivity"];
  readonly clearMutationRecovery: DesktopAgentRuntime["clearMutationRecovery"];
  readonly codexShapedPreparation: DesktopAgentRuntime["codexShapedPreparation"];
  commandShell: DesktopAgentRuntime["commandShell"];
  compactionAbort: DesktopAgentRuntime["compactionAbort"];
  compactionAborted: DesktopAgentRuntime["compactionAborted"];
  compactionDiagnosticBudget: DesktopAgentRuntime["compactionDiagnosticBudget"];
  compactionEnabled: DesktopAgentRuntime["compactionEnabled"];
  compactionInProgress: DesktopAgentRuntime["compactionInProgress"];
  compactionRequestShape: DesktopAgentRuntime["compactionRequestShape"];
  compactionShapeLogged: DesktopAgentRuntime["compactionShapeLogged"];
  readonly compactionStrategy: DesktopAgentRuntime["compactionStrategy"];
  readonly compactionSummaryWouldExceedBudget: DesktopAgentRuntime["compactionSummaryWouldExceedBudget"];
  readonly composeSystemPrompt: DesktopAgentRuntime["composeSystemPrompt"];
  computerUseEnabled: DesktopAgentRuntime["computerUseEnabled"];
  readonly contextBudget: DesktopAgentRuntime["contextBudget"];
  contextFallbackReminderClaimed: DesktopAgentRuntime["contextFallbackReminderClaimed"];
  contextReminderClaimed: DesktopAgentRuntime["contextReminderClaimed"];
  readonly createCheckpoint: DesktopAgentRuntime["createCheckpoint"];
  readonly createExtensionBridge: DesktopAgentRuntime["createExtensionBridge"];
  readonly createFallbackCheckpoint: DesktopAgentRuntime["createFallbackCheckpoint"];
  currentAssistant: DesktopAgentRuntime["currentAssistant"];
  deferredToolNames: DesktopAgentRuntime["deferredToolNames"];
  delegateMutationTerminations: DesktopAgentRuntime["delegateMutationTerminations"];
  readonly delegateNeedsWorktree: DesktopAgentRuntime["delegateNeedsWorktree"];
  delegatePermissionScopes: DesktopAgentRuntime["delegatePermissionScopes"];
  readonly delegateToolCalls: DesktopAgentRuntime["delegateToolCalls"];
  delegateWorktrees: DesktopAgentRuntime["delegateWorktrees"];
  readonly delegatedToolCallIds: DesktopAgentRuntime["delegatedToolCallIds"];
  readonly delegationChains: DesktopAgentRuntime["delegationChains"];
  readonly delegationModelKeyFor: DesktopAgentRuntime["delegationModelKeyFor"];
  delegationWaitTargets: DesktopAgentRuntime["delegationWaitTargets"];
  delegations: DesktopAgentRuntime["delegations"];
  disposed: DesktopAgentRuntime["disposed"];
  readonly emit: DesktopAgentRuntime["emit"];
  readonly emitCompactionDiagnostic: DesktopAgentRuntime["emitCompactionDiagnostic"];
  readonly emitCompactionFailure: DesktopAgentRuntime["emitCompactionFailure"];
  readonly emitCompactionFailureDiagnostic: DesktopAgentRuntime["emitCompactionFailureDiagnostic"];
  readonly endDelegationWait: DesktopAgentRuntime["endDelegationWait"];
  readonly entriesWithCompaction: DesktopAgentRuntime["entriesWithCompaction"];
  readonly extensionCwd: DesktopAgentRuntime["extensionCwd"];
  readonly extensionModelRegistry: DesktopAgentRuntime["extensionModelRegistry"];
  readonly extensionProviderFor: DesktopAgentRuntime["extensionProviderFor"];
  extensionProviderHeaders: DesktopAgentRuntime["extensionProviderHeaders"];
  extensionRunner: DesktopAgentRuntime["extensionRunner"];
  extensionSessionName: DesktopAgentRuntime["extensionSessionName"];
  readonly extensionToolResult: DesktopAgentRuntime["extensionToolResult"];
  extensionTurnIndex: DesktopAgentRuntime["extensionTurnIndex"];
  failedHostToolCalls: DesktopAgentRuntime["failedHostToolCalls"];
  readonly fallbackPreparation: DesktopAgentRuntime["fallbackPreparation"];
  readonly fallbackRetainedTail: DesktopAgentRuntime["fallbackRetainedTail"];
  fastMode: DesktopAgentRuntime["fastMode"];
  readonly finalizeCurrentAssistant: DesktopAgentRuntime["finalizeCurrentAssistant"];
  readonly findDeferredTools: DesktopAgentRuntime["findDeferredTools"];
  readonly finishDelegation: DesktopAgentRuntime["finishDelegation"];
  readonly fitSummaryInputToBudget: DesktopAgentRuntime["fitSummaryInputToBudget"];
  readonly forwardAgentEventToExtensions: DesktopAgentRuntime["forwardAgentEventToExtensions"];
  fullEntries: DesktopAgentRuntime["fullEntries"];
  readonly generateChunkedCompaction: DesktopAgentRuntime["generateChunkedCompaction"];
  readonly generateCompaction: DesktopAgentRuntime["generateCompaction"];
  readonly getStatus: DesktopAgentRuntime["getStatus"];
  host: DesktopAgentRuntime["host"];
  infiniteProviderRetry: DesktopAgentRuntime["infiniteProviderRetry"];
  readonly installCheckpoint: DesktopAgentRuntime["installCheckpoint"];
  instructionExecution: DesktopAgentRuntime["instructionExecution"];
  readonly isDefinitionPinOverride: DesktopAgentRuntime["isDefinitionPinOverride"];
  readonly isIdle: DesktopAgentRuntime["isIdle"];
  readonly isSessionModelOverride: DesktopAgentRuntime["isSessionModelOverride"];
  jevApiKey: DesktopAgentRuntime["jevApiKey"];
  readonly keepTurnOpenForDelegates: DesktopAgentRuntime["keepTurnOpenForDelegates"];
  lastCompactionFailure: DesktopAgentRuntime["lastCompactionFailure"];
  liveCommentary: DesktopAgentRuntime["liveCommentary"];
  readonly liveSessionContext: DesktopAgentRuntime["liveSessionContext"];
  readonly loadPathInstructions: DesktopAgentRuntime["loadPathInstructions"];
  readonly loadTrustedExtensionsForSession: DesktopAgentRuntime["loadTrustedExtensionsForSession"];
  mode: DesktopAgentRuntime["mode"];
  model: DesktopAgentRuntime["model"];
  models: DesktopAgentRuntime["models"];
  mutationFailureCounts: DesktopAgentRuntime["mutationFailureCounts"];
  mutationOwners: DesktopAgentRuntime["mutationOwners"];
  mutationRecoveryGraces: DesktopAgentRuntime["mutationRecoveryGraces"];
  readonly noHistoryResumeMessage: DesktopAgentRuntime["noHistoryResumeMessage"];
  readonly normalizeAskQuestions: DesktopAgentRuntime["normalizeAskQuestions"];
  readonly noteDelegationActivity: DesktopAgentRuntime["noteDelegationActivity"];
  onDiagnostic: DesktopAgentRuntime["onDiagnostic"];
  onEvent: DesktopAgentRuntime["onEvent"];
  overflowRecoveryAttempted: DesktopAgentRuntime["overflowRecoveryAttempted"];
  overflowRecoveryInProgress: DesktopAgentRuntime["overflowRecoveryInProgress"];
  readonly pathLockKey: DesktopAgentRuntime["pathLockKey"];
  pendingAskTools: DesktopAgentRuntime["pendingAskTools"];
  readonly pendingCurrentTurnDelegations: DesktopAgentRuntime["pendingCurrentTurnDelegations"];
  pendingModelCompaction: DesktopAgentRuntime["pendingModelCompaction"];
  pendingMutationTermination: DesktopAgentRuntime["pendingMutationTermination"];
  pendingOverflow: DesktopAgentRuntime["pendingOverflow"];
  pendingProgressTurnRerun: DesktopAgentRuntime["pendingProgressTurnRerun"];
  pendingProviderRetry: DesktopAgentRuntime["pendingProviderRetry"];
  pendingSilentTurnRerun: DesktopAgentRuntime["pendingSilentTurnRerun"];
  pendingSteering: DesktopAgentRuntime["pendingSteering"];
  pendingUserMessageId: DesktopAgentRuntime["pendingUserMessageId"];
  readonly performCompaction: DesktopAgentRuntime["performCompaction"];
  readonly persistCheckpoint: DesktopAgentRuntime["persistCheckpoint"];
  readonly planSummaryRequests: DesktopAgentRuntime["planSummaryRequests"];
  pluginSkills: DesktopAgentRuntime["pluginSkills"];
  pluginTools: DesktopAgentRuntime["pluginTools"];
  readonly prepareCompactionInput: DesktopAgentRuntime["prepareCompactionInput"];
  readonly prepareFallbackCompactionInput: DesktopAgentRuntime["prepareFallbackCompactionInput"];
  readonly preparePathToolCall: DesktopAgentRuntime["preparePathToolCall"];
  preparedPathToolArgs: DesktopAgentRuntime["preparedPathToolArgs"];
  progressTurnRerunAttempted: DesktopAgentRuntime["progressTurnRerunAttempted"];
  progressTurnRerunInProgress: DesktopAgentRuntime["progressTurnRerunInProgress"];
  projectInstructions: DesktopAgentRuntime["projectInstructions"];
  projectPath: DesktopAgentRuntime["projectPath"];
  provider: DesktopAgentRuntime["provider"];
  readonly providerErrorWithDiagnostics: DesktopAgentRuntime["providerErrorWithDiagnostics"];
  providerFetchFailure: DesktopAgentRuntime["providerFetchFailure"];
  providerRateLimitRetryAttempt: DesktopAgentRuntime["providerRateLimitRetryAttempt"];
  providerRequestBytes: DesktopAgentRuntime["providerRequestBytes"];
  providerRequestMessages: DesktopAgentRuntime["providerRequestMessages"];
  providerResponseStatus: DesktopAgentRuntime["providerResponseStatus"];
  providerRetryAbort: DesktopAgentRuntime["providerRetryAbort"];
  providerRetryHeaders: DesktopAgentRuntime["providerRetryHeaders"];
  providerRetryInProgress: DesktopAgentRuntime["providerRetryInProgress"];
  providerTransientRetryAttempt: DesktopAgentRuntime["providerTransientRetryAttempt"];
  readonly providerTransportHealth: DesktopAgentRuntime["providerTransportHealth"];
  readonly pruneFinishedDelegations: DesktopAgentRuntime["pruneFinishedDelegations"];
  readonly publishDelegationSettlement: DesktopAgentRuntime["publishDelegationSettlement"];
  readonly reasoningReplayIdentity: DesktopAgentRuntime["reasoningReplayIdentity"];
  readonly rebuildToolCatalog: DesktopAgentRuntime["rebuildToolCatalog"];
  readonly recordContextCalibration: DesktopAgentRuntime["recordContextCalibration"];
  readonly recoverCompactionFailure: DesktopAgentRuntime["recoverCompactionFailure"];
  readonly refreshDelegationWait: DesktopAgentRuntime["refreshDelegationWait"];
  readonly registerBatchCall: DesktopAgentRuntime["registerBatchCall"];
  remoteWorkspace: DesktopAgentRuntime["remoteWorkspace"];
  readonly reportMutationTermination: DesktopAgentRuntime["reportMutationTermination"];
  requestStartedAt: DesktopAgentRuntime["requestStartedAt"];
  readonly rerunProgressOnlyTurn: DesktopAgentRuntime["rerunProgressOnlyTurn"];
  readonly rerunSilentTurn: DesktopAgentRuntime["rerunSilentTurn"];
  readonly resolveOwnToolOutcome: DesktopAgentRuntime["resolveOwnToolOutcome"];
  readonly resolveResumeChain: DesktopAgentRuntime["resolveResumeChain"];
  readonly resolveSubagentModel: DesktopAgentRuntime["resolveSubagentModel"];
  readonly resumedChainProvider: DesktopAgentRuntime["resumedChainProvider"];
  readonly retainPendingSteering: DesktopAgentRuntime["retainPendingSteering"];
  readonly retainedReasoningForCheckpoint: DesktopAgentRuntime["retainedReasoningForCheckpoint"];
  readonly retainedUserMessageBudget: DesktopAgentRuntime["retainedUserMessageBudget"];
  readonly retryActivityError: DesktopAgentRuntime["retryActivityError"];
  readonly retryPendingProviderFailure: DesktopAgentRuntime["retryPendingProviderFailure"];
  runCancelled: DesktopAgentRuntime["runCancelled"];
  readonly runCompaction: DesktopAgentRuntime["runCompaction"];
  readonly runningDelegationIds: DesktopAgentRuntime["runningDelegationIds"];
  readonly runningDelegations: DesktopAgentRuntime["runningDelegations"];
  readonly scopeDelegateTools: DesktopAgentRuntime["scopeDelegateTools"];
  scratchDir: DesktopAgentRuntime["scratchDir"];
  readonly seedResumedDelegate: DesktopAgentRuntime["seedResumedDelegate"];
  readonly sessionId: DesktopAgentRuntime["sessionId"];
  readonly setAgentActivity: DesktopAgentRuntime["setAgentActivity"];
  readonly setAgentMessages: DesktopAgentRuntime["setAgentMessages"];
  readonly setAgentSystemPrompt: DesktopAgentRuntime["setAgentSystemPrompt"];
  readonly setAgentTools: DesktopAgentRuntime["setAgentTools"];
  readonly setExtensionModel: DesktopAgentRuntime["setExtensionModel"];
  readonly setMode: DesktopAgentRuntime["setMode"];
  readonly setPlanningState: DesktopAgentRuntime["setPlanningState"];
  readonly settleDelegateWorktree: DesktopAgentRuntime["settleDelegateWorktree"];
  readonly settleDelegation: DesktopAgentRuntime["settleDelegation"];
  silentTurnRerunAttempted: DesktopAgentRuntime["silentTurnRerunAttempted"];
  silentTurnRerunInProgress: DesktopAgentRuntime["silentTurnRerunInProgress"];
  readonly steeringAdmission: DesktopAgentRuntime["steeringAdmission"];
  steeringContinuation: DesktopAgentRuntime["steeringContinuation"];
  steeringWaitAbort: DesktopAgentRuntime["steeringWaitAbort"];
  readonly stopSubagents: DesktopAgentRuntime["stopSubagents"];
  streamStartedAt: DesktopAgentRuntime["streamStartedAt"];
  readonly subagentGuidance: DesktopAgentRuntime["subagentGuidance"];
  subagentModelKeys: DesktopAgentRuntime["subagentModelKeys"];
  subagentOverrideProviders: DesktopAgentRuntime["subagentOverrideProviders"];
  readonly subagentProvider: DesktopAgentRuntime["subagentProvider"];
  subagentProviders: DesktopAgentRuntime["subagentProviders"];
  readonly subagentToolError: DesktopAgentRuntime["subagentToolError"];
  subagents: DesktopAgentRuntime["subagents"];
  readonly summaryInputLimit: DesktopAgentRuntime["summaryInputLimit"];
  suppressOverflowRunEnd: DesktopAgentRuntime["suppressOverflowRunEnd"];
  suppressProgressTurnRunEnd: DesktopAgentRuntime["suppressProgressTurnRunEnd"];
  suppressProviderRetryRunEnd: DesktopAgentRuntime["suppressProviderRetryRunEnd"];
  suppressSilentTurnRunEnd: DesktopAgentRuntime["suppressSilentTurnRunEnd"];
  readonly systemJournal: DesktopAgentRuntime["systemJournal"];
  readonly terminateParentTurn: DesktopAgentRuntime["terminateParentTurn"];
  terminatingToolCalls: DesktopAgentRuntime["terminatingToolCalls"];
  thinkingLevel: DesktopAgentRuntime["thinkingLevel"];
  toolCatalog: DesktopAgentRuntime["toolCatalog"];
  readonly toolRowFromEnvelope: DesktopAgentRuntime["toolRowFromEnvelope"];
  readonly touchDelegationPhase: DesktopAgentRuntime["touchDelegationPhase"];
  readonly transcriptHistory: DesktopAgentRuntime["transcriptHistory"];
  trustedExtensionLoad: DesktopAgentRuntime["trustedExtensionLoad"];
  trustedExtensionSpecs: DesktopAgentRuntime["trustedExtensionSpecs"];
  turnEpoch: DesktopAgentRuntime["turnEpoch"];
  turnHadError: DesktopAgentRuntime["turnHadError"];
  turnId: DesktopAgentRuntime["turnId"];
  turnSubagentUsage: DesktopAgentRuntime["turnSubagentUsage"];
  readonly unknownResumeMessage: DesktopAgentRuntime["unknownResumeMessage"];
  visualizationsDir: DesktopAgentRuntime["visualizationsDir"];
  readonly waitForAskTool: DesktopAgentRuntime["waitForAskTool"];
  readonly waitForBatchWritableDelegations: DesktopAgentRuntime["waitForBatchWritableDelegations"];
  readonly waitForDelegations: DesktopAgentRuntime["waitForDelegations"];
  readonly waitForIdleAndSteering: DesktopAgentRuntime["waitForIdleAndSteering"];
  workspaceRoot: DesktopAgentRuntime["workspaceRoot"];
  writeLocks: DesktopAgentRuntime["writeLocks"];
}
