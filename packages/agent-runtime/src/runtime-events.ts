// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { concreteResponseModel } from "./response-model.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { textToolCallDiagnostic } from "./text-tool-call.js";
import { randomUUID } from "node:crypto";
import { taskMessageSnapshot } from "./delegation-message.js";
import { type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { isContextOverflow, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { cumulativeDelta, hostedSearchFromMessage } from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import { captureAssistantProviderReplay, providerReplayForBubble } from "./assistant-provider-replay.js";
import { assistantContent, sameCommentaryBoundaries, isRecord, nowIso, timestampMs, usageFromPi } from "./agent-messages.js";
import { DEFAULT_CONTEXT_WINDOW } from "./provider-binding.js";
import { effectiveModelContextWindow } from "./output-cap.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import { classifyProviderError } from "./provider-retry.js";
import { compactionEnabled, estimateToolTokenUsage, estimateVisibleResponseOutputTokens, isProgressOnlyAssistantTurn, looksLikePseudoToolCall, messageRequestsTools } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "acceptingSteering" | "activeProviderRetryAttempt" | "activeToolCalls" | "agent" | "agentActivity" | "allowSilentCompletion" | "autonomousExecution" | "batchPlanner" | "compactionEnabled" | "currentAssistant" | "delegations" | "disposed" | "fullEntries" | "liveCommentary" | "model" | "overflowRecoveryAttempted" | "overflowRecoveryInProgress" | "pendingOverflow" | "pendingProgressTurnRerun" | "pendingProviderRetry" | "pendingSilentTurnRerun" | "pendingSteering" | "pendingUserMessageId" | "progressTurnRerunAttempted" | "progressTurnRerunInProgress" | "provider" | "providerRateLimitRetryAttempt" | "providerResponseStatus" | "providerRetryInProgress" | "providerTransientRetryAttempt" | "requestStartedAt" | "runCancelled" | "sessionId" | "silentTurnRerunAttempted" | "silentTurnRerunInProgress" | "steeringAdmission" | "steeringContinuation" | "streamStartedAt" | "suppressOverflowRunEnd" | "suppressProgressTurnRunEnd" | "suppressProviderRetryRunEnd" | "suppressSilentTurnRunEnd" | "toolCatalog" | "turnHadError" | "turnId" | "turnSubagentUsage" | "activateDeferredTools" | "activeTools" | "appendLiveEntry" | "applyHostedSearch" | "claimProviderRetry" | "clearAgentActivity" | "emit" | "forwardAgentEventToExtensions" | "getStatus" | "keepTurnOpenForDelegates" | "providerErrorWithDiagnostics" | "publishDelegationSettlement" | "recordContextCalibration" | "reportMutationTermination" | "retainPendingSteering" | "setAgentActivity" | "setAgentMessages" | "setAgentTools" | "terminateParentTurn">;

export async function handleAgentEventImpl(rtHost: RuntimeHost, event: AgentEvent) {
    rtHost.forwardAgentEventToExtensions(event);
    switch (event.type) {
      case "agent_start":
        if (rtHost.steeringContinuation) break;
        if (
          rtHost.providerRetryInProgress ||
          rtHost.overflowRecoveryInProgress ||
          rtHost.silentTurnRerunInProgress ||
          rtHost.progressTurnRerunInProgress
        ) {
          break;
        }
        rtHost.emit({ type: "agent_start" });
        break;
      case "turn_start":
        if (
          rtHost.providerRetryInProgress ||
          rtHost.overflowRecoveryInProgress ||
          rtHost.silentTurnRerunInProgress ||
          rtHost.progressTurnRerunInProgress
        ) {
          break;
        }
        rtHost.emit({ type: "turn_start" });
        break;
      case "message_start": {
        if (event.message.role === "assistant") {
          rtHost.clearAgentActivity();
          rtHost.streamStartedAt = Date.now();
          const content = assistantContent((event.message as any).content);
          const retryingAssistant =
            rtHost.providerRetryInProgress ||
            rtHost.overflowRecoveryInProgress ||
            rtHost.silentTurnRerunInProgress ||
            rtHost.progressTurnRerunInProgress
              ? rtHost.currentAssistant
              : undefined;
          const requestWaitMs =
            rtHost.requestStartedAt !== undefined
              ? Math.max(0, Date.now() - rtHost.requestStartedAt)
              : undefined;
          const cumulativeProviderWaitMs =
            requestWaitMs !== undefined ||
            retryingAssistant?.providerWaitMs !== undefined
              ? (retryingAssistant?.providerWaitMs ?? 0) + (requestWaitMs ?? 0)
              : undefined;
          const initialText =
            content.hasText && content.text.length > 0
              ? content.text
              : rtHost.progressTurnRerunInProgress || rtHost.overflowRecoveryInProgress
                ? retryingAssistant?.content ?? ""
                : content.text;
          rtHost.liveCommentary = initialText === content.text ? content.transcript : undefined;
          rtHost.currentAssistant = {
            id: retryingAssistant?.id ?? randomUUID(),
            role: "assistant",
            content: initialText,
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            createdAt: nowIso(),
            status: "streaming",
            modelId: rtHost.provider.modelId,
            providerId: rtHost.provider.id,
            ...(retryingAssistant?.modelStreamDurationMs !== undefined
              ? { modelStreamDurationMs: retryingAssistant.modelStreamDurationMs }
              : {}),
            ...(cumulativeProviderWaitMs !== undefined
              ? { providerWaitMs: cumulativeProviderWaitMs }
              : {}),
          };
          if (retryingAssistant) {
            // Keep one visible assistant bubble across the bounded retry. The
            // failed partial response is replaced instead of leaving a
            // duplicate error row when the second request succeeds. The same
            // applies to a silent-turn re-run: one bubble, no empty row.
            rtHost.providerRetryInProgress = false;
            rtHost.overflowRecoveryInProgress = false;
            rtHost.silentTurnRerunInProgress = false;
            rtHost.progressTurnRerunInProgress = false;
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
          } else {
            rtHost.emit({ type: "message_start", message: rtHost.currentAssistant });
          }
          rtHost.applyHostedSearch(event.message);
        }
        // User messages are echoed and persisted by the desktop main process
        // (agentPrompt handler); re-emitting them here would duplicate the
        // bubble in the transcript since each emit mints a fresh id.
        break;
      }
      case "message_update": {
        if (rtHost.currentAssistant && event.message.role === "assistant") {
          rtHost.applyHostedSearch(event.message);
          const content = assistantContent((event.message as any).content);
          const previousCommentary = rtHost.liveCommentary;
          if (content.hasText) rtHost.liveCommentary = content.transcript;
          const previousText = rtHost.currentAssistant.content;
          const previousThinking = rtHost.currentAssistant.thinking ?? "";
          const nextText = content.hasText ? content.text : previousText;
          const nextThinking = content.hasThinking
            ? content.thinking
            : previousThinking;
          const textDelta = content.hasText
            ? cumulativeDelta(
                previousCommentary?.text ?? previousText,
                rtHost.liveCommentary?.text ?? content.text,
              )
            : { delta: "", reset: false };
          const thinkingDelta = content.hasThinking
            ? cumulativeDelta(previousThinking, content.thinking)
            : { delta: "", reset: false };
          rtHost.currentAssistant = {
            ...rtHost.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: "streaming",
          };
          if (!sameCommentaryBoundaries(previousCommentary, rtHost.liveCommentary) ||
              (rtHost.liveCommentary !== undefined && textDelta.reset)) {
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
          } else if (
            textDelta.delta ||
            thinkingDelta.delta ||
            textDelta.reset ||
            thinkingDelta.reset
          ) {
            rtHost.emit({
              type: "message_update",
              message: rtHost.currentAssistant,
              ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
              ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
              ...(textDelta.reset ? { resetText: true } : {}),
              ...(thinkingDelta.reset ? { resetThinking: true } : {}),
            });
          }
        }
        break;
      }
      case "message_end": {
        if (event.message.role === "user") {
          const steering = rtHost.pendingSteering.get(event.message);
          const id = steering?.id ?? rtHost.pendingUserMessageId ?? randomUUID();
          if (steering) {
            if (steering.toolNames.length) {
              rtHost.activateDeferredTools(steering.toolNames);
              rtHost.setAgentTools(rtHost.activeTools());
            }
            rtHost.pendingSteering.delete(event.message);
            if (!rtHost.pendingSteering.size) {
              rtHost.emit({ type: "status", status: rtHost.getStatus() });
            }
            // User input is now part of the model context: whatever the model
            // says next answers the user, not a completion notice, so the
            // ordinary response contract applies again.
            rtHost.allowSilentCompletion = false;
          } else {
            rtHost.pendingUserMessageId = undefined;
          }
          rtHost.appendLiveEntry(id, event.message);
          break;
        }
        if (event.message.role === "toolResult") {
          rtHost.appendLiveEntry(event.message.toolCallId || randomUUID(), event.message);
          break;
        }
        if (rtHost.currentAssistant && event.message.role === "assistant") {
          const assistantId = rtHost.currentAssistant.id;
          const content = assistantContent((event.message as any).content);
          const visibleTranscript = content.hasText
            ? content.transcript?.text
            : rtHost.liveCommentary?.text;
          rtHost.liveCommentary = content.transcript;
          // pi-agent-core encodes stream failures in the final message
          // (stopReason "error"/"aborted" + errorMessage) and resolves the
          // prompt normally, so this is where provider/model errors surface.
          const stopReason = event.message.stopReason;
          const localError = readLocalRequestErrorDetails(event.message);
          const overflow = !localError && isContextOverflow(
            event.message,
            effectiveModelContextWindow(rtHost.model) || DEFAULT_CONTEXT_WINDOW,
          );
          const aborted = stopReason === "aborted" || localError?.causeName === "AbortError";
          const failed = !aborted && (stopReason === "error" || overflow);
          const errorMessage =
            failed &&
            typeof (event.message as any).errorMessage === "string" &&
            (event.message as any).errorMessage
              ? ((event.message as any).errorMessage as string)
              : failed
                ? "provider stream failed"
                : undefined;
          let classifiedError = overflow
            ? errorMessage
              ? classifyAgentError(errorMessage)
              : {
                  code: "CONTEXT_TOO_LARGE",
                  message:
                    "The provider rejected or truncated an oversized model context",
                  retriable: false,
                }
            : errorMessage
              ? classifyProviderError(event.message, rtHost.providerResponseStatus)
              : undefined;
          const nextText = content.hasText
            ? content.text
            : rtHost.currentAssistant.content;
          const nextThinking = content.hasThinking
            ? content.thinking
            : rtHost.currentAssistant.thinking ?? "";
          // `nextText` may include text retained in a reused assistant bubble
          // from an earlier recovery attempt. Recovery classification must
          // inspect only the response that just ended, or a silent retry after
          // progress text would look non-silent forever.
          const responseText = content.hasText ? content.text : "";
          const textCallDiagnostic = !failed && !aborted
            ? textToolCallDiagnostic(responseText, rtHost.toolCatalog)
            : undefined;
          if (looksLikePseudoToolCall(nextText)) {
            // The visible text is a lost tool batch, not an answer. Logging it
            // separates "the model went quiet" from "the model tried to act and
            // the call never reached the host" when a session is reviewed.
            process.stderr.write(
              `[agent-runtime] assistant emitted a tool call as text (session=${rtHost.sessionId} turn=${rtHost.turnId})\n`,
            );
          }
          const usage = usageFromPi((event.message as any).usage as Usage | undefined);
          // Measure the estimator against this request: the parked estimate
          // describes the same context, and only a settled, non-aborted
          // response actually carried the request. Consumed either way, so a
          // failed attempt cannot pair with a later usage report.
          rtHost.recordContextCalibration(usage, failed || aborted);
          const hostedSearch = hostedSearchFromMessage({
            content: event.message.content,
            citations: event.message.hostedSearchCitations,
          });
          if (hostedSearch) {
            const terminal = failed || aborted ? "failed" : "completed";
            for (const round of hostedSearch.rounds) {
              if (round.status === "searching") round.status = terminal;
            }
            hostedSearch.status = hostedSearch.rounds.some(
              (round) => round.status === "failed",
            )
              ? "failed"
              : "completed";
          }
          const endedAt = Date.now();
          const providerWaitMs =
            rtHost.requestStartedAt !== undefined &&
            rtHost.streamStartedAt !== undefined
              ? rtHost.streamStartedAt - rtHost.requestStartedAt
              : undefined;
          const streamMs =
            rtHost.streamStartedAt !== undefined
              ? Math.max(0, endedAt - rtHost.streamStartedAt)
              : undefined;
          const modelStreamDurationMs =
            (rtHost.currentAssistant.modelStreamDurationMs ?? 0) +
            (streamMs ?? 0);
          if (classifiedError) {
            classifiedError = rtHost.providerErrorWithDiagnostics(
              classifiedError,
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Only a completed response replenishes both budgets. Headers and
          // partial output must not let a repeatedly broken stream retry forever.
          if (!failed && !aborted) {
            rtHost.providerTransientRetryAttempt = 0;
            rtHost.providerRateLimitRetryAttempt = 0;
          }
          // Re-run an invisible answer once before surfacing a finished turn.
          const silence =
            !failed &&
            !aborted &&
            responseText.trim().length === 0 &&
            !content.transcript?.text.trim() &&
            !messageRequestsTools(event.message);
          // A completion notice needs no acknowledgement, so its own reply may
          // stay silent (D446). The exception covers exactly that reply: the
          // first settled response spends it, whether silent, textual, or a
          // tool batch, so later replies in the same run answer tool results
          // or user input under the ordinary contract. A provider failure
          // keeps it for the retried attempt.
          const exemptSilence = silence && rtHost.allowSilentCompletion;
          if (!failed && !aborted) rtHost.allowSilentCompletion = false;
          const silentTurn = silence && !exemptSilence;
          if (silentTurn && !rtHost.silentTurnRerunAttempted) {
            rtHost.silentTurnRerunAttempted = true;
            rtHost.pendingSilentTurnRerun = true;
            rtHost.suppressSilentTurnRunEnd = true;
            // Hold the bubble open. The re-run streams into this same one, so
            // a recovered turn leaves no empty message behind in the
            // transcript and the user never learns it happened.
            rtHost.currentAssistant = {
              ...rtHost.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: rtHost.provider.modelId,
              providerId: rtHost.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
            rtHost.streamStartedAt = undefined;
            break;
          }
          if (silentTurn) {
            // The re-run came back silent too. Stop guessing and say so: an
            // error row with a retriable code gives the UI its "continue"
            // affordance instead of leaving the user to invent one.
            classifiedError = rtHost.providerErrorWithDiagnostics(
              {
                code: "EMPTY_MODEL_RESPONSE",
                message:
                  "The model ended its turn without producing any output",
                retriable: true,
              },
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Autonomous plan/goal: clearly forward-looking text without a tool
          // call is probably progress, not a final answer. Nudge once (#43).
          const progressOnlyTurn =
            !failed &&
            !aborted &&
            !silentTurn &&
            rtHost.autonomousExecution &&
            !rtHost.silentTurnRerunAttempted &&
            !rtHost.progressTurnRerunAttempted &&
            isProgressOnlyAssistantTurn(event.message);
          if (progressOnlyTurn) {
            rtHost.progressTurnRerunAttempted = true;
            rtHost.pendingProgressTurnRerun = true;
            rtHost.suppressProgressTurnRunEnd = true;
            rtHost.currentAssistant = {
              ...rtHost.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: rtHost.provider.modelId,
              providerId: rtHost.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
            rtHost.streamStartedAt = undefined;
            break;
          }
          const canRecoverOverflow =
            rtHost.compactionEnabled &&
            overflow &&
            !rtHost.overflowRecoveryAttempted;
          if (canRecoverOverflow) {
            // Keep the failed response inside the same visible assistant bubble
            // while compaction prepares the retry. A provider overflow is an
            // internal recovery transition, not a terminal user-facing error.
            rtHost.currentAssistant = {
              ...rtHost.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: rtHost.provider.modelId,
              providerId: rtHost.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
            rtHost.streamStartedAt = undefined;
            rtHost.pendingOverflow = true;
            rtHost.suppressOverflowRunEnd = true;
            break;
          }
          const emptyResponse = silentTurn;
          const diagnosticError = classifiedError;
          const retryProviderAttempt =
            !overflow &&
            diagnosticError !== undefined &&
            diagnosticError.details?.origin !== "local"
              ? rtHost.claimProviderRetry(diagnosticError, "stream")
              : undefined;
          if (
            retryProviderAttempt !== undefined &&
            diagnosticError !== undefined
          ) {
            rtHost.pendingProviderRetry = diagnosticError;
            rtHost.suppressProviderRetryRunEnd = true;
            rtHost.currentAssistant = {
              ...rtHost.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              status: "streaming",
              modelId: rtHost.provider.modelId,
              providerId: rtHost.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
            rtHost.streamStartedAt = undefined;
            break;
          }
          // Pi 1.1.0 measures from request start with a monotonic clock. Keep the
          // sidecar stopwatch for stopped and older streams that have no final message.
          const piDurationMs = event.message.durationMs;
          const responseDurationMs =
            typeof piDurationMs === "number" &&
            Number.isFinite(piDurationMs) &&
            piDurationMs > 0
              ? piDurationMs
              : rtHost.streamStartedAt !== undefined
                ? Math.max(0, endedAt - rtHost.streamStartedAt)
                : undefined;
          const responseOutputTokens =
            aborted && (!usage || usage.outputTokens <= 0)
              ? estimateVisibleResponseOutputTokens({
                  content: visibleTranscript ?? nextText,
                  thinking: nextThinking,
                })
              : undefined;
          // This annotates the visible message, but is not a terminal run error.
          classifiedError ??= textCallDiagnostic;
          rtHost.currentAssistant = {
            ...rtHost.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            status: failed || emptyResponse || textCallDiagnostic
              ? "error"
              : aborted
                ? "aborted"
                : "complete",
            modelId: rtHost.provider.modelId,
            providerId: rtHost.provider.id,
            responseModelId: concreteResponseModel(event.message, rtHost.provider.modelId),
            ...(usage ? { usage } : {}),
            ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(responseOutputTokens !== undefined
              ? { responseOutputTokens }
              : {}),
            ...(classifiedError
              ? { error: classifiedError, isError: true }
              : {}),
            ...(hostedSearch ? { hostedSearch } : {}),
            // Signatures only describe this response's own blocks. A bubble
            // that kept text from an earlier recovery attempt no longer lines
            // up with them, so it keeps only the function-call signatures,
            // which are linked by call id rather than by text position.
            providerReplay: failed
              ? undefined
              : providerReplayForBubble(
                  captureAssistantProviderReplay((event.message as any).content),
                  nextText === content.text && nextThinking === content.thinking,
                ),
          };
          if (!rtHost.currentAssistant.providerReplay) delete rtHost.currentAssistant.providerReplay;
          if (!rtHost.currentAssistant.responseModelId) delete rtHost.currentAssistant.responseModelId;
          rtHost.emit({ type: "message_end", message: rtHost.currentAssistant });
          rtHost.liveCommentary = undefined;
          rtHost.activeProviderRetryAttempt = 0;
          rtHost.streamStartedAt = undefined;
          rtHost.currentAssistant = undefined;
          if (exemptSilence) {
            // Accepted silence is still nothing worth resending: keep it out
            // of the runtime entries, exactly as a restored transcript would,
            // and out of pi's transcript state so the next request carries no
            // empty assistant message. pi appends the message before it
            // notifies listeners; the identity check keeps this from touching
            // anything else should that order ever change.
            const messages = rtHost.agent.state.messages;
            if (messages.at(-1) === event.message) {
              rtHost.setAgentMessages(messages.slice(0, -1));
            }
          } else if (!failed && !aborted && !emptyResponse) {
            rtHost.appendLiveEntry(assistantId, event.message);
          } else {
            rtHost.turnHadError = true;
          }
          if (diagnosticError) {
            rtHost.terminateParentTurn();
            rtHost.emit({ type: "error", error: diagnosticError });
          }
        }
        break;
      }
      case "tool_execution_start": {
        const startedAt = Date.now();
        rtHost.clearAgentActivity();
        rtHost.activeToolCalls.set(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          startedAt,
        });
        rtHost.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        }, undefined, startedAt);
        break;
      }
      case "tool_execution_update":
        rtHost.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end":
        // The agent issues the follow-up provider request as soon as the tool
        // results are in, so this is the anchor for the next providerWaitMs.
        {
          const endedAt = Date.now();
          const activeTool = rtHost.activeToolCalls.get(event.toolCallId);
          rtHost.activeToolCalls.delete(event.toolCallId);
          const steeringSkipped = rtHost.steeringAdmission.finish(event.toolCallId);
          if (rtHost.pendingSteering.size) {
            rtHost.emit({ type: "status", status: rtHost.getStatus() });
          }
          if (
            rtHost.activeToolCalls.size === 0 &&
            !rtHost.disposed &&
            !rtHost.runCancelled &&
            rtHost.agentActivity?.phase !== "waiting-subagents"
          ) {
            rtHost.setAgentActivity({ phase: "preparing", since: Date.now() });
          }
          const toolUsage = activeTool
            ? estimateToolTokenUsage(
                rtHost.model,
                event.toolCallId,
                activeTool.toolName,
                activeTool.args,
                event.result,
                event.isError,
                endedAt,
              )
            : undefined;
          rtHost.requestStartedAt = endedAt;
          rtHost.emit({
            type: "tool_end",
            toolCallId: event.toolCallId,
            result: steeringSkipped && isRecord(event.result)
              ? { ...event.result, details: { steeringSkipped: true } }
              : event.result,
            isError: event.isError,
            ...(toolUsage ? { toolUsage } : {}),
          }, undefined, endedAt);
          if (activeTool?.toolName === SUBAGENT_TOOL_NAME && isRecord(event.result)) {
            const details = event.result.details;
            const record = isRecord(details) && typeof details.delegationId === "string"
              ? rtHost.delegations.get(details.delegationId)
              : undefined;
            if (record) {
              record.taskMessage = taskMessageSnapshot({
                ...activeTool,
                toolCallId: event.toolCallId,
                result: event.result,
                endedAt,
                ...(toolUsage ? { toolUsage } : {}),
              });
              // A fast delegate may settle before its Task tool_end arrives.
              rtHost.publishDelegationSettlement(record);
            }
          }
        }
        break;
      case "turn_end":
        rtHost.batchPlanner.settleBatch(event.message);
        if (
          rtHost.suppressOverflowRunEnd ||
          rtHost.suppressProviderRetryRunEnd ||
          rtHost.suppressSilentTurnRunEnd ||
          rtHost.suppressProgressTurnRunEnd ||
          rtHost.keepTurnOpenForDelegates()
        )
          break;
        const subagentUsage = rtHost.turnSubagentUsage;
        rtHost.turnSubagentUsage = undefined;
        rtHost.emit({
          type: "turn_end",
          ...(subagentUsage ? { subagentUsage } : {}),
        });
        break;
      case "agent_end":
        // Input admitted after pi's last queue poll still belongs to this turn.
        // Continue after the current run settles; never wake the follow-up FIFO.
        if (rtHost.pendingSteering.size && rtHost.acceptingSteering && !rtHost.runCancelled && !rtHost.turnHadError) break;
        if (
          rtHost.suppressOverflowRunEnd ||
          rtHost.suppressProviderRetryRunEnd ||
          rtHost.suppressSilentTurnRunEnd ||
          rtHost.suppressProgressTurnRunEnd ||
          rtHost.keepTurnOpenForDelegates()
        )
          break;
        rtHost.acceptingSteering = false;
        rtHost.retainPendingSteering();
        rtHost.autonomousExecution = false;
        rtHost.clearAgentActivity();
        rtHost.reportMutationTermination();
        rtHost.emit({
          type: "agent_end",
          messageIds: [],
        });
        break;
      default:
        break;
    }
  
}

/** Resolve a bubble left in "streaming" when the run dies without a
   * message_end (rejected prompt), so the transcript never sticks mid-stream. */
export function finalizeCurrentAssistantImpl(rtHost: RuntimeHost, status: "error" | "aborted", error?: ReturnType<typeof classifyAgentError>) {
    if (!rtHost.currentAssistant) {
      if (status !== "error" || !error) return;
      rtHost.currentAssistant = {
        id: randomUUID(),
        role: "assistant",
        content: "",
        createdAt: nowIso(),
        status,
        modelId: rtHost.provider.modelId,
        providerId: rtHost.provider.id,
        error,
        isError: true,
      };
      rtHost.emit({ type: "message_start", message: rtHost.currentAssistant });
    } else {
      const responseDurationMs =
        rtHost.streamStartedAt !== undefined
          ? Math.max(0, Date.now() - rtHost.streamStartedAt)
          : undefined;
      const modelStreamDurationMs =
        (rtHost.currentAssistant.modelStreamDurationMs ?? 0) +
        (responseDurationMs ?? 0);
      const responseOutputTokens =
        status === "aborted"
          ? estimateVisibleResponseOutputTokens({
              content: rtHost.liveCommentary?.text ?? rtHost.currentAssistant.content,
              thinking: rtHost.currentAssistant.thinking,
            })
          : undefined;
      rtHost.currentAssistant = {
        ...rtHost.currentAssistant,
        status,
        ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
        ...(responseDurationMs !== undefined
          ? { modelStreamDurationMs }
          : {}),
        ...(responseOutputTokens !== undefined
          ? { responseOutputTokens }
          : {}),
        ...(error ? { error, isError: true } : {}),
      };
    }
    rtHost.emit({ type: "message_end", message: rtHost.currentAssistant });
    // The failure path is where a slow turn matters most: a provider that
    // burns its retries before giving up shows here as a large providerWaitMs.
    rtHost.streamStartedAt = undefined;
    rtHost.currentAssistant = undefined;
    rtHost.liveCommentary = undefined;
  
}

export function appendLiveEntryImpl(rtHost: RuntimeHost, id: string, message: AgentMessage): void {
    if (!id || rtHost.fullEntries.some((entry) => entry.id === id)) return;
    rtHost.fullEntries.push({
      type: "message",
      id,
      seq: rtHost.fullEntries.length,
      parentId: rtHost.fullEntries.at(-1)?.id ?? null,
      timestamp: timestampMs(message.timestamp),
      message,
    });
  
}

/**
   * Fold pi-ai hostedSearch content blocks and message citations into the
   * current assistant bubble as `UiMessage.hostedSearch`, emitting a
   * full-frame message_update when the normalized state actually changed.
   * Search state transitions are low frequency, so a full frame costs less
   * than teaching every delta path about the field.
   */
export function applyHostedSearchImpl(rtHost: RuntimeHost, message: AssistantMessage): void {
    if (!rtHost.currentAssistant) return;
    const next = hostedSearchFromMessage({
      content: message.content,
      citations: message.hostedSearchCitations,
    });
    if (!next) return;
    const previous = rtHost.currentAssistant.hostedSearch;
    if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
    rtHost.currentAssistant = {
      ...rtHost.currentAssistant,
      hostedSearch: next,
    };
    rtHost.emit({ type: "message_update", message: rtHost.currentAssistant });
  
}
