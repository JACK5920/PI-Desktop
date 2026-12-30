// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { withPiFileOpToolNames } from "./pi-file-ops.js";
import { randomUUID } from "node:crypto";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Usage, type UserMessage } from "@earendil-works/pi-ai";
import type { ContextCompactionFallback, ContextCompactionReason, ContextCompactionRecord } from "@pi-desktop/shared";
import { toJsonValue } from "./agent-messages.js";
import { collectMessageFileOperations, prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { compact, previousSummaryBody } from "./pi-runtime-compaction-summary.js";
import type { CompactionPreparation, CompactionSettings, Entry } from "./pi-runtime-types.js";
import { automaticCompactionThresholdFor, retainedUserMessageBudget, type ContextBudget } from "./context-budget.js";
import { agentThinkingLevel } from "./thinking-level.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import { addSummaryUsage, compactionSummaryInputLimit, compactionSummaryOutputBudget, compactionSummaryReserveTokens, COMPACTION_SUMMARY_RETRY_POLICY, estimateSummaryPromptTokens, planSummaryChunks, reduceSummaryInput } from "./compaction-summary-input.js";
import { COMPACTION_RETAINED_TAIL_SHAPE, selectRecentTail } from "./compaction-tail.js";
import { COMPACTION_FALLBACK_KEEP_RECENT_RATIO, COMPACTION_FALLBACK_MARKER, COMPACTION_FALLBACK_MAX_SUMMARY_CHARS, COMPACTION_FALLBACK_MIN_TAIL_SCALE, COMPACTION_FALLBACK_NOTICE_TOKENS, COMPACTION_FALLBACK_NO_SUMMARY, boundedText, compactionEnabled, emptyFileOps, selectRetainedUserMessages, stripCompactionFallbackNotice } from "./runtime-support.js";
import type { AgentRuntimeDiagnostic, CheckpointBuild, CompactionFailureReason, CompactionRetentionMode, ShapedPreparation } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "activeCompaction" | "agent" | "agentActivity" | "compactionAbort" | "compactionAborted" | "compactionDiagnosticBudget" | "compactionEnabled" | "compactionInProgress" | "compactionRequestShape" | "compactionShapeLogged" | "disposed" | "extensionRunner" | "fullEntries" | "lastCompactionFailure" | "model" | "models" | "onDiagnostic" | "provider" | "sessionId" | "thinkingLevel" | "turnId" | "buildCheckpoint" | "checkpointDetails" | "clearAgentActivity" | "codexShapedPreparation" | "compactionSummaryWouldExceedBudget" | "contextBudget" | "createCheckpoint" | "createFallbackCheckpoint" | "emit" | "emitCompactionDiagnostic" | "emitCompactionFailure" | "emitCompactionFailureDiagnostic" | "fallbackPreparation" | "fallbackRetainedTail" | "generateCompaction" | "installCheckpoint" | "liveSessionContext" | "performCompaction" | "persistCheckpoint" | "prepareCompactionInput" | "prepareFallbackCompactionInput" | "recoverCompactionFailure" | "retainedReasoningForCheckpoint" | "retainedUserMessageBudget" | "runCompaction" | "setAgentActivity" | "summaryInputLimit">;

export async function runCompactionImpl(rtHost: RuntimeHost, reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode = "completed_turn"): Promise<boolean> {
    if (rtHost.compactionInProgress) return false;
    rtHost.compactionInProgress = true;
    rtHost.compactionAborted = false;
    rtHost.lastCompactionFailure = undefined;
    const previous = rtHost.agentActivity;
    rtHost.setAgentActivity({
      phase: "compacting",
      since: Date.now(),
      reason,
    });
    try {
      const runner = rtHost.extensionRunner;
      if (runner?.hasHandlers("session_before_compact")) {
        const decision = await runner.emit<{ cancel?: boolean }>(
          "session_before_compact",
          { type: "session_before_compact", reason, retentionMode },
          (acc, next) => (acc?.cancel ? acc : next),
        );
        if (decision?.cancel) return false;
      }
      const compacted = await rtHost.performCompaction(reason, willRetry, retentionMode);
      if (runner) {
        void runner.emit(compacted ? "session_compact" : "session_compact_failed", {
          type: compacted ? "session_compact" : "session_compact_failed",
          reason,
          aborted: rtHost.compactionAbort?.signal.aborted === true,
        });
      }
      return compacted;
    } finally {
      rtHost.compactionAbort = undefined;
      rtHost.compactionInProgress = false;
      if (rtHost.agentActivity?.phase === "compacting") {
        if (previous && previous.phase !== "compacting") {
          rtHost.setAgentActivity(previous);
        } else {
          rtHost.clearAgentActivity();
        }
      }
    }
  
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
export function prepareCompactionInputImpl(rtHost: RuntimeHost, entries: Entry[], budget: ContextBudget, retainedUserTokens = rtHost.retainedUserMessageBudget(budget), retentionMode: CompactionRetentionMode = "completed_turn") {
    const prepared = prepareCompaction(withPiFileOpToolNames(entries), {
      enabled: rtHost.compactionEnabled,
      reserveTokens: budget.requestHeadroom,
      keepRecentTokens: budget.keepRecentTokens,
    } satisfies CompactionSettings);
    if (!prepared.ok || !prepared.value) return prepared;
    // pi picks `previousSummary` straight from the previous compaction entry.
    // A retained-tail fallback stores its carried-forward summary ahead of a
    // recovery notice; feeding the notice to the next run makes the model
    // *update* a summary that never existed and cements the failure. Strip the
    // notice while keeping the carried-forward summary, so the next
    // summarization request still sees the history it was carrying (#224).
    const previousSummary = previousSummaryBody(
      stripCompactionFallbackNotice(prepared.value.previousSummary),
      rtHost.activeCompaction?.details,
    );
    return {
      ok: true as const,
      value: rtHost.codexShapedPreparation(
        {
          ...prepared.value,
          ...(previousSummary === prepared.value.previousSummary
            ? {}
            : { previousSummary }),
        },
        retainedUserTokens,
        retentionMode,
      ),
    };
  
}

export async function generateCompactionImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, signal: AbortSignal): Promise<Awaited<ReturnType<typeof compact>>> {
    const usageTurnId = rtHost.turnId;
    const requestId = randomUUID();
    rtHost.compactionRequestShape = undefined;
    rtHost.compactionShapeLogged = false;
    const models = withCompactionRequestHeaders(
      rtHost.models,
      rtHost.provider,
      rtHost.sessionId,
      (usage) => rtHost.emit({ type: "usage", usage }, usageTurnId),
      (shape) => {
        rtHost.compactionRequestShape = shape;
        rtHost.compactionShapeLogged = true;
        rtHost.emitCompactionDiagnostic("compaction_shape", requestId, {
          requestShape: "observed",
          ...shape,
        });
      },
    );
    try {
      const result = await compact(
        preparation,
        // The summary is a provider request like any other turn. The desktop
        // compaction adapter calls `completeSimple` directly instead of
        // `streamFn`, so headers have to ride on the collection.
        models,
        rtHost.model,
        undefined,
        agentThinkingLevel(rtHost.thinkingLevel),
        // Without a policy pi-ai returns the first failed response as-is, which
        // made a single dropped stream or 503 discard the whole summary (#543).
        // pi's classifier decides what is transient; the waits honour `signal`.
        COMPACTION_SUMMARY_RETRY_POLICY,
        undefined,
        signal,
      );
      if (!result.ok) {
        rtHost.emitCompactionFailureDiagnostic(
          requestId,
          "summary_provider",
          preparation.tokensBefore,
          result.error,
        );
      }
      return result;
    } catch (error) {
      rtHost.emitCompactionFailureDiagnostic(requestId, "summary_provider", preparation.tokensBefore, error);
      throw error;
    }
  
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
export async function generateChunkedCompactionImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, chunks: AgentMessage[][], signal: AbortSignal): Promise<Awaited<ReturnType<typeof compact>>> {
    let summary = preparation.previousSummary;
    let usage: Usage | undefined;
    let details: unknown;
    for (const [index, messages] of chunks.entries()) {
      const last = index === chunks.length - 1;
      const step = await rtHost.generateCompaction(
        {
          ...preparation,
          messagesToSummarize: messages,
          turnPrefixMessages: [],
          isSplitTurn: false,
          previousSummary: summary,
          fileOps: last ? preparation.fileOps : emptyFileOps(),
        },
        signal,
      );
      if (!step.ok) return step;
      summary = step.value.summary;
      usage = addSummaryUsage(usage, step.value.usage);
      if (last) details = step.value.details;
    }
    return {
      ok: true,
      value: {
        summary: summary ?? "",
        tokensBefore: preparation.tokensBefore,
        usage,
        retainedTail: preparation.retainedTail,
        details: toJsonValue(details),
      },
    };
  
}

export async function performCompactionImpl(rtHost: RuntimeHost, reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    rtHost.emit({ type: "compaction_start", reason });
    rtHost.compactionAbort = new AbortController();
    let build: CheckpointBuild;
    try {
      build = await rtHost.buildCheckpoint(rtHost.compactionAbort.signal, retentionMode);
    } finally {
      rtHost.compactionAbort = undefined;
    }
    if (!build.ok) {
      if (!build.recoverable) {
        rtHost.emitCompactionFailure(reason, build.tokensBefore, build.message);
        return false;
      }
      return await rtHost.recoverCompactionFailure(
        build.entries,
        build.budget,
        reason,
        willRetry,
        build.preparation,
        build.message,
        retentionMode,
        build.failureReason ?? "summary_provider",
      );
    }
    return await rtHost.installCheckpoint(build, reason, willRetry, retentionMode);
  
}

export async function recoverCompactionFailureImpl(rtHost: RuntimeHost, entries: Entry[], budget: ContextBudget, reason: ContextCompactionReason, willRetry: boolean, preparation: ShapedPreparation | undefined, failureMessage: string, retentionMode: CompactionRetentionMode, failureReason: CompactionFailureReason = "summary_provider"): Promise<boolean> {
    if (reason === "manual") {
      rtHost.emitCompactionFailure(
        reason,
        preparation?.tokensBefore,
        failureMessage,
      );
      return false;
    }

    const fallbackPreparation = rtHost.fallbackPreparation(
      entries,
      budget,
      preparation,
      retentionMode,
    );
    if (!fallbackPreparation) {
      rtHost.emitCompactionFailure(reason, undefined, failureMessage);
      return false;
    }
    const throughMessageId = rtHost.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      rtHost.emitCompactionFailure(
        reason,
        fallbackPreparation.tokensBefore,
        "Compaction has no durable transcript boundary",
      );
      return false;
    }

    const maxSummaryChars = Math.max(
      256,
      Math.min(
        COMPACTION_FALLBACK_MAX_SUMMARY_CHARS,
        Math.floor(budget.hardLimit * 0.75),
      ),
    );
    for (let tailScale = 1; ; tailScale /= 2) {
      const checkpoint = rtHost.createFallbackCheckpoint(
        fallbackPreparation,
        throughMessageId,
        maxSummaryChars,
        retentionMode,
        budget,
        failureReason,
        tailScale,
      );
      const persisted = await rtHost.persistCheckpoint(checkpoint, reason, willRetry, "retained_tail");
      if (persisted === "persisted") return true;
      if (persisted === "failed") return false;
      if (tailScale <= COMPACTION_FALLBACK_MIN_TAIL_SCALE) {
        rtHost.emitCompactionFailure(
          reason,
          checkpoint.tokensBefore,
          "Automatic context recovery could not reduce the retained context below the safe model budget",
        );
        return false;
      }
    }
  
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
export function createFallbackCheckpointImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, throughMessageId: string, maxSummaryChars: number, retentionMode: CompactionRetentionMode, budget: ContextBudget, failureReason: CompactionFailureReason, tailScale = 1): ContextCompactionRecord {
    const previousSummary = preparation.previousSummary
      ? boundedText(
          preparation.previousSummary,
          Math.min(COMPACTION_FALLBACK_MAX_SUMMARY_CHARS, maxSummaryChars),
        )
      : COMPACTION_FALLBACK_NO_SUMMARY;
    const continuation =
      retentionMode === "active_turn"
        ? "The provider is continuing the active turn: the recent messages carried below are the tail of that turn and the carried summary is the older history. Continue the work they describe."
        : "The previous turn is complete. Treat this summary and the recent messages below as historical context; the next user message is the only new task to execute.";
    const summary = [
      previousSummary,
      COMPACTION_FALLBACK_MARKER,
      "The automatic summary request did not complete. Older messages before this checkpoint are omitted from the next model request.",
      `The complete transcript remains available in the session. ${continuation}`,
    ].join("\n\n");
    const retainedTail = rtHost.fallbackRetainedTail(
      preparation,
      budget,
      maxSummaryChars,
      retentionMode,
      tailScale,
    );
    return rtHost.createCheckpoint(
      {
        ...preparation,
        retainedTail,
      },
      throughMessageId,
      summary,
      undefined,
      {
        ...rtHost.checkpointDetails(preparation),
        fallback: "retained_tail" satisfies ContextCompactionFallback,
        failureCode: "CONTEXT_COMPACTION_FAILED",
        failureReason,
        retainedTailMode: retentionMode,
        // The shape tells a rebuild to replay the whole window. Without it a
        // restored checkpoint narrows the tail back to one user message, which
        // is the defect this window exists to fix (#827).
        retainedTailShape: COMPACTION_RETAINED_TAIL_SHAPE,
        retainedTailCount: retainedTail.length,
        ...rtHost.retainedReasoningForCheckpoint(preparation),
      },
    );
  
}

export function fallbackPreparationImpl(rtHost: RuntimeHost, entries: Entry[], budget: ContextBudget, preparation?: ShapedPreparation, retentionMode: CompactionRetentionMode = "completed_turn"): ShapedPreparation | undefined {
    const fallbackInput = rtHost.prepareFallbackCompactionInput(
      entries,
      budget,
      retentionMode,
    );
    if (fallbackInput.ok && fallbackInput.value) return fallbackInput.value;

    // A persisted checkpoint can be the last entry when a new prompt pushes
    // its retained tail over the hard limit. pi correctly reports that there
    // is no new history to summarize; rebuild a smaller tail from the full
    // transcript while carrying the existing summary forward.
    const terminal = entries.at(-1);
    if (terminal?.type !== "compaction") return preparation;
    const sourceInput = rtHost.prepareFallbackCompactionInput(
      entries.slice(0, -1),
      budget,
      retentionMode,
    );
    if (!sourceInput.ok || !sourceInput.value) return preparation;
    return {
      ...sourceInput.value,
      // Same rule as `prepareCompactionInput`: strip a fallback notice but keep
      // the summary it carries forward, so a chained fallback cannot bake in
      // the notice or discard the real history along with it (#224).
      previousSummary:
        stripCompactionFallbackNotice(terminal.summary) ??
        sourceInput.value.previousSummary,
    };
  
}

/**
   * The recent window a fallback retains. Bounded by the keep-recent target so a
   * failure never carries more history than a successful checkpoint would, and
   * by what the safe budget leaves once the carried-forward summary and the
   * recovery notice are paid for — `persistCheckpoint` re-estimates the installed
   * context, and an oversized fallback would fail the run outright.
   */
export function fallbackRetainedTailImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, budget: ContextBudget, maxSummaryChars: number, retentionMode: CompactionRetentionMode, tailScale = 1): AgentMessage[] {
    const summaryTokens = Math.ceil(maxSummaryChars / 4);
    const available = Math.max(
      1,
      budget.hardLimit - summaryTokens - COMPACTION_FALLBACK_NOTICE_TOKENS,
    );
    const target = Math.max(
      1,
      Math.min(
        budget.keepRecentTokens,
        Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
      ),
    );
    return selectRecentTail(
      preparation.messagesToSummarize,
      Math.max(1, Math.floor(Math.min(target, available) * tailScale)),
      { latestUserGoal: retentionMode === "active_turn" },
    );
  
}

/**
   * The recovery path retains less than a normal checkpoint: its summary is a
   * carried-forward one rather than a fresh one, so the retained messages are
   * the only thing that has to fit.
   */
export function prepareFallbackCompactionInputImpl(rtHost: RuntimeHost, entries: Entry[], budget: ContextBudget, retentionMode: CompactionRetentionMode = "completed_turn") {
    return rtHost.prepareCompactionInput(
      entries,
      budget,
      Math.max(
        1,
        Math.min(
          rtHost.retainedUserMessageBudget(budget),
          Math.floor(budget.hardLimit * COMPACTION_FALLBACK_KEEP_RECENT_RATIO),
        ),
      ),
      retentionMode,
    );
  
}

/**
   * Fit the summary input under the provider budget. The full input is tried
   * first; when it is too large, one reduced pass (tool results cut to a short
   * prefix, thinking dropped) is tried before giving up. The reduced input still
   * covers every message the checkpoint files behind its boundary, so nothing is
   * silently dropped from the summary's scope (ADR 0282).
   */
export function fitSummaryInputToBudgetImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): ShapedPreparation | undefined {
    if (!rtHost.compactionSummaryWouldExceedBudget(preparation, budget)) {
      return preparation;
    }
    const reduced = reduceSummaryInput(preparation);
    if (!reduced || rtHost.compactionSummaryWouldExceedBudget(reduced, budget)) {
      return undefined;
    }
    return reduced;
  
}

/**
   * Tokens one summary prompt may carry for this model window. The preflight
   * guard and the chunk planner have to agree on it, so it is computed once here
   * from the shared formula.
   */
export function summaryInputLimitImpl(rtHost: RuntimeHost, budget: {
    hardLimit: number;
    requestHeadroom: number;
  }): number {
    return compactionSummaryInputLimit({
      hardLimit: budget.hardLimit,
      requestHeadroom: budget.requestHeadroom,
      modelMaxTokens: rtHost.model.maxTokens,
    });
  
}

export function compactionSummaryWouldExceedBudgetImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): boolean {
    // The summary covers the whole boundary range, so its input is the context
    // that tripped the hard limit. This sizes the prompt the way pi serializes
    // it — tool results already capped — rather than the raw messages, which
    // overstated tool-heavy sessions by several times and skipped summaries that
    // would have fit (#543). A prompt this large is now summarized in chunks
    // rather than skipped (#827); only the planner can still send the turn to
    // retained-tail recovery.
    return (
      estimateSummaryPromptTokens(preparation) >= rtHost.summaryInputLimit(budget)
    );
  
}

/**
   * Plan the summary requests for a range no single prompt can carry: the
   * reduced input when one exists, split into contiguous chunks that each fit.
   * Returns undefined when the range cannot be planned, which is the only budget
   * failure that still routes a turn to retained-tail recovery (#827).
   */
export function planSummaryRequestsImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, budget: { hardLimit: number; requestHeadroom: number }): AgentMessage[][] | undefined {
    const reduced = reduceSummaryInput(preparation) ?? preparation;
    const reserveTokens = compactionSummaryReserveTokens({
      previousSummary: preparation.previousSummary,
      outputBudget: compactionSummaryOutputBudget({
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: rtHost.model.maxTokens,
      }),
    });
    return planSummaryChunks(reduced, {
      summaryInputLimit: rtHost.summaryInputLimit(budget),
      reserveTokens,
    });
  
}

export function emitCompactionDiagnosticImpl(rtHost: RuntimeHost, kind: AgentRuntimeDiagnostic["kind"], requestId: string, data: Record<string, unknown>): void {
    rtHost.onDiagnostic({
      kind,
      sessionId: rtHost.sessionId,
      ...(rtHost.turnId ? { turnId: rtHost.turnId } : {}),
      requestId,
      data,
    });
  
}

export function emitCompactionFailureImpl(rtHost: RuntimeHost, reason: ContextCompactionReason, tokensBefore: number | undefined, message: string): void {
    // A checkpoint cut short by the user's Stop is not a failed compaction;
    // it reports under the abort code so the turn reads as stopped.
    const aborted = rtHost.compactionAborted;
    if (!aborted) rtHost.lastCompactionFailure = message;
    rtHost.emit({
      type: "compaction_end",
      reason,
      ok: false,
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      willRetry: false,
      error: aborted
        ? { code: "TURN_ABORTED", message: "Context compaction was stopped" }
        : { code: "CONTEXT_COMPACTION_FAILED", message },
    });
  
}

export function emitCompactionFailureDiagnosticImpl(rtHost: RuntimeHost, requestId: string, reason: CompactionFailureReason, tokensBefore: number | undefined, error: unknown, extra: Record<string, unknown> = {}): void {
    if (!rtHost.compactionShapeLogged) {
      rtHost.emitCompactionDiagnostic("compaction_shape", requestId, {
        requestShape: extra.requestShape ?? "unobserved",
        ...(rtHost.compactionRequestShape ?? {}),
      });
      rtHost.compactionShapeLogged = true;
    }
    const candidate = error as {
      code?: unknown;
      details?: { providerStatus?: unknown; requestId?: unknown };
    };
    rtHost.emitCompactionDiagnostic("compaction_failure", requestId, {
      provider: rtHost.provider.id,
      model: rtHost.provider.modelId,
      reason,
      ...(typeof candidate.code === "string" ? { errorCode: candidate.code } : {}),
      ...(typeof candidate.details?.providerStatus === "number"
        ? { httpStatus: candidate.details.providerStatus }
        : {}),
      ...(typeof candidate.details?.requestId === "string"
        ? { upstreamRequestId: candidate.details.requestId }
        : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(rtHost.compactionDiagnosticBudget ?? {}),
      ...extra,
    });
  
}

export async function compactManuallyImpl(rtHost: RuntimeHost): Promise<void> {
    if (rtHost.disposed) throw new Error("runtime disposed");
    if (rtHost.agent.state.isStreaming || rtHost.compactionInProgress) {
      throw Object.assign(new Error("session already has an active turn"), {
        errorCode: "AGENT_BUSY",
      });
    }
    try {
      const ok = await rtHost.runCompaction("manual", false);
      if (!ok) {
        throw Object.assign(new Error("context compaction failed"), {
          errorCode: "CONTEXT_COMPACTION_FAILED",
        });
      }
    } finally {
      if (rtHost.agentActivity?.phase === "compacting") rtHost.clearAgentActivity();
    }
  
}

export function automaticCompactionNeededImpl(rtHost: RuntimeHost, additionalMessages: AgentMessage[] = []): boolean {
    const context = rtHost.liveSessionContext();
    const messages = [...context.messages, ...additionalMessages];
    const budget = rtHost.contextBudget(messages);
    return (
      rtHost.compactionEnabled &&
      budget.tokens >= automaticCompactionThresholdFor(budget)
    );
  
}

export function automaticCompactionWouldExceedHardLimitImpl(rtHost: RuntimeHost, additionalMessages: AgentMessage[] = []): boolean {
    const context = rtHost.liveSessionContext();
    const messages = [...context.messages, ...additionalMessages];
    const budget = rtHost.contextBudget(messages);
    return budget.tokens >= budget.hardLimit;
  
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
export function codexShapedPreparationImpl(rtHost: RuntimeHost, preparation: CompactionPreparation, retainedUserTokens: number, retentionMode: CompactionRetentionMode): ShapedPreparation {
    // pi 0.84 replays a previous checkpoint's `retainedTail` as virtual entries
    // at the head of the compactable range, so those messages already arrive in
    // `preparation` — prepending them again (which is what this had to do while
    // pi walked back to `firstKeptEntryId` instead) would duplicate every one.
    const messagesToSummarize = [
      ...preparation.messagesToSummarize,
      ...preparation.turnPrefixMessages,
      ...preparation.retainedTail,
    ];
    // pi records file operations for `messagesToSummarize` and, on a split
    // turn, `turnPrefixMessages`. The tail is summarized too — including the
    // suffix a split left uncollected — so copy the sets and record it there.
    // The sets pi returned stay unchanged.
    const fileOps: CompactionPreparation["fileOps"] = {
      read: new Set(preparation.fileOps.read),
      written: new Set(preparation.fileOps.written),
      edited: new Set(preparation.fileOps.edited),
    };
    for (const message of preparation.retainedTail) {
      collectMessageFileOperations(message, fileOps);
    }
    const latestUser = messagesToSummarize
      .filter((message): message is UserMessage => message.role === "user")
      .at(-1);
    const candidates =
      retentionMode === "active_turn" && latestUser ? [latestUser] : [];
    return {
      ...preparation,
      firstKeptEntryId: rtHost.fullEntries.at(-1)?.id,
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
      retainedTail: selectRetainedUserMessages(candidates, retainedUserTokens),
      fileOps,
    };
  
}
