// Shared top-level helpers, constants and types used by DesktopAgentRuntime.
// Extracted from runtime.ts so the runtime class file stays focused on
// orchestration; the declarations are unchanged and keep their original order.
import { MAX_MUTATION_RECOVERY_FAILURES, BASH_PATCH_FAILURE_KEY,
  RECOVERABLE_MUTATION_ERROR_CODES, mutationFailureKey, isPatchCommand,
  mutationTerminationAdvice, mutationTerminationMessage,
} from "./mutation-recovery.js";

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

import { isValidToolCall, recoverMalformedToolCalls } from "./tool-call-recovery.js";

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

import {
  settledDelegationMessage,
  taskMessageSnapshot,
} from "./delegation-message.js";

import {
  Agent,
  type AgentContext,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type PrepareNextTurnContext,
} from "@earendil-works/pi-agent-core";

import {
  isContextOverflow,
  getCurrentTools,
  getToolStateChanges,
  toToolDeclaration,
  type Api,
  type AssistantMessage,
  type ImageContent,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type Usage,
  type UserMessage } from "@earendil-works/pi-ai";

import { Type } from "typebox";

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  OAUTH_AUTH_KIND,
  type TrustedExtensionCommand,
  type TrustedExtensionDiagnostic,
  type TrustedExtensionSpec,
  type TrustedExtensionUiResponse,
} from "@pi-desktop/shared";

import type {
  TrustedExtensionRunner,
  RegisteredTrustedExtensionAgent,
  TrustedExtensionBridge,
} from "./extensions/runner.js";

import type {
  AgentActivity,
  AgentActivityAgent,
  AgentActivityAgentPhase,
  AgentActivityError,
  AgentEventEnvelope,
  AgentStatus,
  AgentPromptAttachment,
  AskToolQuestion,
  AskToolRequest,
  AskToolResolution,
  ContextCompactionFallback,
  CommandShellOption,
  ContextCompactionReason,
  ContextCompactionRecord,
  ContextCompactionSettings,
  MessageUsage,
  Mode,
  MessageAttachment,
  SessionMessageOrigin,
  PlanExecution,
  GoalProgressReport,
  PlanProposal,
  PlanningState,
  Risk,
  SubagentDefinition,
  SubagentRunStatus,
  SessionThinkingLevel,
  SubagentThinkingLevel,
  ThinkingLevel,
  ToolTokenUsage,
  UiMessage,
} from "@pi-desktop/shared";

import {
  addUsage,
  checkpointGeneration,
  contextCompactionMark,
  cumulativeDelta,
  DEFAULT_SUBAGENT_PERMISSION,
  askToolOptionLabel,
  formatAskToolOutput,
  formatSessionMessage,
  hostedSearchFromMessage,
  isCommandShellOption,
  isAskToolQuestionWithinLimit,
  isToolsOutputParams,
  MAX_ASK_TOOL_QUESTION_CHARS,
  MAX_SUBAGENT_CONCURRENCY,
  normalizeAskToolOption,
  normalizeSubagentName,
  proposalKindForMode,
  resolveSubagentToolNames,
  splitInlineContent,
  subagentModelKey,
  subagentToolsLabel,
  type ProposalKind,
  type SubagentPermission,
  GEN_UI_SKILL_ID,
  withoutReasoningReplayPlaceholder,
} from "@pi-desktop/shared";

import { createStreamCoalescer, type StreamCoalescer } from "./stream-coalescer.js";

import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";

import type { RuntimeHost } from "./host-client.js";

import { classifyAgentError } from "./agent-errors.js";

import {
  captureAssistantProviderReplay,
  restoreAssistantProviderReplay,
  providerReplayForBubble,
  providerReplayToolCallSignatures,
} from "./assistant-provider-replay.js";

import {
  assistantContent,
  sameCommentaryBoundaries,
  type CommentaryTranscript,
  isRecord,
  nowIso,
  timestampMs,
  toJsonObject,
  toJsonValue,
  truncateTextWithMarker,
  usageFromPi,
  usageToPi,
} from "./agent-messages.js";

import {
  hostContentBlockText,
  restoredToolResultContent,
} from "./tool-result-content.js";

import { withExplicitRequired } from "./tool-schema.js";

import { buildSessionContext } from "./session-context.js";

import {
  collectMessageFileOperations,
  prepareCompaction,
} from "./pi-runtime-compaction-plan.js";

import { compact, previousSummaryBody } from "./pi-runtime-compaction-summary.js";

import { admitCheckpoint } from "./compaction-admission.js";

import {
  ESTIMATED_TEXT_CHARS_PER_TOKEN,
  estimateContextTokens,
  estimateTokens,
} from "./pi-runtime-estimates.js";

import { convertToLlmForProvider } from "./pi-runtime-messages.js";

import { withPluginModelContext } from "./plugin-model-context.js";

import type {
  CompactionEntry,
  CompactionPreparation,
  CompactionSettings,
  Entry,
  MessageEntry,
} from "./pi-runtime-types.js";

import {
  initialSystemTranscript,
  CONTEXT_BUDGET_SECTION,
  syncSystemSections,
  systemTranscriptCheckpoint,
  removeTrailingAssistantMessages,
  rebuildSystemTranscript,
  replaceSystemPrompt,
  systemPromptContent,
} from "./system-transcript.js";

import {
  dedupeToolCallMessages,
  createToolCallIdentity,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";

import {
  apiBindingForProviderModel,
  buildProviderModel,
  copilotRequestHeaders,
  createExtensionAgentModels,
  createProviderModels,
  DEFAULT_CONTEXT_WINDOW,
  providerRequestFetch,
  providerRequestKey,
  type RuntimeProviderConfig,
} from "./provider-binding.js";

import {
  contextBudgetFor,
  automaticCompactionThresholdFor,
  contextBudgetLimitsFor,
  retainedUserMessageBudget,
  type ContextBudget,
} from "./context-budget.js";

import { PathMutex } from "./path-lock.js";

import { DelegationChainRegistry } from "./delegation-chain.js";

import {
  extractReadFiles,
  isReadOnlyToolName,
  listedReadFiles,
  originalTaskFromTranscript,
  rebuildChainsFromTranscript,
  selectChainRows,
  seedDelegateMessages,
  type DelegationChain,
} from "./delegation-history.js";

import {
  clampOutputToContext,
  effectiveModelContextWindow,
  estimateOutputCapInputTokens,
  requestTranscript,
  supportsMidConversationSystemMessages,
} from "./output-cap.js";

import {
  composeSubagentSystemPrompt,
  MAX_SUBAGENT_REPORT_CHARS,
  SubagentRun,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  type SubagentRunResult,
  type SubagentToolOutcome,
} from "./subagent.js";

import {
  composeModeSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";

import { agentThinkingLevel, clampThinkingLevel, omitThinkingModel } from "./thinking-level.js";

import {
  alignRetainedReasoningIdentity,
  harvestRetainedReasoning,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";

import { genericModelConfig, visionFromModelConfig } from "./model-capabilities.js";

import type { ProjectInstructions } from "./project-instructions.js";

import { projectInstructionsPrompt } from "./project-instructions-prompt.js";

import type { CustomSystemPrompt } from "./custom-system-prompt.js";

import { projectMemoryPrompt } from "./project-memory-prompt.js";

import {
  pluginSkillsPrompt,
  pluginSkillsPromptSections,
  SKILL_TOOL_NAME,
  type PluginSkillDef,
} from "./plugin-skills-prompt.js";

import { pluginSkillsDigest } from "./plugin-skills.js";

import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";

import { withFastModeOptions } from "./fast-mode.js";

import { withSessionAffinityOptions } from "./session-affinity.js";

import { withCompactionRequestHeaders } from "./compaction-request.js";

import type { CompactionRequestShape } from "./compaction-diagnostics.js";

import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryOutputBudget,
  compactionSummaryReserveTokens,
  COMPACTION_SUMMARY_RETRY_POLICY,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
} from "./compaction-summary-input.js";

import {
  CHECKPOINT_TRUNCATION_MARKER,
  COMPACTION_RETAINED_TAIL_SHAPE,
  replayRetainedTail,
  selectRecentTail,
} from "./compaction-tail.js";

import {
  mergeProviderHeaders,
  providerHeadersEqual,
  withProviderHeaders,
} from "./provider-headers.js";

import {
  captureProviderResponse,
  classifyProviderError,
  createProviderRetryStream,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  carriesRetryDelayHeaders,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
  streamIdleTimeoutMs,
  withStreamIdleTimeout,
} from "./provider-retry.js";

import {
  ContextEstimateCalibration,
  type ContextCalibration,
} from "./context-calibration.js";

import { rebuildNodeNetworkTransport } from "./node-proxy.js";

import {
  createProviderTransportHealth,
  explainsProviderFetchFailure,
  withProviderFetchFailure,
  type ProviderFetchFailure,
  type ProviderTransportHealth,
} from "./provider-transport-recovery.js";

export type { RuntimeProviderConfig } from "./provider-binding.js";

export type RuntimePromptAttachment = Omit<AgentPromptAttachment, "kind"> & {
  /**
   * `session` is written by Electron main for a resolved
   * `pi-desktop://session/<id>` reference; the renderer never sends it.
   */
  kind: AgentPromptAttachment["kind"] | "session";
  /** Base64 payload is transient and only crosses the sidecar for this turn. */
  data?: string;
  /** Bounded excerpt of a referenced conversation (`kind: "session"`). */
  text?: string;
};

export type RuntimePrompt = {
  text: string;
  /** Explicit user selection, resolved against the host-provided tool catalog. */
  mcpServerIds?: string[];
  mcpToolNames?: string[];
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

/**
 * The user's own words plus one quoted block per referenced conversation. The
 * visible prompt is never rewritten: references are additive, and the model
 * must receive this text — a reference accounted for by compaction but absent
 * from the provider request would be context the user never got.
 */
export function promptText(input: RuntimePrompt): string {
  const references = (input.attachments ?? [])
    .map((attachment) => sessionReferenceBlock(attachment))
    .filter((block): block is string => block !== null);
  return references.length
    ? `${input.text}\n\n${references.join("\n\n")}`.trim()
    : input.text;
}

/** One provider image block for an attachment whose bytes crossed this turn. */
export function promptImageBlock(attachment: RuntimePromptAttachment): ImageContent {
  return {
    type: "image" as const,
    data: attachment.data!,
    mimeType: attachment.mimeType || "image/png",
  };
}

/** Attachments carrying image bytes this call may inline for the model. */
export function promptImages(input: RuntimePrompt): RuntimePromptAttachment[] {
  return (input.attachments ?? []).filter(
    (attachment) =>
      attachment.kind === "image" &&
      typeof attachment.data === "string" &&
      attachment.data.length > 0,
  );
}

/**
 * The prompt the model receives. An image the user placed between words carries
 * the `@path` the Composer serialized, so it becomes a block at that position
 * instead of following every text block (the pre-placement behavior, which is
 * still what an image without an `inlinePath` gets).
 */
export function promptContent(input: string | RuntimePrompt): UserMessage["content"] {
  if (typeof input === "string") return input;
  const text = promptText(input);
  const images = promptImages(input);
  if (!images.length) return text;
  const { parts, trailing } = splitInlineContent(text, images);
  const blocks: Array<{ type: "text"; text: string } | ImageContent> = parts.flatMap(
    (part): Array<{ type: "text"; text: string } | ImageContent> =>
      part.kind === "text"
        ? part.text
          ? [{ type: "text" as const, text: part.text }]
          : []
        : [promptImageBlock(part.attachment)],
  );
  blocks.push(...trailing.map(promptImageBlock));
  return blocks;
}

export function runtimeAttachmentFromMessage(
  attachment: MessageAttachment,
  data?: string,
): RuntimePromptAttachment {
  return {
    path: attachment.ref,
    name: attachment.name,
    kind: attachment.kind,
    ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    ...(attachment.size !== undefined ? { size: attachment.size } : {}),
    ...(attachment.text ? { text: attachment.text } : {}),
    // Recorded placement: the message content names this image at that spot, so
    // the restored prompt keeps the block there too.
    ...(attachment.inlinePath ? { inlinePath: attachment.inlinePath } : {}),
    ...(data ? { data } : {}),
  };
}

/** Attribute-safe text: a session title may contain quotes or angle brackets. */
export function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * A referenced conversation travels with the user's message as one delimited
 * block: it is quoted context, not the user's own words (a session link in the
 * draft produced it), so the model reads it as reference material.
 */
export function sessionReferenceBlock(attachment: RuntimePromptAttachment): string | null {
  const text = attachment.text?.trim();
  if (!text) return null;
  const title = escapeAttribute(attachment.name || attachment.path);
  return `<session_reference name="${title}" session="${escapeAttribute(attachment.path)}">\n${text}\n</session_reference>`;
}

// pi-ai's adapter retry is disabled here so setup and mid-stream 429s share
// one runtime-owned budget instead of multiplying nested retry loops.
export const PROVIDER_REQUEST_MAX_RETRIES = 0;

export const TOOL_SEARCH_NAME = "ToolSearch";

/** Stands in for a persisted tool row that never recorded a result. */
export const MISSING_TOOL_RESULT_PLACEHOLDER = "[no tool result recorded]";

export function toolNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (name: unknown): name is string =>
          typeof name === "string" && name.length > 0,
      ),
    ),
  ];
}

/** Read canonical and historical activation markers from a ToolSearch row. */
export function toolSearchActivatedNames(
  details: unknown,
  legacyAddedToolNames?: unknown,
): string[] {
  const record = isRecord(details) ? details : undefined;
  const candidates = [
    record?.addedToolNames,
    record?.activated,
    legacyAddedToolNames,
  ];
  for (const candidate of candidates) {
    const names = toolNameList(candidate);
    if (names.length > 0) return names;
  }
  return [];
}

export function isMissingToolResultPlaceholder(
  content: ToolResultMessage["content"],
): boolean {
  return (
    content.length === 1 &&
    content[0].type === "text" &&
    content[0].text === MISSING_TOOL_RESULT_PLACEHOLDER
  );
}

/** Narrow view of the `tool_end` agent event; the envelope carries the rest. */
export type ToolEndEvent = {
  type: "tool_end";
  toolCallId: string;
  result: unknown;
  isError?: boolean;
};

/** Narrow view of the `tool_start` agent event; the envelope carries the rest. */
export type ToolStartEvent = {
  type: "tool_start";
  toolCallId: string;
  toolName: string;
  args?: unknown;
};

export const ASK_TOOL_NAME = "asktool";

/**
 * Delegation lifecycle (ADR 0089): `Task` starts a subagent in the background
 * and returns immediately; `TaskWait` converges on running delegations;
 * `TaskList` reports on them; `TaskStop` stops them. Records are kept for the
 * session's lifetime (bounded by pruning below), so a settled delegation can
 * be re-read by id without re-running it.
 */
export const MAX_RETAINED_DELEGATIONS = 100;

export const DELEGATION_MODEL_OPT_IN_GUIDANCE =
  'To authorize a model override, open Settings → Models, edit the service or account, expand its model Advanced settings, enable "Available for AI delegation", and save. Use an exact key from the delegation catalog; never guess a provider/model key.';

export const DELEGATION_DEFAULT_MODEL_GUIDANCE =
  "Omit the `model` parameter on Task to use the definition's default model, or inherit the parent conversation's selected model when no default is pinned. Repeating the definition's own Default model key is the same as omitting `model`.";

/**
 * `TaskWait` blocks the turn, and the model picks the timeout, so the ceiling
 * is what bounds how long a session can look hung with no way to intervene.
 * Expiry is not a failure and does not stop the delegates (D328) — the wait
 * returns a heartbeat plus any finished reports, and the runtime delivers the
 * rest when they finish even if the parent already stopped calling tools.
 */
export const TASKWAIT_DEFAULT_TIMEOUT_SECONDS = 600;

export const TASKWAIT_MAX_TIMEOUT_SECONDS = 900;

/**
 * A `TaskWait` result is the parent's context; like a delegate's report, it
 * must not become the context problem delegation exists to avoid.
 */
export const MAX_TASKWAIT_RESULT_CHARS = 50_000;

export type DelegationStatus =
  | "running"
  | SubagentRunStatus
  | "stopped";

/**
 * One background delegation owned by the session runtime. `completion`
 * resolves when the delegate settles; `abort` stops the delegate's agent.
 */
export type DelegationRecord = {
  delegationId: string;
  /** Parent `Task` toolCallId that started this delegation. */
  parentToolCallId?: string;
  /** True when the delegate declares file-mutating tools (`Write` / `Edit`). */
  writable?: boolean;
  /**
   * Chain id under which host-core keeps this Write/Edit subagent's own git
   * worktree in an isolated session (ADR 0329); absent otherwise.
   */
  worktreeKey?: string;
  /** Original Task transcript snapshot, available after its immediate result. */
  taskMessage?: UiMessage;
  taskTurnId?: string;
  agentName: string;
  modelId: string;
  thinkingLevel: SubagentThinkingLevel;
  status: DelegationStatus;
  startedAt: number;
  completedAt?: number;
  result?: SubagentRunResult;
  completion: Promise<void>;
  resolveCompletion: () => void;
  abort: () => void;
  /** True when `TaskStop` asked for this stop, so an aborted run reads as
   * `stopped` rather than `aborted`. */
  stopRequested: boolean;
  /** System interruption preserves resume eligibility; explicit Stop wins. */
  parentErrorInterrupted?: boolean;
  turns: number;
  toolCalls: number;
  lastToolName?: string;
  lastPhase?: AgentActivityAgentPhase;
  lastActivityAt: number;
  /** `prompt()` / `executeApprovedPlan()` generation that started this run.
   * Resume-after-idle only waits for the current turn's delegates (D352). */
  startedEpoch: number;
  /** The settled report reached the parent's context once: through a
   * `TaskWait` result or the resume-after-idle prompt. Auto-delivery is a
   * single shot per record. */
  reportDelivered: boolean;
  /** Stable chain identity; never appears in a tool parameter (ADR 0279). */
  delegateSessionId: string;
  /** Prior `delegationId` this run continues, when `Task.resume` was set. */
  resumedFrom?: string;
  /** Model the run kept before the resume could not re-resolve it (ADR 0279
   * §4): recorded so the parent can see that the delegate's binding moved. */
  modelChangedFrom?: string;
  /** `toolCallId`s of this run's calls that have not ended yet: dropped when the
   * run settles, so an aborted call cannot pin its captured arguments. */
  pendingToolCallIds?: Set<string>;
};

export function delegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    agent: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    turns: record.result?.turns ?? record.turns,
    toolCalls: record.result?.toolCalls ?? record.toolCalls,
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(record.result?.modelFailures ? { modelFailures: record.result.modelFailures } : {}),
    ...(record.result?.error ? { error: record.result.error } : {}),
    // A delegate that compacted or lost history says so in its lifecycle
    // details, not only in the report text (ADR 0299, decision 4).
    ...(record.result?.contextCompactions
      ? { contextCompactions: record.result.contextCompactions }
      : {}),
    ...(record.result?.contextDegraded
      ? { contextDegraded: record.result.contextDegraded }
      : {}),
    ...(record.result?.scratchReportPath
      ? { scratchReportPath: record.result.scratchReportPath }
      : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.modelChangedFrom
      ? { modelChangedFrom: record.modelChangedFrom }
      : {}),
  };
}

export function elapsedSeconds(record: DelegationRecord, now = Date.now()): number {
  const end = record.completedAt ?? now;
  return Math.max(1, Math.round((end - record.startedAt) / 1000));
}

export function agentActivityEqual(
  left?: AgentActivity,
  right?: AgentActivity,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function waitingSubagentSnapshot(
  record: DelegationRecord,
): AgentActivityAgent {
  return {
    name: record.agentName,
    ...(record.lastPhase ? { lastPhase: record.lastPhase } : {}),
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
  };
}

export function waitingSubagentsActivity(
  targets: DelegationRecord[],
  since: number,
): Extract<AgentActivity, { phase: "waiting-subagents" }> {
  const running = targets.filter((record) => record.status === "running");
  return {
    phase: "waiting-subagents",
    since,
    subagentCount: running.length,
    ...(running.length > 0
      ? { agents: running.map(waitingSubagentSnapshot) }
      : {}),
  };
}

export function formatDelegationHeartbeat(record: DelegationRecord): string {
  const parts = [
    `${record.agentName} (${record.delegationId})`,
    record.status,
    `${elapsedSeconds(record)}s`,
  ];
  const turns = record.result?.turns ?? record.turns;
  const toolCalls = record.result?.toolCalls ?? record.toolCalls;
  if (turns > 0) parts.push(`${turns} turns`);
  if (toolCalls > 0) parts.push(`${toolCalls} tool calls`);
  if (record.lastToolName) parts.push(`last tool ${record.lastToolName}`);
  return parts.join(", ");
}

export const DELEGATION_RESUME_PROMPT =
  "The following subagents have finished. Integrate their reports and continue the user's original task. Call TaskStop only if you have decided a still-running delegate should not continue.";

/** Join delegation results into one bounded text block for the model. */
export function formatDelegationResults(
  results: Array<{ delegationId: string; agent: string; status: string; report: string }>,
  note?: string,
): { text: string; includedDelegationIds: Set<string> } {
  const parts: string[] = [];
  const includedDelegationIds = new Set<string>();
  let total = 0;
  let omitted = 0;
  for (const result of results) {
    const block = `## ${result.agent} (${result.delegationId}) — ${result.status}\n${result.report}`;
    if (total + block.length > MAX_TASKWAIT_RESULT_CHARS) {
      omitted += 1;
      continue;
    }
    parts.push(block);
    includedDelegationIds.add(result.delegationId);
    total += block.length + 2;
  }
  if (omitted > 0) {
    parts.push(
      `[${omitted} more result${omitted === 1 ? "" : "s"} omitted to protect this context; call TaskWait with their delegationIds to re-read one.]`,
    );
  }
  return {
    text: [note, ...parts].filter((part) => part?.trim()).join("\n\n"),
    includedDelegationIds,
  };
}

export const COMPACTION_FALLBACK_MAX_SUMMARY_CHARS = 12_000;

/**
 * Room held back from a fallback's tail for the recovery notice the checkpoint
 * appends after the carried-forward summary.
 */
export const COMPACTION_FALLBACK_NOTICE_TOKENS = 512;

/**
 * Share of the safe budget a failure's retained window may occupy. The window
 * is bounded by the keep-recent target as well, so it never carries more
 * history than a successful checkpoint would (`fallbackRetainedTail`).
 */
export const COMPACTION_FALLBACK_KEEP_RECENT_RATIO = 0.25;

/** Smallest retained-tail scale attempted before an automatic recovery fails. */
export const COMPACTION_FALLBACK_MIN_TAIL_SCALE = 1 / 128;

export const COMPACTION_FALLBACK_MARKER =
  "[automatic context recovery: older context was omitted after summary generation failed]";

/** Stored in place of a carried-forward summary when a fallback had none. */
export const COMPACTION_FALLBACK_NO_SUMMARY =
  "No previous context checkpoint is available.";

/**
 * A retained-tail fallback stores any carried-forward summary ahead of the
 * recovery notice, separated by `COMPACTION_FALLBACK_MARKER` (see
 * `createFallbackCheckpoint`). Only the notice is synthetic: the text before
 * the marker is the real summary the failed compaction was carrying forward.
 * Strip the notice — and the "no previous summary" placeholder — so the next
 * summarization rebuilds from that real summary instead of updating a notice
 * that never was a summary (#224), without discarding the history it carried.
 */
export function stripCompactionFallbackNotice(
  summary: string | undefined,
): string | undefined {
  if (!summary) return undefined;
  const markerIndex = summary.indexOf(COMPACTION_FALLBACK_MARKER);
  if (markerIndex === -1) return summary;
  const carried = summary.slice(0, markerIndex).trim();
  if (carried.length === 0 || carried === COMPACTION_FALLBACK_NO_SUMMARY) {
    return undefined;
  }
  return carried;
}

/**
 * File operations for a summary chunk that must not re-append the checkpoint's
 * file lists: the last chunk carries the real ones, so a chained summary names
 * each file once.
 */
export function emptyFileOps(): CompactionPreparation["fileOps"] {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

/** Path-scoped rules are best-effort and must not stall a file tool turn. */
export const PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS = 2_000;

export const PATH_SCOPED_INSTRUCTION_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "BrowserPreview",
]);

/** Tools whose `path` argument is rewritten, and which therefore must not run
 * concurrently against the same file (see `PathMutex`). */
export const PATH_MUTATING_TOOLS = new Set(["Write", "Edit"]);

export const CHAT_CORE_TOOL_NAMES = new Set(["Read", "Glob", "Grep", ASK_TOOL_NAME]);

export const AGENT_CORE_TOOL_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "Bash",
  ASK_TOOL_NAME,
  // The slash menu answers a user-invoked `/skill:<skill-id>` with an instruction to
  // call `Skill { id }` on the first turn (ADR 0219), and a capability the
  // model has to go looking for is one it will not use. Registration keeps its
  // own gate: the tool only exists when the catalog is non-empty.
  SKILL_TOOL_NAME,
]);

export const MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES = 64;

export const MAX_TOOL_SEARCH_RESULT_NAMES = 24;

/** Tools that ask the host to switch this session into a contract mode (D198). */
export const ENTER_TOOL_NAMES: Record<ProposalKind, string> = {
  plan: "EnterPlanMode",
  goal: "EnterGoalMode",
};

/** Tools that submit a contract of one kind for approval (D198). */
export const SUBMIT_TOOL_NAMES: Record<ProposalKind, string> = {
  plan: "SubmitPlan",
  goal: "SubmitGoal",
};

export const GOAL_REPORT_TOOL_NAME = "GoalReport";

/**
 * Every mode transition must be the only call in its assistant message, so the
 * host commits one durable mode change per tool-call batch.
 */
export const MODE_TRANSITION_TOOL_NAMES = new Set([
  ...Object.values(ENTER_TOOL_NAMES),
  ...Object.values(SUBMIT_TOOL_NAMES),
  GOAL_REPORT_TOOL_NAME,
]);

export function enterToolKind(name: string): ProposalKind | undefined {
  return name === ENTER_TOOL_NAMES.plan
    ? "plan"
    : name === ENTER_TOOL_NAMES.goal
      ? "goal"
      : undefined;
}

export function submitToolKind(name: string): ProposalKind | undefined {
  return name === SUBMIT_TOOL_NAMES.plan
    ? "plan"
    : name === SUBMIT_TOOL_NAMES.goal
      ? "goal"
      : undefined;
}

export function modeLabel(mode: Mode): string {
  return mode === "plan" ? "Plan" : mode === "goal" ? "Goal" : "Agent";
}

export type ToolCatalogEntry = {
  name: string;
  description: string;
};

export type PathInstructionResolution = {
  instructions?: ProjectInstructions;
  fallback: boolean;
};

export function pathInstructionScope(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) || "/" : ".";
}

/**
 * Appended for one automatic re-run after a turn that produced nothing the
 * user can see. Two shapes were observed: a wholly empty response, and a
 * finished conclusion written into reasoning while the visible text stayed
 * empty. The same nudge covers both, because both need the same next move.
 */
export const SILENT_TURN_NUDGE = [
  "<no_output_recovery>",
  "Your previous turn ended with no visible text and no tool call, so the user saw nothing happen.",
  "Your reasoning is never shown to the user. If you already reached the answer, state it now in plain text.",
  "Otherwise continue the unfinished work, starting with one sentence about what you are doing.",
  "</no_output_recovery>",
].join("\n");

/**
 * Autonomous plan/goal execution: collaboration prompts ask the model to
 * narrate progress ("Writing it now.") then call a tool. Models often emit
 * that narration as a finished assistant message with `finish_reason: stop`
 * and no toolCall, so the runtime treats it as the final answer and ends the
 * run mid-task (#43). One automatic continue with this nudge, then stop.
 */
export const PROGRESS_TURN_NUDGE = [
  "<progress_only_recovery>",
  "Your last message announced next steps but contained no tool call, so the autonomous run would have stopped mid-task.",
  "Continue the approved plan now: either call the tools for the work you just described, or write the final self-contained completion report.",
  "Do not announce intent without a tool call in the same message.",
  "</progress_only_recovery>",
].join("\n");

/**
 * Some OpenAI-style models emit their internal parallel-call wrapper as
 * assistant text (`to=multi_tool_use.parallel code:{"tool_uses":[…]}`) instead
 * of real tool calls. PI-Desktop has no such tool, so the whole batch lands as
 * prose and silently does nothing — the turn looks finished while no work ran.
 * Rare (2 occurrences across 255 recorded sessions) but indistinguishable from
 * a stuck agent when it happens.
 */
export function looksLikePseudoToolCall(text: string): boolean {
  return (
    text.includes("multi_tool_use.parallel") || text.includes('{"tool_uses":')
  );
}

/**
 * Automatic protection is on unless a caller explicitly disables it. The token
 * thresholds carried by the legacy settings shape are ignored: they are derived
 * from the active model's context window in `contextBudget`, because no single
 * configured number fits both a 32K and a 1M window.
 */
export function compactionEnabled(value?: Partial<ContextCompactionSettings>): boolean {
  return value?.enabled !== false;
}

/**
 * The two compaction families Codex has. `summary` spends a model request on a
 * structured summary of the boundary range; `fresh_window` rolls the context
 * over without summarizing it, the way Codex's token-budget compaction calls
 * `start_new_context_window()`.
 *
 * This is not a user-facing setting — Codex does not expose it either, and a
 * user cannot judge the trade-off from the UI. It exists so the no-summary
 * family is implemented and reachable, not configurable.
 */
export type CompactionStrategy = "summary" | "fresh_window";

export function resolveCompactionStrategy(
  option?: CompactionStrategy,
): CompactionStrategy {
  if (option) return option;
  return process.env.PI_DESKTOP_COMPACTION_STRATEGY === "fresh_window"
    ? "fresh_window"
    : "summary";
}

/**
 * Stands in for the summary a rollover deliberately does not generate. The
 * host rejects an empty checkpoint summary, and a silent placeholder would
 * leave the model guessing why its context changed, so the rollover says so.
 */
export const CONTEXT_ROLLOVER_SUMMARY = [
  "[context rollover: a new context window was started without summarizing conversation history]",
  "Earlier messages in this session are not part of this request. The complete transcript is still available to the user, and the environment is unchanged.",
  "Ask before assuming anything about work that is not visible here.",
].join("\n\n");

/**
 * Codex's model-facing compaction tool: no parameters, and the description is
 * its wording verbatim. The model cannot know how much room is left, so the
 * tool is only useful together with the budget reminders below.
 */
/** An abort the error classifier recognizes structurally, not by message. */
export function turnAbortedError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export const CONTEXT_COMPACTION_TOOL_NAME = "new_context";

export const CONTEXT_COMPACTION_TOOL_DESCRIPTION =
  "Start a new context window. Does not clear, reset, or otherwise affect environment state.";

/** Codex's `NEW_CONTEXT_WINDOW_MESSAGE`, one per family. */
export const CONTEXT_COMPACTION_TOOL_REPLY: Record<CompactionStrategy, string> = {
  fresh_window:
    "A new context window will start without summarizing conversation history.",
  summary:
    "A new context window will start with a summary of the conversation history.",
};

/**
 * Two-tier budget reminder, matching Codex's `TokenBudgetReminder` and
 * `AutoCompactFallbackPrompt`. Codex reads both thresholds and both texts from
 * per-model metadata; we have no such feed, so the thresholds are derived from
 * the same hard limit the compaction guard uses and the texts are ours.
 */
export const CONTEXT_REMINDER_MIN_TOKENS = 8_000;

export const CONTEXT_REMINDER_MAX_TOKENS = 32_000;

export const CONTEXT_REMINDER_RATIO = 0.15;

/** Close enough to the boundary that the next turn is likely to cross it. */
export const CONTEXT_FALLBACK_REMINDER_TOKENS = 2_000;

export function contextBudgetReminder(remaining: number): string {
  return [
    "<context_budget>",
    `About ${remaining.toLocaleString("en-US")} tokens of working context remain before this conversation is compacted.`,
    "Start closing out: write anything durable to files, and prefer targeted reads over broad exploration.",
    `You may call ${CONTEXT_COMPACTION_TOOL_NAME} to start the new window yourself once the current step is at a clean stopping point.`,
    "</context_budget>",
  ].join("\n");
}

export function contextFallbackReminder(): string {
  return [
    "<context_budget>",
    "The working context is at its limit: the next request compacts this conversation automatically.",
    "Write down now, in this turn, whatever must survive — file paths, decisions, and the exact next step — because unsummarized detail will not be available afterwards.",
    "</context_budget>",
  ].join("\n");
}

export type PluginToolDef = {
  /** Present only on tools resolved from a user MCP server by Electron main. */
  mcpServerId?: string;
  /** Full exposed name (`plugin_<pluginIdSafe>_<toolName>`, D015). */
  name: string;
  description?: string;
  /** JSON schema for arguments (manifest agentTools[].schema). */
  parameters?: unknown;
  /** Declared plugin risk, when the plugin supplied a bounded value. */
  risk?: Risk;
  /**
   * Action names that may run in Plan or Goal mode (ADR 0211). When set
   * and non-empty the runtime may expose this plugin tool in Plan/Goal
   * modes; host-core enforces the per-action restriction.
   */
  planSafeActions?: readonly string[];
};

export type AgentRuntimeOptions = {
  host: RuntimeHost;
  sessionId: string;
  mode: Mode;
  /** Durable host turn ID for the current prompt, used by plan identity. */
  turnId?: string;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  /** Persisted opt-in for retrying transient provider failures until success. */
  infiniteProviderRetry?: boolean;
  /**
   * Fast mode for main turns, already resolved by the launcher from the
   * session `/fast` switch and the model binding's opt-in (ADR 0334).
   */
  fastMode?: boolean;
  /** TypeSafe Jev credential, resolved by Electron main only when enabled. */
  jevApiKey?: string;
  /** Host-authoritative opt-in for the native Computer tool. */
  computerUseEnabled?: boolean;
  /** Host-approved opt-in for process plugin context on provider requests. */
  pluginModelContextEnabled?: boolean;
  systemPrompt?: string;
  /** pi-compatible SYSTEM.md / APPEND_SYSTEM.md resolved for the session (issue #542). */
  customSystemPrompt?: CustomSystemPrompt;
  /** Session-bound workspace root used for path-scoped instruction requests. */
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  /**
   * An isolated session's git worktree (ADR 0329). Files, the extension cwd,
   * and edit bookkeeping use it; `projectPath` stays the project identity.
   */
  workspaceRoot?: string;
  /** Instructions resolved from the session's workspace. */
  projectInstructions?: ProjectInstructions;
  /** Durable project context loaded from host-owned project memory. */
  projectMemory?: string;
  /** Persisted transcript to seed the agent with (session isolation: each
   * session's agent carries only its own history). */
  history?: UiMessage[];
  /** Latest host-owned checkpoint used only to rebuild model context. */
  compaction?: ContextCompactionRecord;
  compactionSettings?: ContextCompactionSettings;
  /**
   * Which compaction family to use. Tests set it explicitly; production reads
   * `PI_DESKTOP_COMPACTION_STRATEGY` and otherwise summarizes.
   */
  compactionStrategy?: CompactionStrategy;
  /** Plugin agent tools to expose to the model this session. */
  pluginTools?: PluginToolDef[];
  /** Plugin skills advertised in the system prompt and loaded via `Skill`. */
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387); loaded by
   * `loadTrustedExtensions()` before the first prompt. */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Effective command shell selected by host-core for this session. */
  commandShell: CommandShellOption;
  /** Absolute per-session scratch directory for temporary files (D114).
   * Advertised to the model in the system prompt; host-core enforces it as
   * a second containment root. */
  scratchDir?: string;
  /** Absolute per-session directory for inline visualization fragments
   * (ADR gen-ui-inline-visualization). Advertised in the system prompt;
   * host-core enforces it as a containment root. Ignored for remote sessions. */
  visualizationsDir?: string;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /** Bounded diagnostics routed to the Electron logger, never the transcript. */
  onDiagnostic?: (diagnostic: AgentRuntimeDiagnostic) => void;
  /**
   * Subagent definitions this session may delegate to (ADR 0062), already
   * merged and capped by Electron main. Empty means no `Task` tool at all.
   */
  subagents?: SubagentDefinition[];
  /**
   * Provider resolved for each definition that pins one, keyed by its model
   * key. Main owns credential lookup, so a pinned provider that is missing
   * here is unavailable and the delegate must fail loudly rather than
   * silently run on the session's model.
   */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
};

export type AgentRuntimeDiagnostic = {
  kind: "compaction_failure" | "compaction_shape";
  sessionId: string;
  turnId?: string;
  requestId: string;
  data: Record<string, unknown>;
};

export type RuntimeMatchConfig = {
  mode: Mode;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  jevApiKey?: string;
  computerUseEnabled?: boolean;
  pluginModelContextEnabled?: boolean;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  trustedExtensions?: TrustedExtensionSpec[];
  customSystemPrompt?: CustomSystemPrompt;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  workspaceRoot?: string;
  commandShell: CommandShellOption;
  subagents?: SubagentDefinition[];
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
};

/** Tool calls ride in the assistant content array as `type: "toolCall"`. A
 * message that requested any is never a silent turn: the loop keeps going and
 * the user sees the tool activity. */
export function trustedExtensionIds(specs: TrustedExtensionSpec[]): string {
  return specs.map((spec) => spec.id).sort().join("\n");
}

export function messageRequestsTools(message: unknown): boolean {
  const content = isRecord(message) ? message.content : undefined;
  return (
    Array.isArray(content) &&
    content.some((part) => isRecord(part) && part.type === "toolCall")
  );
}

export const PROGRESS_FORWARD_INTENT_PATTERNS = [
  /\b(?:about to|going to|will|next|then|still(?: need| have to)?|remaining|left to|working on|writing|reading|updating|implementing|checking|running|creating|fixing|reviewing|proceed(?:ing)?|continu(?:e|ing)|starting|moving on)\b/i,
  /(?:接下来|下一步|还需要|仍需|剩下|正在|将要|继续|开始)/i,
];

export const PROGRESS_TERMINAL_LEAD =
  /^(?:done|all done|complete(?:d)?|finished|implemented|resolved|verified|successful(?:ly)?|the (?:approved )?(?:plan|goal) is complete)\b/i;

export function hasProgressForwardIntent(text: string): boolean {
  return PROGRESS_FORWARD_INTENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Clearly forward-looking visible assistant text without a toolCall. */
export function isProgressOnlyAssistantTurn(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant") return false;
  if (messageRequestsTools(message)) return false;
  const content = isRecord(message) ? message.content : undefined;
  const assistant = assistantContent(content);
  const text = assistant.text.trim();
  if (!text && assistant.transcript?.text.trim()) return true;
  if (assistant.hasFinalAnswer || !text || !hasProgressForwardIntent(text)) return false;
  if (!PROGRESS_TERMINAL_LEAD.test(text)) return true;

  // A report can mention a completed step and still announce the next one.
  // Only recover a terminal-looking lead when a later clause carries the
  // forward intent that distinguishes it from a normal final report.
  return hasProgressForwardIntent(text.replace(PROGRESS_TERMINAL_LEAD, ""));
}

export function boundedText(value: string, maxChars: number): string {
  const text = value.trim();
  if (text.length <= maxChars) return text;
  const marker = "\n\n[context recovery summary shortened]\n\n";
  const available = Math.max(2, maxChars - marker.length);
  const headChars = Math.ceil(available / 2);
  const tailChars = Math.floor(available / 2);
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

export function goalProgressReportFromUnknown(value: unknown): GoalProgressReport | null {
  if (!isRecord(value)) return null;
  const outcome = value.outcome;
  const summary = value.summary;
  const rawCriteria = value.criteria;
  if (
    (outcome !== "continue" && outcome !== "complete" && outcome !== "blocked") ||
    typeof summary !== "string" || !summary.trim() || summary.length > 4_000 ||
    !Array.isArray(rawCriteria) || rawCriteria.length === 0 || rawCriteria.length > 50
  ) {
    return null;
  }
  const criteria: GoalProgressReport["criteria"] = [];
  for (const candidate of rawCriteria) {
    if (!isRecord(candidate)) return null;
    const criterion = candidate.criterion;
    const status = candidate.status;
    const evidence = candidate.evidence;
    if (
      typeof criterion !== "string" || !criterion.trim() || criterion.length > 1_000 ||
      (status !== "met" && status !== "unmet") ||
      !Array.isArray(evidence) || evidence.length === 0 || evidence.length > 10 ||
      evidence.some((item) => typeof item !== "string" || !item.trim() || item.length > 2_000)
    ) {
      return null;
    }
    criteria.push({
      criterion: criterion.trim(),
      status,
      evidence: evidence as string[],
    });
  }
  if ((outcome === "complete") !== criteria.every((item) => item.status === "met")) {
    return null;
  }
  return { outcome, summary: summary.trim(), criteria };
}

export type CheckpointPersistResult = "persisted" | "oversized" | "failed";

export type CompactionRetentionMode = "active_turn" | "completed_turn";

/**
 * A pi preparation plus the anchor the checkpoint is filed against.
 *
 * pi 0.84 dropped `firstKeptEntryId` from `CompactionPreparation`: the
 * compaction entry it writes *is* the boundary, so nothing needs to name the
 * first kept entry. We still record ours — it becomes
 * `ContextCompactionRecord.firstKeptMessageId`, which is persisted and reported
 * on `compaction_end` — so the Codex-shaped reshape below carries it alongside
 * pi's fields.
 */
export type ShapedPreparation = CompactionPreparation & {
  firstKeptEntryId?: string;
};

export type CheckpointBuildSuccess = {
  ok: true;
  checkpoint: ContextCompactionRecord;
  entries: Entry[];
  budget: ContextBudget;
  preparation: ShapedPreparation;
};

/**
 * Why a checkpoint had to fall back, recorded on the fallback's `details` so a
 * later report says more than `usage: null` does (issue #827). Deliberately a
 * closed vocabulary: provider error text can carry endpoint details, and ADR
 * 0049 keeps it out of the persisted record.
 */
export type CompactionFailureReason =
  | "no_new_history"
  | "summary_budget"
  | "summary_provider"
  | "checkpoint_oversized";

export type CheckpointBuildFailure = {
  ok: false;
  entries: Entry[];
  budget: ContextBudget;
  preparation?: ShapedPreparation;
  message: string;
  /** Recorded on the fallback checkpoint when this failure recovers to one. */
  failureReason?: CompactionFailureReason;
  tokensBefore?: number;
  /**
   * False when the failure must be reported as-is instead of falling back to a
   * retained-tail checkpoint: the build was cancelled, or the transcript has no
   * durable boundary to anchor any checkpoint to.
   */
  recoverable: boolean;
};

export type CheckpointBuild = CheckpointBuildSuccess | CheckpointBuildFailure;

export function compactionRetentionMode(details: unknown): CompactionRetentionMode {
  // Checkpoints written before the task-boundary fix did not record whether
  // their retained users belonged to an in-progress turn. Treat those
  // records as active, but still reduce them to one latest user message so a
  // restart cannot restore a sequence of executable-looking old requests.
  return isRecord(details) && details.retainedTailMode === "completed_turn"
    ? "completed_turn"
    : "active_turn";
}

/**
 * The messages a stored checkpoint replays as real context after its summary.
 *
 * A checkpoint that recorded {@link COMPACTION_RETAINED_TAIL_SHAPE} keeps the
 * whole window it stored: it is a failed compaction's only record of the range
 * behind it, so narrowing the tail back to one user message would reinstate
 * exactly the amnesia the window fixes (#827). Records written before that
 * marker existed — and every successful checkpoint — keep the older
 * normalization: at most the latest user message, and none at all once the turn
 * is complete, so a restart cannot restore a sequence of executable-looking old
 * requests.
 */
export function retainedTailForContext(
  value: unknown,
  details?: unknown,
): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (
    isRecord(details) &&
    details.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE
  ) {
    return replayRetainedTail(value) ?? [];
  }
  const messages = value
    .filter(isRecord)
    .filter((message) => message.role === "user") as unknown as AgentMessage[];
  if (compactionRetentionMode(details) === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export const MIN_COMMAND_TIMEOUT_SECONDS = 1;

/** Host safety bound so every spawn still has a finite deadline (D329). */
export const MAX_COMMAND_TIMEOUT_SECONDS = 21_600;

/**
 * Schema ceiling for `Bash.timeout`, not an honoured duration. It has to admit
 * millisecond values models send, then the runtime reads those as seconds and
 * clamps to {@link MAX_COMMAND_TIMEOUT_SECONDS} (D273 / D329).
 */
export const MAX_ACCEPTED_COMMAND_TIMEOUT = 100_000_000;

/**
 * Argument names models reach for instead of ours, mapped to the canonical
 * name. Every strong model has `file_path`/`query` burned in from pretraining
 * and sends them regardless of what the schema says, so the schema accepts both
 * spellings and {@link normalizeToolParams} folds the alias away before the
 * host sees the call (D273). Weaker models — issue #454 pinned longcat 2.0 —
 * reach for `filepath` / `filename` / `filePath` / `file` instead; folding
 * those the same way rescues the turn before the model gives up on the tool
 * and silently falls back to Bash.
 */
export const PATH_ARG_ALIASES = {
  file_path: "path",
  filepath: "path",
  filePath: "path",
  filename: "path",
  fileName: "path",
  file: "path",
} as const;

export const TOOL_PARAM_ALIASES: Record<string, Record<string, string>> = {
  Read: { ...PATH_ARG_ALIASES },
  Write: { ...PATH_ARG_ALIASES },
  Edit: { ...PATH_ARG_ALIASES },
  BrowserPreview: { ...PATH_ARG_ALIASES },
  Glob: { query: "pattern" },
  Grep: { query: "pattern" },
};

export const TOOL_OUTPUT_UPDATE_THROTTLE_MS = 100;

export const READ_ONLY_CORE_TOOLS = new Set(["Read", "Glob", "Grep"]);

/**
 * How long a stop request waits for a tool that host-core can actually
 * interrupt (`Bash`, `GenerateImages`) to hand back the output it collected
 * before the kill (#1767). Tools without host-side cancellation do not wait at
 * all: the runtime stops waiting the moment the signal fires.
 */
export const TOOL_ABORT_GRACE_MS = 10_000;

export const MAX_TOOL_PROGRESS_CHARS = 64 * 1024;

export const TOOL_PROGRESS_TRUNCATION_MARKER =
  "\n\n[tool output progress truncated]\n\n";

export function shellScratchVariable(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "$env:PI_SCRATCH_DIR";
    case "cmd":
      return "%PI_SCRATCH_DIR%";
    case "posix":
      return "$PI_SCRATCH_DIR";
  }
}

export function shellSyntaxGuidance(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "Use native Windows PowerShell syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "cmd":
      return "Use native cmd.exe syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "posix":
      return "Use native POSIX shell syntax and forward-slash paths such as `/work/file.txt` or `./file.txt`.";
  }
}

export function formatScratchDirForShell(
  shell: CommandShellOption,
  scratchDir?: string,
): string | undefined {
  if (!scratchDir) return undefined;
  if (shell.dialect === "posix") {
    // POSIX shells (including Git Bash on Windows) require forward slashes.
    return scratchDir.replaceAll("\\", "/");
  }
  return scratchDir;
}

export function commandShellGuidance(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const scratchVariable = shellScratchVariable(shell);
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  const scratch = formattedScratch
    ? `The session scratch directory is \`${formattedScratch}\`; use ${scratchVariable} for it and keep temporary files there.`
    : `When PI_SCRATCH_DIR is available, use ${scratchVariable} for the session scratch directory and keep temporary files there.`;
  return [
    `Shell commands run through ${shell.label} (${shell.id}). The protocol tool remains named Bash for compatibility, even when the active shell is PowerShell or cmd.`,
    shellSyntaxGuidance(shell),
    scratch,
  ].join(" ");
}

export function commandShellToolDescription(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  return [
    `Run a non-interactive command through ${shell.label} in the workspace root.`,
    "The protocol tool remains named Bash for compatibility; write commands for the active shell dialect.",
    shellSyntaxGuidance(shell),
    `The session scratch directory variable is ${shellScratchVariable(shell)}.`,
    `An optional timeout from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS} seconds may be supplied; without it, the command defaults to a 60-second timeout.`,
    `Set runInBackground: true for long-lived processes the user needs after the turn ends (dev servers, watchers, builds). A background call returns a backgroundTaskId immediately, survives turn aborts and timeouts, and its output is visible in the composer's running-tasks bar. In Agent mode on supported local Hosts, use TaskList to find it, TaskWait with its job reference to read results, and TaskStop with that reference to stop it. Background completion does not automatically resume the model; do not set it for commands whose output the current turn depends on.`,
    ...(formattedScratch ? [`The session scratch directory is ${formattedScratch}.`] : []),
  ].join(" ");
}

/**
 * A canonical argument that an alias can stand in for. It has to be optional in
 * the schema — the alias satisfies it — so {@link requireAliasedParams} enforces
 * "exactly one spelling" after {@link normalizeToolParams} has run.
 */
export function pathParam(description: string) {
  return Type.Optional(Type.String({ description }));
}

/** The alias spelling of `canonical`, accepted but never advertised as first choice. */
export function aliasParam(canonical: string) {
  return Type.Optional(
    Type.String({ description: `Alias for \`${canonical}\`.` }),
  );
}

/**
 * Fails a call that named neither the canonical argument nor its alias. Without
 * this the now-optional canonical argument would reach the host as `undefined`
 * and surface as a confusing host-side error instead of a schema one.
 */
export function requireAliasedParams(toolName: string, params: unknown): void {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  if (!aliases || !isRecord(params)) return;
  for (const canonical of new Set(Object.values(aliases))) {
    if (params[canonical] !== undefined) continue;
    // A weaker model that keeps hitting this error gives up on the tool and
    // silently switches to Bash (issue #454). Naming the accepted spellings and
    // showing a minimal example lets the next call self-correct instead of the
    // whole turn falling back to shell.
    const acceptedAliases = Object.keys(aliases).filter(
      (alias) => aliases[alias] === canonical,
    );
    const aliasHint =
      acceptedAliases.length > 0
        ? ` (the alias${acceptedAliases.length > 1 ? "es" : ""} ${acceptedAliases
            .map((name) => `\`${name}\``)
            .join(", ")} ${acceptedAliases.length > 1 ? "are" : "is"} also accepted)`
        : "";
    throw Object.assign(
      new Error(
        `Invalid arguments for ${toolName}: \`${canonical}\` is required${aliasHint}. Example: {"${canonical}": "..."}.`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
}

/**
 * Folds aliased argument names onto the canonical ones and reads a Bash
 * `timeout` that arrived in milliseconds as seconds (D273). Both rewrites are
 * silent: the call succeeds as the model intended rather than costing a turn on
 * a validation error the model cannot see. Returns `params` unchanged when
 * there is nothing to rewrite so the common path allocates nothing.
 */
export function normalizeToolParams(toolName: string, params: unknown): unknown {
  if (!isRecord(params)) return params;
  const aliases = TOOL_PARAM_ALIASES[toolName];
  // A value above the honoured seconds ceiling is the millisecond habit (D273 /
  // D329). In-range values, including 600 and 1800, are seconds the agent chose.
  const timeoutIsMs =
    toolName === "Bash" &&
    typeof params.timeout === "number" &&
    Number.isFinite(params.timeout) &&
    params.timeout > MAX_COMMAND_TIMEOUT_SECONDS;
  const aliased = aliases
    ? Object.keys(aliases).filter((alias) => params[alias] !== undefined)
    : [];
  if (aliased.length === 0 && !timeoutIsMs) return params;
  const next = { ...params };
  for (const alias of aliased) {
    const canonical = aliases![alias];
    // The canonical spelling wins if a call carries both; either way the alias
    // is dropped so the host and the transcript never see it.
    if (next[canonical] === undefined) next[canonical] = next[alias];
    delete next[alias];
  }
  if (timeoutIsMs) {
    // Above the honoured seconds ceiling is milliseconds (D273 / D329).
    next.timeout = Math.min(
      MAX_COMMAND_TIMEOUT_SECONDS,
      Math.max(
        MIN_COMMAND_TIMEOUT_SECONDS,
        Math.round((params.timeout as number) / 1000),
      ),
    );
  }
  return next;
}

export function commandTimeoutMs(params: unknown): number {
  const timeout = isRecord(params) ? params.timeout : undefined;
  if (timeout === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (
    typeof timeout !== "number" ||
    !Number.isFinite(timeout) ||
    timeout < MIN_COMMAND_TIMEOUT_SECONDS
  ) {
    throw Object.assign(
      new Error(
        `Invalid timeout: must be a finite number of seconds between ${MIN_COMMAND_TIMEOUT_SECONDS} and ${MAX_COMMAND_TIMEOUT_SECONDS}`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  if (timeout > MAX_COMMAND_TIMEOUT_SECONDS) {
    throw Object.assign(
      new Error(
        `Invalid timeout: maximum is ${MAX_COMMAND_TIMEOUT_SECONDS} seconds`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  const timeoutMs = Math.ceil(timeout * 1000);
  return timeoutMs;
}

/**
 * A supplementary-plane character is one code point and two UTF-16 code units.
 * The progress cap counts code units, so a point that does not fit is left out
 * whole instead of being sliced through the middle of its surrogate pair.
 */
export function takePrefixCodeUnits(text: string, budget: number): string {
  let used = 0;
  let end = 0;
  for (const point of text) {
    if (used + point.length > budget) break;
    used += point.length;
    end += point.length;
  }
  return text.slice(0, end);
}

export function takeSuffixCodeUnits(text: string, budget: number): string {
  let used = 0;
  let start = text.length;
  while (start > 0 && used < budget) {
    const low = text.charCodeAt(start - 1);
    const high = start >= 2 ? text.charCodeAt(start - 2) : 0;
    const pair =
      low >= 0xdc00 &&
      low <= 0xdfff &&
      high >= 0xd800 &&
      high <= 0xdbff;
    const size = pair ? 2 : 1;
    if (used + size > budget) break;
    used += size;
    start -= size;
  }
  return text.slice(start);
}

export function appendToolProgress(current: string, chunk: string): string {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_TOOL_PROGRESS_CHARS) return combined;
  const remaining = Math.max(
    0,
    MAX_TOOL_PROGRESS_CHARS - TOOL_PROGRESS_TRUNCATION_MARKER.length,
  );
  const headBudget = Math.ceil(remaining * 0.6);
  const tailBudget = remaining - headBudget;
  const head = takePrefixCodeUnits(combined, headBudget);
  const tail = tailBudget > 0 ? takeSuffixCodeUnits(combined, tailBudget) : "";
  return `${head}${TOOL_PROGRESS_TRUNCATION_MARKER}${tail}`;
}

/** Bound a checkpoint message's text, naming the cut the way pi's tail does. */
export function truncateTextForCheckpoint(text: string, maxChars: number): string {
  return truncateTextWithMarker(text, maxChars, CHECKPOINT_TRUNCATION_MARKER);
}

/**
 * Flatten a user message to plain text so it can be truncated at a token
 * budget. Images and other non-text blocks are named rather than kept: a
 * checkpoint that carried them would spend its whole budget on one of them.
 */
export function userMessageTextForCheckpoint(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : `[${block.type} content omitted from checkpoint]`,
    )
    .join("\n");
}

export function truncateUserMessageForCheckpoint(
  message: UserMessage,
  tokenBudget: number,
): UserMessage {
  return {
    ...message,
    content: truncateTextForCheckpoint(
      userMessageTextForCheckpoint(message),
      Math.max(1, Math.floor(tokenBudget * ESTIMATED_TEXT_CHARS_PER_TOKEN)),
    ),
  };
}

/**
 * Choose the user messages that survive a compaction boundary: newest first up
 * to `maxTokens`, truncating the one that crosses the budget instead of
 * dropping it, then restored to chronological order. This is Codex's
 * `build_compacted_history_with_limit` selection.
 */
export function selectRetainedUserMessages(
  candidates: UserMessage[],
  maxTokens: number,
): UserMessage[] {
  const selected: UserMessage[] = [];
  let remaining = Math.max(0, maxTokens);
  for (let index = candidates.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = candidates[index];
    const tokens = estimateTokens(message);
    if (tokens <= remaining) {
      selected.push(message);
      remaining -= tokens;
      continue;
    }
    selected.push(truncateUserMessageForCheckpoint(message, remaining));
    break;
  }
  return selected.reverse();
}

/**
 * JSON text fallback for a host result that produced no text blocks. Image
 * `data` and resource `blob` bytes stay off the text channel; type, mimeType,
 * and uri remain so the model still sees what was attached.
 */
export function withoutInlineBinary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutInlineBinary(entry));
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "data" && value.type === "image") continue;
    if (key === "resource" && value.type === "resource" && isRecord(entry)) {
      const resource: Record<string, unknown> = {};
      for (const [resourceKey, resourceValue] of Object.entries(entry)) {
        if (resourceKey === "blob") continue;
        resource[resourceKey] = withoutInlineBinary(resourceValue);
      }
      next.resource = resource;
      continue;
    }
    next[key] = withoutInlineBinary(entry);
  }
  return next;
}

/** Rebuild a pi-ai tool result from a persisted tool row. Rows that never
 * finished (app quit / abort mid-tool) restore as errored results so the
 * model knows the call produced nothing. Exported for tests. */
export function toolResultFromUi(
  m: UiMessage,
  timestamp: number,
): ToolResultMessage {
  const raw: unknown = m.toolResult;
  const blocks = restoredToolResultContent(raw);
  const interrupted = m.toolStatus === "running";
  const rawRecord: Record<string, unknown> | undefined = isRecord(raw)
    ? raw
    : undefined;
  const rawAddedToolNames = rawRecord?.addedToolNames;
  const addedToolNames =
    m.toolName === TOOL_SEARCH_NAME
      ? toolSearchActivatedNames(rawRecord?.details, rawAddedToolNames)
      : toolNameList(rawAddedToolNames);
  if (blocks.length === 0) {
    blocks.push({
      type: "text",
      text: interrupted
        ? "[tool call was interrupted before a result was recorded]"
        : MISSING_TOOL_RESULT_PLACEHOLDER,
    });
  }
  return {
    role: "toolResult",
    toolCallId: m.toolCallId ?? "",
    toolName: m.toolName ?? "",
    content: blocks,
    ...(toJsonValue(rawRecord?.details) !== undefined || addedToolNames.length > 0
      ? {
          details: {
            ...toJsonObject(rawRecord?.details),
            ...(addedToolNames.length > 0 ? { addedToolNames } : {}),
          },
        }
      : {}),
    isError:
      interrupted ||
      m.toolStatus === "error" ||
      m.toolStatus === "denied" ||
      m.isError === true,
    timestamp,
  };
}

export function estimateToolTokenUsage(
  model: Model<Api>,
  toolCallId: string,
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  timestamp: number,
): ToolTokenUsage | undefined {
  const toolCall = {
    role: "assistant" as const,
    content: [
      {
        type: "toolCall" as const,
        id: toolCallId,
        name: toolName,
        arguments: toJsonObject(isRecord(args) ? args : { value: args }),
      },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usageToPi(undefined),
    stopReason: "toolUse" as const,
    timestamp,
  } satisfies AssistantMessage;
  // Optional telemetry must not suppress a terminal tool event.
  if (!isValidToolCall(toolCall.content[0])) return undefined;
  const toolRow = {
    id: toolCallId,
    role: "tool" as const,
    content: safeJson(result),
    createdAt: new Date(timestamp).toISOString(),
    toolCallId,
    toolName,
    toolResult: result,
    toolStatus: isError ? ("error" as const) : ("success" as const),
    isError,
  } satisfies UiMessage;
  const resultMessage = toolResultFromUi(toolRow, timestamp);
  const argumentTokens = estimateTokens(toolCall);
  const resultTokens = estimateTokens(resultMessage);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

export function estimateVisibleResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}\n${message.content}`.trim();
  if (!visible) return undefined;
  return Math.max(1, Math.ceil(Array.from(visible).length / 4));
}

/** host-core's `worktree.delegate.settle` result (ADR 0329). */
export type DelegateWorktreeSettlement =
  | { result: "none" }
  | { result: "noChanges" }
  | { result: "merged"; commits: number }
  | { result: "conflict"; files: string[] }
  | { result: "notMerged"; reason: string }
  | { result: "kept" };

/** The line appended to a delegate's report about its worktree. */
export function delegateWorktreeNote(settlement: DelegateWorktreeSettlement, resume: string): string {
  switch (settlement.result) {
    case "merged":
      return `Isolated worktree: merged ${settlement.commits} commit(s) into the session workspace.`;
    case "noChanges":
      return "Isolated worktree: no file changes; the worktree was removed.";
    case "conflict":
      return `Isolated worktree: NOT merged. These files conflict with the session workspace: ${settlement.files.join(", ")}. Continue with ${resume} to resolve them in the subagent's worktree; the merge is retried when it ends.`;
    case "notMerged":
      return `Isolated worktree: not merged yet (${settlement.reason}). Continue with ${resume} to retry.`;
    case "kept":
      return `Isolated worktree: the run did not complete, so its changes were kept unmerged. Continue with ${resume} to finish them.`;
    default:
      return "";
  }
}

/**
 * System-prompt rules for an isolated session (ADR 0329): the workspace is a
 * separate git worktree that the user merges from the app.
 */
export function isolatedWorkspaceGuidance(): string {
  return [
    "Isolated session: the advertised workspace is a separate git worktree on its own branch; the user's main project checkout is outside it.",
    "Edit, build, and test only inside this workspace and never change files in the main checkout.",
    "The worktree is a fresh checkout, so install dependencies first when a build or test needs them.",
    "Start dev servers only on the 10 ports beginning at the PI_PORT environment variable.",
    "Do not switch branches, rebase, or reset in this worktree; the user merges its branch into the project from the app.",
    "To resolve a merge conflict here, remove the conflict markers from text files, and stage binary or deleted files with git add or git rm.",
    "MCP tools act on the main project, not on this workspace.",
    "Subagents that can Write or Edit work in their own worktrees and are merged back when they finish; their report states the merge result.",
  ].join(" ");
}
