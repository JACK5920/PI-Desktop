// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { settledDelegationMessage } from "./delegation-message.js";
import type { AgentActivityAgentPhase, AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { addUsage } from "@pi-desktop/shared";
import { isRecord, truncateTextWithMarker } from "./agent-messages.js";
import { extractReadFiles, isReadOnlyToolName } from "./delegation-history.js";
import { MAX_SUBAGENT_REPORT_CHARS, type SubagentRunResult } from "./subagent.js";
import { MAX_RETAINED_DELEGATIONS, delegateWorktreeNote, delegationSummary, waitingSubagentsActivity } from "./runtime-support.js";
import type { DelegateWorktreeSettlement, DelegationRecord, ToolStartEvent } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "acceptingSteering" | "agentActivity" | "appendedDelegationRowIds" | "delegateMutationTerminations" | "delegateToolCalls" | "delegationChains" | "delegationWaitTargets" | "delegations" | "disposed" | "host" | "runCancelled" | "sessionId" | "steeringWaitAbort" | "transcriptHistory" | "turnEpoch" | "turnHadError" | "turnSubagentUsage" | "workspaceRoot" | "abortRunningDelegations" | "appendDelegationRow" | "clearAgentActivity" | "clearMutationRecovery" | "emit" | "pendingCurrentTurnDelegations" | "pruneFinishedDelegations" | "publishDelegationSettlement" | "refreshDelegationWait" | "retainPendingSteering" | "runningDelegations" | "setAgentActivity" | "settleDelegateWorktree" | "settleDelegation" | "toolRowFromEnvelope" | "touchDelegationPhase">;

/** Records a settled run and wakes every TaskWait waiting on it. */
export function settleDelegationImpl(rtHost: RuntimeHost, record: DelegationRecord, result: SubagentRunResult): void {
    if (record.status !== "running") return;
    if (result.status === "aborted" && record.parentErrorInterrupted && !record.stopRequested) {
      const message = `The parent turn failed and interrupted this delegation. Continue it with Task(resume: "${record.delegationId}").`;
      result = {
        ...result,
        status: "failed",
        report: truncateTextWithMarker(`${message}\n\n${result.report}`, MAX_SUBAGENT_REPORT_CHARS, "\n[report truncated]\n"),
        error: { code: "SUBAGENT_PARENT_FAILED", message, resumeId: record.delegationId },
      };
    }
    record.status =
      record.stopRequested && result.status === "aborted"
        ? "stopped"
        : result.status;
    record.result = result;
    record.completedAt = Date.now();
    // Resolve before event publication or bookkeeping: none of those side
    // effects may strand TaskWait or the parent's idle auto-resume.
    record.resolveCompletion();
    try {
      if (result.usage) {
        rtHost.turnSubagentUsage = addUsage(rtHost.turnSubagentUsage, result.usage);
      }
      rtHost.delegationChains.settle(record.delegateSessionId, record.status);
      // An aborted call never sends `tool_end`, so a settled run drops whatever
      // its calls left behind rather than pinning those arguments for the session.
      for (const toolCallId of record.pendingToolCallIds ?? []) {
        rtHost.delegateToolCalls.delete(toolCallId);
        rtHost.delegateMutationTerminations.delete(toolCallId);
      }
      record.pendingToolCallIds = undefined;
      rtHost.publishDelegationSettlement(record);
    } catch {
      process.stderr.write(
        `[agent-runtime] delegation settlement side effect failed (session=${rtHost.sessionId} delegation=${record.delegationId})\n`,
      );
    } finally {
      rtHost.clearMutationRecovery(record.delegationId);
      rtHost.refreshDelegationWait();
      // The settlement reaches `TaskList` on its next read; nothing here may
      // touch the system prompt, which would invalidate the provider's prompt
      // cache mid-session (ADR 0337).
      rtHost.pruneFinishedDelegations();
    }
  
}

/** Shared cancellation path for TaskStop and explicit desktop controls. */
export async function stopSubagentsImpl(rtHost: RuntimeHost, ids: string[] = []) {
    const targets = ids.length
      ? [...new Set(ids)]
          .map((id) => rtHost.delegations.get(id))
          .filter(
            (record): record is DelegationRecord =>
              record !== undefined && record.status === "running",
          )
      : rtHost.runningDelegations();
    for (const record of targets) {
      record.stopRequested = true;
      record.abort();
    }
    // Cancellation is cooperative: bound the wait so a worker that ignores
    // abort cannot wedge the caller. Still-running workers are
    // explicitly returned as pending, never mislabeled as stopped.
    let stopTimeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(targets.map((record) => record.completion)),
      new Promise<void>((resolve) => {
        stopTimeout = setTimeout(resolve, 5_000);
      }),
    ]);
    if (stopTimeout !== undefined) clearTimeout(stopTimeout);
    const pending = targets.filter((record) => record.status === "running");
    const stopped = targets.filter((record) => record.status === "stopped");
    const settled = targets.filter(
      (record) => record.status !== "running" && record.status !== "stopped",
    );
    const text =
      targets.length === 0
        ? "No matching running subagents to stop."
        : pending.length > 0
          ? `Cancellation requested for ${targets.length} subagent${targets.length === 1 ? "" : "s"}; ${pending.length} have not confirmed termination and remain running.`
          : settled.length > 0
            ? `Cancellation settled for ${targets.length} subagent${targets.length === 1 ? "" : "s"}: ${stopped.length} stopped and ${settled.length} had already finished.`
            : `Stopped ${stopped.length} subagent${stopped.length === 1 ? "" : "s"}.`;
    return {
      content: [{ type: "text" as const, text }],
      details: {
        stopped: stopped.map(delegationSummary),
        ...(pending.length > 0
          ? { stopPending: pending.map(delegationSummary) }
          : {}),
        ...(settled.length > 0
          ? { settled: settled.map(delegationSummary) }
          : {}),
      },
    };
  
}

export function noteDelegationActivityImpl(rtHost: RuntimeHost, record: DelegationRecord, envelope: AgentEventEnvelope): void {
    record.lastActivityAt = Date.now();
    const event = envelope.event;
    if (event.type === "turn_start") {
      record.turns += 1;
      rtHost.touchDelegationPhase(record, "waiting-model");
      return;
    }
    if (event.type === "tool_start") {
      record.toolCalls += 1;
      rtHost.touchDelegationPhase(record, "tool", event.toolName);
      // The row a later `resume` replays needs the call's arguments, and
      // `tool_end` carries only the result (ADR 0279 §3).
      rtHost.delegateToolCalls.set(event.toolCallId, {
        name: event.toolName,
        args: (envelope.event as ToolStartEvent).args,
      });
      (record.pendingToolCallIds ??= new Set()).add(event.toolCallId);
      return;
    }
    if (event.type === "tool_end") {
      rtHost.touchDelegationPhase(record, "waiting-model");
      rtHost.appendDelegationRow(record, envelope, rtHost.toolRowFromEnvelope(envelope));
      // The call is finished; its arguments are no longer needed.
      rtHost.delegateToolCalls.delete(event.toolCallId);
      record.pendingToolCallIds?.delete(event.toolCallId);
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      rtHost.appendDelegationRow(record, envelope, event.message);
    }
    if (
      (event.type === "message_start" || event.type === "message_update") &&
      event.message.role === "assistant"
    ) {
      const thinking = Boolean(
        event.message.thinking?.trim() ||
          (event.type === "message_update" && event.deltaThinking),
      );
      const text = Boolean(
        event.message.content?.trim() ||
          (event.type === "message_update" && event.deltaText),
      );
      if (thinking && !text) rtHost.touchDelegationPhase(record, "thinking");
    }
  
}

/**
   * Keep `transcriptHistory` current with what a delegate produced, so a later
   * `Task.resume` in the same session replays the chain without waiting on
   * persistence (ADR 0276). A retried stream reuses the row id and appends once.
   */
export function appendDelegationRowImpl(rtHost: RuntimeHost, record: DelegationRecord, envelope: AgentEventEnvelope, row: UiMessage): void {
    const tagged: UiMessage = {
      ...row,
      parentToolCallId: envelope.parentToolCallId ?? row.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId ?? row.nestedParentToolCallId,
      agentName: envelope.agentName ?? row.agentName,
    };
    const key =
      tagged.role === "tool"
        ? `tool:${tagged.toolCallId ?? ""}`
        : `message:${tagged.id ?? ""}`;
    if (key.endsWith(":")) return;
    if (rtHost.appendedDelegationRowIds.has(key)) return;
    rtHost.appendedDelegationRowIds.add(key);
    rtHost.transcriptHistory.push(tagged);
    if (tagged.role === "tool" && isReadOnlyToolName(tagged.toolName ?? "")) {
      const { files, lineCount } = extractReadFiles([tagged]);
      rtHost.delegationChains.noteReads(record.delegateSessionId, files, lineCount);
    }
  
}

export function publishDelegationSettlementImpl(rtHost: RuntimeHost, record: DelegationRecord): void {
    if (!record.taskMessage) return;
    const original = record.taskMessage.toolResult;
    const details = isRecord(original) && isRecord(original.details) ? original.details : undefined;
    if (record.status === "running" && details?.modelId === record.modelId && details?.thinkingLevel === record.thinkingLevel) return;
    rtHost.emit(
      {
        type: "message_end",
        message: settledDelegationMessage(record.taskMessage, delegationSummary(record)),
      },
      record.taskTurnId,
    );
  
}

/**
   * Settle a delegate's worktree before its report is published: a completed
   * run is merged back into the session worktree, anything else is kept for a
   * resume. The outcome is appended to the report the parent reads.
   */
export async function finishDelegationImpl(rtHost: RuntimeHost, record: DelegationRecord, result: SubagentRunResult): Promise<void> {
    if (record.worktreeKey && record.status === "running") {
      const note = await rtHost.settleDelegateWorktree(
        record.worktreeKey,
        result.status === "completed",
        record.delegationId,
      );
      if (note) result = { ...result, report: result.report ? `${result.report}\n\n${note}` : note };
    }
    rtHost.settleDelegation(record, result);
  
}

/** Ask host-core to settle a delegate worktree; returns a report note. */
export async function settleDelegateWorktreeImpl(rtHost: RuntimeHost, worktreeKey: string, merge: boolean, delegationId: string): Promise<string> {
    const resume = `Task(resume: "${delegationId}")`;
    try {
      const { settlement } = await rtHost.host.call<{ settlement: DelegateWorktreeSettlement }>(
        "worktree.delegate.settle",
        { sessionId: rtHost.sessionId, delegationId: worktreeKey, merge },
      );
      return delegateWorktreeNote(settlement, resume);
    } catch (error) {
      return `Isolated worktree: merge-back failed (${
        error instanceof Error ? error.message : String(error)
      }); the subagent's changes are kept. Continue with ${resume} to retry.`;
    }
  
}

/**
   * Only inside an isolated session, and only for delegates that can edit
   * files (Write/Edit); Bash-only and read-only delegates share the session
   * worktree (ADR 0329, Q11).
   */
export function delegateNeedsWorktreeImpl(rtHost: RuntimeHost, toolNames: readonly string[]): boolean {
    return (
      rtHost.workspaceRoot !== undefined &&
      toolNames.some((name) => name === "Write" || name === "Edit")
    );
  
}

/** Cap retained history so a long session cannot grow the registry forever.
   * Finished records are dropped oldest-first; running ones never are. */
export function pruneFinishedDelegationsImpl(rtHost: RuntimeHost): void {
    const finished = [...rtHost.delegations.values()]
      .filter((record) => record.status !== "running")
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    const excess = finished.length - MAX_RETAINED_DELEGATIONS;
    for (const record of finished.slice(0, Math.max(0, excess))) {
      rtHost.delegations.delete(record.delegationId);
    }
  
}

export function touchDelegationPhaseImpl(rtHost: RuntimeHost, record: DelegationRecord, phase: AgentActivityAgentPhase, toolName?: string): void {
    const nextTool = toolName ?? record.lastToolName;
    if (record.lastPhase === phase && record.lastToolName === nextTool) return;
    record.lastPhase = phase;
    if (toolName) record.lastToolName = toolName;
    rtHost.refreshDelegationWait();
  
}

export function runningDelegationsImpl(rtHost: RuntimeHost): DelegationRecord[] {
    return [...rtHost.delegations.values()].filter(
      (record) => record.status === "running",
    );
  
}

export function currentTurnDelegationsImpl(rtHost: RuntimeHost): DelegationRecord[] {
    return rtHost.runningDelegations().filter(
      (record) => record.startedEpoch === rtHost.turnEpoch,
    );
  
}

export function abortDelegationsFromPreviousTurnsImpl(rtHost: RuntimeHost): void {
    for (const record of rtHost.runningDelegations()) {
      if (record.startedEpoch !== rtHost.turnEpoch) record.abort();
    }
  
}

export function beginDelegationWaitImpl(rtHost: RuntimeHost, targets: DelegationRecord[]): void {
    const running = targets.filter((record) => record.status === "running");
    if (running.length === 0) return;
    rtHost.delegationWaitTargets = targets;
    const since =
      rtHost.agentActivity?.phase === "waiting-subagents"
        ? rtHost.agentActivity.since
        : Date.now();
    rtHost.setAgentActivity(waitingSubagentsActivity(targets, since));
  
}

export function endDelegationWaitImpl(rtHost: RuntimeHost): void {
    rtHost.delegationWaitTargets = undefined;
    if (rtHost.agentActivity?.phase === "waiting-subagents") {
      rtHost.clearAgentActivity();
    }
  
}

export function refreshDelegationWaitImpl(rtHost: RuntimeHost): void {
    if (
      !rtHost.delegationWaitTargets ||
      rtHost.agentActivity?.phase !== "waiting-subagents"
    ) {
      return;
    }
    const running = rtHost.delegationWaitTargets.filter(
      (record) => record.status === "running",
    );
    if (running.length === 0) return;
    rtHost.setAgentActivity(
      waitingSubagentsActivity(
        rtHost.delegationWaitTargets,
        rtHost.agentActivity.since,
      ),
    );
  
}

/** D328 keeps the turn open on parent idle, not on a fatal parent error. */
export function keepTurnOpenForDelegatesImpl(rtHost: RuntimeHost): boolean {
    return (
      (rtHost.runningDelegations().length > 0 ||
        rtHost.pendingCurrentTurnDelegations().length > 0) &&
      !rtHost.runCancelled &&
      !rtHost.turnHadError
    );
  
}

/**
   * Parent fatal error: abort leftover delegates so the session can go idle
   * and Continue is not rejected as `AGENT_BUSY` (D352).
   */
export function terminateParentTurnImpl(rtHost: RuntimeHost): void {
    rtHost.turnHadError = true;
    rtHost.acceptingSteering = false;
    rtHost.steeringWaitAbort?.abort();
    rtHost.retainPendingSteering();
    rtHost.abortRunningDelegations(!rtHost.runCancelled && !rtHost.disposed);
    rtHost.delegationWaitTargets = undefined;
    rtHost.clearAgentActivity();
  
}

/**
   * Current-turn delegates whose report the parent has not seen yet: still
   * running, or settled before the parent idled and never read through
   * `TaskWait`. A delegate that finished in a few hundred milliseconds is
   * "done and unpublished", not "unfinished"; keying the idle resume on
   * running delegates alone dropped such reports (#226). Stopped and
   * aborted runs are not auto-delivered.
   */
export function pendingCurrentTurnDelegationsImpl(rtHost: RuntimeHost): DelegationRecord[] {
    return [...rtHost.delegations.values()].filter(
      (record) =>
        record.startedEpoch === rtHost.turnEpoch &&
        !record.reportDelivered &&
        record.status !== "stopped" &&
        record.status !== "aborted",
    );
  
}

/** Every delegation still working; a resume of one is a queueing attempt. */
export function runningDelegationIdsImpl(rtHost: RuntimeHost): Set<string> {
    return new Set(
      rtHost.runningDelegations().map((record) => record.delegationId),
    );
  
}

/** Abort every running delegation (user Stop, dispose, parent fatal error). */
export function abortRunningDelegationsImpl(rtHost: RuntimeHost, parentErrorInterrupted = false): void {
    for (const record of rtHost.runningDelegations()) {
      record.parentErrorInterrupted = parentErrorInterrupted;
      record.abort();
    }
  
}

/**
   * Resolve once `targetCompleted` of the targets are settled, or the deadline
   * passes, or the calling run aborts. Returns true on timeout/abort.
   * `deadline` null waits until they settle (D328 auto-resume).
   */
export function waitForDelegationsImpl(rtHost: RuntimeHost, targets: DelegationRecord[], targetCompleted: number, deadline: number | null, signal?: AbortSignal): Promise<boolean> {
    const settledCount = () =>
      targets.filter((record) => record.status !== "running").length;
    if (settledCount() >= targetCompleted) return Promise.resolve(false);
    if (signal?.aborted) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (timedOut: boolean) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(timedOut);
      };
      const check = () => {
        if (settledCount() >= targetCompleted) finish(false);
      };
      for (const record of targets) {
        if (record.status === "running") {
          record.completion.then(check);
        }
      }
      const onAbort = () => finish(true);
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer =
        deadline === null
          ? undefined
          : setTimeout(() => finish(true), Math.max(0, deadline - Date.now()));
    });
  
}
