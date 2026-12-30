// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import type { AgentActivityError } from "@pi-desktop/shared";
import { checkpointGeneration } from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import { isRecord } from "./agent-messages.js";
import { removeTrailingAssistantMessages } from "./system-transcript.js";
import { delayWithAbort, PROVIDER_RATE_LIMIT_MAX_RETRIES, PROVIDER_TRANSIENT_MAX_RETRIES, isTransientProviderRetryCode, providerRateLimitDelayMs, providerSetupRetryDelayMs } from "./provider-retry.js";
import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import { explainsProviderFetchFailure, withProviderFetchFailure, type ProviderFetchFailure } from "./provider-transport-recovery.js";
import { PROGRESS_TURN_NUDGE, SILENT_TURN_NUDGE } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "activeCompaction" | "activeProviderRetryAttempt" | "agent" | "allowSilentCompletion" | "compactionAborted" | "disposed" | "infiniteProviderRetry" | "mutationFailureCounts" | "mutationRecoveryGraces" | "overflowRecoveryAttempted" | "overflowRecoveryInProgress" | "pendingMutationTermination" | "pendingOverflow" | "pendingProgressTurnRerun" | "pendingProviderRetry" | "pendingSilentTurnRerun" | "progressTurnRerunAttempted" | "progressTurnRerunInProgress" | "providerFetchFailure" | "providerRateLimitRetryAttempt" | "providerRequestBytes" | "providerRequestMessages" | "providerResponseStatus" | "providerRetryAbort" | "providerRetryHeaders" | "providerRetryInProgress" | "providerTransientRetryAttempt" | "providerTransportHealth" | "requestStartedAt" | "sessionId" | "silentTurnRerunAttempted" | "silentTurnRerunInProgress" | "suppressOverflowRunEnd" | "suppressProgressTurnRunEnd" | "suppressProviderRetryRunEnd" | "suppressSilentTurnRunEnd" | "turnHadError" | "agentSystemPromptContent" | "clearMutationRecovery" | "emit" | "finalizeCurrentAssistant" | "rerunProgressOnlyTurn" | "rerunSilentTurn" | "retryActivityError" | "retryPendingProviderFailure" | "runCompaction" | "setAgentActivity" | "setAgentMessages" | "setAgentSystemPrompt" | "terminateParentTurn" | "waitForIdleAndSteering">;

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
export async function runPendingRecoveriesImpl(rtHost: RuntimeHost): Promise<boolean> {
    while (
      rtHost.pendingProviderRetry ||
      rtHost.pendingOverflow ||
      rtHost.pendingSilentTurnRerun ||
      rtHost.pendingProgressTurnRerun
    ) {
      if (rtHost.pendingProviderRetry) {
        await rtHost.retryPendingProviderFailure();
        continue;
      }
      if (rtHost.pendingOverflow) {
        rtHost.pendingOverflow = false;
        rtHost.suppressOverflowRunEnd = false;
        rtHost.overflowRecoveryAttempted = true;
        rtHost.overflowRecoveryInProgress = true;
        try {
          const messages = removeTrailingAssistantMessages(rtHost.agent.state.messages);
          rtHost.setAgentMessages(messages);
          const compacted = await rtHost.runCompaction(
            "overflow",
            true,
            "active_turn",
          );
          if (!compacted) {
            rtHost.terminateParentTurn();
            if (rtHost.compactionAborted) {
              // The user stopped the turn while the checkpoint was being written.
              // That is an aborted turn, not a compaction failure: close it the
              // way a stopped stream closes, with no error row.
              rtHost.finalizeCurrentAssistant("aborted");
              rtHost.emit({ type: "turn_end" });
              rtHost.emit({ type: "agent_end", messageIds: [] });
              return false;
            }
            const error = {
              code: "CONTEXT_COMPACTION_FAILED",
              message: "Context overflow recovery could not create a checkpoint",
              retriable: false,
            } satisfies ReturnType<typeof classifyAgentError>;
            rtHost.finalizeCurrentAssistant("error", error);
            rtHost.emit({ type: "error", error });
            return false;
          }
          rtHost.turnHadError = false;
          rtHost.requestStartedAt = Date.now();
          await rtHost.agent.continue();
          await rtHost.waitForIdleAndSteering();
        } finally {
          rtHost.overflowRecoveryInProgress = false;
        }
        continue;
      }
      if (rtHost.pendingSilentTurnRerun) {
        await rtHost.rerunSilentTurn();
        continue;
      }
      await rtHost.rerunProgressOnlyTurn();
    }
    return true;
  
}

export async function retryPendingProviderFailureImpl(rtHost: RuntimeHost): Promise<void> {
    if (!rtHost.pendingProviderRetry) return;
    const retryError = rtHost.pendingProviderRetry;
    // Fall back to the budget the error actually draws from. Hardcoding 1 here
    // under-reported `retryAttempt` once non-429 failures gained a multi-attempt
    // budget, so a third 502 was diagnosed as if it were the first.
    const retryAttempt =
      rtHost.activeProviderRetryAttempt ||
      (retryError.code === "PROVIDER_RATE_LIMITED"
        ? rtHost.providerRateLimitRetryAttempt
        : rtHost.providerTransientRetryAttempt || 1);
    rtHost.activeProviderRetryAttempt = retryAttempt;
    rtHost.pendingProviderRetry = undefined;

    // A failed stream can be represented by more than one trailing assistant
    // message after a tool round. Compaction may already have replaced the
    // failed assistant with a summary or retained user message, so an
    // assistant tail is optional. Remove any failed suffix before continuing;
    // pi-agent-core rejects an assistant-terminated transcript.
    const messages = removeTrailingAssistantMessages(rtHost.agent.state.messages);
    rtHost.setAgentMessages(messages);

    rtHost.providerRetryInProgress = true;
    rtHost.requestStartedAt = Date.now();
    rtHost.providerRetryAbort = new AbortController();
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              retryAttempt || rtHost.providerRateLimitRetryAttempt,
              rtHost.providerRetryHeaders,
            )
          : // The same 1s/2s/4s/8s schedule as a setup retry, so a fault that
            // moves between phases keeps one predictable rhythm. A
            // server-stated delay still wins outright.
            providerSetupRetryDelayMs(
              retryAttempt,
              undefined,
              rtHost.providerRetryHeaders,
            );
      rtHost.setAgentActivity({
        phase: "retrying",
        since: Date.now(),
        attempt: retryAttempt,
        ...(rtHost.infiniteProviderRetry ? { infinite: true } : {}),
        retryDelayMs: delayMs,
        error: rtHost.retryActivityError(retryError),
      });
      await delayWithAbort(delayMs, rtHost.providerRetryAbort.signal);
      if (rtHost.disposed) throw new Error("runtime disposed");
      // The failed attempt has already finished. Only its lifecycle events
      // are suppressed; the retry must close the visible run normally.
      rtHost.suppressProviderRetryRunEnd = false;
      await rtHost.agent.continue();
      await rtHost.waitForIdleAndSteering();
    } finally {
      rtHost.providerRetryAbort = undefined;
      rtHost.activeProviderRetryAttempt = 0;
      rtHost.providerRetryInProgress = false;
      rtHost.suppressProviderRetryRunEnd = false;
    }
  
}

export function providerErrorWithDiagnosticsImpl(rtHost: RuntimeHost, error: ReturnType<typeof classifyAgentError>, phase: "request" | "stream", providerWaitMs?: number, streamMs?: number): ReturnType<typeof classifyAgentError> {
    // Local preparation never reached the provider: keep its phase and cause
    // instead of attaching stale HTTP status or a synthetic stream phase.
    if (error.details?.origin === "local") return error;
    const explained = withProviderFetchFailure(error, rtHost.providerFetchFailure);
    const existingDetails = explained.details ?? {};
    const retryAttempt = error.code === "PROVIDER_RATE_LIMITED"
      ? rtHost.providerRateLimitRetryAttempt
      : isTransientProviderRetryCode(error.code) ? rtHost.providerTransientRetryAttempt : 0;
    // A capture exists only for an attempt that rejected before any response, so
    // it is also the honest phase: whatever the message lifecycle that surfaced
    // the failure looks like, this request never reached the provider, and
    // pi-agent-core's synthetic `message_start` must not read as a started
    // stream (issue #234).
    const captured =
      rtHost.providerFetchFailure !== undefined &&
      explainsProviderFetchFailure(error.code)
        ? rtHost.providerFetchFailure
        : undefined;
    return {
      ...explained,
      details: {
        ...existingDetails,
        phase: captured ? "request" : phase,
        // Correlation for a failure that produced no response to inspect: how
        // much context and how many bytes the attempt carried, and which
        // compaction generation the session was on (issue #234). Counts, flags
        // and sizes only — never message content.
        ...(rtHost.providerRequestMessages !== undefined
          ? { requestMessages: rtHost.providerRequestMessages }
          : {}),
        ...(rtHost.providerRequestBytes !== undefined
          ? { requestBytes: rtHost.providerRequestBytes }
          : {}),
        ...(rtHost.activeCompaction
          ? {
              compactionGeneration: checkpointGeneration(
                rtHost.activeCompaction.details,
              ),
            }
          : {}),
        ...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
        ...(streamMs !== undefined ? { streamMs } : {}),
        ...(rtHost.providerResponseStatus !== undefined &&
        existingDetails.providerStatus === undefined
          ? { providerStatus: rtHost.providerResponseStatus }
          : {}),
        ...(retryAttempt > 0 ? { retryAttempt } : {}),
      },
    };
  
}

/**
   * Claim a retry without exposing an intermediate error to the user. Rate
   * limits use one shared ten-retry budget across request setup and stream
   * recovery. Other transient failures — upstream gateway 5xx, dropped sockets,
   * timeouts, truncated streams — share their own bounded budget across both
   * phases, so a flapping gateway is retried instead of surfacing an error
   * after a single attempt.
   */
export function claimProviderRetryImpl(rtHost: RuntimeHost, error: ReturnType<typeof classifyAgentError>, phase: "request" | "stream"): number | undefined {
    if (!error.retriable || error.details?.origin === "local") return undefined;
    const infinite = rtHost.infiniteProviderRetry;
    if (error.code === "PROVIDER_RATE_LIMITED") {
      if (
        !infinite &&
        rtHost.providerRateLimitRetryAttempt >=
        PROVIDER_RATE_LIMIT_MAX_RETRIES
      ) {
        return undefined;
      }
      const attempt = ++rtHost.providerRateLimitRetryAttempt;
      rtHost.activeProviderRetryAttempt = attempt;
      return attempt;
    }

    // Request setup and stream delivery share this counter. An upstream
    // gateway that fails before headers on one attempt and mid-stream on the
    // next must not multiply the budget or reset it by changing phase.
    void phase;
    if (!isTransientProviderRetryCode(error.code)) return undefined;
    if (
      !infinite &&
      rtHost.providerTransientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES
    ) {
      return undefined;
    }
    const attempt = ++rtHost.providerTransientRetryAttempt;
    rtHost.activeProviderRetryAttempt = attempt;
    return attempt;
  
}

/**
   * Clear the per-run recovery state that every entry point driving the agent
   * loop must start from. Each recovery arms itself mid-run by setting a
   * `pending*` flag and suppressing that run's end events; a flag left behind
   * suppresses the *next* run's `turn_end` and `agent_end` instead, so the
   * following turn ends invisibly even though nothing went wrong in it.
   */
export function resetRunRecoveryStateImpl(rtHost: RuntimeHost): void {
    rtHost.pendingOverflow = false;
    rtHost.overflowRecoveryAttempted = false;
    rtHost.overflowRecoveryInProgress = false;
    rtHost.suppressOverflowRunEnd = false;
    rtHost.pendingProviderRetry = undefined;
    rtHost.providerTransientRetryAttempt = 0;
    rtHost.providerRateLimitRetryAttempt = 0;
    rtHost.providerRetryHeaders = undefined;
    rtHost.providerFetchFailure = undefined;
    rtHost.providerTransportHealth.reset();
    rtHost.activeProviderRetryAttempt = 0;
    rtHost.providerRetryInProgress = false;
    rtHost.suppressProviderRetryRunEnd = false;
    rtHost.pendingSilentTurnRerun = false;
    rtHost.silentTurnRerunAttempted = false;
    rtHost.allowSilentCompletion = false;
    rtHost.silentTurnRerunInProgress = false;
    rtHost.suppressSilentTurnRunEnd = false;
    rtHost.pendingProgressTurnRerun = false;
    rtHost.progressTurnRerunAttempted = false;
    rtHost.progressTurnRerunInProgress = false;
    rtHost.suppressProgressTurnRunEnd = false;
    rtHost.providerRetryAbort?.abort();
    rtHost.providerRetryAbort = undefined;
    rtHost.clearMutationRecovery("parent");
    rtHost.pendingMutationTermination = undefined;
    rtHost.turnHadError = false;
  
}

/**
   * Re-run the request that came back silent, once, with SILENT_TURN_NUDGE
   * appended. The nudge goes on `agent.state.systemPrompt` rather than through
   * `prepareNextTurn`, because that hook only shapes turns inside a live run
   * and this run has already ended; `continue()` rebuilds its context from
   * state. It is restored afterwards unless a path-scoped instruction reload
   * rewrote the prompt in the meantime — that rebuild is newer, so it wins.
   */
export async function rerunSilentTurnImpl(rtHost: RuntimeHost): Promise<void> {
    if (!rtHost.pendingSilentTurnRerun) return;
    rtHost.pendingSilentTurnRerun = false;
    rtHost.suppressSilentTurnRunEnd = false;

    // agentLoopContinue refuses a transcript ending in an assistant message,
    // and this one carries nothing worth resending anyway.
    const messages = removeTrailingAssistantMessages(rtHost.agent.state.messages);
    rtHost.setAgentMessages(messages);

    const promptBefore = rtHost.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${SILENT_TURN_NUDGE}`;
    rtHost.setAgentSystemPrompt(promptWithNudge);
    rtHost.silentTurnRerunInProgress = true;
    rtHost.requestStartedAt = Date.now();
    rtHost.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (rtHost.disposed) throw new Error("runtime disposed");
      await rtHost.agent.continue();
      await rtHost.waitForIdleAndSteering();
    } finally {
      if (rtHost.agentSystemPromptContent() === promptWithNudge) {
        rtHost.setAgentSystemPrompt(promptBefore);
      }
      rtHost.silentTurnRerunInProgress = false;
      rtHost.suppressSilentTurnRunEnd = false;
    }
  
}

/**
   * Continue once after an autonomous progress-only assistant message
   * (text, no toolCall). Mirrors `rerunSilentTurn` but keeps the visible
   * text and only appends PROGRESS_TURN_NUDGE (#43).
   */
export async function rerunProgressOnlyTurnImpl(rtHost: RuntimeHost): Promise<void> {
    if (!rtHost.pendingProgressTurnRerun) return;
    rtHost.pendingProgressTurnRerun = false;
    rtHost.suppressProgressTurnRunEnd = false;

    // pi-agent-core refuses `continue()` when the transcript ends in an
    // assistant message. The progress text is already visible in the reused
    // bubble, so it must not be sent back as model context.
    const messages = removeTrailingAssistantMessages(rtHost.agent.state.messages);
    rtHost.setAgentMessages(messages);

    const promptBefore = rtHost.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${PROGRESS_TURN_NUDGE}`;
    rtHost.setAgentSystemPrompt(promptWithNudge);
    rtHost.progressTurnRerunInProgress = true;
    rtHost.requestStartedAt = Date.now();
    rtHost.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (rtHost.disposed) throw new Error("runtime disposed");
      rtHost.suppressProgressTurnRunEnd = false;
      await rtHost.agent.continue();
      await rtHost.waitForIdleAndSteering();
    } finally {
      if (rtHost.agentSystemPromptContent() === promptWithNudge) {
        rtHost.setAgentSystemPrompt(promptBefore);
      }
      rtHost.progressTurnRerunInProgress = false;
      rtHost.suppressProgressTurnRunEnd = false;
    }
  
}

export function retryActivityErrorImpl(rtHost: RuntimeHost, error: ReturnType<typeof classifyAgentError>): AgentActivityError {
    const detailStatus = isRecord(error.details)
      ? error.details.providerStatus
      : undefined;
    const detailNetworkCode = isRecord(error.details)
      ? error.details.networkCode
      : undefined;
    const providerStatus =
      typeof detailStatus === "number"
        ? detailStatus
        : rtHost.providerResponseStatus;
    return {
      code: error.code,
      message: error.message,
      ...(typeof providerStatus === "number" ? { providerStatus } : {}),
      // While the turn is still retrying, the transport errno is the only thing
      // that tells a DNS failure from a TLS failure from a dropped socket; the
      // localized summary cannot (issue #234).
      ...(typeof detailNetworkCode === "string"
        ? { networkCode: detailNetworkCode }
        : {}),
    };
  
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
export function recoverProviderTransportImpl(rtHost: RuntimeHost, failure: ProviderFetchFailure): void {
    if (!rtHost.providerTransportHealth.observeFailure(failure)) return;
    const result = rebuildNodeNetworkTransport();
    process.stderr.write(
      `[agent-runtime] provider transport ${
        result.rebuilt ? "rebuilt after" : "rebuild skipped within throttling for"
      } a ${failure.category} failure (session=${rtHost.sessionId} route=${result.route})\n`,
    );
  
}

export function clearMutationRecoveryImpl(rtHost: RuntimeHost, owner: string): void {
    const prefix = `${owner}\0`;
    for (const key of rtHost.mutationFailureCounts.keys()) {
      if (key.startsWith(prefix)) rtHost.mutationFailureCounts.delete(key);
    }
    for (const key of rtHost.mutationRecoveryGraces) {
      if (key.startsWith(prefix)) rtHost.mutationRecoveryGraces.delete(key);
    }
  
}
