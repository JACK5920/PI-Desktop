// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { randomUUID } from "node:crypto";
import { type AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { SubagentThinkingLevel } from "@pi-desktop/shared";
import { MAX_SUBAGENT_CONCURRENCY, normalizeSubagentName, resolveSubagentToolNames, subagentModelKey, subagentToolsLabel } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { type RuntimeProviderConfig } from "./provider-binding.js";
import { listedReadFiles } from "./delegation-history.js";
import { composeSubagentSystemPrompt, SubagentRun, SUBAGENT_LIST_TOOL_NAME, SUBAGENT_STOP_TOOL_NAME, SUBAGENT_TOOL_NAME, SUBAGENT_WAIT_TOOL_NAME, type SubagentRunResult } from "./subagent.js";
import { clampThinkingLevel } from "./thinking-level.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { DELEGATION_DEFAULT_MODEL_GUIDANCE, DELEGATION_MODEL_OPT_IN_GUIDANCE, PATH_MUTATING_TOOLS, TASKWAIT_DEFAULT_TIMEOUT_SECONDS, TASKWAIT_MAX_TIMEOUT_SECONDS, delegationSummary, formatDelegationHeartbeat, formatDelegationResults } from "./runtime-support.js";
import type { DelegationRecord } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "batchPlanner" | "builtinTools" | "delegationChains" | "delegations" | "disposed" | "host" | "infiniteProviderRetry" | "onEvent" | "pendingSteering" | "provider" | "runCancelled" | "scratchDir" | "sessionId" | "steeringWaitAbort" | "subagentModelKeys" | "subagentOverrideProviders" | "subagentProviders" | "subagents" | "thinkingLevel" | "toolCatalog" | "turnEpoch" | "turnHadError" | "turnId" | "availableSubagentModelKeys" | "beginDelegationWait" | "delegateNeedsWorktree" | "delegationModelKeyFor" | "endDelegationWait" | "finishDelegation" | "isDefinitionPinOverride" | "isSessionModelOverride" | "noHistoryResumeMessage" | "noteDelegationActivity" | "preparePathToolCall" | "publishDelegationSettlement" | "registerBatchCall" | "resolveOwnToolOutcome" | "resolveResumeChain" | "resolveSubagentModel" | "resumedChainProvider" | "runningDelegationIds" | "runningDelegations" | "scopeDelegateTools" | "seedResumedDelegate" | "settleDelegateWorktree" | "settleDelegation" | "stopSubagents" | "subagentGuidance" | "subagentProvider" | "subagentToolError" | "waitForDelegations">;

/**
   * `Task`: delegate one bounded piece of work to a subagent (ADR 0062).
   *
   * The catalog of definitions rides in this tool's description rather than in
   * the system prompt, because the two change together: a project adding an
   * agent file changes the tool, and nothing else about the prompt.
   */
export function buildSubagentToolImpl(rtHost: RuntimeHost): AgentTool {
    const names = rtHost.subagents.map((definition) => definition.name);
    const catalog = rtHost.subagents
      .map((definition) => {
        const defaultModel = definition.model
          ? `${subagentModelKey(definition.model)}; omit model or repeat this key to keep this default.`
          : "inherits the session.";
        return `- ${definition.name} (tools: ${subagentToolsLabel(definition)}): ${definition.description} Default model: ${defaultModel}`;
      })
      .join("\n");
    return {
      name: SUBAGENT_TOOL_NAME,
      label: "Task",
      description: [
        "Start one subagent in the background and return immediately. Use TaskWait when you need its report.",
        "Respect the user's choice of whether to delegate and which role to use. If the requested role is unavailable, say so rather than silently substituting another.",
        "A subagent cannot ask the user questions or propose a plan on your behalf. Handle clarification and approval yourself.",
        ...(rtHost.availableSubagentModelKeys().length
          ? [
              "Only pass `model` when deliberately overriding the definition default with a listed delegation model; otherwise omit it. Repeating the definition's own Default model key, or the exact parent provider/model, is the same as omitting `model`.",
            ]
          : [
              `No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`,
            ]),
        "`task` is the delegate's only instruction. It cannot see this conversation, and you cannot correct it while it runs, so state the goal, the paths and facts it cannot infer, and exactly what to report back.",
        "To run delegates concurrently, emit several Task calls in one assistant message. A message that mixes Task with any other tool runs one call at a time. You may keep working or talk to the user while they run; the runtime delivers their reports when they finish. Call TaskStop only to cancel.",
        "To continue a previous subagent, pass its `resume` id (the `delegationId` returned by Task). Saying \"reuse\" in prose is not enough. Do not pass `model` when resuming; start a new delegation to change models.",
        `Available subagents:\n${catalog}`,
      ].join("\n\n"),
      parameters: Type.Object({
        agent: Type.String({
          description: `Name of the subagent to run: ${names.join(", ")}.`,
        }),
        task: Type.String({
          description:
            "The complete brief: goal, context the delegate cannot infer, and the exact report you want back.",
        }),
        description: Type.Optional(
          Type.String({
            description:
              "Short label for this delegation (3-6 words), shown to the user.",
          }),
        ),
        model: Type.Optional(
          Type.String({
            description:
              "Override the delegate's model for this run, e.g. 'anthropic/claude-sonnet-4-20250514'. Omit to use the subagent's default. Repeating the definition's own Default model key is the same as omitting this parameter. Only choose a different override from the available delegation model catalog. Forbidden when `resume` is set.",
          }),
        ),
        resume: Type.Optional(
          Type.String({
            description:
              "delegationId of a settled subagent in this conversation to continue. Omit to start a new session.",
          }),
        ),
      }),
      // Set in `rebuildToolCatalog`, which owns every execution mode; repeated
      // here so the intent survives a tool built outside that path.
      executionMode: "parallel",
      execute: async (toolCallId, params, signal) => {
        signal?.throwIfAborted();
        const requested = isRecord(params) ? String(params.agent ?? "") : "";
        const definition = rtHost.subagents.find(
          (candidate) => candidate.name === normalizeSubagentName(requested),
        );
        if (!definition) {
          return rtHost.subagentToolError(
            toolCallId,
            `Unknown subagent "${requested}". Available: ${names.join(", ")}.`,
          );
        }
        const task =
          isRecord(params) && typeof params.task === "string"
            ? params.task.trim()
            : "";
        const resume =
          isRecord(params) && typeof params.resume === "string"
            ? params.resume.trim()
            : "";
        // Model override: Task.model > definition.model pin > session model.
        const modelOverride =
          isRecord(params) && typeof params.model === "string"
            ? params.model.trim()
            : "";
        // Resume keeps the chain's model; a new delegation is the way to switch.
        if (resume && modelOverride) {
          return rtHost.subagentToolError(
            toolCallId,
            `Resuming a subagent cannot change its model. Omit \`model\` to continue ${resume}, or start a new delegation to pick a different model.`,
          );
        }
        if (!task) {
          return rtHost.subagentToolError(
            toolCallId,
            `Delegating to ${definition.name} needs a non-empty \`task\` brief.`,
          );
        }
        let provider: RuntimeProviderConfig | undefined;
        if (modelOverride) {
          if (rtHost.isDefinitionPinOverride(definition, modelOverride)) {
            provider = rtHost.subagentProvider(definition);
            if (!provider) {
              return rtHost.subagentToolError(
                toolCallId,
                `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Desktop. Do this work yourself or delegate to another subagent.`,
              );
            }
          } else if (rtHost.isSessionModelOverride(modelOverride)) {
            provider = rtHost.provider;
          } else {
            provider = rtHost.subagentModelKeys.has(modelOverride)
              ? rtHost.subagentProviders[modelOverride]
              : rtHost.subagentOverrideProviders[modelOverride];
            if (!provider) {
              try {
                provider = await rtHost.resolveSubagentModel(modelOverride, signal);
              } catch {
                signal?.throwIfAborted();
                // Resolution failed; fall through to the error below.
              }
            }
          }
          if (!provider) {
            const available = rtHost.availableSubagentModelKeys();
            const hint = available.length
              ? ` Available: ${available.join(", ")}.`
              : ` No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`;
            return rtHost.subagentToolError(
              toolCallId,
              `Model "${modelOverride}" is not available for delegation.${hint}`,
            );
          }
        } else {
          provider = rtHost.subagentProvider(definition);
          if (!provider) {
            return rtHost.subagentToolError(
              toolCallId,
              `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Desktop. Do this work yourself or delegate to another subagent.`,
            );
          }
        }
        signal?.throwIfAborted();
        const declaredToolNames = resolveSubagentToolNames(
          definition,
          [...rtHost.toolCatalog.keys()],
        );
        const tools = declaredToolNames
          .map((name) => rtHost.toolCatalog.get(name))
          .filter((tool): tool is AgentTool => tool !== undefined);
        if (tools.length === 0) {
          return rtHost.subagentToolError(
            toolCallId,
            `The ${definition.name} subagent declares no tool available in this session.`,
          );
        }
        const startedAt = Date.now();
        // The delegate runs in the background (ADR 0089): `Task` returns
        // immediately with a delegation id, and TaskWait converges later.
        const resumeLookup = resume
          ? rtHost.resolveResumeChain(resume, definition.name)
          : undefined;
        if (resume && resumeLookup && !resumeLookup.ok) {
          return rtHost.subagentToolError(toolCallId, resumeLookup.message);
        }
        const resumedChain = resumeLookup?.ok ? resumeLookup.chain : undefined;
        // A resume keeps the chain's own binding (ADR 0279 §4): changing the
        // parent's session model must not strand a chain, and a delegate must
        // never swap models by accident. When the recorded binding is gone the
        // run continues on the definition's current one and says so in its
        // lifecycle details, because refusing would strand the chain forever.
        const resumeEpoch = rtHost.turnEpoch;
        const resumedProvider = resumedChain
          ? await rtHost.resumedChainProvider(resumedChain, definition)
          : undefined;
        if (rtHost.disposed || rtHost.runCancelled || rtHost.turnHadError || resumeEpoch !== rtHost.turnEpoch) {
          return rtHost.subagentToolError(toolCallId, "The parent turn ended before delegation could resume.");
        }
        // Authorization may yield while a parallel Task starts this chain.
        if (resume) {
          const current = rtHost.resolveResumeChain(resume, definition.name);
          if (!current.ok) return rtHost.subagentToolError(toolCallId, current.message);
        }
        if (rtHost.runningDelegations().length >= MAX_SUBAGENT_CONCURRENCY) {
          return rtHost.subagentToolError(
            toolCallId,
            `${MAX_SUBAGENT_CONCURRENCY} subagents are already running for this session. Wait for some with TaskWait or stop them with TaskStop before delegating more.`,
          );
        }
        if (resumedProvider) provider = resumedProvider;
        const modelChangedFrom =
          resumedChain?.latestModelId && !resumedProvider
            ? resumedChain.latestModelId
            : undefined;
        const initialMessages = resumedChain
          ? rtHost.seedResumedDelegate(resumedChain, provider)
          : undefined;
        if (resume && !initialMessages) {
          // The chain resolved but has nothing left to replay. Drop it so it
          // stops being advertised as reusable, and report the drop without
          // listing that same id as reusable.
          if (resumedChain) rtHost.delegationChains.drop(resumedChain.delegateSessionId);
          return rtHost.subagentToolError(
            toolCallId,
            rtHost.noHistoryResumeMessage(resume),
          );
        }
        const delegationId = randomUUID();
        // ADR 0329: in an isolated session a delegate that can write files gets
        // its own worktree, keyed by its chain so a resume reuses it.
        const worktreeKey = rtHost.delegateNeedsWorktree(declaredToolNames)
          ? resumedChain?.delegateSessionId ?? delegationId
          : undefined;
        if (worktreeKey) {
          try {
            await rtHost.host.call("worktree.delegate.create", {
              sessionId: rtHost.sessionId,
              delegationId: worktreeKey,
            });
          } catch (error) {
            return rtHost.subagentToolError(
              toolCallId,
              `Could not prepare an isolated worktree for the ${definition.name} subagent: ${
                error instanceof Error ? error.message : String(error)
              }. No work was started.`,
            );
          }
          if (rtHost.disposed || rtHost.runCancelled || rtHost.turnHadError || resumeEpoch !== rtHost.turnEpoch) {
            void rtHost.settleDelegateWorktree(worktreeKey, false, delegationId);
            return rtHost.subagentToolError(toolCallId, "The parent turn ended before delegation could start.");
          }
        }
        const controller = new AbortController();
        const thinkingLevel: SubagentThinkingLevel =
          definition.thinkingLevel === "omit"
            ? "omit"
            : clampThinkingLevel(
                provider,
                definition.thinkingLevel ?? rtHost.thinkingLevel,
              );
        // Only TaskStop, user Stop, dispose, and a parent fatal error abort a
        // delegate (D328 / D352). The Task tool call returns immediately; tying
        // the background run to that call's signal would kill it when the parent
        // loop idled.
        const abortSignal = controller.signal;
        let resolveCompletion: () => void = () => {};
        const completion = new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        });
        const objective =
          isRecord(params) && typeof params.description === "string"
            ? params.description.trim()
            : task;
        const providerKey = rtHost.delegationModelKeyFor(provider);
        const chain = rtHost.delegationChains.start({
          delegateSessionId: resumedChain?.delegateSessionId ?? delegationId,
          delegationId,
          toolCallId,
          agentName: definition.name,
          originalTask: resumedChain?.originalTask ?? task,
          objective,
          latestModelId: provider.modelId,
          ...(providerKey ? { latestModelKey: providerKey } : {}),
          resumedFrom: resumedChain,
        });
        const record: DelegationRecord = {
          delegationId,
          parentToolCallId: toolCallId,
          writable: declaredToolNames.some((name) => PATH_MUTATING_TOOLS.has(name)),
          taskTurnId: rtHost.turnId,
          agentName: definition.name,
          modelId: provider.modelId,
          thinkingLevel,
          status: "running",
          startedAt,
          completion,
          resolveCompletion,
          abort: () => controller.abort(),
          stopRequested: false,
          turns: 0,
          toolCalls: 0,
          lastActivityAt: startedAt,
          lastPhase: "waiting-model",
          startedEpoch: rtHost.turnEpoch,
          reportDelivered: false,
          delegateSessionId: chain.delegateSessionId,
          ...(worktreeKey ? { worktreeKey } : {}),
          ...(resumedChain ? { resumedFrom: resume } : {}),
          ...(modelChangedFrom ? { modelChangedFrom } : {}),
        };
        rtHost.delegations.set(delegationId, record);
        let subagentRun: SubagentRun;
        try {
          const delegatePrompt = (instructions: ProjectInstructions | undefined) => composeSubagentSystemPrompt({
            definition,
            guidance: rtHost.subagentGuidance(definition, instructions ?? null),
            toolNames: declaredToolNames,
          });
          const applyInstructions = (instructions: ProjectInstructions | undefined) => {
            subagentRun.setSystemPrompt(delegatePrompt(instructions));
          };
          const builtinToolNames = new Set(tools.filter((tool) => rtHost.builtinTools.has(tool)).map((tool) => tool.name));
          const scopedTools = rtHost.scopeDelegateTools(tools, definition, delegationId, worktreeKey, applyInstructions);
          subagentRun = new SubagentRun({
            definition,
            sessionId: rtHost.sessionId,
            turnId: rtHost.turnId,
            parentToolCallId: toolCallId,
            delegationId: record.delegationId,
            scratchDir: rtHost.scratchDir,
            task,
            provider,
            infiniteProviderRetry: rtHost.infiniteProviderRetry,
            thinkingLevel,
            fallbackModels: (definition.fallbackModels ?? []).map((pin) => ({
              key: subagentModelKey(pin),
              provider: rtHost.subagentProviders[subagentModelKey(pin)],
            })),
            inheritedThinkingLevel: rtHost.thinkingLevel,
            onModelChange: (next, level) => {
              record.modelId = next.modelId;
              record.thinkingLevel = level;
              rtHost.delegationChains.retarget(record.delegateSessionId, {
                modelKey: rtHost.delegationModelKeyFor(next),
                modelId: next.modelId,
              });
              rtHost.publishDelegationSettlement(record);
            },
            systemPrompt: composeSubagentSystemPrompt({
              definition,
              guidance: rtHost.subagentGuidance(definition),
              toolNames: declaredToolNames,
            }),
            tools: scopedTools,
            beforeToolCall: async (context) => {
              await rtHost.preparePathToolCall(context, applyInstructions, builtinToolNames);
              await rtHost.registerBatchCall(context, builtinToolNames, worktreeKey);
              return undefined;
            },
            onTurnEnd: (message) => rtHost.batchPlanner.settleBatch(message),
            onEvent: (envelope) => {
              rtHost.noteDelegationActivity(record, envelope);
              rtHost.onEvent(envelope);
            },
            // A host failure inside a delegate reaches its tool-error channel
            // through the same bookkeeping the parent uses.
            resolveToolOutcome: (context) => rtHost.resolveOwnToolOutcome(context),
            signal: abortSignal,
            // A resumed run replays its chain before this turn's `task` (ADR 0276).
            ...(initialMessages ? { initialMessages } : {}),
          });
        } catch {
          // A constructor/scope failure happens after registry allocation. Make
          // it terminal before returning or idle auto-resume will await a
          // completion promise for a worker that never existed.
          record.reportDelivered = true;
          if (worktreeKey) void rtHost.settleDelegateWorktree(worktreeKey, false, delegationId);
          rtHost.settleDelegation(record, {
            agentName: definition.name,
            modelId: provider.modelId,
            thinkingLevel,
            status: "failed",
            report: "",
            turns: 0,
            toolCalls: 0,
            error: {
              code: "SUBAGENT_INITIALIZATION_FAILED",
              message: "The subagent runtime could not be initialized.",
            },
          });
          return rtHost.subagentToolError(
            toolCallId,
            `Could not initialize the ${definition.name} subagent. No work was started.`,
          );
        }

        let runPromise: Promise<SubagentRunResult>;
        try {
          runPromise = subagentRun.run();
        } catch (error) {
          runPromise = Promise.reject(error);
        }
        void runPromise
          .then((result) => rtHost.finishDelegation(record, result))
          .catch((error: unknown) => {
            void rtHost.finishDelegation(record, {
              agentName: definition.name,
              modelId: provider.modelId,
              thinkingLevel,
              status: "failed",
              report: "",
              turns: 0,
              toolCalls: 0,
              error: {
                code: "UNEXPECTED_DELEGATION_REJECTION",
                message:
                  error instanceof Error ? error.message : "unknown error",
              },
            });
          });

        const label =
          isRecord(params) && typeof params.description === "string"
            ? params.description.trim()
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Delegation ${delegationId} started: the ${definition.name} subagent is working in the background${label ? ` (${label})` : ""}. Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it. Job reference: ${JSON.stringify({ kind: "delegation", id: delegationId })}.`,
            },
          ],
          details: {
            delegationId,
            job: { kind: "delegation", id: delegationId },
            agent: definition.name,
            status: "running",
            startedAt,
            modelId: provider.modelId,
            thinkingLevel,
            ...(resumedChain ? { resumedFrom: resume } : {}),
          },
        };
      },
    };
  
}

/** `TaskWait`: converge on running delegations (ADR 0089). */
export function buildSubagentWaitToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: SUBAGENT_WAIT_TOOL_NAME,
      label: "Task Wait",
      description:
        "Wait for one or more subagents started by Task and return their reports. `delegationIds` defaults to every running subagent; use mode \"any\" with `minCompleted` to converge as soon as the first (or first N) finish. Settled delegations return immediately, so re-reading a report by id is cheap. New user input interrupts the wait without canceling delegates; handle it before waiting again. A wait timeout is not a failure: unfinished delegates keep working and the runtime delivers their reports when they finish.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("all"), Type.Literal("any")], {
            description: "Wait for every target (all) or the first to finish (any).",
          }),
        ),
        minCompleted: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "With mode \"any\": wait until at least this many finished.",
          }),
        ),
        timeoutSeconds: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: TASKWAIT_MAX_TIMEOUT_SECONDS,
            description: `Max seconds to wait; defaults to ${TASKWAIT_DEFAULT_TIMEOUT_SECONDS}.`,
          }),
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params, signal) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        const mode = isRecord(params) && params.mode === "any" ? "any" : "all";
        const minCompleted =
          isRecord(params) && typeof params.minCompleted === "number"
            ? Math.max(1, Math.floor(params.minCompleted))
            : 1;
        const timeoutSeconds =
          isRecord(params) && typeof params.timeoutSeconds === "number"
            ? Math.min(
                Math.max(1, Math.floor(params.timeoutSeconds)),
                TASKWAIT_MAX_TIMEOUT_SECONDS,
              )
            : TASKWAIT_DEFAULT_TIMEOUT_SECONDS;

        const targets = ids.length
          ? ids
              .map((id) => rtHost.delegations.get(id))
              .filter((record): record is DelegationRecord => record !== undefined)
          : rtHost.runningDelegations();
        if (targets.length === 0) {
          const text = ids.length
            ? "None of the requested delegation ids exist in this session. Call TaskList to see them."
            : "No subagents are currently running.";
          return {
            content: [{ type: "text", text }],
            details: { delegations: [] },
          };
        }
        const unknownIds = ids.filter((id) => !rtHost.delegations.has(id));
        const targetCompleted =
          mode === "all"
            ? targets.length
            : Math.min(Math.max(minCompleted, 1), targets.length);
        const deadline = Date.now() + timeoutSeconds * 1000;
        rtHost.beginDelegationWait(targets);
        const waitAbort = new AbortController();
        rtHost.steeringWaitAbort = waitAbort;
        let timedOut = false;
        try {
          if (!rtHost.pendingSteering.size) {
            timedOut = await rtHost.waitForDelegations(
              targets,
              targetCompleted,
              deadline,
              signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal,
            );
          }
        } finally {
          if (rtHost.steeringWaitAbort === waitAbort) rtHost.steeringWaitAbort = undefined;
          rtHost.endDelegationWait();
        }
        const interrupted = rtHost.pendingSteering.size > 0 && !signal?.aborted &&
          !rtHost.runCancelled && !rtHost.disposed && !rtHost.turnHadError;
        // A settled report included in this bounded result reached the parent;
        // the idle resume must not deliver it a second time. Omitted reports
        // stay pending so the idle resume can deliver them later. Running
        // delegates keep their shot: a timeout or early `any` convergence has
        // not consumed it.
        const results = targets.map((record) => ({
          delegationId: record.delegationId,
          agent: record.agentName,
          status: record.status,
          modelId: record.modelId,
          thinkingLevel: record.thinkingLevel,
          startedAt: record.startedAt,
          ...(record.completedAt ? { completedAt: record.completedAt } : {}),
          ...(record.result?.error ? { error: record.result.error } : {}),
          ...(record.result?.scratchReportPath
            ? { scratchReportPath: record.result.scratchReportPath }
            : {}),
          report:
            record.status === "running"
              ? formatDelegationHeartbeat(record)
              : (record.result?.report ?? `(${record.status} without a report)`),
        }));
        const note = interrupted
          ? "Interrupted by new user input. Unfinished subagents keep working; handle the user's message before waiting again."
          : timedOut
            ? `Still running after ${timeoutSeconds}s: ${results.filter((r) => r.status !== "running").length}/${targets.length} finished. This is not a failure — unfinished delegates keep working and the runtime will deliver their reports when they finish. Call TaskStop only to cancel.\n${targets
                .filter((record) => record.status === "running")
                .map(formatDelegationHeartbeat)
                .join("\n")}`
            : mode === "any"
              ? `Converged after ${results.filter((r) => r.status !== "running").length} of ${targets.length} finished.`
              : undefined;
        const unknownNote =
          unknownIds.length > 0
            ? `Unknown delegation ids (not found in this session): ${unknownIds.join(", ")}.`
            : undefined;
        const formatted = formatDelegationResults(
          results,
          [note, unknownNote].filter(Boolean).join("\n") || undefined,
        );
        for (const record of targets) {
          if (
            record.status !== "running" &&
            formatted.includedDelegationIds.has(record.delegationId)
          ) {
            record.reportDelivered = true;
          }
        }
        return {
          content: [
            {
              type: "text",
              text: formatted.text,
            },
          ],
          details: {
            status: interrupted ? "interrupted" : timedOut ? "timeout" : "completed",
            ...(unknownIds.length ? { unknownIds } : {}),
            delegations: results,
          },
        };
      },
    };
  
}

/** `TaskList`: report on the session's delegations (ADR 0089). */
export function buildSubagentListToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: SUBAGENT_LIST_TOOL_NAME,
      label: "Task List",
      description:
        "List the subagents started by Task in this session with their status, plus the subagent sessions that `Task(resume: ...)` can continue. Use it to check progress without waiting, to find a resumable delegation id, or before TaskStop to choose what to stop.",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async () => {
        const delegations = [...rtHost.delegations.values()].sort(
          (left, right) => left.startedAt - right.startedAt,
        );
        // Resumability is reported here rather than in the system prompt
        // (ADR 0337): the list changes on every settlement, and rewriting the
        // instructions mid-session invalidates the provider's cached request
        // prefix. A result the model reads on demand costs nothing otherwise.
        const runningDelegationIds = rtHost.runningDelegationIds();
        const resumable = rtHost.delegationChains.resumableList({
          runningDelegationIds,
        });
        const text = [
          delegations.length === 0
            ? "No subagents have been started in this session."
            : delegations
                .map((record) => `- ${formatDelegationHeartbeat(record)}; delegationIds=${JSON.stringify([record.delegationId])}`)
                .join("\n"),
          rtHost.delegationChains.resumableBlock({ runningDelegationIds }),
        ]
          .filter((part) => part.trim())
          .join("\n\n");
        return {
          content: [{ type: "text", text }],
          details: {
            delegations: delegations.map((record) => ({
              ...delegationSummary(record),
              job: { kind: "delegation", id: record.delegationId },
            })),
            resumable: resumable.map((chain) => ({
              agent: chain.agentName,
              delegationId: chain.latestDelegationId,
              objective: chain.latestObjective,
              ...listedReadFiles(chain.readFiles),
            })),
          },
        };
      },
    };
  
}

/** `TaskStop`: stop running delegations (ADR 0089). */
export function buildSubagentStopToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: SUBAGENT_STOP_TOOL_NAME,
      label: "Task Stop",
      description:
        "Request cancellation for one or more running subagents. `delegationIds` defaults to every running subagent. A subagent is reported as stopped only after it confirms termination; an unresponsive subagent remains running.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        return rtHost.stopSubagents(ids);
      },
    };
  
}
