// DesktopAgentRuntime orchestrates turns on top of the runtime-support helpers.
// Top-level helpers, constants and types live in runtime-support.ts and are
// re-exported here so existing imports from ./runtime.js keep working.

import { MAX_MUTATION_RECOVERY_FAILURES, BASH_PATCH_FAILURE_KEY, RECOVERABLE_MUTATION_ERROR_CODES, mutationFailureKey, isPatchCommand, mutationTerminationAdvice, mutationTerminationMessage } from "./mutation-recovery.js";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";
import { resolveMcpToolSelection } from "./mcp-tool-selection.js";
import { concreteResponseModel } from "./response-model.js";
import { BatchPlanner, withBatchTurn } from "./batch-planner.js";
import { SteeringAdmission } from "./steering-admission.js";
import { TOOL_EXECUTION_SPECS, resolveBatchExecutionMode, toolExecutionMode, withDynamicTaskExecutionMode } from "./tool-execution-policy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { TOOL_ACTIVATION_SECTION, toolDeclarationPolicy, toolActivationSection, restoredToolActivation, syncToolActivation, type ToolDeclarationPolicy } from "./fixed-tool-declarations.js";
import { orderSystemRows, SystemTranscriptJournal } from "./system-transcript-journal.js";
import { planWorkspaceRequiredResult } from "./plan-workspace-error.js";
import { accountModelStream } from "./request-usage.js";
import { modeToolDenial, retainModeToolDeclaration, withModeExecutionGuard } from "./mode-tool-access.js";
import { restoreHostedSearchReplay } from "./hosted-search-replay.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { recoverMalformedToolCalls } from "./tool-call-recovery.js";
import { textToolCallDiagnostic } from "./text-tool-call.js";
import { buildJobTools } from "./background-job-tools.js";
import { imageGenerationDescription, imageGenerationParameters } from "./image-generation/tool.js";
import { todoWriteDescription, todoWriteParameters } from "./todo-tool.js";
import { createJevClassifierTool } from "./jev-classifier-tool.js";
import { scheduledToolParameters, scheduledToolDescriptions } from "./scheduled-tools.js";
import { withPiFileOpToolNames } from "./pi-file-ops.js";
import { remoteMutationIdentity } from "./remote-workspace.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { settledDelegationMessage, taskMessageSnapshot } from "./delegation-message.js";
import { Agent, type AgentContext, type AgentEvent, type AgentLoopTurnUpdate, type AgentMessage, type AgentTool, type AgentToolResult, type AfterToolCallContext, type AfterToolCallResult, type BeforeToolCallContext, type BeforeToolCallResult, type PrepareNextTurnContext } from "@earendil-works/pi-agent-core";
import { isContextOverflow, getCurrentTools, getToolStateChanges, toToolDeclaration, type Api, type AssistantMessage, type Model, type Models, type SimpleStreamOptions, type Usage, type UserMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { OAUTH_AUTH_KIND, type TrustedExtensionCommand, type TrustedExtensionDiagnostic, type TrustedExtensionSpec, type TrustedExtensionUiResponse } from "@pi-desktop/shared";
import type { TrustedExtensionRunner, RegisteredTrustedExtensionAgent, TrustedExtensionBridge } from "./extensions/runner.js";
import type { AgentActivity, AgentActivityAgentPhase, AgentActivityError, AgentEventEnvelope, AgentStatus, AskToolQuestion, AskToolRequest, AskToolResolution, ContextCompactionFallback, CommandShellOption, ContextCompactionReason, ContextCompactionRecord, ContextCompactionSettings, MessageUsage, Mode, PlanExecution, PlanProposal, PlanningState, SubagentDefinition, SessionThinkingLevel, SubagentThinkingLevel, ThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { addUsage, checkpointGeneration, contextCompactionMark, cumulativeDelta, DEFAULT_SUBAGENT_PERMISSION, askToolOptionLabel, formatAskToolOutput, formatSessionMessage, hostedSearchFromMessage, isCommandShellOption, isAskToolQuestionWithinLimit, isToolsOutputParams, MAX_ASK_TOOL_QUESTION_CHARS, MAX_SUBAGENT_CONCURRENCY, normalizeAskToolOption, normalizeSubagentName, proposalKindForMode, resolveSubagentToolNames, subagentModelKey, subagentToolsLabel, type ProposalKind, type SubagentPermission, GEN_UI_SKILL_ID, withoutReasoningReplayPlaceholder } from "@pi-desktop/shared";
import { createStreamCoalescer, type StreamCoalescer } from "./stream-coalescer.js";
import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";
import type { RuntimeHost } from "./host-client.js";
import { classifyAgentError } from "./agent-errors.js";
import { captureAssistantProviderReplay, restoreAssistantProviderReplay, providerReplayForBubble, providerReplayToolCallSignatures } from "./assistant-provider-replay.js";
import { assistantContent, sameCommentaryBoundaries, type CommentaryTranscript, isRecord, nowIso, timestampMs, toJsonObject, toJsonValue, truncateTextWithMarker, usageFromPi, usageToPi } from "./agent-messages.js";
import { hostContentBlockText } from "./tool-result-content.js";
import { withExplicitRequired } from "./tool-schema.js";
import { buildSessionContext } from "./session-context.js";
import { collectMessageFileOperations, prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { compact, previousSummaryBody } from "./pi-runtime-compaction-summary.js";
import { admitCheckpoint } from "./compaction-admission.js";
import { estimateContextTokens } from "./pi-runtime-estimates.js";
import { convertToLlmForProvider } from "./pi-runtime-messages.js";
import { withPluginModelContext } from "./plugin-model-context.js";
import type { CompactionEntry, CompactionPreparation, CompactionSettings, Entry, MessageEntry } from "./pi-runtime-types.js";
import { initialSystemTranscript, CONTEXT_BUDGET_SECTION, syncSystemSections, systemTranscriptCheckpoint, removeTrailingAssistantMessages, rebuildSystemTranscript, replaceSystemPrompt, systemPromptContent } from "./system-transcript.js";
import { dedupeToolCallMessages, createToolCallIdentity, reportDuplicateToolCallDrop } from "./tool-call-dedupe.js";
import { apiBindingForProviderModel, buildProviderModel, copilotRequestHeaders, createExtensionAgentModels, createProviderModels, DEFAULT_CONTEXT_WINDOW, providerRequestFetch, providerRequestKey, type RuntimeProviderConfig } from "./provider-binding.js";
import { contextBudgetFor, automaticCompactionThresholdFor, contextBudgetLimitsFor, retainedUserMessageBudget, type ContextBudget } from "./context-budget.js";
import { PathMutex } from "./path-lock.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import { extractReadFiles, isReadOnlyToolName, listedReadFiles, originalTaskFromTranscript, rebuildChainsFromTranscript, selectChainRows, seedDelegateMessages, type DelegationChain } from "./delegation-history.js";
import { clampOutputToContext, effectiveModelContextWindow, estimateOutputCapInputTokens, requestTranscript, supportsMidConversationSystemMessages } from "./output-cap.js";
import { composeSubagentSystemPrompt, MAX_SUBAGENT_REPORT_CHARS, SubagentRun, SUBAGENT_LIST_TOOL_NAME, SUBAGENT_STOP_TOOL_NAME, SUBAGENT_TOOL_NAME, SUBAGENT_WAIT_TOOL_NAME, type SubagentRunResult, type SubagentToolOutcome } from "./subagent.js";
import { composeModeSystemPrompt, DEFAULT_RUNTIME_SYSTEM_PROMPT } from "./mode-prompts.js";
import { agentThinkingLevel, clampThinkingLevel, omitThinkingModel } from "./thinking-level.js";
import { alignRetainedReasoningIdentity, harvestRetainedReasoning, type ReasoningReplayIdentity } from "./reasoning-replay.js";
import { genericModelConfig, visionFromModelConfig } from "./model-capabilities.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import { projectMemoryPrompt } from "./project-memory-prompt.js";
import { pluginSkillsPrompt, pluginSkillsPromptSections, SKILL_TOOL_NAME, type PluginSkillDef } from "./plugin-skills-prompt.js";
import { pluginSkillsDigest } from "./plugin-skills.js";
import { openCodeEndpointFromProvider, withOpenCodeSessionHeaders } from "./opencode-session-headers.js";
import { withFastModeOptions } from "./fast-mode.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import type { CompactionRequestShape } from "./compaction-diagnostics.js";
import { addSummaryUsage, compactionSummaryInputLimit, compactionSummaryOutputBudget, compactionSummaryReserveTokens, COMPACTION_SUMMARY_RETRY_POLICY, estimateSummaryPromptTokens, planSummaryChunks, reduceSummaryInput } from "./compaction-summary-input.js";
import { COMPACTION_RETAINED_TAIL_SHAPE, selectRecentTail } from "./compaction-tail.js";
import { mergeProviderHeaders, providerHeadersEqual, withProviderHeaders } from "./provider-headers.js";
import { captureProviderResponse, classifyProviderError, createProviderRetryStream, delayWithAbort, PROVIDER_RATE_LIMIT_MAX_RETRIES, PROVIDER_TRANSIENT_MAX_RETRIES, carriesRetryDelayHeaders, isTransientProviderRetryCode, providerRateLimitDelayMs, providerSetupRetryDelayMs, streamIdleTimeoutMs, withStreamIdleTimeout } from "./provider-retry.js";
import { ContextEstimateCalibration, type ContextCalibration } from "./context-calibration.js";
import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import { createProviderTransportHealth, explainsProviderFetchFailure, withProviderFetchFailure, type ProviderFetchFailure, type ProviderTransportHealth } from "./provider-transport-recovery.js";
export type { RuntimeProviderConfig } from "./provider-binding.js";

import { AGENT_CORE_TOOL_NAMES, ASK_TOOL_NAME, CHAT_CORE_TOOL_NAMES, COMPACTION_FALLBACK_KEEP_RECENT_RATIO, COMPACTION_FALLBACK_MARKER, COMPACTION_FALLBACK_MAX_SUMMARY_CHARS, COMPACTION_FALLBACK_MIN_TAIL_SCALE, COMPACTION_FALLBACK_NOTICE_TOKENS, COMPACTION_FALLBACK_NO_SUMMARY, CONTEXT_COMPACTION_TOOL_DESCRIPTION, CONTEXT_COMPACTION_TOOL_NAME, CONTEXT_COMPACTION_TOOL_REPLY, CONTEXT_FALLBACK_REMINDER_TOKENS, CONTEXT_REMINDER_MAX_TOKENS, CONTEXT_REMINDER_MIN_TOKENS, CONTEXT_REMINDER_RATIO, CONTEXT_ROLLOVER_SUMMARY, DELEGATION_DEFAULT_MODEL_GUIDANCE, DELEGATION_MODEL_OPT_IN_GUIDANCE, DELEGATION_RESUME_PROMPT, ENTER_TOOL_NAMES, GOAL_REPORT_TOOL_NAME, MAX_ACCEPTED_COMMAND_TIMEOUT, MAX_COMMAND_TIMEOUT_SECONDS, MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES, MAX_RETAINED_DELEGATIONS, MAX_TOOL_SEARCH_RESULT_NAMES, MIN_COMMAND_TIMEOUT_SECONDS, MODE_TRANSITION_TOOL_NAMES, PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS, PATH_MUTATING_TOOLS, PATH_SCOPED_INSTRUCTION_TOOLS, PROGRESS_TURN_NUDGE, PROVIDER_REQUEST_MAX_RETRIES, READ_ONLY_CORE_TOOLS, SILENT_TURN_NUDGE, SUBMIT_TOOL_NAMES, TASKWAIT_DEFAULT_TIMEOUT_SECONDS, TASKWAIT_MAX_TIMEOUT_SECONDS, TOOL_ABORT_GRACE_MS, TOOL_OUTPUT_UPDATE_THROTTLE_MS, TOOL_SEARCH_NAME, agentActivityEqual, aliasParam, appendToolProgress, boundedText, commandShellGuidance, commandShellToolDescription, commandTimeoutMs, compactionEnabled, contextBudgetReminder, contextFallbackReminder, delegateWorktreeNote, delegationSummary, emptyFileOps, enterToolKind, estimateToolTokenUsage, estimateVisibleResponseOutputTokens, formatDelegationHeartbeat, formatDelegationResults, formatScratchDirForShell, goalProgressReportFromUnknown, isMissingToolResultPlaceholder, isProgressOnlyAssistantTurn, isolatedWorkspaceGuidance, looksLikePseudoToolCall, messageRequestsTools, modeLabel, normalizeToolParams, pathInstructionScope, pathParam, promptContent, requireAliasedParams, resolveCompactionStrategy, retainedTailForContext, runtimeAttachmentFromMessage, safeJson, selectRetainedUserMessages, shellScratchVariable, stripCompactionFallbackNotice, submitToolKind, toolResultFromUi, toolSearchActivatedNames, trustedExtensionIds, turnAbortedError, waitingSubagentsActivity, withoutInlineBinary } from "./runtime-support.js";
import type { AgentRuntimeDiagnostic, AgentRuntimeOptions, CheckpointBuild, CheckpointBuildSuccess, CheckpointPersistResult, CompactionFailureReason, CompactionRetentionMode, CompactionStrategy, DelegateWorktreeSettlement, DelegationRecord, PathInstructionResolution, PluginToolDef, RuntimeMatchConfig, RuntimePrompt, ShapedPreparation, ToolCatalogEntry, ToolEndEvent, ToolStartEvent } from "./runtime-support.js";
import { buildToolDefinitionsImpl } from "./runtime-tool-catalog.js";
import { runPendingRecoveriesImpl, retryPendingProviderFailureImpl, providerErrorWithDiagnosticsImpl, claimProviderRetryImpl, resetRunRecoveryStateImpl, rerunSilentTurnImpl, rerunProgressOnlyTurnImpl, retryActivityErrorImpl, recoverProviderTransportImpl, clearMutationRecoveryImpl } from "./runtime-recovery.js";
import { handleAgentEventImpl, finalizeCurrentAssistantImpl, appendLiveEntryImpl, applyHostedSearchImpl } from "./runtime-events.js";
import { resolveResumeChainImpl, resumedChainProviderImpl, seedResumedDelegateImpl, isDefinitionPinOverrideImpl, isSessionModelOverrideImpl, resolveSubagentModelImpl, subagentModelSummaryImpl, availableSubagentModelKeysImpl, delegationModelKeyForImpl, subagentProviderImpl, subagentGuidanceImpl, scopeDelegateToolsImpl, subagentToolErrorImpl, noHistoryResumeMessageImpl, unknownResumeMessageImpl } from "./runtime-delegation-resume.js";
import { settleDelegationImpl, stopSubagentsImpl, noteDelegationActivityImpl, appendDelegationRowImpl, publishDelegationSettlementImpl, finishDelegationImpl, settleDelegateWorktreeImpl, delegateNeedsWorktreeImpl, pruneFinishedDelegationsImpl, touchDelegationPhaseImpl, runningDelegationsImpl, currentTurnDelegationsImpl, abortDelegationsFromPreviousTurnsImpl, beginDelegationWaitImpl, endDelegationWaitImpl, refreshDelegationWaitImpl, keepTurnOpenForDelegatesImpl, terminateParentTurnImpl, pendingCurrentTurnDelegationsImpl, runningDelegationIdsImpl, abortRunningDelegationsImpl, waitForDelegationsImpl } from "./runtime-delegations.js";
import { buildSubmitToolImpl, buildGoalReportToolImpl, buildToolSearchToolImpl, buildEnterModeToolImpl, buildContextCompactionToolImpl, waitForAskToolImpl, normalizeAskQuestionsImpl, resolvePendingAskToolsImpl, waitForBatchWritableDelegationsImpl, registerBatchCallImpl, preparePathToolCallImpl } from "./runtime-tool-definitions.js";
import { buildSubagentToolImpl, buildSubagentWaitToolImpl, buildSubagentListToolImpl, buildSubagentStopToolImpl } from "./runtime-subagent-tools.js";
import { buildCheckpointImpl, buildRolloverCheckpointImpl, createCheckpointImpl, checkpointDetailsWithGenerationImpl, checkpointDetailsImpl, persistCheckpointImpl, installCheckpointImpl, retainedReasoningForCheckpointImpl, reasoningReplayIdentityImpl, liveSessionContextImpl, entriesWithCompactionImpl } from "./runtime-compaction-checkpoint.js";
import { runCompactionImpl, prepareCompactionInputImpl, generateCompactionImpl, generateChunkedCompactionImpl, performCompactionImpl, recoverCompactionFailureImpl, createFallbackCheckpointImpl, fallbackPreparationImpl, fallbackRetainedTailImpl, prepareFallbackCompactionInputImpl, fitSummaryInputToBudgetImpl, summaryInputLimitImpl, compactionSummaryWouldExceedBudgetImpl, planSummaryRequestsImpl, emitCompactionDiagnosticImpl, emitCompactionFailureImpl, emitCompactionFailureDiagnosticImpl, compactManuallyImpl, automaticCompactionNeededImpl, automaticCompactionWouldExceedHardLimitImpl, codexShapedPreparationImpl } from "./runtime-compaction.js";
import { buildToolParameters } from "./runtime-tool-parameters.js";
import { afterToolCallImpl, extensionToolCallImpl, extensionToolResultImpl, extensionContextImpl, forwardAgentEventToExtensionsImpl, createExtensionBridgeImpl, extensionCwdImpl, extensionProviderForImpl, extensionModelRegistryImpl, setExtensionModelImpl, applyExtensionAgentImpl, activateTrustedExtensionAgentImpl, loadTrustedExtensionsImpl, loadTrustedExtensionsForSessionImpl, runTrustedExtensionCommandImpl, getTrustedExtensionReportsImpl, withExtensionProviderHooksImpl, extensionBeforeAgentStartImpl } from "./runtime-extensions.js";

export { sessionReferenceBlock, TOOL_SEARCH_NAME, ASK_TOOL_NAME, COMPACTION_FALLBACK_MARKER, PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS, looksLikePseudoToolCall, isProgressOnlyAssistantTurn, formatScratchDirForShell, commandShellGuidance, toolResultFromUi, delegateWorktreeNote, isolatedWorkspaceGuidance } from "./runtime-support.js";
export type { RuntimePromptAttachment, RuntimePrompt, DelegationStatus, DelegationRecord, CompactionStrategy, PluginToolDef, AgentRuntimeOptions, AgentRuntimeDiagnostic, RuntimeMatchConfig, DelegateWorktreeSettlement } from "./runtime-support.js";

import type { RuntimeInternals } from "./runtime-internal.js";

export class DesktopAgentRuntime {
  // Only the owner can pass its live state to the extracted modules. Never copy fields or rebind callbacks.
  private get internals(): RuntimeInternals {
    return this as unknown as RuntimeInternals;
  }

  private agent: Agent;
  private models: Models;
  private model: Model<Api>;
  private turnId?: string;
  private disposed = false;
  private aborting?: Promise<void>;
  readonly sessionId: string;
  private mode: Mode;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SessionThinkingLevel;
  private host: RuntimeHost;
  private onEvent: (envelope: AgentEventEnvelope) => void;
  private onDiagnostic: (diagnostic: AgentRuntimeDiagnostic) => void;
  private streamSink: StreamCoalescer;
  private baseSystemPrompt: string;
  private customSystemPrompt?: CustomSystemPrompt;
  private planningState: PlanningState;
  private pendingPlanId?: string;
  private currentAssistant?: UiMessage;
  private liveCommentary?: CommentaryTranscript;
  private pluginTools: PluginToolDef[];
  private pluginSkills: PluginSkillDef[];
  private trustedExtensionSpecs: TrustedExtensionSpec[];
  private extensionRunner?: TrustedExtensionRunner;
  private trustedExtensionLoad?: Promise<void>;
  private extensionSessionName?: string;
  private extensionTurnIndex = 0;
  /** Headers an extension edited in `before_provider_headers` for the current turn. */
  private extensionProviderHeaders?: Record<string, string>;
  /** Subagent definitions offered through the `Task` tool (ADR 0062). */
  private subagents: SubagentDefinition[];
  private subagentProviders: Record<string, RuntimeProviderConfig>;
  private subagentModelKeys: Set<string>;
  /** On-demand Task.model grants; never mixed into launch opt-in matching. */
  private subagentOverrideProviders: Record<string, RuntimeProviderConfig>;
  /**
   * Background delegations of this session (ADR 0089). `Task` starts one and
   * returns; `TaskWait`/`TaskList`/`TaskStop` drive it afterwards.
   */
  private delegations = new Map<string, DelegationRecord>();
  /** Resumable chains rebuilt from the transcript and updated as Task settles. */
  private readonly delegationChains = new DelegationChainRegistry();
  /** Transcript rows used to rebuild a resumed delegate's context (ADR 0279):
   * the seed history at launch plus every row this session's delegates emit. */
  private readonly transcriptHistory: UiMessage[];
  /** Row ids already in `transcriptHistory` from live delegate events, so a
   * retried stream appends once. */
  private readonly appendedDelegationRowIds = new Set<string>();
  /** Name and arguments of a delegate's in-flight call: `tool_end` carries the
   * result only, and the row a resume replays needs both. */
  private readonly delegateToolCalls = new Map<
    string,
    { name: string; args: unknown }
  >();
  /** The prompt this runtime composed last, so a mid-turn refresh can tell its
   * own prompt from a transient variant it must not clobber. */
  private composedSystemPrompt?: string;
  /** Set by `abort` / `dispose` so a finishing delegate cannot restart the parent. */
  private runCancelled = false;
  /**
   * Permission scope of the delegate currently executing one tool call,
   * keyed by tool call id (ADR 0089). The host reads it on `tools.execute` and
   * resolves the delegate's permission under it instead of the session mode.
   */
  private delegatePermissionScopes = new Map<string, SubagentPermission>();
  /** Tool calls currently executing inside one of this runtime's delegates. */
  private readonly delegatedToolCallIds = new Set<string>();
  /** Worktree key of the delegate executing one tool call (ADR 0329). */
  private delegateWorktrees = new Map<string, string>();
  /** Serializes same-path mutations across the parent and its delegates. */
  private writeLocks = new PathMutex();
  /** Orders one parallel batch's calls by the resources they claim. */
  private batchPlanner: BatchPlanner;
  /** Complete tool registry; only the active subset is sent to the provider. */
  private toolCatalog = new Map<string, AgentTool>();
  /** Tools intentionally omitted from the initial provider request. */
  private deferredToolNames = new Set<string>();
  /** Deferred tools activated for this runtime and declaration epoch. */
  private activeDeferredToolNames = new Set<string>();
  private declarationPolicy?: ToolDeclarationPolicy;
  private trackToolActivation = false;
  private activationHydrated = false;
  private scratchDir?: string;
  private visualizationsDir?: string;
  private projectPath?: string;
  private remoteWorkspace?: { hostKey: string; path: string };
  /** Set only for an isolated session; see `RuntimeConfig.workspaceRoot`. */
  private workspaceRoot?: string;
  private commandShell: CommandShellOption;
  private baseProjectInstructions?: ProjectInstructions;
  private projectInstructions?: ProjectInstructions;
  /** Weak argument identity binds preparation to the exact validated call, without retained IDs. */
  private preparedPathToolArgs = new WeakMap<object, unknown>();
  private builtinTools = new WeakSet<AgentTool>();
  private instructionExecution = new AsyncLocalStorage<(instructions: ProjectInstructions | undefined) => void>();
  private projectMemory?: string;
  /** Per-prompt claims prevent repeated path-resolution RPCs for one directory. */
  private pathInstructionClaims = new Map<
    string,
    Promise<PathInstructionResolution>
  >();
  /* Timing anchors (D137). `requestStartedAt` marks the moment the agent is
   * free to issue the next provider request — turn start, or the last tool
   * result coming back — so `providerWaitMs` below is the model's own latency
   * rather than the whole turn. With parallel tool calls the last one wins,
   * which is the correct anchor: the request goes out once all have resolved. */
  private requestStartedAt?: number;
  private streamStartedAt?: number;
  private agentActivity?: AgentActivity;
  /** Targets of the in-flight parent wait; live snapshots refresh this set. */
  private delegationWaitTargets?: DelegationRecord[];
  private providerResponseStatus?: number;
  private providerRetryHeaders?: Record<string, string>;
  /**
   * Size and message count of the provider attempt in flight. A failed request
   * has to be correlatable with how much context it carried, and on a network
   * failure the request never returns a response to read it from (issue #234).
   */
  private providerRequestBytes?: number;
  private providerRequestMessages?: number;
  /**
   * The estimate that describes the provider attempt in flight, parked by
   * `streamFn` and consumed when that attempt settles with a usage report.
   * Without the pair there is nothing to measure the estimator against.
   */
  private inFlightContextEstimate?: ContextCalibration;
  private readonly contextCalibration = new ContextEstimateCalibration();
  /**
   * Transport cause of the last provider attempt that rejected before any
   * response arrived, captured where the original Error still exists. pi-ai
   * only forwards a flattened `errorMessage`, so without this the real errno is
   * gone before classification and `fetch failed` reaches the log as
   * `networkCategory: "unknown"` (issue #234).
   */
  private providerFetchFailure?: ProviderFetchFailure;
  /**
   * Consecutive-failure policy for the shared undici pool. Rebuilding the pool
   * is a process-wide action, so the evidence stays per session and the pool is
   * rebuilt only when the same origin keeps failing unanswered (issue #234).
   */
  private readonly providerTransportHealth: ProviderTransportHealth =
    createProviderTransportHealth();
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  /** Non-429 setup + stream failures since the last successful response. */
  private providerTransientRetryAttempt = 0;
  /** Shared OpenCode-style 429 retry count across setup and stream phases. */
  private providerRateLimitRetryAttempt = 0;
  /** Opt-in mode removes only the retry-count ceiling; abort and backoff stay intact. */
  private infiniteProviderRetry = false;
  private fastMode = false;
  private jevApiKey?: string;
  private activeProviderRetryAttempt = 0;
  private providerRetryInProgress = false;
  private suppressProviderRetryRunEnd = false;
  private providerRetryAbort?: AbortController;
  /* Silent-turn recovery: a turn that ends with no tool call and no visible
   * text is invisible to the user. 15 of 255 recorded sessions ended a turn
   * that way, and every one of them was followed by the user typing "继续".
   * One automatic re-run per prompt, then the failure becomes visible. */
  private pendingSilentTurnRerun = false;
  private silentTurnRerunAttempted = false;
  /**
   * The first settled reply to a current Host-ledger completion notice may
   * need no acknowledgement (D446). Spent by that reply, and revoked as soon
   * as accepted user steering enters the model context.
   */
  private allowSilentCompletion = false;
  private silentTurnRerunInProgress = false;
  private suppressSilentTurnRunEnd = false;
  /** Autonomous plan/goal execution: one progress-only continue (#43). */
  private autonomousExecution = false;
  /** Set only during one host-approved Goal execution round. */
  private activeGoalExecution?: PlanExecution;
  private activeApprovedExecution?: PlanExecution;
  private pendingProgressTurnRerun = false;
  private progressTurnRerunAttempted = false;
  private progressTurnRerunInProgress = false;
  private suppressProgressTurnRunEnd = false;
  private activeToolCalls = new Map<
    string,
    { toolName: string; args: unknown; startedAt: number }
  >();
  private pendingAskTools = new Map<
    string,
    {
      request: AskToolRequest;
      resolve: (answers: Array<string[] | null>) => void;
    }
  >();
  /** Host failures need to reach pi-agent-core's tool error channel without
   * discarding the structured diagnostics returned in `details`. */
  private failedHostToolCalls = new Set<string>();
  /** Per-prompt mutation failures provide one recovery attempt, then stop. */
  private mutationFailureCounts = new Map<string, number>();
  /** `<failure key> <error code>` pairs that already spent their free retry. */
  private mutationRecoveryGraces = new Set<string>();
  /** Tool-call ownership keeps concurrent delegates' mutation budgets apart. */
  private mutationOwners = new Map<string, string>();
  /** Why the recovery guard ended the turn, pending its visible error row. */
  private pendingMutationTermination?: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  };
  private terminatingToolCalls = new Set<string>();
  private delegateMutationTerminations = new Map<string, { code: string; message: string }>();
  private fullEntries: MessageEntry[];
  private readonly uniqueToolCalls: ReturnType<typeof createToolCallIdentity>;
  private readonly systemJournal = new SystemTranscriptJournal();
  private composedSections: Record<string, string> = {};
  private activeCompaction?: ContextCompactionRecord;
  private compactionEnabled: boolean;
  private computerUseEnabled: boolean;
  private pluginModelContextEnabled: boolean;
  private readonly compactionStrategy: CompactionStrategy;
  private pendingUserMessageId?: string;
  private acceptingSteering = false;
  private steeringContinuation = false;
  private steeringWaitAbort?: AbortController;
  private pendingSteering = new Map<AgentMessage, { id: string; toolNames: string[] }>();
  private pendingOverflow = false;
  private overflowRecoveryAttempted = false;
  private overflowRecoveryInProgress = false;
  private suppressOverflowRunEnd = false;
  private turnHadError = false;
  /** Bumped at the start of each parent `prompt()` / `executeApprovedPlan()`. */
  private turnEpoch = 0;
  private compactionAbort?: AbortController;
  private compactionInProgress = false;
  /** Why the latest automatic checkpoint failed, for the blocked turn error. */
  private lastCompactionFailure?: string;
  /** Runtime operations that own a durable turn until their async cleanup ends. */
  private readonly activeTurnSettlements = new Map<string, Promise<void>>();
  /** The in-flight checkpoint was cut short by Stop/dispose, not by a failure. */
  private compactionAborted = false;
  /** Set by the `new_context` tool, consumed at the next turn boundary. */
  private pendingModelCompaction = false;
  /** One-shot request to finish the current turn at the next boundary. */
  private gracefulStopRequested = false;
  /** Codex's `claim_*` flags: one of each reminder per context window. */
  private contextReminderClaimed = false;
  private contextFallbackReminderClaimed = false;
  private activeToolProgressCleanups = new Set<(flush: boolean) => void>();
  /**
   * Abort handlers for the tool calls currently awaiting `tools.execute`.
   * `abort()` drives these directly: a tool must be released even when the
   * signal it was handed never fires, or the stop RPC stays pending forever.
   */
  private activeToolAborts = new Set<() => void>();
  private readonly steeringAdmission = new SteeringAdmission();
  private hostCloseUnsubscribe?: () => void;
  private turnSubagentUsage?: MessageUsage;
  private compactionRequestShape?: CompactionRequestShape;
  private compactionShapeLogged = false;
  private compactionDiagnosticBudget?: {
    hardLimit: number;
    outputBudget: number;
    plannedChunks: number;
  };

  constructor(opts: AgentRuntimeOptions) {
    this.sessionId = opts.sessionId;
    this.turnId = opts.turnId;
    this.mode = opts.mode;
    this.planningState = proposalKindForMode(this.mode) ? "planning" : "inactive";
    this.provider = opts.provider;
    this.thinkingLevel = clampThinkingLevel(opts.provider, opts.thinkingLevel);
    this.infiniteProviderRetry = opts.infiniteProviderRetry === true;
    this.fastMode = opts.fastMode === true;
    this.jevApiKey = opts.jevApiKey;
    this.host = opts.host;
    this.batchPlanner = new BatchPlanner(this.host, this.sessionId);
    this.onDiagnostic = opts.onDiagnostic ?? (() => undefined);
    this.hostCloseUnsubscribe = this.host.onClose?.(() => {
      this.cleanupActiveToolProgress();
    });
    this.streamSink = createStreamCoalescer(opts.onEvent);
    this.onEvent = (envelope) => this.streamSink.push(envelope);
    this.pluginTools = opts.pluginTools ?? [];
    this.computerUseEnabled = opts.computerUseEnabled === true;
    this.pluginModelContextEnabled = opts.pluginModelContextEnabled === true;
    this.pluginSkills = [...(opts.pluginSkills ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    this.trustedExtensionSpecs = opts.trustedExtensions ?? [];
    this.subagents = opts.subagents ?? [];
    this.subagentProviders = opts.subagentProviders ?? {};
    this.subagentModelKeys = new Set(opts.subagentModelKeys ?? []);
    this.subagentOverrideProviders = {};
    if (!isCommandShellOption(opts.commandShell) || !opts.commandShell.available) {
      throw Object.assign(new Error("active command shell is invalid or unavailable"), {
        errorCode: "COMMAND_SHELL_INVALID",
      });
    }
    this.commandShell = opts.commandShell;
    this.remoteWorkspace = opts.remoteWorkspace;
    this.scratchDir = opts.remoteWorkspace ? undefined : opts.scratchDir;
    this.visualizationsDir = opts.remoteWorkspace ? undefined : opts.visualizationsDir;
    this.projectPath = opts.remoteWorkspace?.path ?? (opts.projectPath?.trim() || undefined);
    // Remote workspaces are never isolated (ADR 0329).
    this.workspaceRoot = opts.remoteWorkspace ? undefined : opts.workspaceRoot?.trim() || undefined;
    this.customSystemPrompt = opts.customSystemPrompt;
    this.baseProjectInstructions = opts.projectInstructions;
    this.projectInstructions = opts.projectInstructions;
    this.projectMemory = opts.projectMemory?.trim() || undefined;
    this.compactionEnabled = compactionEnabled(opts.compactionSettings);
    this.compactionStrategy = resolveCompactionStrategy(opts.compactionStrategy);

    this.rebuildToolCatalog();
    const model = buildProviderModel(this.provider);
    this.model = model;
    const models = createProviderModels(this.provider, model);
    this.models = models;
    const runtimeApiKey = providerRequestKey(this.provider);

    this.transcriptHistory = [...(opts.history ?? [])];
    this.fullEntries = this.historyToEntries(this.transcriptHistory);
    this.uniqueToolCalls = createToolCallIdentity(this.fullEntries.map((entry) => entry.message));
    this.activeCompaction = opts.compaction;
    this.delegationChains.hydrate(
      rebuildChainsFromTranscript(this.transcriptHistory),
    );
    // Parts: [0] is the product persona; [1:] are operational rules a custom
    // SYSTEM.md must not remove (tool guidance, delegation, scratch, skills).
    const defaultSystemPromptParts = [
      DEFAULT_RUNTIME_SYSTEM_PROMPT,
      // Workflow rules.
      "Complete the requested work and relevant checks without expanding scope. Preserve unrelated user changes. Resolve recoverable blockers yourself.",
      // Visibility rules.
      "Before each tool batch, briefly state its purpose. Keep the user informed during long work. The final response must state the outcome, verification, and remaining blockers. Never claim actions or checks you did not perform.",
      // File-reference formatting.
      "File references: when citing a real local file, use a Markdown link with a short label and the exact absolute path as its target, e.g. [file.ts](/workspace/src/file.ts:42). Add only a starting line (:line or :line:column) when useful; do not use ranges or GitHub #L anchors. Wrap destinations containing spaces in angle brackets. Do not wrap links in backticks or use file://, vscode://, or https:// for local files. Link only to existing files in the accessible workspace; mention unavailable or other-repository files as code text.",
      // Delegation steering (ADR 0089).
      ...(this.subagents.length
        ? [
            `## Delegation
Follow the user's explicit instructions on whether and how to delegate, within the active mode and tool permissions. Apply project preferences where consistent with the request.
No recursive delegation, duplicate work, or agent debates.
When delegating, specify the objective, scope, and acceptance criteria. Verify the results against the request and retest concrete, in-scope fixes.
Do not invent objections or turn speculative risks into blockers. Stop when the requested work is complete and relevant checks pass, or report a genuine blocker.`,
            ...(this.subagentModelSummary()
              ? [this.subagentModelSummary()!]
              : []),
          ]
        : []),
      // Editing workflow.
      `Editing workflow: inside the advertised workspace, use Edit for small, uniquely anchored changes and Write for new files or intentional whole-file rewrites. Never modify the same path concurrently. Do not use shell apply_patch, git apply, patch, or hand-edited unified-diff files. On failure, diagnose the cause, refresh content or anchors with Read or a complete tool-provided reveal when needed, and correct the payload before retrying. After three failed edit attempts on the same path in one user turn, stop editing that path, report the exact error, and continue unblocked work. For an authorized worktree outside the advertised workspace, use a guarded, deterministic Bash edit that aborts on unexpected content, then verify the diff.`,
      // Shell dialect and scratch variable are selected by host-core.
      commandShellGuidance(this.commandShell, this.scratchDir),
      // Session scratch directory (D114).
      ...(this.scratchDir
        ? [
            `Your scratch directory for this session is \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}). Store ad-hoc temporary and intermediate files there using absolute paths. Workspace writes must be task-related project files or required toolchain outputs. Scratch persists across turns and is deleted with the session.`,
          ]
        : []),
      // Inline visualizations (ADR gen-ui-inline-visualization).
      ...(this.visualizationsDir
        ? [
            `Visualization directory (absolute paths only, .html fragments only; see the ${GEN_UI_SKILL_ID} skill): \`${this.visualizationsDir}\``,
          ]
        : []),
      // Isolated session (ADR 0329).
      ...(this.workspaceRoot ? [isolatedWorkspaceGuidance()] : []),
    ];
    // A custom SYSTEM.md replaces only the product persona line, never the
    // operational rules in the default parts: tool guidance, delegation
    // steering and scratch mechanics keep the desktop working (issue #542).
    this.baseSystemPrompt = [
      (
        opts.customSystemPrompt?.replace ??
        opts.systemPrompt ??
        DEFAULT_RUNTIME_SYSTEM_PROMPT
      ).trim(),
      ...defaultSystemPromptParts.slice(1),
    ].join("\n\n");
    this.refreshToolDeclarationPolicy();
    this.restoreDeferredToolsFromContext();
    const tools = this.declaredTools();
    this.agent = new Agent({
      identity: DESKTOP_AGENT_IDENTITY,
      streamFn: (m, context, options) => {
        this.setAgentActivity({ phase: "waiting-model", since: Date.now() });
        this.providerResponseStatus = undefined;
        this.providerRetryHeaders = undefined;
        this.providerRequestBytes = undefined;
        this.providerRequestMessages = context.messages?.length;
        // Park what this request is expected to cost, so the usage report that
        // settles it can be measured against it (`contextBudget` corrects the
        // same shape).
        // The target model travels with the estimate: hosted search only
        // costs what this model's adapter will actually replay.
        this.inFlightContextEstimate = estimateContextTokens(
          context.messages ?? [],
          m,
        );
        // A new model request starts a new transport streak: the evidence that
        // justified a rebuild does not carry into the next request (issue #234).
        this.providerFetchFailure = undefined;
        this.providerTransportHealth.reset();
        const requestOptions: SimpleStreamOptions = withProviderHeaders(
          withOpenCodeSessionHeaders(
            {
              ...options,
              maxRetries: PROVIDER_REQUEST_MAX_RETRIES,
              sessionId: this.sessionId,
              // pi-ai only exposes onResponse after a request succeeds. Capture the
              // failed response separately so a 429 can honor Retry-After headers,
              // and capture the transport cause of a rejection while the original
              // Error still exists (issue #234).
              fetch: providerRequestFetch(
                m.api,
                captureProviderResponse(
                  options?.fetch,
                  (response, requestBytes, failure) => {
                    this.providerResponseStatus = response?.status;
                    this.providerRequestBytes = requestBytes;
                    this.providerFetchFailure = failure;
                    if (failure) this.recoverProviderTransport(failure);
                    // A gateway 502/503 can also state Retry-After, so keep headers
                    // for every status whose delay is usable, not only for 429.
                    this.providerRetryHeaders = carriesRetryDelayHeaders(
                      response?.status,
                    )
                      ? response?.headers
                      : undefined;
                  },
                ),
                this.provider.authKind,
              ),
              onResponse: async (response, responseModel) => {
                this.providerResponseStatus = response.status;
                await options?.onResponse?.(response, responseModel);
              },
            },
            {
              ...openCodeEndpointFromProvider(this.provider, m),
              sessionId: this.sessionId,
            },
          ),
          mergeProviderHeaders(
            copilotRequestHeaders(this.provider, context),
            this.provider.headers,
          ),
          m.api,
        );
        // Only main turns ask for the priority tier: subagents, compaction and
        // one-shot requests build their own options and keep the default.
        const hookedOptions = withFastModeOptions(
          withSessionAffinityOptions(
            this.withExtensionProviderHooks(requestOptions, m),
            {
              provider: this.provider,
              api: m.api,
              baseUrl: m.baseUrl,
              sessionId: this.sessionId,
            },
          ),
          m.api,
          this.fastMode,
        );
        // Both output clamps, ours and pi-ai's inside `streamSimple`, must see
        // the instructions the adapter sends, not every superseded snapshot.
        const requestContext = requestTranscript(m, context);
        const attemptOptions: SimpleStreamOptions = {
          ...hookedOptions,
          // Cap the output budget at the pi-desktop layer so the estimate
          // holds for both adapter branches: `streamSimple` re-derives
          // max_tokens, but the low-level `stream` path used by
          // `thinkingLevel: "omit"` would otherwise send it untouched, and
          // both consume an estimate that under-counts CJK text (issue B).
          maxTokens: clampOutputToContext(m, requestContext, hookedOptions.maxTokens),
        };
        const usageTurnId = this.turnId;
        const retryStream = createProviderRetryStream(
          m,
          requestContext,
          attemptOptions,
          (retryOptions) => {
            // Each network attempt owns its idle clock and abort signal.
            // Deliberate backoff must not look like a stalled provider stream.
            const stallAbort = new AbortController();
            const timedOptions = {
              ...retryOptions,
              signal: AbortSignal.any([
                ...(retryOptions.signal ? [retryOptions.signal] : []),
                stallAbort.signal,
              ]),
            };
            const stream = accountModelStream(m, () =>
              this.thinkingLevel === "omit"
                ? this.models.stream(omitThinkingModel(m), requestContext, timedOptions)
                : this.models.streamSimple(m, requestContext, timedOptions), {
                providerId: this.provider.id,
                nativeCost: this.provider.modelConfig?.nativeCost,
                onUsage: (usage) => this.emit({ type: "usage", usage }, usageTurnId),
              });
            return withStreamIdleTimeout(stream, m, streamIdleTimeoutMs(), () => stallAbort.abort());
          },
          {
            claim: (error, phase) => this.claimProviderRetry(error, phase),
            headers: () => this.providerRetryHeaders,
            status: () => this.providerResponseStatus,
            failure: () => this.providerFetchFailure,
            onRetry: ({ error, attempt, delayMs }) => {
              this.setAgentActivity({
                phase: "retrying",
                since: Date.now(),
                attempt,
                ...(this.infiniteProviderRetry ? { infinite: true } : {}),
                retryDelayMs: delayMs,
                error: this.retryActivityError(error),
              });
            },
          },
        );
        return this.uniqueToolCalls(retryStream, context.messages);
      },
      // A vendor account has no long-lived key. Leaving it unset keeps pi-ai
      // from overriding the auth the provider just resolved for this request.
      getApiKey: async () => runtimeApiKey || undefined,
      // The provider's rule that a tool-call id is unique is enforced here, on
      // the last view before the wire: the request is the only place it can be
      // guaranteed for both a rebuilt context and one that grew in this process.
      convertToLlm: async (messages) => {
        await this.systemJournal.persist(messages, this.fullEntries, async (message) => {
          await this.host.call("session.appendMessage", {
            sessionId: this.sessionId, turnId: this.turnId, message,
          });
        });
        // Convert the runtime transcript first: it may contain UI-only agent
        // messages that are intentionally absent from the provider wire format.
        // Plugin context is projected only onto this request copy, after
        // conversion, so it never enters the persisted transcript.
        let providerMessages = await convertToLlmForProvider(
          this.dropDuplicateToolCalls(messages),
        );
        if (this.pluginModelContextEnabled && this.turnId) {
          const pluginContext = await this.host.call<unknown>("plugins.modelContext.read", {
            sessionId: this.sessionId,
            turnId: this.turnId,
            modelKey: `${this.model.provider}/${this.model.id}`,
          });
          providerMessages = withPluginModelContext(providerMessages, pluginContext);
        }
        return alignRetainedReasoningIdentity(
          providerMessages,
          this.reasoningReplayIdentity(),
        );
      },
      prepareRequest: ({ context }) => this.prepareToolDeclarations(context),
      // Extensions see every provider request, including the first one of a
      // run, which `prepareNextTurn` never reaches (spec 16 §6, issue #1838).
      transformContext: (messages) => this.extensionContext(messages),
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      afterToolCall: async (context) => this.afterToolCall(context),
      initialState: {
        model,
        tools: [],
        thinkingLevel: agentThinkingLevel(this.thinkingLevel),
        messages: initialSystemTranscript(this.composeSystemPrompt(), tools, this.liveSessionContext().messages, this.composedSections),
      },
      // Plan transitions must be the only tool call in an assistant batch.
      // Sequential execution also makes the host-confirmed mode change visible
      // before the next model request in the same run.
      beforeToolCall: (context) => this.beforeToolCall(context),
      // pi prepares the entire parallel batch in source order before launching
      // execution. Any sequential member still makes the whole batch sequential.
      toolExecution: "parallel",
      steeringMode: "all",
      // pi-agent-core 0.87 replaces shouldStopAfterTurn with finishTurn. A
      // queued renderer prompt ends a completed turn at the next boundary,
      // without treating an error or abort as a graceful stop.
      finishTurn: async ({ message }) => {
        if (!this.gracefulStopRequested) return;
        if (message.stopReason === "error" || message.stopReason === "aborted") return;
        this.gracefulStopRequested = false;
        return { action: "end" };
      },
    });

    // Avoid Pi inserting a tool-only baseline ahead of restored legacy rows.
    this.setAgentTools(tools);

    // pi awaits every listener, so a throw here would reject the run in
    // progress and, with nothing awaiting that rejection, could take the whole
    // sidecar down. Contain it: log with the session attached and let the
    // loop continue; a handler that failed on one event still sees the next.
    this.agent.subscribe((event) =>
      this.handleAgentEvent(event).catch((error: unknown) => {
        this.logEventHandlerFailure(event, error);
      }),
    );
  }

  private logEventHandlerFailure(event: AgentEvent, error: unknown): void {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`
        : String(error);
    process.stderr.write(
      `[agent-runtime] event handler failed (session=${this.sessionId} turn=${this.turnId} event=${event.type}): ${detail}\n`,
    );
  }

  /** Update the opt-in retry policy without rebuilding an idle runtime. */
  setInfiniteProviderRetry(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.infiniteProviderRetry = enabled;
  }

  /** Apply the session `/fast` switch to the next turn of a reused runtime. */
  setFastMode(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.fastMode = enabled;
  }

  /** Refresh catalog instructions without changing the running session owner. */
  setPluginSkills(skills: PluginSkillDef[]): void {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.getStatus().isRunning) throw new Error("cannot update skills during an active turn");
    const sorted = [...skills].sort((left, right) => left.id.localeCompare(right.id));
    if (pluginSkillsDigest(this.pluginSkills) === pluginSkillsDigest(sorted)) return;
    this.pluginSkills = sorted;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /** Switch the planning state on this Agent without creating another Agent. */
  setMode(mode: Mode): void {
    if (this.disposed) throw new Error("runtime disposed");
    // Plan and Goal are both contract-negotiating states (D198); only Agent
    // executes freely.
    const kind = proposalKindForMode(mode);
    const planningState: PlanningState = kind ? "planning" : "inactive";
    const details = kind ? { kind } : {};
    if (this.mode === mode) {
      this.setPlanningState(planningState, details);
      return;
    }
    this.mode = mode;
    this.activeDeferredToolNames.clear();
    this.rebuildToolCatalog();
    this.restoreDeferredToolsFromContext();
    this.setAgentSystemPrompt(this.composeSystemPrompt());
    this.setAgentTools(this.activeTools());
    this.setPlanningState(planningState, details);
  }

  getMode(): Mode {
    return this.mode;
  }

  private agentUsesTranscriptSystemMessages(): boolean {
    let current: object | null = this.agent.state as unknown as object;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "systemPrompt");
      if (descriptor) return typeof descriptor.get === "function" && !descriptor.set;
      current = Object.getPrototypeOf(current) as object | null;
    }
    return false;
  }

  private setAgentSystemPrompt(prompt: string): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      (this.agent.state as unknown as { systemPrompt: string }).systemPrompt = prompt;
      return;
    }
    this.agent.state.messages = prompt === this.composedSystemPrompt
      ? syncSystemSections(this.agent.state.messages, this.composedSections)
      : replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  private setAgentMessages(messages: AgentMessage[]): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      this.agent.state.messages = messages;
      return;
    }
    this.agent.state.messages = rebuildSystemTranscript(
      this.agent.state.messages.filter((message) => message.role !== "system" || !this.systemJournal.isPersisted(message)), messages,
    );
  }

  /** Steering is consumed after next-turn preparation; sync before dispatch. */
  private prepareToolDeclarations(context: AgentContext): AgentLoopTurnUpdate {
    const tools = this.declaredTools();
    let messages = context.messages;
    const changes = getToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration));
    if (changes.toolsAdded.length || changes.toolsRemoved.length) {
      messages = [...messages, {
        role: "system", content: "", ...changes, timestamp: Date.now(),
      }];
    }
    if (this.trackToolActivation && this.declarationPolicy) {
      messages = syncToolActivation(messages, toolActivationSection(
        this.declarationPolicy.key, this.activeDeferredToolNames,
      ));
    }
    for (const message of messages.slice(context.messages.length)) {
      this.agent.state.messages.push(message);
    }
    return { context: { ...context, messages, tools } };
  }

  private setAgentTools(tools: AgentTool[]): void {
    this.agent.state.tools = this.declarationPolicy?.tools ?? tools;
    if (this.trackToolActivation && this.declarationPolicy) {
      const section = toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames);
      this.composedSections = { ...this.composedSections, [TOOL_ACTIVATION_SECTION]: section };
      this.composedSystemPrompt = Object.values(this.composedSections).filter(Boolean).join("\n\n");
      this.agent.state.messages = syncToolActivation(this.agent.state.messages, section);
    }
  }

  private agentSystemPromptContent(): string {
    return this.agentUsesTranscriptSystemMessages()
      ? systemPromptContent(this.agent.state.messages)
      : this.agent.state.systemPrompt;
  }

  private composeSystemPrompt(): string {
    const projectPrompt = projectInstructionsPrompt(this.projectInstructions);
    const memoryPrompt = projectMemoryPrompt(this.projectMemory);
    const optionalToolsPrompt = this.optionalToolsPrompt();
    this.composedSections = {
      runtime: this.baseSystemPrompt,
      ...(this.trackToolActivation && this.declarationPolicy ? {
        [TOOL_ACTIVATION_SECTION]: toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames),
      } : {}),
      ...pluginSkillsPromptSections(this.pluginSkills),
      // The resumable-delegation list deliberately stays out: it changes on
      // every settlement, and a system-prompt change rewrites the request
      // prefix provider prompt caches key on (ADR 0337). `TaskList` carries it
      // instead, so the parent pays for it only when it reads it.
      context: composeModeSystemPrompt(this.mode, [
        ...(this.customSystemPrompt?.append ? [this.customSystemPrompt.append] : []),
        ...(optionalToolsPrompt ? [optionalToolsPrompt] : []),
        ...(projectPrompt ? [projectPrompt] : []),
        ...(memoryPrompt ? [memoryPrompt] : []),
      ].join("\n\n")),
    };
    const composed = Object.values(this.composedSections).filter(Boolean).join("\n\n");
    this.composedSystemPrompt = composed;
    return composed;
  }
  /**
   * Host failures and mutation-failure termination are recorded per tool-call
   * id while the call runs; this is where they reach pi's tool-error channel.
   * Subagents reuse it so a delegate's host failure behaves like the parent's.
   */
  private resolveOwnToolOutcome({
    toolCall,
  }: AfterToolCallContext): SubagentToolOutcome | undefined {
    const terminate = this.terminatingToolCalls.delete(toolCall.id);
    const failed = this.failedHostToolCalls.delete(toolCall.id);
    const error = this.delegateMutationTerminations.get(toolCall.id);
    this.delegateMutationTerminations.delete(toolCall.id);
    if (!failed) return terminate ? { terminate: true } : undefined;
    return {
      isError: true,
      ...(terminate ? { terminate: true } : {}),
      ...(error ? { error } : {}),
    };
  }
  private async afterToolCall(context: AfterToolCallContext): Promise<AfterToolCallResult | undefined> {
    return afterToolCallImpl(this.internals, context);
  }

/** `tool_call` hook: an extension may block a call with a reason (spec 16 §6). */
  private async extensionToolCall(context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
    return extensionToolCallImpl(this.internals, context);
  }

/** `tool_result` hook: an extension may replace content, details, or the error flag. */
  private async extensionToolResult(context: AfterToolCallContext, own: AfterToolCallResult | undefined): Promise<AfterToolCallResult | undefined> {
    return extensionToolResultImpl(this.internals, context, own);
  }

/**
   * `context` hook: extensions may rewrite the message list of one provider
   * request. The replacement only shapes that request; the run's working
   * context and the transcript keep the original messages.
   */
  private async extensionContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
    return extensionContextImpl(this.internals, messages);
  }

/** Mirror pi-agent-core events to extension handlers (spec 16 §6). */
  private forwardAgentEventToExtensions(event: AgentEvent): void {
    forwardAgentEventToExtensionsImpl(this.internals, event);
  }

  private async beforeToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    if (this.pendingSteering.size > 0) {
      return this.steeringAdmission.block(context.toolCall.id);
    }
    if (this.deferredToolNames.has(context.toolCall.name) && !this.activeDeferredToolNames.has(context.toolCall.name)) {
      return { block: true, reason: `Call ${TOOL_SEARCH_NAME} to activate ${context.toolCall.name} before using it. A tool declaration does not grant execution permission.` };
    }
    const toolCalls = (context.assistantMessage.content as Array<{ type?: string }>).filter(
      (block) => block.type === "toolCall",
    );
    const transition = MODE_TRANSITION_TOOL_NAMES.has(context.toolCall.name);
    if (
      context.toolCall.name === GOAL_REPORT_TOOL_NAME &&
      this.activeGoalExecution?.kind !== "goal"
    ) {
      return {
        block: true,
        reason: "GoalReport is available only during an approved Goal execution round.",
      };
    }
    const transitionInBatch = toolCalls.some((block) =>
      MODE_TRANSITION_TOOL_NAMES.has((block as { name?: string }).name ?? ""),
    );
    if (transitionInBatch && toolCalls.length !== 1) {
      return {
        block: true,
        reason: `${[...MODE_TRANSITION_TOOL_NAMES].join(", ")} must be the only tool call in the assistant message.`,
      };
    }
    if (!transition) {
      if (!this.isToolAllowedInMode(context.toolCall.name)) {
        return { block: true, reason: modeToolDenial(context.toolCall.name, this.mode) };
      }
      const blocked = await this.extensionToolCall(context);
      if (blocked?.block) return blocked;
      await this.preparePathToolCall(context);
      await this.registerBatchCall(context);
      return undefined;
    }
    const enterKind = enterToolKind(context.toolCall.name);
    if (enterKind && this.mode !== "agent") {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in Agent mode.`,
      };
    }
    const submitKind = submitToolKind(context.toolCall.name);
    if (submitKind && this.mode !== submitKind) {
      return {
        block: true,
        reason: `${context.toolCall.name} is available only in ${modeLabel(submitKind)} mode.`,
      };
    }
    return undefined;
  }

  private setPlanningState(
    state: PlanningState,
    details: {
      kind?: ProposalKind;
      proposalId?: string;
      title?: string;
      markdown?: string;
      question?: string;
      artifact?: PlanProposal["artifact"];
      version?: number;
      plan?: string;
      action?: "approve" | "reject";
      targetPermissionMode?: "ask" | "accept-edits" | "auto";
      executionId?: string;
      executionState?: PlanProposal["executionState"];
      proposal?: PlanProposal;
    } = {},
  ): void {
    this.planningState = state;
    this.pendingPlanId = details.proposalId;
    this.emit({ type: "planning_state", state, ...details });
  }

  /**
   * First reason this runtime cannot be reused for the given config, or null
   * when it matches. Field names are diagnostics, not API: they name the
   * comparison that failed so a rebuild can be attributed (#1948) instead of
   * leaving "why did my cache reset" unanswerable.
   */
  firstMismatch(config: RuntimeMatchConfig): string | null {
    const requestedPluginTools = config.pluginTools ?? [];
    const current = safeJson([...this.pluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const next = safeJson([...requestedPluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const currentThinkingLevels = [
      ...(this.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const nextThinkingLevels = [
      ...(config.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const extensionAgentMatches =
      Boolean(this.provider.extensionAgentKey) &&
      this.provider.extensionAgentKey === config.provider.extensionAgentKey &&
      this.provider.modelId === config.provider.modelId;
    // An extension agent is identified by its key and model alone; the other
    // provider fields belong to the plugin that declared it.
    if (!extensionAgentMatches) {
      const providerChecks: Array<[string, boolean]> = [
        ["provider.id", this.provider.id === config.provider.id],
        ["provider.modelId", this.provider.modelId === config.provider.modelId],
        ["provider.baseUrl", (this.provider.baseUrl ?? "") === (config.provider.baseUrl ?? "")],
        ["provider.apiKey", this.provider.apiKey === config.provider.apiKey],
        ["provider.authKind", this.provider.authKind === config.provider.authKind],
        ["provider.apiStyle", (this.provider.apiStyle ?? "") === (config.provider.apiStyle ?? "")],
        ["provider.headers", providerHeadersEqual(this.provider.headers, config.provider.headers)],
        ["provider.supportsReasoning", this.provider.supportsReasoning === config.provider.supportsReasoning],
        ["provider.supportedThinkingLevels", currentThinkingLevels === nextThinkingLevels],
        ["provider.modelConfig", safeJson(this.provider.modelConfig ?? null) === safeJson(config.provider.modelConfig ?? null)],
      ];
      for (const [field, ok] of providerChecks) {
        if (!ok) return field;
      }
    }
    const checks: Array<[string, boolean]> = [
      ["disposed", !this.disposed],
      ["mode", this.mode === config.mode],
      ["jevApiKey", this.jevApiKey === config.jevApiKey],
      ["computerUseEnabled", this.computerUseEnabled === (config.computerUseEnabled === true)],
      ["pluginModelContextEnabled", this.pluginModelContextEnabled === (config.pluginModelContextEnabled === true)],
      ["thinkingLevel", this.thinkingLevel === clampThinkingLevel(config.provider, config.thinkingLevel)],
      ["pluginTools", current === next],
      ["commandShell", safeJson(this.commandShell) === safeJson(config.commandShell)],
      ["projectInstructions", safeJson(this.baseProjectInstructions ?? null) === safeJson(config.projectInstructions ?? null)],
      // Editing SYSTEM.md / APPEND_SYSTEM.md retires the runtime so the next
      // prompt recomposes from the fresh content.
      ["customSystemPrompt", safeJson(this.customSystemPrompt ?? null) === safeJson(config.customSystemPrompt ?? null)],
      ["projectMemory", (this.projectMemory ?? "") === (config.projectMemory?.trim() ?? "")],
      ["projectPath", (this.projectPath ?? "") === (config.remoteWorkspace?.path ?? config.projectPath?.trim() ?? "")],
      ["remoteWorkspace", safeJson(this.remoteWorkspace ?? null) === safeJson(config.remoteWorkspace ?? null)],
      ["workspaceRoot", (this.workspaceRoot ?? "") === (config.workspaceRoot?.trim() ?? "")],
      // Editing `~/.agents/subagents/*.md` must reach the next prompt. Definition
      // bodies are part of the `Task` tool's behavior, so unlike skills they
      // are compared in full.
      ["subagents", safeJson(this.subagents) === safeJson(config.subagents ?? [])],
      ["subagentProviders", safeJson(this.subagentProviders) === safeJson(config.subagentProviders ?? {})],
      ["subagentModelKeys", safeJson([...this.subagentModelKeys].sort()) === safeJson([...new Set(config.subagentModelKeys ?? [])].sort())],
      // Enabling or disabling a trusted extension retires the runtime so the
      // next prompt reloads the set (spec 16 §4.3).
      ["trustedExtensions", trustedExtensionIds(this.trustedExtensionSpecs) === trustedExtensionIds(config.trustedExtensions ?? [])],
    ];
    for (const [field, ok] of checks) {
      if (!ok) return field;
    }
    return null;
  }

  /** True when this runtime can be reused for a prompt with the given config. */
  matches(config: RuntimeMatchConfig): boolean {
    return this.firstMismatch(config) === null;
  }
/**
   * Load the enabled trusted extensions (D387). Called once by the sidecar
   * after construction; a failing entry is reported through diagnostics and
   * never fails the session.
   */
  async loadTrustedExtensions(): Promise<void> {
    return loadTrustedExtensionsImpl(this.internals);
  }

  private async loadTrustedExtensionsForSession(): Promise<void> {
    return loadTrustedExtensionsForSessionImpl(this.internals);
  }

/** Run a registered extension slash command in this session (spec 16 §8). */
  async runTrustedExtensionCommand(name: string, args: string): Promise<{ handled: boolean }> {
    return runTrustedExtensionCommandImpl(this.internals, name, args);
  }

  private extensionProviderFor(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
    return extensionProviderForImpl(this.internals, agent, model);
  }

  private applyExtensionAgent(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
    applyExtensionAgentImpl(this.internals, agent, model);
  }

  async activateTrustedExtensionAgent(agentKey: string, modelId: string): Promise<boolean> {
    return activateTrustedExtensionAgentImpl(this.internals, agentKey, modelId);
  }

  private async setExtensionModel(model: unknown, signal?: AbortSignal): Promise<boolean> {
    return setExtensionModelImpl(this.internals, model, signal);
  }

  private isIdle(): boolean {
    return !this.agent.state.isStreaming;
  }
  private extensionModelRegistry(): Record<string, unknown> {
    return extensionModelRegistryImpl(this.internals);
  }

  getTrustedExtensionReports() {
    return getTrustedExtensionReportsImpl(this.internals);
  }

/**
   * The working directory extensions see: the project root, or the session
   * scratch for a temporary session. Scratch is otherwise created lazily by the
   * first host tool call (D114), so it is created here; a failure leaves the
   * path in place, because loading extensions must not fail the session.
   */
  private extensionCwd(): string {
    return extensionCwdImpl(this.internals);
  }

  private createExtensionBridge(): TrustedExtensionBridge {
    return createExtensionBridgeImpl(this.internals);
  }

  /* Rebuild pi-ai messages from the persisted transcript, including tool
   * call/result pairs and hosted-search replay blocks. Tool rows persist
   * toolCallId/toolName/toolArgs and the result (including deferred-tool
   * activation markers). Hosted search persists the adapter's raw content
   * parts on `hostedSearch.replay` so Anthropic/Responses can ground later
   * turns after a restart. Losing either (the pre-D120 tool behavior)
   * collapsed a reseeded session to bare chat text. Failed assistant turns
   * stay transcript-only. */
  private historyToEntries(history: UiMessage[]): MessageEntry[] {
    const api = apiBindingForProviderModel(this.provider).api;
    const deepSeekCompletionsReplay =
      api === "openai-completions" &&
      (
        this.model.compat as
          | { requiresReasoningContentOnAssistantMessages?: boolean }
          | undefined
      )?.requiresReasoningContentOnAssistantMessages === true;
    const entries: MessageEntry[] = [];
    const append = (id: string, message: AgentMessage): MessageEntry => {
      const entry: MessageEntry = {
        type: "message",
        id,
        seq: entries.length,
        parentId: entries.at(-1)?.id ?? null,
        timestamp: timestampMs(message.timestamp),
        message,
      };
      entries.push(entry);
      return entry;
    };
    // Tool rows attach their calls to the assistant message that made them
    // (the nearest one above), keeping each call adjacent to its result as
    // the provider APIs require.
    let toolCarrier: AssistantMessage | undefined;
    // Function-call signatures of the carrier's row, restored by call id.
    let carrierToolSignatures = new Map<string, string>();
    for (const m of orderSystemRows(history)) {
      // Subagent rows belong to the transcript and to review, never to the
      // parent's model context (ADR 0062): the parent only ever saw the `Task`
      // report, and replaying a delegate's messages would both contradict that
      // and reintroduce the context cost delegation exists to avoid.
      if (m.parentToolCallId) continue;
      const timestamp = Date.parse(m.createdAt) || Date.now();
      if (m.role === "system" && m.modelSystem) {
        // An update recorded while a tool ran sits between the call and its
        // result. It keeps the carrier: Pi holds the update until the results
        // are written, which is the shape the live request had.
        append(m.id, this.systemJournal.restore(m));
      } else if (m.role === "user") {
        toolCarrier = undefined;
        const attachments = (m.attachments ?? []).map((attachment) =>
          runtimeAttachmentFromMessage(
            attachment,
            attachment.data,
          ),
        );
        const content = promptContent({
          text: m.sessionMessage ? formatSessionMessage(m.content, m.sessionMessage) : m.content,
          attachments,
        });
        if (
          !(m.content || "").trim() &&
          !attachments.some((attachment) => attachment.data)
        ) {
          continue;
        }
        append(m.id, { role: "user", content, timestamp });
      } else if (m.role === "assistant") {
        toolCarrier = undefined;
        // Failed provider responses belong in the transcript for diagnosis,
        // but must never become model context on the next turn.
        if (m.status === "error" || m.isError || m.error) continue;
        const content: AssistantMessage["content"] = [];
        // A replay placeholder the model echoed is not its reasoning; sending
        // it back is what kept the model continuing it (#1945).
        const rawThinking = m.thinking ?? "";
        const thinking = withoutReasoningReplayPlaceholder(rawThinking);
        // Signed blocks restore the request the live runtime sent, so a
        // rebuild keeps the provider's prompt cache (#1972). Rows that were
        // cleaned above, or whose text no longer matches, keep the plain path.
        const replayed = thinking === rawThinking
          ? restoreAssistantProviderReplay(m.providerReplay, rawThinking, m.content ?? "")
          : undefined;
        if (replayed) {
          const firstText = replayed.findIndex((block) => block.type === "text");
          const hosted = restoreHostedSearchReplay(m.hostedSearch);
          if (firstText < 0) content.push(...replayed, ...hosted);
          else content.push(...replayed.slice(0, firstText), ...hosted, ...replayed.slice(firstText));
        } else {
          if (thinking.trim()) {
            // Completions DeepSeek replay needs thinkingSignature so convertMessages
            // maps the block to reasoning_content instead of dropping it (#296).
            content.push({
              type: "thinking" as const,
              thinking,
              ...(deepSeekCompletionsReplay
                ? { thinkingSignature: "reasoning_content" as const }
                : {}),
            });
          }
          content.push(...restoreHostedSearchReplay(m.hostedSearch));
          if (m.content?.trim()) {
            content.push({ type: "text" as const, text: m.content });
          }
        }
        // Kept even when empty: a call-only turn has no text of its own and
        // becomes the carrier for the tool rows that follow. Assistants that
        // end up with no content and no calls are dropped at the end.
        const assistant: AssistantMessage = {
          role: "assistant",
          content,
          api,
          // Persisted providerId identifies a local account; Pi compares its
          // vendor identity to decide whether native thinking can be replayed.
          // Keep known account/model switches distinct; legacy rows have no
          // source identity and retain the existing current-model fallback.
          provider: !m.providerId || m.providerId === this.provider.id
            ? this.model.provider : m.providerId,
          model: m.modelId || this.model.id,
          usage: usageToPi(m.usage),
          stopReason: "stop",
          timestamp,
        };
        append(m.id, assistant);
        toolCarrier = assistant;
        carrierToolSignatures = providerReplayToolCallSignatures(m.providerReplay);
      } else if (m.role === "tool") {
        if (!m.toolCallId || !m.toolName) continue;
        if (!toolCarrier) {
          // Tool row whose assistant row was lost (truncated branch):
          // synthesize a carrier so the call/result pair stays well-formed.
          toolCarrier = {
            role: "assistant",
            content: [],
            api,
            provider: this.model.provider,
            model: this.model.id,
            usage: usageToPi(undefined),
            stopReason: "toolUse",
            timestamp,
          };
          append(`${m.id}:carrier`, toolCarrier);
          carrierToolSignatures = new Map();
        }
        const thoughtSignature = carrierToolSignatures.get(m.toolCallId);
        toolCarrier.content.push({
          type: "toolCall",
          id: m.toolCallId,
          name: m.toolName,
          arguments: toJsonObject(m.toolArgs),
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
        toolCarrier.stopReason = "toolUse";
        append(m.id, toolResultFromUi(m, timestamp));
      }
    }
    return entries.filter(
      (entry) =>
        entry.message.role !== "assistant" || entry.message.content.length > 0,
    );
  }

  /**
   * A `tool_use` id has to be unique across the request: Anthropic-family
   * endpoints (DeepSeek's included) reject the whole turn with "tool_use ids
   * must be unique" (issue #718), and a session that hits that 400 cannot
   * continue. Every message the next request carries passes through here, so
   * this is the one place that can guarantee the provider's rule for both a
   * rebuilt context and one that grew during this process.
   *
   * The transcript is append-only and tolerates a retried append, so the same
   * call can reach the request twice: under the same row id (which the host's
   * keep-last dedupe already collapses) or a new one (which it cannot). The
   * first pending occurrence wins; a later completed pair is retained under
   * a fresh request id. New streamed executions are normalized before they
   * reach this guard or the journal. What was dropped is logged with its ids,
   * because the next report should name the writer instead of only the
   * provider's sentence.
   */
  private dropDuplicateToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.sessionId, drop);
    return drop.messages;
  }
  private entriesWithCompaction(checkpoint: ContextCompactionRecord | undefined = this.activeCompaction): Entry[] {
    return entriesWithCompactionImpl(this.internals, checkpoint);
  }
  private appendLiveEntry(id: string, message: AgentMessage): void {
    appendLiveEntryImpl(this.internals, id, message);
  }
  private buildToolDefinitions(): AgentTool[] {
    return buildToolDefinitionsImpl(this.internals);
  }

  /**
   * Build the complete registry before selecting fixed or on-demand
   * declarations. Execution activation and Host permissions remain separate
   * from the provider-visible schemas.
   */
  private rebuildToolCatalog(): void {
    const catalog = new Map<string, AgentTool>();
    for (const tool of this.buildToolDefinitions()) {
      if (!this.isToolAllowedInMode(tool.name) && !retainModeToolDeclaration(tool.name)) continue;
      // The execution mode is decided here, in one place, so no tool can grow
      // an accidental parallel batch: unknown tools remain sequential.
      // pi runs a whole batch sequentially when it holds one sequential tool;
      // the batch-level policy also keeps Task mixed with any file tool
      // (Read/Glob/Grep/Write/Edit) sequential; only reads ordered after a
      // writable Task wait for that delegate to settle.
      // The provider-facing schema is settled here too, at the single origin of
      // every tool, so the session agent and a delegated `Task` run send the
      // same declaration (#864).
      const builtin = this.builtinTools.has(tool);
      const guarded = withModeExecutionGuard(
        withExplicitRequired({
          ...tool,
          executionMode: builtin ? toolExecutionMode(tool.name, this.batchPlanner.supported) : "sequential",
        }),
        () => this.isToolAllowedInMode(tool.name) ? undefined : modeToolDenial(tool.name, this.mode),
      );
      // Batch ordering wraps the mode guard: a call the guard rejects must
      // still release the calls ordered behind it in its batch.
      const catalogTool = withDynamicTaskExecutionMode(
        builtin && TOOL_EXECUTION_SPECS[tool.name]?.file ? withBatchTurn(guarded, this.batchPlanner) : guarded,
        () => this.agent?.state.messages.at(-1),
      );
      if (builtin) this.builtinTools.add(catalogTool);
      catalog.set(tool.name, catalogTool);
    }
    this.toolCatalog = catalog;
    this.deferredToolNames = new Set(
      [...this.toolCatalog.keys()].filter(
        (name) => !this.isCoreTool(name) && name !== TOOL_SEARCH_NAME,
      ),
    );
    for (const name of this.activeDeferredToolNames) {
      if (!this.deferredToolNames.has(name)) {
        this.activeDeferredToolNames.delete(name);
      }
    }
    if (this.deferredToolNames.size > 0) {
      this.toolCatalog.set(
        TOOL_SEARCH_NAME,
        withExplicitRequired({
          ...this.buildToolSearchTool(),
          executionMode: "sequential",
        }),
      );
    }
    if (this.model) this.refreshToolDeclarationPolicy();
  }

  private refreshToolDeclarationPolicy(): void {
    const previous = this.declarationPolicy;
    const policy = toolDeclarationPolicy(this.model, [...this.toolCatalog.values()], this.deferredToolNames, this.composeSystemPrompt(), this.provider.id);
    if (previous && previous.key !== policy.key && this.trackToolActivation) {
      this.activeDeferredToolNames.clear();
      this.activationHydrated = true;
    }
    this.declarationPolicy = policy;
    this.trackToolActivation ||= Boolean(policy.tools || policy.fallback);
    if (policy.fallback && (previous?.key !== policy.key || previous.fallback !== policy.fallback)) {
      process.stderr.write(`[agent-runtime] fixed tool declarations unavailable (${policy.fallback}); using on-demand declarations; ToolSearch cache stability is not guaranteed.\n`);
    }
  }

  private declaredTools(): AgentTool[] {
    return this.declarationPolicy?.tools ?? this.activeTools();
  }

  /** Tool declarations for an external runtime that executes through Host RPC. */
  getHostToolDefinitions(): Array<{ name: string; label: string; description: string; parameters: unknown }> {
    return this.declaredTools().map((tool) => ({
      name: tool.name,
      label: tool.label ?? tool.name,
      description: tool.description,
      // TypeBox schemas are JSON-serializable. Round-trip here so custom
      // symbol metadata and executable callbacks never cross the sidecar IPC.
      parameters: JSON.parse(JSON.stringify(tool.parameters)),
    }));
  }

  private isPlanSafePluginTool(name: string): boolean {
    return this.pluginTools.some(
      (def) =>
        def.name === name &&
        Array.isArray(def.planSafeActions) &&
        def.planSafeActions.length > 0,
    );
  }

  private isToolAllowedInMode(name: string): boolean {
    const kind = proposalKindForMode(this.mode);
    if (!kind) return true;
    // Contract modes are read-only: inspection tools, plan-safe plugin
    // actions (ADR 0211), and the one submit tool that belongs to this kind.
    if (this.isPlanSafePluginTool(name)) return true;
    return new Set([
      "Read",
      "Glob",
      "Grep",
      "BrowserPreview",
      "Bash",
      ASK_TOOL_NAME,
      CONTEXT_COMPACTION_TOOL_NAME,
      SUBMIT_TOOL_NAMES[kind],
    ]).has(name);
  }

  private isCoreTool(name: string): boolean {
    return (
      name === CONTEXT_COMPACTION_TOOL_NAME ||
      retainModeToolDeclaration(name) ||
      MODE_TRANSITION_TOOL_NAMES.has(name) ||
      // The whole delegation lifecycle stays in the core set rather than the
      // on-demand catalog: a capability the model has to go looking for is one
      // it will not use, and delegation is worth the extra schemas per request.
      name === SUBAGENT_TOOL_NAME ||
      name === SUBAGENT_WAIT_TOOL_NAME ||
      name === SUBAGENT_LIST_TOOL_NAME ||
      name === SUBAGENT_STOP_TOOL_NAME ||
      (this.mode === "agent"
        ? AGENT_CORE_TOOL_NAMES.has(name) || (name === "Computer" && this.computerUseEnabled)
        : proposalKindForMode(this.mode)
          ? new Set([
              "Read",
              "Glob",
              "Grep",
              "Bash",
              "BrowserPreview",
              ASK_TOOL_NAME,
            ]).has(name) || this.isPlanSafePluginTool(name)
          : CHAT_CORE_TOOL_NAMES.has(name))
    );
  }

  private activeTools(): AgentTool[] {
    return [...this.toolCatalog.entries()]
      .filter(
        ([name]) =>
          this.isCoreTool(name) ||
          name === TOOL_SEARCH_NAME ||
          this.activeDeferredToolNames.has(name),
      )
      .map(([, tool]) => tool);
  }

  private optionalToolsPrompt(): string {
    const entries: ToolCatalogEntry[] = [...this.deferredToolNames]
      .map((name) => this.toolCatalog.get(name))
      .filter((tool): tool is AgentTool => tool !== undefined)
      .map((tool) => ({
        name: tool.name,
        description: this.toolCatalogDescription(tool),
      }));
    if (entries.length === 0) return "";

    const visibleEntries = entries.slice(0, MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES);
    const lines = visibleEntries.map(
      (entry) => `- ${entry.name}: ${this.compactToolDescription(entry.description)}`,
    );
    if (entries.length > visibleEntries.length) {
      lines.push(
        `- ... ${entries.length - visibleEntries.length} more; search by exact name or capability`,
      );
    }
    return [
      "# On-demand tools",
      `The following capabilities are available on demand. Call ${TOOL_SEARCH_NAME} with an exact tool name or a short capability description before using an on-demand tool that has not been activated. A visible schema is not activation; the tool_activation section, when present, records active names.`,
      ...lines,
    ].join("\n");
  }

  private compactToolDescription(description: string): string {
    const compact = description.replace(/\s+/g, " ").trim();
    return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
  }

  private toolCatalogDescription(tool: AgentTool): string {
    switch (tool.name) {
      case "BrowserPreview":
        return "Preview an HTML file in the built-in browser panel.";
      case "PluginCheck":
        return "Validate a PI-Desktop plugin directory.";
      case "PluginScaffold":
        return "Create a PI-Desktop plugin from a template.";
      case "PluginPack":
        return "Validate and package a PI-Desktop plugin.";
      default:
        return this.compactToolDescription(tool.description);
    }
  }
  private buildToolSearchTool(): AgentTool {
    return buildToolSearchToolImpl(this.internals);
  }

  private buildEnterModeTool(kind: ProposalKind): AgentTool {
    return buildEnterModeToolImpl(this.internals, kind);
  }
/** Provider a delegate runs on: the definition's pin resolved by Electron
   * main, or the session's own provider when it pins nothing. */
  private subagentProvider(definition: SubagentDefinition): RuntimeProviderConfig | undefined {
    return subagentProviderImpl(this.internals, definition);
  }

/**
   * An explicit override that names the session's own provider/model is
   * semantically the same as omitting `Task.model`. Models sometimes echo the
   * current model id even when the delegation catalog is empty; accepting this
   * exact inheritance case avoids turning that harmless echo into a false
   * "model is not available" tool error while keeping other overrides gated.
   */
  private isSessionModelOverride(key: string): boolean {
    return isSessionModelOverrideImpl(this.internals, key);
  }

/**
   * Repeating the target definition's own pin is omit, not an override. The
   * Task catalog prints that key, and models copy it back into `model`.
   */
  private isDefinitionPinOverride(definition: SubagentDefinition, key: string): boolean {
    return isDefinitionPinOverrideImpl(this.internals, definition, key);
  }

/**
   * On-demand model resolution for Task-time model overrides. Asks Electron
   * main to authorize and resolve a `providerId/modelId` key outside the
   * opted-in launch catalog. Grants live in a separate cache so they cannot
   * rewrite definition pins or change launch-time reuse matching. Each new
   * parent turn replaces the cache so revoked grants must be authorized again.
   */
  private async resolveSubagentModel(key: string, signal?: AbortSignal): Promise<RuntimeProviderConfig | undefined> {
    return resolveSubagentModelImpl(this.internals, key, signal);
  }

/**
   * Keys explicitly enabled for Task.model at launch or authorized by main
   * on demand. A binding resolved only for a definition pin is not an opt-in.
   */
  private availableSubagentModelKeys(): string[] {
    return availableSubagentModelKeysImpl(this.internals);
  }

/**
   * Build a markdown summary of models available for delegation, so the parent
   * agent can make informed model choices for Task.model overrides.
   */
  private subagentModelSummary(): string | undefined {
    return subagentModelSummaryImpl(this.internals);
  }

/**
   * Session facts a delegate needs and cannot discover: the shell dialect, the
   * scratch directory, and the project's own instruction chain. The parent's
   * collaboration rules are deliberately left out — a delegate has no user to
   * talk to, and its report format is set by `composeSubagentSystemPrompt`.
   */
  private subagentGuidance(definition: SubagentDefinition, instructions: ProjectInstructions | null | undefined = this.projectInstructions): string[] {
    return subagentGuidanceImpl(this.internals, definition, instructions);
  }

/**
   * A `Task` call that never reached a delegate. pi ignores an `isError` field
   * on a tool result — only a thrown error or `afterToolCall` marks one — so
   * the failure is registered the same way host tool failures are, and throwing
   * is avoided to keep the explanation in the result the model reads.
   */
  private subagentToolError(toolCallId: string, text: string): AgentToolResult<unknown> {
    return subagentToolErrorImpl(this.internals, toolCallId, text);
  }

/** Every delegation still working; a resume of one is a queueing attempt. */
  private runningDelegationIds(): Set<string> {
    return runningDelegationIdsImpl(this.internals);
  }
/**
   * Resolve a `Task.resume` id to its chain, or fail with a message that tells
   * the model how to proceed (ADR 0276). The parent only ever sees
   * `delegationId`; the chain identity behind it stays internal.
   */
  private resolveResumeChain(resume: string, agentName: string): | { ok: true; chain: DelegationChain }
    | { ok: false; message: string } {
    return resolveResumeChainImpl(this.internals, resume, agentName);
  }

  private unknownResumeMessage(resume: string): string {
    return unknownResumeMessageImpl(this.internals, resume);
  }

/**
   * A chain resolved but has nothing to replay. The caller drops it first, so
   * the id can never be advertised as reusable in its own error (ADR 0279 §4).
   */
  private noHistoryResumeMessage(resume: string): string {
    return noHistoryResumeMessageImpl(this.internals, resume);
  }

/**
   * The binding a resumed run keeps (ADR 0279 §4). A live chain records the
   * `providerId/modelId` key it resolved, which is preferred here; a chain
   * rebuilt from the transcript only knows the model id. Both paths are limited
   * to this definition's pins, session inheritance, and current override grants.
   */
  private async resumedChainProvider(chain: DelegationChain, definition: SubagentDefinition): Promise<RuntimeProviderConfig | undefined> {
    return resumedChainProviderImpl(this.internals, chain, definition);
  }

/** The delegation-model key a resolved binding is registered under, if any. */
  private delegationModelKeyFor(provider: RuntimeProviderConfig): string | undefined {
    return delegationModelKeyForImpl(this.internals, provider);
  }

/**
   * Rebuild the delegate's prior conversation from its transcript rows. The
   * rows carry `parentToolCallId` for exactly the chain's `Task` calls, so the
   * replay never picks up the parent's own rows or a sibling delegate's.
   */
  private seedResumedDelegate(chain: DelegationChain, provider: RuntimeProviderConfig): AgentMessage[] | undefined {
    return seedResumedDelegateImpl(this.internals, chain, provider);
  }

/**
   * `Task`: delegate one bounded piece of work to a subagent (ADR 0062).
   *
   * The catalog of definitions rides in this tool's description rather than in
   * the system prompt, because the two change together: a project adding an
   * agent file changes the tool, and nothing else about the prompt.
   */
  private buildSubagentTool(): AgentTool {
    return buildSubagentToolImpl(this.internals);
  }
/** Wrap a delegate's tools with its permission and mutation-recovery scope. */
  private scopeDelegateTools(tools: AgentTool[], definition: SubagentDefinition, mutationOwner: string, worktreeKeyOrApply?: string | ((instructions: ProjectInstructions | undefined) => void), applyInstructions?: (instructions: ProjectInstructions | undefined) => void): AgentTool[] {
    return scopeDelegateToolsImpl(this.internals, tools, definition, mutationOwner, worktreeKeyOrApply, applyInstructions);
  }

/**
   * Only inside an isolated session, and only for delegates that can edit
   * files (Write/Edit); Bash-only and read-only delegates share the session
   * worktree (ADR 0329, Q11).
   */
  private delegateNeedsWorktree(toolNames: readonly string[]): boolean {
    return delegateNeedsWorktreeImpl(this.internals, toolNames);
  }

/**
   * Settle a delegate's worktree before its report is published: a completed
   * run is merged back into the session worktree, anything else is kept for a
   * resume. The outcome is appended to the report the parent reads.
   */
  private async finishDelegation(record: DelegationRecord, result: SubagentRunResult): Promise<void> {
    return finishDelegationImpl(this.internals, record, result);
  }

/** Ask host-core to settle a delegate worktree; returns a report note. */
  private async settleDelegateWorktree(worktreeKey: string, merge: boolean, delegationId: string): Promise<string> {
    return settleDelegateWorktreeImpl(this.internals, worktreeKey, merge, delegationId);
  }

/** Records a settled run and wakes every TaskWait waiting on it. */
  private settleDelegation(record: DelegationRecord, result: SubagentRunResult): void {
    settleDelegationImpl(this.internals, record, result);
  }

  private publishDelegationSettlement(record: DelegationRecord): void {
    publishDelegationSettlementImpl(this.internals, record);
  }

/** Cap retained history so a long session cannot grow the registry forever.
   * Finished records are dropped oldest-first; running ones never are. */
  private pruneFinishedDelegations(): void {
    pruneFinishedDelegationsImpl(this.internals);
  }

  private runningDelegations(): DelegationRecord[] {
    return runningDelegationsImpl(this.internals);
  }

/** Abort every running delegation (user Stop, dispose, parent fatal error). */
  private abortRunningDelegations(parentErrorInterrupted = false): void {
    abortRunningDelegationsImpl(this.internals, parentErrorInterrupted);
  }

  private currentTurnDelegations(): DelegationRecord[] {
    return currentTurnDelegationsImpl(this.internals);
  }

/**
   * Current-turn delegates whose report the parent has not seen yet: still
   * running, or settled before the parent idled and never read through
   * `TaskWait`. A delegate that finished in a few hundred milliseconds is
   * "done and unpublished", not "unfinished"; keying the idle resume on
   * running delegates alone dropped such reports (#226). Stopped and
   * aborted runs are not auto-delivered.
   */
  private pendingCurrentTurnDelegations(): DelegationRecord[] {
    return pendingCurrentTurnDelegationsImpl(this.internals);
  }

  private abortDelegationsFromPreviousTurns(): void {
    abortDelegationsFromPreviousTurnsImpl(this.internals);
  }

/**
   * Parent fatal error: abort leftover delegates so the session can go idle
   * and Continue is not rejected as `AGENT_BUSY` (D352).
   */
  private terminateParentTurn(): void {
    terminateParentTurnImpl(this.internals);
  }

/** D328 keeps the turn open on parent idle, not on a fatal parent error. */
  private keepTurnOpenForDelegates(): boolean {
    return keepTurnOpenForDelegatesImpl(this.internals);
  }

  private noteDelegationActivity(record: DelegationRecord, envelope: AgentEventEnvelope): void {
    noteDelegationActivityImpl(this.internals, record, envelope);
  }

/**
   * Keep `transcriptHistory` current with what a delegate produced, so a later
   * `Task.resume` in the same session replays the chain without waiting on
   * persistence (ADR 0276). A retried stream reuses the row id and appends once.
   */
  private appendDelegationRow(record: DelegationRecord, envelope: AgentEventEnvelope, row: UiMessage): void {
    appendDelegationRowImpl(this.internals, record, envelope, row);
  }

  private toolRowFromEnvelope(envelope: AgentEventEnvelope): UiMessage {
    const event = envelope.event as ToolEndEvent;
    const call = this.delegateToolCalls.get(event.toolCallId);
    const ts = new Date(envelope.ts ?? Date.now()).toISOString();
    return {
      id: `delegate-tool-${event.toolCallId}`,
      role: "tool",
      content: "",
      createdAt: ts,
      toolCompletedAt: ts,
      toolCallId: event.toolCallId,
      toolName: call?.name ?? "",
      toolArgs: call?.args,
      toolResult: event.result,
      toolStatus: event.isError ? "error" : "success",
      isError: Boolean(event.isError),
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };
  }
  private touchDelegationPhase(record: DelegationRecord, phase: AgentActivityAgentPhase, toolName?: string): void {
    touchDelegationPhaseImpl(this.internals, record, phase, toolName);
  }

  private beginDelegationWait(targets: DelegationRecord[]): void {
    beginDelegationWaitImpl(this.internals, targets);
  }

  private refreshDelegationWait(): void {
    refreshDelegationWaitImpl(this.internals);
  }

  private endDelegationWait(): void {
    endDelegationWaitImpl(this.internals);
  }

  /**
   * Keep the parent turn open until running delegates finish, then feed their
   * reports back so the main agent can continue (D328). User Stop / dispose
   * set `runCancelled` and abort the delegates instead. A parent fatal error
   * aborts leftover delegates and returns without a resume prompt (D352).
   */
  private async resumeAfterDelegations(): Promise<void> {
    if (this.disposed || this.runCancelled || this.turnHadError) {
      if (this.turnHadError) this.terminateParentTurn();
      return;
    }
    const epoch = this.turnEpoch;
    while (
      !this.disposed &&
      !this.runCancelled &&
      !this.turnHadError &&
      epoch === this.turnEpoch &&
      this.pendingCurrentTurnDelegations().length > 0
    ) {
      const targets = this.pendingCurrentTurnDelegations();
      this.beginDelegationWait(targets);
      const waitAbort = new AbortController();
      this.steeringWaitAbort = waitAbort;
      try {
        if (!this.pendingSteering.size) {
          await this.waitForDelegations(targets, targets.length, null, waitAbort.signal);
        }
      } finally {
        if (this.steeringWaitAbort === waitAbort) this.steeringWaitAbort = undefined;
        this.endDelegationWait();
      }
      if (this.pendingSteering.size && !this.runCancelled && !this.turnHadError) {
        await this.waitForIdleAndSteering();
        if (!(await this.runPendingRecoveries())) return;
        continue;
      }
      if (
        this.disposed ||
        this.runCancelled ||
        this.turnHadError ||
        epoch !== this.turnEpoch
      ) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
      const settled = targets.filter(
        (record) => record.status !== "running" && !record.reportDelivered,
      );
      if (settled.length === 0) return;
      const results = settled.map((record) => ({
        delegationId: record.delegationId,
        agent: record.agentName,
        status: record.status,
        report:
          record.result?.report ?? `(${record.status} without a report)`,
      }));
      const still = this.currentTurnDelegations();
      const heartbeat =
        still.length > 0
          ? `Still running:\n${still.map(formatDelegationHeartbeat).join("\n")}`
          : "";
      const formatted = formatDelegationResults(results);
      for (const record of settled) {
        if (formatted.includedDelegationIds.has(record.delegationId)) {
          record.reportDelivered = true;
        }
      }
      const text = [
        DELEGATION_RESUME_PROMPT,
        formatted.text,
        heartbeat,
      ]
        .filter((part) => part.trim())
        .join("\n\n");
      this.requestStartedAt = Date.now();
      await this.agent.prompt(text);
      await this.waitForIdleAndSteering();
      if (!(await this.runPendingRecoveries())) return;
      if (this.turnHadError || epoch !== this.turnEpoch) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
    }
  }
/** `TaskWait`: converge on running delegations (ADR 0089). */
  private buildSubagentWaitTool(): AgentTool {
    return buildSubagentWaitToolImpl(this.internals);
  }
/**
   * Resolve once `targetCompleted` of the targets are settled, or the deadline
   * passes, or the calling run aborts. Returns true on timeout/abort.
   * `deadline` null waits until they settle (D328 auto-resume).
   */
  private waitForDelegations(targets: DelegationRecord[], targetCompleted: number, deadline: number | null, signal?: AbortSignal): Promise<boolean> {
    return waitForDelegationsImpl(this.internals, targets, targetCompleted, deadline, signal);
  }

/** `TaskList`: report on the session's delegations (ADR 0089). */
  private buildSubagentListTool(): AgentTool {
    return buildSubagentListToolImpl(this.internals);
  }
/** Shared cancellation path for TaskStop and explicit desktop controls. */
  async stopSubagents(ids: string[] = []) {
    return stopSubagentsImpl(this.internals, ids);
  }

/** `TaskStop`: stop running delegations (ADR 0089). */
  private buildSubagentStopTool(): AgentTool {
    return buildSubagentStopToolImpl(this.internals);
  }

  private selectedMcpTools(input: string | RuntimePrompt): string[] {
    return resolveMcpToolSelection(
      typeof input === "string" ? undefined : input.mcpServerIds,
      this.pluginTools,
      name => this.toolCatalog.has(name) && this.isToolAllowedInMode(name),
      typeof input === "string" ? undefined : input.mcpToolNames,
    );
  }

  private activateDeferredTools(names: readonly string[]): string[] {
    const activated = names.filter(name => this.deferredToolNames.has(name)
      && !this.activeDeferredToolNames.has(name));
    for (const name of activated) this.activeDeferredToolNames.add(name);
    return activated;
  }

  private findDeferredTools(query: string): string[] {
    const normalizedQuery = query.toLowerCase();
    if (!normalizedQuery) return [];
    const terms = normalizedQuery.split(/[\s,;|/]+/).filter(Boolean);
    return [...this.deferredToolNames]
      .map((name) => {
        const tool = this.toolCatalog.get(name);
        const normalizedName = name.toLowerCase();
        const description = tool?.description.toLowerCase() ?? "";
        let score = 0;
        if (normalizedName === normalizedQuery) score += 10_000;
        else if (normalizedName.includes(normalizedQuery)) score += 2_000;
        for (const term of terms) {
          if (normalizedName.includes(term)) score += 300;
          if (description.includes(term)) score += 25;
        }
        return { name, score };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, 4)
      .map((candidate) => candidate.name);
  }

  private resetDeferredToolsForPrompt(): void {
    // Sticky activation (#1225): on-demand tools stay active for the whole
    // session instead of being reset at every prompt. A context-only restore
    // drops the activation whenever the announcing rows fall out of the window
    // (compaction, long turns), and the next direct call then fails with
    // "Tool <name> not found" at name resolution — the intermittent 0 ms
    // rejection on Windows. `rebuildToolCatalog` still prunes names that left
    // the catalog (mode switches, extension reloads), so the set cannot
    // outlive the tools it names.
    this.restoreDeferredToolsFromContext();
    this.setAgentTools(this.activeTools());
  }

  /**
   * Re-activates the on-demand tools whose successful activation the model
   * can still see. The context keeps every ToolSearch result that announced
   * "Activated on-demand tools: X" and every result X itself produced, so
   * starting a turn with an empty set while those rows remain leaves the
   * model calling tools that are missing from the schema (#225). Only
   * successful results count, and only for names still in the deferred
   * catalog, which `rebuildToolCatalog` already limits to the current mode.
   */
  private restoreDeferredToolsFromContext(): void {
    if (this.deferredToolNames.size === 0) return;
    if (this.trackToolActivation && this.activationHydrated) return;
    const { messages } = this.liveSessionContext();
    const restored = this.declarationPolicy && restoredToolActivation(messages, this.declarationPolicy.key);
    if (restored !== undefined) {
      this.trackToolActivation = true;
      for (const name of restored.active) {
        if (this.deferredToolNames.has(name)) this.activeDeferredToolNames.add(name);
      }
    }
    this.activationHydrated = true;
    const lastSystem = restored ? restored.replayFrom - 1 : messages.map((message) => message.role).lastIndexOf("system");
    if (!restored && lastSystem >= 0) {
      for (const tool of getCurrentTools(messages)) {
        if (this.deferredToolNames.has(tool.name)) this.activeDeferredToolNames.add(tool.name);
      }
    }
    // Legacy histories lack declarations. For current histories, only results
    // after the last declaration can represent an activation not yet declared.
    for (const message of messages.slice(lastSystem + 1)) {
      if (restored && (message.role !== "toolResult" || message.toolName !== TOOL_SEARCH_NAME)) continue;
      if (message.role !== "toolResult" || message.isError) continue;
      if (isMissingToolResultPlaceholder(message.content)) continue;
      const names =
        message.toolName === TOOL_SEARCH_NAME
          ? toolSearchActivatedNames(
              message.details,
              (message as unknown as { addedToolNames?: unknown }).addedToolNames,
            )
          : [message.toolName];
      for (const name of names) {
        if (this.deferredToolNames.has(name)) {
          this.activeDeferredToolNames.add(name);
        }
      }
    }
  }
  private buildGoalReportTool(): AgentTool {
    return buildGoalReportToolImpl(this.internals);
  }

  private buildSubmitTool(kind: ProposalKind): AgentTool {
    return buildSubmitToolImpl(this.internals, kind);
  }

  private normalizeAskQuestions(params: unknown): AskToolQuestion[] | undefined {
    return normalizeAskQuestionsImpl(this.internals, params);
  }

  private waitForAskTool(request: AskToolRequest, signal?: AbortSignal): Promise<Array<string[] | null>> {
    return waitForAskToolImpl(this.internals, request, signal);
  }

  resolveAskTool(resolution: AskToolResolution): { ok: boolean } {
    if (resolution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("asktool session mismatch"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    const pending = this.pendingAskTools.get(resolution.requestId);
    if (!pending) {
      throw Object.assign(new Error("asktool request is no longer pending"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    if (!Array.isArray(resolution.answers) || resolution.answers.length !== pending.request.questions.length) {
      throw Object.assign(new Error("asktool answer count does not match questions"), {
        errorCode: "ASKTOOL_INVALID_ARGUMENT",
      });
    }
    const answers = resolution.answers.map((answer, index) => {
      if (answer === null) return null;
      if (!Array.isArray(answer)) {
        throw Object.assign(new Error(`asktool answer ${index + 1} must be an array or null`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      const values = answer
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean);
      if (!pending.request.questions[index].multiSelect && values.length > 1) {
        throw Object.assign(new Error(`asktool question ${index + 1} accepts one answer`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      return [...new Set(values)];
    });
    pending.resolve(answers);
    return { ok: true };
  }
  private resolvePendingAskTools(): void {
    resolvePendingAskToolsImpl(this.internals);
  }

  private pathLockKey(toolCallId: string, params: unknown): string {
    const rawPath = isRecord(params) ? String(params.path ?? "") : "";
    if (!rawPath) return "";
    const worktreeKey = this.delegateWorktrees.get(toolCallId);
    return worktreeKey ? `${worktreeKey}\0${rawPath}` : rawPath;
  }
/**
   * When a parent assistant message mixes `Task` with `Read`/`Glob`/`Grep`, any
   * read ordered after a writable `Task` in that same message waits for the
   * preceding writable delegation(s) from that message to settle before reading
   * the workspace, while `Task` itself still returns its ADR 0089 started state.
   */
  private async waitForBatchWritableDelegations(toolCallId: string, signal?: AbortSignal): Promise<void> {
    return waitForBatchWritableDelegationsImpl(this.internals, toolCallId, signal);
  }

/**
   * Records what a prepared builtin call will touch so the batch can order it
   * (`withBatchTurn`). Runs after every check that can block the call. Tools
   * without claims are sequential, or Task, whose mixed batches pi already
   * runs sequentially.
   */
  private async registerBatchCall(context: BeforeToolCallContext, builtinToolNames?: ReadonlySet<string>, delegationId?: string): Promise<void> {
    return registerBatchCallImpl(this.internals, context, builtinToolNames, delegationId);
  }

  private async preparePathToolCall(context: BeforeToolCallContext, apply?: (instructions: ProjectInstructions | undefined) => void, builtinToolNames?: ReadonlySet<string>): Promise<void> {
    return preparePathToolCallImpl(this.internals, context, apply, builtinToolNames);
  }

  private async loadPathInstructions(
    toolName: string,
    params: unknown,
    apply?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void> {
    if (this.remoteWorkspace || !PATH_SCOPED_INSTRUCTION_TOOLS.has(toolName)) {
      return undefined;
    }
    const path = isRecord(params) && typeof params.path === "string"
      ? params.path.trim()
      : "";
    if (!path) return undefined;

    const key = `${this.projectPath ?? ""}\u0000${pathInstructionScope(path)}`;
    let resolution = this.pathInstructionClaims.get(key);
    if (!resolution) {
      resolution = this.host
        .call<ProjectInstructions | undefined>(
          "project.instructions.resolve",
          {
            sessionId: this.sessionId,
            path,
            ...(this.projectPath ? { projectPath: this.projectPath } : {}),
          },
          PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
        )
        .then((instructions) => ({ instructions, fallback: false }))
        .catch(() => ({
          // Path-scoped rules are best-effort. Do not carry a sibling path's
          // rules into this tool call when the resolver or host is unavailable.
          instructions: undefined,
          fallback: true,
        }));
      this.pathInstructionClaims.set(key, resolution);
    }
    const resolved = await resolution;
    // Rules are scoped to the file currently being accessed. Rebuild the
    // complete chain so sibling-directory rules never leak into one another
    // and edits to an existing instruction file take effect immediately.
    (apply ?? ((instructions) => this.applyProjectInstructions(instructions)))(
      resolved.fallback ? this.baseProjectInstructions : resolved.instructions,
    );
  }

  private applyProjectInstructions(resolved: ProjectInstructions | undefined): void {
    this.projectInstructions = resolved;
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }
/**
   * The model side of compaction, copied from Codex: a parameterless request
   * for a new context window. It only records the request — compaction happens
   * at the next turn boundary, where the host already owns it, so a model that
   * calls this mid-batch does not lose the results it is still holding.
   */
  private buildContextCompactionTool(): AgentTool {
    return buildContextCompactionToolImpl(this.internals);
  }

  private emit(event: AgentEventEnvelope["event"], turnId?: string, ts = Date.now()) {
    // Runtime/business state keeps answer-only text. The transcript event
    // carries the signed original so reloads can project progress without
    // persisting any derived copy or changing model context.
    if (
      this.liveCommentary &&
      (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
      event.message.id === this.currentAssistant?.id
    ) {
      const replay = event.type === "message_end"
        ? event.message.providerReplay
        : this.liveCommentary.replay;
      if (replay?.blocks.length) {
        event = {
          ...event,
          message: {
            ...event.message,
            content: this.liveCommentary.text,
            providerReplay: replay,
          },
        };
      }
    }
    this.onEvent({
      sessionId: this.sessionId,
      turnId: turnId ?? this.turnId,
      ts,
      event,
    });
  }

  private setAgentActivity(activity: AgentActivity): void {
    if (agentActivityEqual(this.agentActivity, activity)) return;
    this.agentActivity = activity;
    this.emit({ type: "status", status: this.getStatus() });
  }
  private retryActivityError(error: ReturnType<typeof classifyAgentError>): AgentActivityError {
    return retryActivityErrorImpl(this.internals, error);
  }

  private clearAgentActivity(): void {
    if (!this.agentActivity) return;
    this.agentActivity = undefined;
    this.emit({ type: "status", status: this.getStatus() });
  }
/**
   * Claim a retry without exposing an intermediate error to the user. Rate
   * limits use one shared ten-retry budget across request setup and stream
   * recovery. Other transient failures — upstream gateway 5xx, dropped sockets,
   * timeouts, truncated streams — share their own bounded budget across both
   * phases, so a flapping gateway is retried instead of surfacing an error
   * after a single attempt.
   */
  private claimProviderRetry(error: ReturnType<typeof classifyAgentError>, phase: "request" | "stream"): number | undefined {
    return claimProviderRetryImpl(this.internals, error, phase);
  }

  private providerErrorWithDiagnostics(error: ReturnType<typeof classifyAgentError>, phase: "request" | "stream", providerWaitMs?: number, streamMs?: number): ReturnType<typeof classifyAgentError> {
    return providerErrorWithDiagnosticsImpl(this.internals, error, phase, providerWaitMs, streamMs);
  }

/**
   * Rebuild the shared provider transport once the same origin has failed
   * repeatedly without ever answering (issue #234).
   *
   * A rejection that produced no response is the only transport event that says
   * the connection itself never worked, so `createProviderTransportHealth`
   * counts them per origin and asks for a rebuild after the second one. The
   * rebuild swaps a dispatcher every session shares, which is safe precisely
   * because the swap is not a teardown: undici resolves the global dispatcher per
   * dispatch, in-flight requests keep finishing on the pool they started on, and
   * the replaced pool is closed gracefully by its owner in `node-proxy.ts`. A
   * process-wide throttle there bounds how often any session can spend that cost,
   * and the capture is reported either way, so a rebuild that does not help
   * still leaves an accurate record.
   */
  private recoverProviderTransport(failure: ProviderFetchFailure): void {
    recoverProviderTransportImpl(this.internals, failure);
  }

  private clearMutationRecovery(owner: string): void {
    clearMutationRecoveryImpl(this.internals, owner);
  }

/**
   * Clear the per-run recovery state that every entry point driving the agent
   * loop must start from. Each recovery arms itself mid-run by setting a
   * `pending*` flag and suppressing that run's end events; a flag left behind
   * suppresses the *next* run's `turn_end` and `agent_end` instead, so the
   * following turn ends invisibly even though nothing went wrong in it.
   */
  private resetRunRecoveryState(): void {
    resetRunRecoveryStateImpl(this.internals);
  }

  private async retryPendingProviderFailure(): Promise<void> {
    return retryPendingProviderFailureImpl(this.internals);
  }

/**
   * Re-run the request that came back silent, once, with SILENT_TURN_NUDGE
   * appended. The nudge goes on `agent.state.systemPrompt` rather than through
   * `prepareNextTurn`, because that hook only shapes turns inside a live run
   * and this run has already ended; `continue()` rebuilds its context from
   * state. It is restored afterwards unless a path-scoped instruction reload
   * rewrote the prompt in the meantime — that rebuild is newer, so it wins.
   */
  private async rerunSilentTurn(): Promise<void> {
    return rerunSilentTurnImpl(this.internals);
  }

/**
   * Run whatever recovery the finished loop armed for itself. Overflow, a
   * retriable provider stream failure, a silent turn, and an autonomous
   * progress-only turn all suppress their run's `turn_end` / `agent_end`
   * inside `message_end` and leave a `pending*` flag for the caller to act on
   * once the loop is idle. An entry point that skips this leaves the run with
   * no end events, no error, and no recovery — the turn simply stops, which is
   * exactly how an approved plan execution used to die on a silent turn.
   *
   * Returns false when overflow recovery could not create a checkpoint and the
   * caller must stop; the error event is already emitted.
   */
  private async runPendingRecoveries(): Promise<boolean> {
    return runPendingRecoveriesImpl(this.internals);
  }

/**
   * Continue once after an autonomous progress-only assistant message
   * (text, no toolCall). Mirrors `rerunSilentTurn` but keeps the visible
   * text and only appends PROGRESS_TURN_NUDGE (#43).
   */
  private async rerunProgressOnlyTurn(): Promise<void> {
    return rerunProgressOnlyTurnImpl(this.internals);
  }

  private cleanupActiveToolProgress(): void {
    for (const cleanup of [...this.activeToolProgressCleanups]) cleanup(false);
    this.activeToolProgressCleanups.clear();
  }

  setCompactionSettings(settings?: ContextCompactionSettings): void {
    this.compactionEnabled = compactionEnabled(settings);
    this.pendingModelCompaction = false;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
  }

  private contextBudget(messages: AgentMessage[]): ContextBudget {
    const budget = contextBudgetFor(this.model, messages);
    // Calibration learns from message usage; the output-cap estimator adds the
    // active system prompt and tool schemas that the provider also receives.
    // Taking the larger full-request estimate avoids double-counting overhead
    // once unanchored calibration has learned it, while keeping that overhead as
    // a hard floor before the first usable sample.
    const calibratedMessageTokens = this.contextCalibration.correct(
      estimateContextTokens(messages, this.model),
    );
    const requestTokens = estimateOutputCapInputTokens(
      {
        messages: messages.filter(
          (message): message is Extract<AgentMessage, { content: unknown }> =>
            message.role !== "system" && "content" in message,
        ),
        ...(typeof this.agent.state.systemPrompt === "string"
          ? { systemPrompt: this.agent.state.systemPrompt }
          : {}),
        tools: this.declaredTools(),
      },
      this.model,
    );
    return {
      ...budget,
      tokens: Math.max(calibratedMessageTokens, requestTokens),
    };
  }

  /**
   * Fold one provider report into the estimate calibration.
   *
   * Only a completed, non-aborted response is a measurement: a failed stream
   * never carried the request, and counting one would teach the estimator from
   * a request the provider rejected. The pair is recorded against the estimate
   * parked by `streamFn`, which describes the same context.
   *
   * The measured value is the request side only (`input + cacheRead +
   * cacheWrite`): the response's own output is not in the projection the parked
   * estimate described, and it becomes part of the *next* request's anchor.
   */
  private recordContextCalibration(
    usage: MessageUsage | undefined,
    unusable: boolean,
  ): void {
    const estimate = this.inFlightContextEstimate;
    this.inFlightContextEstimate = undefined;
    if (!estimate || unusable || !usage) return;
    const realRequestTokens =
      usage.inputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (realRequestTokens <= 0) return;
    const anchored =
      estimate.lastUsageIndex !== null && estimate.usageTokens > 0;
    if (anchored) {
      this.contextCalibration.recordAnchored(
        estimate.usageTokens,
        estimate.trailingTokens,
        realRequestTokens,
      );
    } else {
      this.contextCalibration.recordUnanchored(
        Math.max(0, Math.round(estimate.tokens)),
        realRequestTokens,
      );
    }
  }
  private automaticCompactionNeeded(additionalMessages: AgentMessage[] = []): boolean {
    return automaticCompactionNeededImpl(this.internals, additionalMessages);
  }

  private automaticCompactionWouldExceedHardLimit(additionalMessages: AgentMessage[] = []): boolean {
    return automaticCompactionWouldExceedHardLimitImpl(this.internals, additionalMessages);
  }

  private retainedUserMessageBudget(budget: ContextBudget): number {
    return retainedUserMessageBudget(budget);
  }
/**
   * Prepare a checkpoint in Codex's shape: the summary covers every message
   * since the previous boundary, and the only messages carried past the
   * boundary are the latest user message only when the provider is still
   * continuing the same turn. A completed turn carries no naked historical
   * user messages into the next task.
   *
   * pi's cut point is still what marks the boundary, but the split it produces
   * is folded back together (see `codexShapedPreparation`), so
   * `budget.keepRecentTokens` no longer decides what survives. File operations
   * are collected from that whole folded range, including the retained tail.
   */
  private prepareCompactionInput(entries: Entry[], budget: ContextBudget, retainedUserTokens = this.retainedUserMessageBudget(budget), retentionMode: CompactionRetentionMode = "completed_turn") {
    return prepareCompactionInputImpl(this.internals, entries, budget, retainedUserTokens, retentionMode);
  }

/**
   * Reshape a pi preparation the way Codex compacts:
   *
   * - Everything pi would have split across `messagesToSummarize`,
   *   `turnPrefixMessages` and `retainedTail` is summarized as one range. The
   *   three are contiguous and ordered, so concatenating them loses nothing —
   *   and it is what makes dropping the tail safe: no message leaves the model
   *   context without the summary covering it.
   * - The retained tail is rebuilt from the latest user message only when the
   *   turn is still active. Completed turns retain no user messages: their
   *   summary is authoritative, and the next prompt becomes the sole new
   *   instruction after the checkpoint. Dropping assistant messages also drops
   *   their `toolCall` blocks, and their results go with them in the same pass,
   *   so no orphaned tool call can reach a provider.
   * - `firstKeptEntryId` points at the anchor the checkpoint is filed against.
   *   It is ours, not pi's (see `ShapedPreparation`): pi 0.84 takes its own
   *   boundary from the compaction entry, so this only feeds the persisted
   *   record and the `compaction_end` event.
   */
  private codexShapedPreparation(preparation: CompactionPreparation, retainedUserTokens: number, retentionMode: CompactionRetentionMode): ShapedPreparation {
    return codexShapedPreparationImpl(this.internals, preparation, retainedUserTokens, retentionMode);
  }

  private rebuiltAgentContext(): AgentContext {
    const messages = this.liveSessionContext().messages;
    const tools = this.declaredTools();
    this.setAgentMessages(messages);
    this.setAgentTools(tools);
    return {
      // The loop owns its context array. pi appends every streamed assistant
      // message and every tool result to the context it was handed, and its own
      // `message_end` listener appends the same message object to
      // `state.messages`; handing over the live array makes both land in one
      // array, so every message of a run's later iterations is stored twice.
      // The next turn is then built from that array, and the duplicate of an
      // assistant message that carries text plus a tool call survives the
      // request guard as a text-only clone sitting between the call and the
      // result answering it. pi-ai then closes the still-pending call with a
      // synthesized "No result provided" output next to the real one — two
      // outputs for one call id, which the provider rejects (D620).
      // `createContextSnapshot()` copies for the same reason.
      messages: [...this.agent.state.messages],
      tools,
      systemPrompt: this.agent.state.systemPrompt,
    } as AgentContext;
  }

  /**
   * Shape the next in-run assistant turn. pi 0.84.4+ calls this only after
   * `shouldStopAfterTurn` and queued-message checks decide the loop will start
   * another assistant turn, including between a tool batch and the follow-up
   * model request. A new user prompt compacts separately in `prompt()` via
   * `automaticCompactionNeeded`, because that first turn does not go through
   * this hook.
   */
  private async prepareNextTurn(
    turn: PrepareNextTurnContext,
    _signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate> {
    let context = this.rebuiltAgentContext();
    const budget = this.contextBudget(context.messages);
    const hardLimitReached = budget.tokens >= budget.hardLimit;
    if (!this.compactionEnabled) {
      this.pendingModelCompaction = false;
      if (hardLimitReached) {
        throw new Error(
          "CONTEXT_TOO_LARGE: context exceeds the safe model budget while automatic compaction is disabled",
        );
      }
      return { context };
    }

    const automaticThresholdReached =
      budget.tokens >= automaticCompactionThresholdFor(budget);
    // Compact deterministically before the request approaches the hard limit.
    // `new_context` remains an optional earlier model request.
    const modelRequested = this.pendingModelCompaction;
    this.pendingModelCompaction = false;
    if (!automaticThresholdReached && !modelRequested) {
      return { context: this.withContextBudgetReminder(context, budget) };
    }

    const retentionMode: CompactionRetentionMode =
      (turn.toolResults?.length ?? 0) > 0 ||
      turn.message?.stopReason === "toolUse"
        ? "active_turn"
        : "completed_turn";
    const compacted = await this.runCompaction(
      "threshold",
      false,
      retentionMode,
    );
    if (!compacted) {
      if (!hardLimitReached) return { context };
      // A user Stop that lands during the checkpoint aborts the compaction;
      // pi's loop is already aborting, so surface it as the abort it is.
      if (this.compactionAborted) {
        throw new Error("Turn aborted while compacting context");
      }
      // Continuing would immediately issue the provider request that this
      // guard exists to prevent. The Agent wrapper converts this failure to
      // the normal error/agent_end event sequence.
      throw new Error(
        `CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request${this.lastCompactionFailure ? `: ${this.lastCompactionFailure}` : ""}`,
      );
    }
    context = this.rebuiltAgentContext();
    const postCompactionBudget = this.contextBudget(context.messages);
    if (postCompactionBudget.tokens >= postCompactionBudget.hardLimit) {
      throw new Error(
        `CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context budget${this.lastCompactionFailure ? `: ${this.lastCompactionFailure}` : ""}`,
      );
    }
    return { context };
  }

  /** A replaceable reminder section expires when compaction opens a new window. */
  private withContextBudgetReminder(
    context: AgentContext,
    budget: ContextBudget,
  ): AgentContext {
    const remaining = Math.max(0, budget.hardLimit - budget.tokens);
    const reminder = this.claimContextBudgetReminder(remaining, budget);
    if (!reminder) return context;
    // A changing reminder must not rewrite the request prefix. Keep it as a
    // replaceable system section only on adapters that preserve mid-run system
    // messages; otherwise pi-ai folds it into the first system message, so use
    // a request-only user tail that is never persisted or reused next turn.
    const message: AgentMessage = supportsMidConversationSystemMessages(this.model)
      ? { role: "system", content: "", sections: { [CONTEXT_BUDGET_SECTION]: reminder }, timestamp: Date.now() }
      : { role: "user", content: [{ type: "text", text: reminder }], timestamp: Date.now() };
    return { ...context, messages: [...context.messages, message] };
  }

  private claimContextBudgetReminder(
    remaining: number,
    budget: ContextBudget,
  ): string | undefined {
    if (
      remaining <= CONTEXT_FALLBACK_REMINDER_TOKENS &&
      !this.contextFallbackReminderClaimed
    ) {
      this.contextFallbackReminderClaimed = true;
      // The first tier is pointless once the second has fired.
      this.contextReminderClaimed = true;
      return contextFallbackReminder();
    }
    const threshold = Math.min(
      CONTEXT_REMINDER_MAX_TOKENS,
      Math.max(
        CONTEXT_REMINDER_MIN_TOKENS,
        Math.floor(budget.hardLimit * CONTEXT_REMINDER_RATIO),
      ),
    );
    if (remaining > threshold || this.contextReminderClaimed) return undefined;
    this.contextReminderClaimed = true;
    return contextBudgetReminder(remaining);
  }
  private async runCompaction(reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode = "completed_turn"): Promise<boolean> {
    return runCompactionImpl(this.internals, reason, willRetry, retentionMode);
  }

  private emitCompactionFailure(reason: ContextCompactionReason, tokensBefore: number | undefined, message: string): void {
    emitCompactionFailureImpl(this.internals, reason, tokensBefore, message);
  }

  private emitCompactionDiagnostic(kind: AgentRuntimeDiagnostic["kind"], requestId: string, data: Record<string, unknown>): void {
    emitCompactionDiagnosticImpl(this.internals, kind, requestId, data);
  }

  private emitCompactionFailureDiagnostic(requestId: string, reason: CompactionFailureReason, tokensBefore: number | undefined, error: unknown, extra: Record<string, unknown> = {}): void {
    emitCompactionFailureDiagnosticImpl(this.internals, requestId, reason, tokensBefore, error, extra);
  }
  private reasoningReplayIdentity(): ReasoningReplayIdentity {
    return reasoningReplayIdentityImpl(this.internals);
  }

  private liveSessionContext(checkpoint: ContextCompactionRecord | undefined = this.activeCompaction): { messages: AgentMessage[] } {
    return liveSessionContextImpl(this.internals, checkpoint);
  }

/**
   * When the bound model requires DeepSeek-style reasoning replay, keep the
   * last few thinking turns inside opaque checkpoint details so post-compaction
   * context can echo real reasoning without restoring tool-call pairs (#296).
   */
  private retainedReasoningForCheckpoint(preparation: ShapedPreparation): {
    retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
  } {
    return retainedReasoningForCheckpointImpl(this.internals, preparation);
  }

  private checkpointDetails(preparation: ShapedPreparation) {
    return checkpointDetailsImpl(this.internals, preparation);
  }

  private createCheckpoint(preparation: ShapedPreparation, throughMessageId: string, summary: string, usage?: Usage, details?: unknown): ContextCompactionRecord {
    return createCheckpointImpl(this.internals, preparation, throughMessageId, summary, usage, details);
  }

/**
   * Stamp the checkpoint with its generation so the context inspector can show
   * how many times a session has been compacted. A non-object `details` value
   * is nested rather than dropped: it belongs to whoever produced it.
   */
  private checkpointDetailsWithGeneration(details: unknown): unknown {
    return checkpointDetailsWithGenerationImpl(this.internals, details);
  }

/**
   * Build the checkpoint a failed compaction installs: the summary it was
   * carrying forward, a recovery notice, and the real recent window of the range
   * it could not summarize (ADR 0049, issue #827).
   *
   * The window, not the notice, is what makes this checkpoint usable: with no
   * fresh summary it is the only thing carrying the range forward, so the
   * continuation text names it as the tail of the turn instead of presenting one
   * leftover user line as the whole job.
   */
  private createFallbackCheckpoint(preparation: ShapedPreparation, throughMessageId: string, maxSummaryChars: number, retentionMode: CompactionRetentionMode, budget: ContextBudget, failureReason: CompactionFailureReason, tailScale = 1): ContextCompactionRecord {
    return createFallbackCheckpointImpl(this.internals, preparation, throughMessageId, maxSummaryChars, retentionMode, budget, failureReason, tailScale);
  }

/**
   * The recent window a fallback retains. Bounded by the keep-recent target so a
   * failure never carries more history than a successful checkpoint would, and
   * by what the safe budget leaves once the carried-forward summary and the
   * recovery notice are paid for — `persistCheckpoint` re-estimates the installed
   * context, and an oversized fallback would fail the run outright.
   */
  private fallbackRetainedTail(preparation: ShapedPreparation, budget: ContextBudget, maxSummaryChars: number, retentionMode: CompactionRetentionMode, tailScale = 1): AgentMessage[] {
    return fallbackRetainedTailImpl(this.internals, preparation, budget, maxSummaryChars, retentionMode, tailScale);
  }

/**
   * The recovery path retains less than a normal checkpoint: its summary is a
   * carried-forward one rather than a fresh one, so the retained messages are
   * the only thing that has to fit.
   */
  private prepareFallbackCompactionInput(entries: Entry[], budget: ContextBudget, retentionMode: CompactionRetentionMode = "completed_turn") {
    return prepareFallbackCompactionInputImpl(this.internals, entries, budget, retentionMode);
  }

/**
   * Tokens one summary prompt may carry for this model window. The preflight
   * guard and the chunk planner have to agree on it, so it is computed once here
   * from the shared formula.
   */
  private summaryInputLimit(budget: {
    hardLimit: number;
    requestHeadroom: number;
  }): number {
    return summaryInputLimitImpl(this.internals, budget);
  }

  private compactionSummaryWouldExceedBudget(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): boolean {
    return compactionSummaryWouldExceedBudgetImpl(this.internals, preparation, budget);
  }

/**
   * Fit the summary input under the provider budget. The full input is tried
   * first; when it is too large, one reduced pass (tool results cut to a short
   * prefix, thinking dropped) is tried before giving up. The reduced input still
   * covers every message the checkpoint files behind its boundary, so nothing is
   * silently dropped from the summary's scope (ADR 0282).
   */
  private fitSummaryInputToBudget(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): ShapedPreparation | undefined {
    return fitSummaryInputToBudgetImpl(this.internals, preparation, budget);
  }

/**
   * Plan the summary requests for a range no single prompt can carry: the
   * reduced input when one exists, split into contiguous chunks that each fit.
   * Returns undefined when the range cannot be planned, which is the only budget
   * failure that still routes a turn to retained-tail recovery (#827).
   */
  private planSummaryRequests(preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): AgentMessage[][] | undefined {
    return planSummaryRequestsImpl(this.internals, preparation, budget);
  }
  private async persistCheckpoint(checkpoint: ContextCompactionRecord, reason: ContextCompactionReason, willRetry: boolean, fallback?: ContextCompactionFallback): Promise<CheckpointPersistResult> {
    return persistCheckpointImpl(this.internals, checkpoint, reason, willRetry, fallback);
  }

  private fallbackPreparation(entries: Entry[], budget: ContextBudget, preparation?: ShapedPreparation, retentionMode: CompactionRetentionMode = "completed_turn"): ShapedPreparation | undefined {
    return fallbackPreparationImpl(this.internals, entries, budget, preparation, retentionMode);
  }

  private async recoverCompactionFailure(entries: Entry[], budget: ContextBudget, reason: ContextCompactionReason, willRetry: boolean, preparation: ShapedPreparation | undefined, failureMessage: string, retentionMode: CompactionRetentionMode, failureReason: CompactionFailureReason = "summary_provider"): Promise<boolean> {
    return recoverCompactionFailureImpl(this.internals, entries, budget, reason, willRetry, preparation, failureMessage, retentionMode, failureReason);
  }

  private async generateCompaction(preparation: ShapedPreparation, signal: AbortSignal): Promise<Awaited<ReturnType<typeof compact>>> {
    return generateCompactionImpl(this.internals, preparation, signal);
  }

/**
   * Summarize a range whose prompt does not fit the provider window, however far
   * it was reduced. Each chunk is one pi summary request — same prompt, retry
   * policy, and headers as the single-pass path — and each carries the summary of
   * the chunk before it, so the chain converges on one summary covering every
   * message the checkpoint files behind its boundary. Only the last chunk is given
   * the range's file operations, so the file list is appended to the summary
   * exactly once.
   */
  private async generateChunkedCompaction(preparation: ShapedPreparation, chunks: AgentMessage[][], signal: AbortSignal): Promise<Awaited<ReturnType<typeof compact>>> {
    return generateChunkedCompactionImpl(this.internals, preparation, chunks, signal);
  }
/**
   * Produce a checkpoint without touching the session: no persistence, no
   * `activeCompaction` mutation, no events. Keeping generation separate from
   * installation is what lets a failed build fall through to the retained-tail
   * recovery path without having already changed the session.
   */
  private async buildCheckpoint(signal: AbortSignal, retentionMode: CompactionRetentionMode): Promise<CheckpointBuild> {
    return buildCheckpointImpl(this.internals, signal, retentionMode);
  }

/**
   * Roll the context over without summarizing it, the way Codex's token-budget
   * compaction does. No model request, so nothing here can fail on the provider
   * and the ADR 0049 summary fallback has nothing to catch. The rest of the
   * lifecycle is shared with the summary family: this still produces a durable
   * checkpoint, a `compaction_end`, and everything the user sees.
   */
  private buildRolloverCheckpoint(entries: Entry[], budget: ContextBudget, preparation: ShapedPreparation): CheckpointBuild {
    return buildRolloverCheckpointImpl(this.internals, entries, budget, preparation);
  }

/**
   * Install an already-generated checkpoint on the blocking path. The budget
   * recheck inside `persistCheckpoint` runs against the current transcript, so
   * a checkpoint built earlier is still validated against what it would
   * actually produce now.
   */
  private async installCheckpoint(build: CheckpointBuildSuccess, reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    return installCheckpointImpl(this.internals, build, reason, willRetry, retentionMode);
  }

  private async performCompaction(reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    return performCompactionImpl(this.internals, reason, willRetry, retentionMode);
  }

  async compactManually(): Promise<void> {
    return compactManuallyImpl(this.internals);
  }
/**
   * Fold pi-ai hostedSearch content blocks and message citations into the
   * current assistant bubble as `UiMessage.hostedSearch`, emitting a
   * full-frame message_update when the normalized state actually changed.
   * Search state transitions are low frequency, so a full frame costs less
   * than teaching every delta path about the field.
   */
  private applyHostedSearch(message: AssistantMessage): void {
    applyHostedSearchImpl(this.internals, message);
  }

  private async handleAgentEvent(event: AgentEvent) {
    return handleAgentEventImpl(this.internals, event);
  }

  /**
   * The recovery guard stops the agent loop by terminating the tool batch, so
   * the turn would otherwise end on a failed tool card with nothing said. Give
   * it the same visible, retriable error row an empty response gets: the user
   * learns the agent stopped on purpose, and the UI keeps its continue
   * affordance (spec 18-line-anchored-edit-contract §9.3).
   */
  private reportMutationTermination(): void {
    const termination = this.pendingMutationTermination;
    if (!termination) return;
    this.pendingMutationTermination = undefined;
    const recovery = mutationTerminationAdvice(
      termination.kind,
      termination.lastErrorCode,
    );
    const message = mutationTerminationMessage(
      termination.kind,
      termination.target,
      termination.lastErrorCode,
    );
    const error = {
      code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
      message,
      retriable: true,
      details: {
        kind: termination.kind,
        ...(termination.lastErrorCode
          ? { lastErrorCode: termination.lastErrorCode }
          : {}),
        recovery,
      },
    };
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }
/** Resolve a bubble left in "streaming" when the run dies without a
   * message_end (rejected prompt), so the transcript never sticks mid-stream. */
  private finalizeCurrentAssistant(status: "error" | "aborted", error?: ReturnType<typeof classifyAgentError>) {
    return finalizeCurrentAssistantImpl(this.internals, status, error);
  }

  /** Keep a pre-flight user message in context so a reused runtime and the
   * next turn both see it, even though no provider request was made. */
  private keepPreflightUserMessage(incomingUserMessage: AgentMessage): void {
    const userMessageId = this.pendingUserMessageId || randomUUID();
    this.pendingUserMessageId = undefined;
    this.appendLiveEntry(userMessageId, incomingUserMessage);
    this.setAgentMessages(this.liveSessionContext().messages);
  }
  private failCurrentPreflight(
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  private failBeforeProviderRequest(
    incomingUserMessage: AgentMessage,
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.keepPreflightUserMessage(incomingUserMessage);
    this.failCurrentPreflight(error);
  }

  /**
   * Start execution for a host-approved plan without creating a visible user
   * turn. pi-agent-core needs a user message before `continue()`, so the
   * instruction is appended only to this runtime's in-memory context. Main
   * never receives a user event for it and therefore cannot persist or render
   * it as a transcript row.
   */
  async executeApprovedPlan(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    this.retainPendingSteering();
    if (execution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("approved plan belongs to another session"), {
        errorCode: "PLAN_EXECUTION_NOT_FOUND",
      });
    }
    if (!durableTurnId.trim()) {
      throw Object.assign(new Error("execution turn id required"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return this.trackTurnOperation(durableTurnId, async () => {
      this.activeApprovedExecution = execution;
      this.activeGoalExecution = execution.kind === "goal" ? execution : undefined;
      this.rebuildToolCatalog();
      this.setAgentTools(this.activeTools());
      try {
        return await this.executeApprovedPlanTurn(execution, durableTurnId);
      } finally {
        this.activeApprovedExecution = undefined;
        this.activeGoalExecution = undefined;
        this.rebuildToolCatalog();
        this.setAgentTools(this.activeTools());
      }
    });
  }

  private async executeApprovedPlanTurn(
    execution: PlanExecution,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    // Keep every new user turn small. A capability loaded for the preceding
    // turn can be searched again when the new task actually needs it.
    this.subagentOverrideProviders = {};
    this.resetDeferredToolsForPrompt();
    // Claims are message-scoped: a later prompt must observe edited or newly
    // created instruction files instead of reusing a previous chain.
    this.pathInstructionClaims.clear();
    this.turnId = durableTurnId;
    this.acceptingSteering = true;
    this.pendingUserMessageId = undefined;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.resetRunRecoveryState();
    this.turnEpoch += 1;
    this.abortDelegationsFromPreviousTurns();
    this.currentAssistant = undefined;
    this.requestStartedAt = Date.now();
    this.setMode("agent");
    // `setMode` is a no-op when the reused runtime is already in Agent mode;
    // refresh because the round-scoped GoalReport tool was installed above.
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
    this.autonomousExecution = true;

    const kind = execution.kind === "goal" ? "goal" : "plan";
    const instruction =
      kind === "goal"
        ? [
            "The user approved the goal contract below. Reach that goal now, autonomously.",
            `Use the host-created goal artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved goal title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved contract. Do not renegotiate it, replace it with a new contract, or ask for approval again.",
            "<approved-goal-markdown>",
            execution.plan,
            "</approved-goal-markdown>",
            "Choose your own approach with the normal Agent tools. Then verify every acceptance criterion yourself, running the checks the contract names rather than assuming they pass.",
            "Keep working while a criterion is still unmet and you have an untried approach. Stop early only if a boundary in the contract blocks you or a criterion cannot be verified; say which one and why.",
            "This is one bounded execution round. The Host enforces this Goal's saved round and time limits, and its token limit only when enabled. At the end of this round, call GoalReport exactly once with every acceptance criterion, its met/unmet status, and concrete observed evidence.",
            "Choose complete only when every criterion is met and supported by evidence; choose continue when work remains; choose blocked only when a contract boundary or external dependency prevents progress. The Host records each report and automatically starts the next round only after this turn finishes.",
          ].join("\n")
        : [
            "Execute the approved implementation plan now.",
            `Use the host-created plan artifact at the workspace-relative path: ${execution.artifact.relativePath}`,
            `Approved plan title: ${execution.title}`,
            `Approval question: ${execution.question}`,
            "Treat the following Markdown as the exact approved snapshot. Do not replace it with a new plan or ask for approval again.",
            "<approved-plan-markdown>",
            execution.plan,
            "</approved-plan-markdown>",
            "Implement the approved plan with the normal Agent tools, then report the result.",
          ].join("\n");
    const internalId = `approved-${kind}:${execution.id}`;
    const internalMessage: AgentMessage = {
      role: "user",
      content: instruction,
      timestamp: Date.now(),
    };
    this.appendLiveEntry(internalId, internalMessage);
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    this.setAgentMessages(this.liveSessionContext().messages);
    if (this.automaticCompactionNeeded()) {
      const compacted = await this.runCompaction(
        "threshold",
        false,
        "active_turn",
      );
      if (!compacted) {
        if (this.compactionAborted) {
          this.terminateParentTurn();
          this.finalizeCurrentAssistant("aborted");
          return { turnId: this.turnId };
        }
        if (this.automaticCompactionWouldExceedHardLimit()) {
          this.failCurrentPreflight({
            code: "CONTEXT_COMPACTION_FAILED",
            message:
              "Automatic context compaction failed before approved plan execution",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
    }
    if (this.automaticCompactionWouldExceedHardLimit()) {
      this.failCurrentPreflight({
        code: "CONTEXT_TOO_LARGE",
        message:
          "The approved plan still exceeds the safe model context budget after compaction",
        retriable: false,
      });
      return { turnId: this.turnId };
    }
    await this.agent.continue();
    await this.waitForIdleAndSteering();
    // Same recovery contract as a user prompt: a plan execution that overflows,
    // hits a retriable stream failure, or comes back silent must not end as a
    // run with no end events at all.
    if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
    if (this.turnHadError) {
      this.terminateParentTurn();
      return { turnId: this.turnId };
    }
    await this.resumeAfterDelegations();
    return { turnId: this.turnId };
  }

  async prompt(
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    const turnId = durableTurnId?.trim() || randomUUID();
    return this.trackTurnOperation(turnId, async () => {
      try { return await this.promptTurn(input, userMessageId, turnId); }
      finally { await this.batchPlanner.drain(); }
    });
  }

  private async promptTurn(
    input: string | RuntimePrompt,
    userMessageId: string | undefined,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    const selectedTools = this.selectedMcpTools(input);
    const modelInput = typeof input !== "string" && input.sessionMessage
      ? { ...input, text: formatSessionMessage(input.text, input.sessionMessage), sessionMessage: undefined }
      : input;
    this.retainPendingSteering();
    const nextTurnId = durableTurnId;
    this.turnId = nextTurnId;
    this.acceptingSteering = true;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.turnSubagentUsage = undefined;
    // Capabilities and path-scoped instruction claims belong to one prompt.
    this.subagentOverrideProviders = {};
    this.pathInstructionClaims.clear();
    this.pendingUserMessageId = userMessageId;
    this.resetRunRecoveryState();
    this.autonomousExecution = false;
    const recovered = recoverMalformedToolCalls(this.agent.state.messages);
    if (recovered !== this.agent.state.messages) this.setAgentMessages(recovered);
    // Main resolves this provenance from the Host ledger. Never infer it from
    // prompt text, model output, extension content, or restored history.
    const origin = typeof input === "string" ? undefined : input.sessionMessage;
    this.allowSilentCompletion = origin?.kind === "completion" &&
      origin.targetSessionId === this.sessionId &&
      Boolean(origin.messageId?.trim() && origin.replyToMessageId?.trim());
    this.turnEpoch += 1;
    this.abortDelegationsFromPreviousTurns();
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    try {
      // Publish turn ownership before the first await. Status polling and Stop
      // must include capability negotiation, not observe a falsely idle turn.
      await this.batchPlanner.negotiate(Boolean(this.remoteWorkspace));
      if (this.runCancelled || this.disposed) throw turnAbortedError("Turn aborted during Host capability negotiation");
      this.rebuildToolCatalog();
      this.resetDeferredToolsForPrompt();
      if (selectedTools.length) this.activateDeferredTools(selectedTools);
      this.setAgentTools(this.activeTools());
      const content = promptContent(modelInput);
      const incomingUserMessage: AgentMessage = {
        role: "user",
        content,
        timestamp: Date.now(),
      };
      if (this.automaticCompactionNeeded([incomingUserMessage])) {
        const compacted = await this.runCompaction("threshold", false);
        if (!compacted) {
          if (this.compactionAborted) {
            // Stop landed during the pre-flight checkpoint. Keep the user's
            // message in context and end the turn as aborted, the same way a
            // stop during the provider request ends it (the catch below).
            this.keepPreflightUserMessage(incomingUserMessage);
            throw turnAbortedError("Turn aborted while compacting context");
          }
          // A soft-trigger summary failure is recoverable while the hard
          // provider budget still has room; retain the hard guard below.
          if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
            this.failBeforeProviderRequest(incomingUserMessage, {
              code: "CONTEXT_COMPACTION_FAILED",
              message: "Automatic context compaction failed before the model request",
              retriable: false,
            });
            return { turnId: this.turnId };
          }
        } else if (this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])) {
          this.failBeforeProviderRequest(incomingUserMessage, {
            code: "CONTEXT_TOO_LARGE",
            message:
              "The pending prompt still exceeds the safe model context budget after compaction",
            retriable: false,
          });
          return { turnId: this.turnId };
        }
      }
      if (
        !this.compactionEnabled &&
        this.automaticCompactionWouldExceedHardLimit([incomingUserMessage])
      ) {
        this.failBeforeProviderRequest(incomingUserMessage, {
          code: "CONTEXT_TOO_LARGE",
          message:
            "The pending prompt exceeds the safe model context budget while automatic compaction is disabled",
          retriable: false,
        });
        return { turnId: this.turnId };
      }
      await this.extensionBeforeAgentStart(modelInput);
      if (this.runCancelled || this.disposed) {
        this.keepPreflightUserMessage(incomingUserMessage);
        throw turnAbortedError("Turn aborted during extension hooks");
      }
      if (typeof modelInput === "string") {
        await this.agent.prompt(modelInput);
      } else {
        // pi's `(text, images)` form appends every image after the text; the
        // message form keeps an inline image block where the user placed it,
        // which is the same content `promptContent` already built above.
        await this.agent.prompt(incomingUserMessage);
      }
      await this.waitForIdleAndSteering();
      void this.extensionRunner?.emit("agent_settled", { type: "agent_settled" });

      if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
      if (this.turnHadError) {
        this.terminateParentTurn();
        return { turnId: this.turnId };
      }
      await this.resumeAfterDelegations();
    } catch (err) {
      const classifiedError = classifyAgentError(err);
      const diagnosticError =
        classifiedError.code === "TURN_ABORTED"
          ? classifiedError
          : this.providerErrorWithDiagnostics(
              classifiedError,
              "request",
              this.requestStartedAt !== undefined
                ? Math.max(0, Date.now() - this.requestStartedAt)
                : undefined,
            );
      this.terminateParentTurn();
      this.finalizeCurrentAssistant(
        classifiedError.code === "TURN_ABORTED" ? "aborted" : "error",
        classifiedError.code === "TURN_ABORTED" ? undefined : diagnosticError,
      );
      if (classifiedError.code === "TURN_ABORTED") throw err;
      throw Object.assign(new Error(diagnosticError.message), diagnosticError);
    }
    return { turnId: this.turnId };
  }
  private async extensionBeforeAgentStart(input: string | RuntimePrompt): Promise<void> {
    return extensionBeforeAgentStartImpl(this.internals, input);
  }

/**
   * `before_provider_request` rides pi-ai's `onPayload`, `after_provider_response`
   * its `onResponse`, and the per-turn `before_provider_headers` result merges
   * into the request headers (spec 16 §6).
   */
  private withExtensionProviderHooks(options: SimpleStreamOptions, model: Model<any>): SimpleStreamOptions {
    return withExtensionProviderHooksImpl(this.internals, options, model);
  }

  /**
   * Same rejection the sidecar gives a second `agent.prompt` while a turn is
   * active, raised before any turn state is touched. pi's own busy check
   * would throw later, after `turnId`/`turnEpoch` had already moved on, and
   * that throw finalized the running assistant message as an error.
   */
  private assertNotRunning(): void {
    if (!this.getStatus().isRunning) return;
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }

  /** Resolve attachments against the configuration of the running turn. */
  steeringContext(expectedTurnId: string): { projectPath?: string; remoteWorkspace?: { hostKey: string; path: string }; supportsVision: boolean } {
    if (
      this.disposed || !this.acceptingSteering || this.runCancelled ||
      this.turnHadError || !this.getStatus().isRunning ||
      !expectedTurnId || expectedTurnId !== this.turnId ||
      this.planningState === "awaiting_approval"
    ) {
      throw Object.assign(new Error("The target turn is no longer accepting input"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return { projectPath: this.projectPath, ...(this.remoteWorkspace ? { remoteWorkspace: this.remoteWorkspace } : {}), supportsVision: this.model.input.includes("image") };
  }

  steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage): { accepted: boolean; turnId: string } {
    this.steeringContext(expectedTurnId);
    const queued: AgentMessage = { role: "user", content: promptContent(input), timestamp: Date.now() };
    const toolNames = this.selectedMcpTools(input);
    this.pendingSteering.set(queued, { id: message.id, toolNames });
    this.agent.steer(queued);
    this.steeringAdmission.invalidate(this.host, this.sessionId);
    this.emit({ type: "status", status: this.getStatus() });
    this.steeringWaitAbort?.abort();
    // Main persists this echo through the same outbox as assistant messages.
    this.emit({ type: "message_start", message });
    this.emit({
      type: "message_end", message,
      ...(this.currentAssistant?.status === "streaming"
        ? { precedingAssistant: { ...this.currentAssistant } } : {}),
    });
    return { accepted: true, turnId: this.turnId! };
  }

  private retainPendingSteering(): void {
    this.agent.clearSteeringQueue();
    for (const [message, pending] of this.pendingSteering) {
      if (!this.agent.state.messages.includes(message)) this.setAgentMessages([...this.agent.state.messages, message]);
      this.appendLiveEntry(pending.id, message);
    }
    this.pendingSteering.clear();

  }
  private async waitForIdleAndSteering(): Promise<void> {
    await this.agent.waitForIdle();
    if (!this.acceptingSteering || this.runCancelled || this.turnHadError) {
      this.retainPendingSteering();
      return;
    }
    // Recovery owns the next request when the previous response failed. Its
    // continuation will consume steering after repairing the context/backoff.
    if (this.suppressOverflowRunEnd || this.suppressProviderRetryRunEnd ||
        this.suppressSilentTurnRunEnd || this.suppressProgressTurnRunEnd) return;
    while (this.pendingSteering.size && this.acceptingSteering && !this.runCancelled && !this.turnHadError) {
      this.steeringContinuation = true;
      try {
        await this.agent.continue();
        await this.agent.waitForIdle();
        // The steering continuation may itself finish with a recoverable
        // provider/silent/overflow/progress failure. Let runPendingRecoveries
        // repair that assistant tail before another steering continuation.
        if (
          this.suppressOverflowRunEnd ||
          this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd
        ) return;
      } finally {
        this.steeringContinuation = false;
      }
    }
  }

  abort(): Promise<void> {
    return this.aborting ??= this.abortTurn().finally(() => { this.aborting = undefined; });
  }

  private async abortTurn(): Promise<void> {
    const turnId = this.turnId;
    const settlement = turnId
      ? this.activeTurnSettlements.get(turnId)
      : undefined;
    const delegates = this.runningDelegations().map((record) => record.completion);
    this.acceptingSteering = false;
    this.gracefulStopRequested = false;
    this.runCancelled = true;
    this.steeringWaitAbort?.abort();
    this.extensionRunner?.cancelPending();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.turnSubagentUsage = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    // `agent.abort()` normally fires the signal each in-flight tool was handed,
    // and the tool executor reacts to that. When the signal does not reach a
    // tool, the executor keeps awaiting `tools.execute`, the turn never
    // settles, and this method never returns. The renderer awaits this RPC
    // before it clears the "processing" state, so one unyielding tool pinned
    // the whole session until it finished on its own (#1767). Drive the tools
    // from here as well, so a stop always releases them.
    for (const abortTool of [...this.activeToolAborts]) abortTool();
    await Promise.allSettled([...(settlement ? [settlement] : []), ...delegates]);
  }

  private trackTurnOperation<T>(
    turnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let settle!: () => void;
    const settlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.activeTurnSettlements.set(turnId, settlement);
    let result: Promise<T>;
    try {
      result = operation();
    } catch (error) {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
      throw error;
    }
    return result.finally(() => {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
    });
  }

  /** Ask pi-agent-core to stop after the current assistant/tool turn. */
  requestGracefulStop(): { requested: boolean } {
    if (this.disposed || !this.agent.state.isStreaming) {
      return { requested: false };
    }
    this.acceptingSteering = false;
    this.gracefulStopRequested = true;
    return { requested: true };
  }

  getStatus(): AgentStatus {
    const pendingInput = this.pendingSteering.keys().next().value;
    const activeToolName = this.activeToolCalls.values().next().value?.toolName;
    const activity: AgentActivity | undefined =
      pendingInput?.role === "user" &&
      !this.runCancelled &&
      this.agentActivity?.phase !== "compacting"
        ? {
            phase: "steering-pending",
            since: pendingInput.timestamp,
            ...(activeToolName ? { toolName: activeToolName } : {}),
          }
        : this.agentActivity;
    return {
      sessionId: this.sessionId,
      isRunning:
        this.aborting !== undefined ||
        this.agent.state.isStreaming ||
        this.compactionInProgress ||
        this.agentActivity !== undefined ||
        (!this.turnHadError && !this.runCancelled && this.runningDelegations().length > 0),
      currentTurnId: this.turnId,
      modelId: this.provider.modelId,
      pendingToolConfirmations: 0,
      planningState: this.planningState,
      ...(this.pendingPlanId ? { pendingPlanId: this.pendingPlanId } : {}),
      ...(activity ? { activity } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    const runner = this.extensionRunner;
    this.extensionRunner = undefined;
    const closingExtensions = runner?.dispose();
    this.streamSink.dispose();
    this.disposed = true;
    this.acceptingSteering = false;
    this.runCancelled = true;
    this.steeringWaitAbort?.abort();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.delegationWaitTargets = undefined;
    this.pathInstructionClaims.clear();
    this.failedHostToolCalls.clear();
    this.mutationFailureCounts.clear();
    this.mutationRecoveryGraces.clear();
    this.mutationOwners.clear();
    this.delegateMutationTerminations.clear();
    this.pendingMutationTermination = undefined;
    this.terminatingToolCalls.clear();
    this.delegateToolCalls.clear();
    this.appendedDelegationRowIds.clear();
    this.gracefulStopRequested = false;
    this.hostCloseUnsubscribe?.();
    this.hostCloseUnsubscribe = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    this.cleanupActiveToolProgress();
    if (this.compactionInProgress) this.compactionAborted = true;
    this.compactionAbort?.abort();
    await closingExtensions;
  }
}
