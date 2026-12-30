// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { randomUUID } from "node:crypto";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Usage } from "@earendil-works/pi-ai";
import type { ContextCompactionFallback, ContextCompactionReason, ContextCompactionRecord } from "@pi-desktop/shared";
import { checkpointGeneration, contextCompactionMark } from "@pi-desktop/shared";
import { isRecord, nowIso, timestampMs, toJsonValue } from "./agent-messages.js";
import { buildSessionContext } from "./session-context.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import { admitCheckpoint } from "./compaction-admission.js";
import type { CompactionEntry, Entry } from "./pi-runtime-types.js";
import { systemTranscriptCheckpoint } from "./system-transcript.js";
import { automaticCompactionThresholdFor, retainedUserMessageBudget, type ContextBudget } from "./context-budget.js";
import { harvestRetainedReasoning, type ReasoningReplayIdentity } from "./reasoning-replay.js";
import { compactionSummaryOutputBudget } from "./compaction-summary-input.js";
import { CONTEXT_ROLLOVER_SUMMARY, retainedTailForContext } from "./runtime-support.js";
import type { CheckpointBuild, CheckpointBuildSuccess, CheckpointPersistResult, CompactionRetentionMode, CompactionStrategy, ShapedPreparation } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "activeCompaction" | "agent" | "compactionDiagnosticBudget" | "compactionStrategy" | "contextFallbackReminderClaimed" | "contextReminderClaimed" | "fullEntries" | "host" | "model" | "provider" | "sessionId" | "systemJournal" | "buildRolloverCheckpoint" | "checkpointDetails" | "checkpointDetailsWithGeneration" | "contextBudget" | "createCheckpoint" | "emit" | "emitCompactionFailure" | "emitCompactionFailureDiagnostic" | "entriesWithCompaction" | "fitSummaryInputToBudget" | "generateChunkedCompaction" | "generateCompaction" | "liveSessionContext" | "persistCheckpoint" | "planSummaryRequests" | "prepareCompactionInput" | "reasoningReplayIdentity" | "recoverCompactionFailure" | "retainedReasoningForCheckpoint" | "retainedUserMessageBudget">;

/**
   * Produce a checkpoint without touching the session: no persistence, no
   * `activeCompaction` mutation, no events. Keeping generation separate from
   * installation is what lets a failed build fall through to the retained-tail
   * recovery path without having already changed the session.
   */
export async function buildCheckpointImpl(rtHost: RuntimeHost, signal: AbortSignal, retentionMode: CompactionRetentionMode): Promise<CheckpointBuild> {
    rtHost.compactionDiagnosticBudget = undefined;
    const entries = rtHost.entriesWithCompaction();
    const context = buildSessionContext(entries, rtHost.reasoningReplayIdentity());
    const budget = rtHost.contextBudget(context.messages);
    const preparation = rtHost.prepareCompactionInput(
      entries,
      budget,
      rtHost.retainedUserMessageBudget(budget),
      retentionMode,
    );
    if (!preparation.ok || !preparation.value) {
      rtHost.emitCompactionFailureDiagnostic(
        randomUUID(),
        preparation.ok ? "no_new_history" : "summary_budget",
        undefined,
        preparation.ok ? "No new context is available to compact" : preparation.error,
        {
          requestShape: "not_sent",
          hardLimit: budget.hardLimit,
          outputBudget: compactionSummaryOutputBudget({
            requestHeadroom: budget.requestHeadroom,
            modelMaxTokens: rtHost.model.maxTokens,
          }),
          plannedChunks: 0,
        },
      );
      return {
        ok: false,
        entries,
        budget,
        message: preparation.ok
          ? "No new context is available to compact"
          : preparation.error.message,
        failureReason: "no_new_history",
        recoverable: true,
      };
    }

    if (rtHost.compactionStrategy === "fresh_window") {
      return rtHost.buildRolloverCheckpoint(entries, budget, preparation.value);
    }

    const summaryInput = rtHost.fitSummaryInputToBudget(preparation.value, budget);
    // No single prompt fits. The range is summarized in chunks instead of giving
    // up on the model: only a range that cannot be planned at all — empty, or
    // needing more requests than the planner allows — still falls back (#827).
    const chunks = summaryInput
      ? undefined
      : rtHost.planSummaryRequests(preparation.value, budget);
    rtHost.compactionDiagnosticBudget = {
      hardLimit: budget.hardLimit,
      outputBudget: compactionSummaryOutputBudget({
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: rtHost.model.maxTokens,
      }),
      plannedChunks: chunks?.length ?? 1,
    };
    if (!summaryInput && !chunks) {
      rtHost.emitCompactionFailureDiagnostic(
        randomUUID(),
        "summary_budget",
        preparation.value.tokensBefore,
        "Compaction summary input exceeds the safe model budget",
        {
          requestShape: "not_sent",
          hardLimit: budget.hardLimit,
          outputBudget: compactionSummaryOutputBudget({
            requestHeadroom: budget.requestHeadroom,
            modelMaxTokens: rtHost.model.maxTokens,
          }),
          plannedChunks: 0,
        },
      );
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: "Compaction summary input exceeds the safe model budget",
        failureReason: "summary_budget",
        recoverable: true,
      };
    }

    let result: Awaited<ReturnType<typeof compact>>;
    try {
      result = summaryInput
        ? await rtHost.generateCompaction(summaryInput, signal)
        : await rtHost.generateChunkedCompaction(
            preparation.value,
            chunks!,
            signal,
          );
    } catch (error) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: error instanceof Error ? error.message : String(error),
        failureReason: "summary_provider",
        recoverable: !signal.aborted,
      };
    }
    if (!result.ok) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: preparation.value.tokensBefore,
        message: result.error.message,
        failureReason: "summary_provider",
        recoverable: result.error.code !== "aborted",
      };
    }

    const throughMessageId = rtHost.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      return {
        ok: false,
        entries,
        budget,
        preparation: preparation.value,
        tokensBefore: result.value.tokensBefore,
        message: "Compaction has no durable transcript boundary",
        recoverable: false,
      };
    }
    return {
      ok: true,
      entries,
      budget,
      preparation: preparation.value,
      checkpoint: rtHost.createCheckpoint(
        preparation.value,
        throughMessageId,
        result.value.summary,
        result.value.usage,
        {
          ...(isRecord(result.value.details) ? result.value.details : {}),
          strategy: "summary" satisfies CompactionStrategy,
          retainedTailMode: retentionMode,
          ...rtHost.retainedReasoningForCheckpoint(preparation.value),
        },
      ),
    };
  
}

/**
   * Roll the context over without summarizing it, the way Codex's token-budget
   * compaction does. No model request, so nothing here can fail on the provider
   * and the ADR 0049 summary fallback has nothing to catch. The rest of the
   * lifecycle is shared with the summary family: this still produces a durable
   * checkpoint, a `compaction_end`, and everything the user sees.
   */
export function buildRolloverCheckpointImpl(rtHost: RuntimeHost, entries: Entry[], budget: ContextBudget, preparation: ShapedPreparation): CheckpointBuild {
    const throughMessageId = rtHost.fullEntries.at(-1)?.id;
    if (!throughMessageId) {
      return {
        ok: false,
        entries,
        budget,
        preparation,
        tokensBefore: preparation.tokensBefore,
        message: "Compaction has no durable transcript boundary",
        recoverable: false,
      };
    }
    // Codex clears history outright. Retaining nothing is the point of this
    // family: it buys the whole window back instead of a summary's worth.
    const rollover: ShapedPreparation = { ...preparation, retainedTail: [] };
    return {
      ok: true,
      entries,
      budget,
      preparation: rollover,
      checkpoint: rtHost.createCheckpoint(
        rollover,
        throughMessageId,
        CONTEXT_ROLLOVER_SUMMARY,
        undefined,
        {
          ...rtHost.checkpointDetails(rollover),
          strategy: "fresh_window" satisfies CompactionStrategy,
          retainedTailMode: "completed_turn" satisfies CompactionRetentionMode,
        },
      ),
    };
  
}

export function createCheckpointImpl(rtHost: RuntimeHost, preparation: ShapedPreparation, throughMessageId: string, summary: string, usage?: Usage, details?: unknown): ContextCompactionRecord {
    return {
      id: randomUUID(),
      summary,
      firstKeptMessageId: preparation.firstKeptEntryId,
      throughMessageId,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: rtHost.checkpointDetailsWithGeneration(details),
      providerId: rtHost.provider.id,
      modelId: rtHost.provider.modelId,
      createdAt: nowIso(),
    };
  
}

/**
   * Stamp the checkpoint with its generation so the context inspector can show
   * how many times a session has been compacted. A non-object `details` value
   * is nested rather than dropped: it belongs to whoever produced it.
   */
export function checkpointDetailsWithGenerationImpl(rtHost: RuntimeHost, details: unknown): unknown {
    const base =
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : details === undefined
          ? {}
          : { value: details };
    return {
      ...base,
      generation: rtHost.activeCompaction
        ? checkpointGeneration(rtHost.activeCompaction.details) + 1
        : 1,
    };
  
}

export function checkpointDetailsImpl(rtHost: RuntimeHost, preparation: ShapedPreparation) {
    return {
      readFiles: [...preparation.fileOps.read].sort(),
      modifiedFiles: [
        ...new Set([
          ...preparation.fileOps.written,
          ...preparation.fileOps.edited,
        ]),
      ].sort(),
    };
  
}

export async function persistCheckpointImpl(rtHost: RuntimeHost, checkpoint: ContextCompactionRecord, reason: ContextCompactionReason, willRetry: boolean, fallback?: ContextCompactionFallback): Promise<CheckpointPersistResult> {
    const systemMessage = systemTranscriptCheckpoint(rtHost.agent.state.messages);
    checkpoint = {
      ...checkpoint,
      details: { ...(isRecord(checkpoint.details) ? checkpoint.details : {}), ...(systemMessage ? { systemMessageJson: JSON.stringify(systemMessage) } : {}) },
    };
    const beforeBudget = rtHost.contextBudget(rtHost.liveSessionContext().messages);
    const compactedBudget = rtHost.contextBudget(
      rtHost.liveSessionContext(checkpoint).messages,
    );
    const admission = admitCheckpoint({
      reason,
      before: beforeBudget.tokens,
      after: compactedBudget.tokens,
      hardLimit: compactedBudget.hardLimit,
      autoThreshold: automaticCompactionThresholdFor(compactedBudget),
    });
    if (!admission.ok) {
      return "oversized";
    }
    // The composer would otherwise keep showing the last pre-compaction
    // request's usage until another request reports one (#2015). The estimate
    // rides in the opaque details so it survives a reload like the generation.
    checkpoint = {
      ...checkpoint,
      details: {
        ...(isRecord(checkpoint.details) ? checkpoint.details : {}),
        contextTokens: compactedBudget.tokens,
      },
    };
    try {
      await rtHost.host.call("session.appendCompaction", {
        sessionId: rtHost.sessionId,
        compaction: checkpoint,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rtHost.emitCompactionFailure(reason, checkpoint.tokensBefore, message);
      return "failed";
    }

    rtHost.activeCompaction = checkpoint;
    // A new window means both reminders are available again, matching Codex
    // resetting its `claim_*` flags when the context window turns over.
    rtHost.contextReminderClaimed = false;
    rtHost.contextFallbackReminderClaimed = false;
    rtHost.agent.state.messages = rtHost.liveSessionContext().messages;
    for (const message of rtHost.agent.state.messages) {
      if (message.role === "system") rtHost.systemJournal.remember(message, checkpoint.id);
    }
    rtHost.emit({
      type: "compaction_end",
      reason,
      ok: true,
      tokensBefore: checkpoint.tokensBefore,
      firstKeptMessageId: checkpoint.firstKeptMessageId,
      willRetry,
      ...(fallback ? { fallback } : {}),
      mark: contextCompactionMark(checkpoint),
    });
    return "persisted";
  
}

/**
   * Install an already-generated checkpoint on the blocking path. The budget
   * recheck inside `persistCheckpoint` runs against the current transcript, so
   * a checkpoint built earlier is still validated against what it would
   * actually produce now.
   */
export async function installCheckpointImpl(rtHost: RuntimeHost, build: CheckpointBuildSuccess, reason: ContextCompactionReason, willRetry: boolean, retentionMode: CompactionRetentionMode): Promise<boolean> {
    const persisted = await rtHost.persistCheckpoint(
      build.checkpoint,
      reason,
      willRetry,
    );
    if (persisted === "persisted" || persisted === "failed") {
      return persisted === "persisted";
    }
    return await rtHost.recoverCompactionFailure(
      build.entries,
      build.budget,
      reason,
      willRetry,
      build.preparation,
      "The checkpoint did not reduce context below the safe request budget",
      retentionMode,
      "checkpoint_oversized",
    );
  
}

/**
   * When the bound model requires DeepSeek-style reasoning replay, keep the
   * last few thinking turns inside opaque checkpoint details so post-compaction
   * context can echo real reasoning without restoring tool-call pairs (#296).
   */
export function retainedReasoningForCheckpointImpl(rtHost: RuntimeHost, preparation: ShapedPreparation): {
    retainedReasoning?: ReturnType<typeof harvestRetainedReasoning>;
  } {
    const compat = rtHost.model.compat as
      | { requiresReasoningContentOnAssistantMessages?: boolean }
      | undefined;
    if (!compat?.requiresReasoningContentOnAssistantMessages) return {};
    const retainedReasoning = harvestRetainedReasoning(
      preparation.messagesToSummarize,
    );
    return retainedReasoning.length > 0 ? { retainedReasoning } : {};
  
}

export function reasoningReplayIdentityImpl(rtHost: RuntimeHost): ReasoningReplayIdentity {
    const requiresCompletionsReasoningReplay =
      rtHost.model.api === "openai-completions" &&
      (
        rtHost.model.compat as
          | { requiresReasoningContentOnAssistantMessages?: boolean }
          | undefined
      )?.requiresReasoningContentOnAssistantMessages === true;
    return {
      api: rtHost.model.api,
      provider: rtHost.model.provider,
      model: rtHost.model.id,
      requiresCompletionsReasoningReplay,
    };
  
}

export function liveSessionContextImpl(rtHost: RuntimeHost, checkpoint: ContextCompactionRecord | undefined = rtHost.activeCompaction): { messages: AgentMessage[] } {
    return buildSessionContext(
      rtHost.entriesWithCompaction(checkpoint),
      rtHost.reasoningReplayIdentity(),
    );
  
}

export function entriesWithCompactionImpl(rtHost: RuntimeHost, checkpoint: ContextCompactionRecord | undefined = rtHost.activeCompaction): Entry[] {
    const entries: Entry[] = [...rtHost.fullEntries];
    if (!checkpoint) return entries;
    if (isRecord(checkpoint.details) && checkpoint.details.systemMessageJson) {
      rtHost.systemJournal.rememberCheckpoint(checkpoint.details.systemMessageJson);
    }
    const throughIndex = entries.findIndex(
      (entry) => entry.id === checkpoint.throughMessageId,
    );
    if (throughIndex < 0) return entries;
    const compactionEntry: CompactionEntry = {
      type: "compaction",
      id: checkpoint.id,
      seq: throughIndex + 1,
      parentId: checkpoint.throughMessageId,
      timestamp: timestampMs(checkpoint.createdAt),
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
      // pi 0.84 dereferences `retainedTail` unconditionally when it finds a
      // previous compaction entry, so a checkpoint restored without a usable
      // tail has to read as empty rather than absent.
      retainedTail:
        retainedTailForContext(checkpoint.retainedTail, checkpoint.details) ??
        [],
      details: toJsonValue(checkpoint.details),
      // Desktop-owned checkpoints are not pi extension-hook compactions.
      fromHook: false,
      usage: checkpoint.usage as Usage | undefined,
    };
    entries.splice(throughIndex + 1, 0, compactionEntry);
    // Inserting mid-path breaks the seq/position correspondence the rest of
    // this file maintains. Renumber into fresh objects: `this.fullEntries`
    // holds the live entries and must not be mutated through the copy.
    return entries.map((entry, seq) =>
      entry.seq === seq ? entry : { ...entry, seq },
    );
  
}
