// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { TOOL_EXECUTION_SPECS, resolveBatchExecutionMode } from "./tool-execution-policy.js";
import { planWorkspaceRequiredResult } from "./plan-workspace-error.js";
import { type AgentTool, type BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AskToolQuestion, AskToolRequest, PlanProposal } from "@pi-desktop/shared";
import { askToolOptionLabel, isAskToolQuestionWithinLimit, normalizeAskToolOption, type ProposalKind } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { CONTEXT_COMPACTION_TOOL_DESCRIPTION, CONTEXT_COMPACTION_TOOL_NAME, CONTEXT_COMPACTION_TOOL_REPLY, ENTER_TOOL_NAMES, GOAL_REPORT_TOOL_NAME, MAX_TOOL_SEARCH_RESULT_NAMES, PATH_SCOPED_INSTRUCTION_TOOLS, READ_ONLY_CORE_TOOLS, SUBMIT_TOOL_NAMES, TOOL_SEARCH_NAME, goalProgressReportFromUnknown, modeLabel, normalizeToolParams, requireAliasedParams } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "activeGoalExecution" | "agent" | "batchPlanner" | "builtinTools" | "compactionStrategy" | "deferredToolNames" | "delegations" | "host" | "mutationOwners" | "pendingAskTools" | "pendingModelCompaction" | "preparedPathToolArgs" | "sessionId" | "turnId" | "activateDeferredTools" | "emit" | "findDeferredTools" | "loadPathInstructions" | "setMode" | "setPlanningState" | "waitForBatchWritableDelegations">;

export function buildSubmitToolImpl(rtHost: RuntimeHost, kind: ProposalKind): AgentTool {
    const name = SUBMIT_TOOL_NAMES[kind];
    return {
      name,
      label: kind === "plan" ? "Submit plan" : "Submit goal",
      description:
        kind === "plan"
          ? "Submit one new complete Markdown implementation plan for user approval. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the plan and submit a new full snapshot in this turn. Do not use this until the plan is concrete."
          : "Submit one new complete Markdown goal contract for user approval: the outcome to reach, the acceptance criteria that prove it, and the boundaries you must not cross. Prior submissions are immutable historical checkpoints; after a rejected, expired, or interrupted approval, revise the contract and submit a new full snapshot in this turn. Do not use this until the goal is unambiguous and every criterion is checkable.",
      parameters: Type.Object({
        title: Type.String({
          description:
            kind === "plan"
              ? "A concise title for the implementation plan."
              : "A concise title naming the goal.",
        }),
        markdown: Type.String({
          description:
            kind === "plan"
              ? "The exact Markdown implementation plan, including files, behavior, and validation."
              : "The exact Markdown goal contract, with a Goal section, an Acceptance criteria section of objectively checkable items, and a Boundaries section. Describe outcomes, not implementation steps.",
        }),
        question: Type.String({
          description:
            kind === "plan"
              ? "The question or decision the user should answer when approving this plan."
              : "The question or decision the user should answer when approving this goal contract.",
        }),
      }),
      executionMode: "sequential",
      execute: async (toolCallId, params) => {
        const title =
          isRecord(params) && typeof params.title === "string"
            ? params.title.trim()
            : "";
        const markdown =
          isRecord(params) && typeof params.markdown === "string"
            ? params.markdown
            : "";
        const question =
          isRecord(params) && typeof params.question === "string"
            ? params.question.trim()
            : "";
        if (!title || !markdown.trim() || !question) {
          return {
            content: [
              {
                type: "text",
                text: `${name} requires non-empty title, markdown, and question.`,
              },
            ],
            details: { errorCode: "PLAN_INVALID_ARGUMENT" },
            isError: true,
          };
        }
        let result: { status?: string; proposal?: PlanProposal };
        try {
          result = await rtHost.host.call("plans.submit", {
            sessionId: rtHost.sessionId,
            // This is the durable host turn ID passed into the runtime for the
            // current prompt, not a newly generated provider-side identifier.
            turnId: rtHost.turnId,
            toolCallId,
            kind,
            title,
            markdown,
            question,
          });
        } catch (error) {
          const recovery = planWorkspaceRequiredResult(error);
          if (recovery) return recovery;
          const errorCode =
            (error as { data?: { errorCode?: string } })?.data?.errorCode ??
            "PLAN_SUBMIT_FAILED";
          return {
            content: [
              {
                type: "text",
                text: `${modeLabel(kind)} submission failed: ${errorCode}`,
              },
            ],
            details: { errorCode },
            isError: true,
            terminate: true,
          };
        }

        const proposal = result.proposal;
        if (
          result.status !== "pending" ||
          !proposal ||
          typeof proposal.id !== "string" ||
          !proposal.artifact ||
          typeof proposal.artifact.relativePath !== "string" ||
          typeof proposal.artifact.sha256 !== "string" ||
          typeof proposal.artifact.sizeBytes !== "number"
        ) {
          return {
            content: [
              {
                type: "text",
                text: `${modeLabel(kind)} submission returned an invalid proposal.`,
              },
            ],
            details: { errorCode: "PLAN_SUBMIT_FAILED" },
            isError: true,
            terminate: true,
          };
        }

        rtHost.setPlanningState("awaiting_approval", {
          kind,
          proposalId: proposal.id,
          title: proposal.title || title,
          markdown: proposal.markdown || markdown,
          question: proposal.question || question,
          artifact: proposal.artifact,
          version: proposal.version,
          plan: proposal.markdown || markdown,
          executionId: proposal.executionId,
          executionState: proposal.executionState,
          proposal,
        });
        return {
          content: [
            {
              type: "text",
              text:
                kind === "plan"
                  ? "Plan submitted for approval. Execution will begin only after approval."
                  : "Goal contract submitted for approval. Autonomous execution will begin only after approval.",
            },
          ],
          details: { proposal },
          terminate: true,
        };
      },
    };
  
}

export function buildGoalReportToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: GOAL_REPORT_TOOL_NAME,
      label: "Report goal progress",
      description:
        "Record one durable checkpoint for the currently approved Goal. Call this only after the work and verification for this execution round are finished. Mark a criterion met only with concrete evidence; choose complete only when every criterion is met, continue when verified work remains, or blocked when a contract boundary or external dependency prevents progress. This call ends the current round; the Host may schedule the next bounded round.",
      parameters: Type.Object({
        outcome: Type.Union([
          Type.Literal("continue"),
          Type.Literal("complete"),
          Type.Literal("blocked"),
        ]),
        summary: Type.String({
          minLength: 1,
          maxLength: 4_000,
          description: "Concise progress summary or the reason work is blocked.",
        }),
        criteria: Type.Array(
          Type.Object({
            criterion: Type.String({
              minLength: 1,
              maxLength: 1_000,
              description: "One acceptance criterion from the approved Goal.",
            }),
            status: Type.Union([Type.Literal("met"), Type.Literal("unmet")]),
            evidence: Type.Array(
              Type.String({
                minLength: 1,
                maxLength: 2_000,
                description: "Observed command output, test result, or artifact/path that supports this status.",
              }),
              { minItems: 1, maxItems: 10 },
            ),
          }),
          { minItems: 1, maxItems: 50 },
        ),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const execution = rtHost.activeGoalExecution;
        const report = goalProgressReportFromUnknown(params);
        if (!execution || execution.kind !== "goal") {
          return {
            content: [{ type: "text", text: "No approved Goal execution is active." }],
            details: { errorCode: "GOAL_EXECUTION_STALE" },
            isError: true,
            terminate: true,
          };
        }
        if (!report) {
          return {
            content: [{ type: "text", text: "The Goal progress report is invalid; every acceptance criterion needs a status and completed criteria need evidence." }],
            details: { errorCode: "GOAL_REPORT_INVALID" },
            isError: true,
            terminate: true,
          };
        }
        try {
          await rtHost.host.call("goals.report", {
            sessionId: rtHost.sessionId,
            proposalId: execution.proposalId,
            executionId: execution.id,
            turnId: rtHost.turnId,
            report,
          });
        } catch (error) {
          const errorCode =
            (error as { data?: { errorCode?: string } })?.data?.errorCode ??
            "GOAL_REPORT_STALE";
          return {
            content: [{ type: "text", text: `The Goal checkpoint was not saved (${errorCode}); this round will stop for review.` }],
            details: { errorCode },
            isError: true,
            terminate: true,
          };
        }
        const criteria = report.criteria
          .map((item) => {
            const proof = item.evidence.map((entry) => `  - ${entry}`).join("\n");
            return `- [${item.status}] ${item.criterion}${proof ? `\n${proof}` : ""}`;
          })
          .join("\n");
        return {
          content: [{
            type: "text",
            text: `Goal checkpoint saved (${report.outcome}). ${report.summary}\n${criteria}`,
          }],
          details: { goalReport: report },
          terminate: true,
        };
      },
    };
  
}

export function buildToolSearchToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: TOOL_SEARCH_NAME,
      label: "Tool Search",
      description:
        "Find and activate an on-demand tool by exact name or capability. Use this before calling an inactive tool listed under On-demand tools, even when its schema is already visible. Activation does not bypass approval or mode restrictions.",
      parameters: Type.Object({
        query: Type.String({
          description:
            "Exact tool name or a short capability description, for example `BrowserPreview` or `validate plugin`.",
        }),
      }),
      execute: async (_toolCallId, params) => {
        const query =
          isRecord(params) && typeof params.query === "string"
            ? params.query.trim()
            : "";
        const matches = rtHost.findDeferredTools(query);
        const activated = rtHost.activateDeferredTools(matches);
        const available = [...rtHost.deferredToolNames];
        const availablePreview = available.slice(0, MAX_TOOL_SEARCH_RESULT_NAMES);
        const remaining = available.length - availablePreview.length;
        const text =
          activated.length > 0
            ? `Activated on-demand tools: ${activated.join(", ")}. They are available on the next model turn.`
            : matches.length > 0
              ? `These tools are already active: ${matches.join(", ")}.`
              : `No matching on-demand tool. Available names: ${availablePreview.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}.`;
        return {
          content: [{ type: "text", text }],
          details: {
            query,
            matches,
            activated,
            ...(activated.length > 0 ? { addedToolNames: activated } : {}),
          },
        };
      },
    };
  
}

export function buildEnterModeToolImpl(rtHost: RuntimeHost, kind: ProposalKind): AgentTool {
    const name = ENTER_TOOL_NAMES[kind];
    const label = modeLabel(kind);
    return {
      name,
      label: `Enter ${label} Mode`,
      description:
        kind === "plan"
          ? "Switch this same agent into Plan mode after the host confirms the durable session transition. Use when the user wants to agree on the implementation steps before any change is made."
          : "Switch this same agent into Goal mode after the host confirms the durable session transition. Use when the user states an outcome and wants you to agree on the goal and its acceptance criteria, then reach it autonomously.",
      parameters: Type.Object({}),
      executionMode: "sequential",
      execute: async (toolCallId) => {
        await rtHost.host.call("plans.enter", {
          sessionId: rtHost.sessionId,
          turnId: rtHost.turnId,
          toolCallId,
          kind,
        });
        // The host is authoritative. Rebuild the live prompt and tool set only
        // after plans.enter has committed the new mode.
        rtHost.setMode(kind);
        return {
          content: [
            {
              type: "text",
              text:
                kind === "plan"
                  ? "Plan mode is active. Inspect the workspace, formulate the plan, then call SubmitPlan for approval."
                  : "Goal mode is active. Clarify the outcome and how it will be verified, then call SubmitGoal for approval.",
            },
          ],
          details: { mode: kind, kind, planningState: "planning" },
        };
      },
    };
  
}

/**
   * The model side of compaction, copied from Codex: a parameterless request
   * for a new context window. It only records the request — compaction happens
   * at the next turn boundary, where the host already owns it, so a model that
   * calls this mid-batch does not lose the results it is still holding.
   */
export function buildContextCompactionToolImpl(rtHost: RuntimeHost): AgentTool {
    return {
      name: CONTEXT_COMPACTION_TOOL_NAME,
      label: "New Context",
      description: CONTEXT_COMPACTION_TOOL_DESCRIPTION,
      parameters: Type.Object({}),
      execute: async () => {
        rtHost.pendingModelCompaction = true;
        return {
          content: [
            {
              type: "text",
              text: CONTEXT_COMPACTION_TOOL_REPLY[rtHost.compactionStrategy],
            },
          ],
          details: { queued: true },
        };
      },
    };
  
}

export function waitForAskToolImpl(rtHost: RuntimeHost, request: AskToolRequest, signal?: AbortSignal): Promise<Array<string[] | null>> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (answers: Array<string[] | null>) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        rtHost.pendingAskTools.delete(request.requestId);
        resolve(answers);
      };
      const abort = () => finish(request.questions.map(() => null));
      rtHost.pendingAskTools.set(request.requestId, { request, resolve: finish });
      rtHost.emit({ type: "asktool_request", request });
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  
}

export function normalizeAskQuestionsImpl(rtHost: RuntimeHost, params: unknown): AskToolQuestion[] | undefined {
    if (!isRecord(params) || !Array.isArray(params.questions)) return undefined;
    const questions: AskToolQuestion[] = [];
    for (const raw of params.questions) {
      if (!isRecord(raw)) return undefined;
      const question = typeof raw.question === "string" ? raw.question.trim() : "";
      if (!question || !isAskToolQuestionWithinLimit(question)) return undefined;
      const options: AskToolQuestion["options"] = [];
      const seenLabels = new Set<string>();
      if (Array.isArray(raw.options)) {
        for (const rawOption of raw.options) {
          const option = normalizeAskToolOption(rawOption);
          if (!option) continue;
          const label = askToolOptionLabel(option);
          if (seenLabels.has(label)) continue;
          seenLabels.add(label);
          options.push(option);
        }
      }
      if (options.length === 0) return undefined;
      questions.push({
        question,
        options,
        ...(raw.multiSelect === true ? { multiSelect: true } : {}),
      });
    }
    return questions.length > 0 && questions.length <= 20 ? questions : undefined;
  
}

export function resolvePendingAskToolsImpl(rtHost: RuntimeHost): void {
    const pending = [...rtHost.pendingAskTools.values()];
    rtHost.pendingAskTools.clear();
    for (const entry of pending) {
      entry.resolve(entry.request.questions.map(() => null));
    }
  
}

/**
   * When a parent assistant message mixes `Task` with `Read`/`Glob`/`Grep`, any
   * read ordered after a writable `Task` in that same message waits for the
   * preceding writable delegation(s) from that message to settle before reading
   * the workspace, while `Task` itself still returns its ADR 0089 started state.
   */
export async function waitForBatchWritableDelegationsImpl(rtHost: RuntimeHost, toolCallId: string, signal?: AbortSignal): Promise<void> {
    if (!toolCallId || rtHost.mutationOwners.has(toolCallId)) return;
    const messages = rtHost.agent?.state.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const toolCalls = message.content.filter(
        (block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
          block.type === "toolCall",
      );
      const currentIndex = toolCalls.findIndex((call) => call.id === toolCallId);
      if (currentIndex < 0) continue;
      if (currentIndex === 0) return;
      const precedingTaskIds = new Set(
        toolCalls
          .slice(0, currentIndex)
          .filter((call) => call.name === SUBAGENT_TOOL_NAME)
          .map((call) => call.id),
      );
      if (precedingTaskIds.size === 0) return;
      const running = [...rtHost.delegations.values()].filter(
        (record) =>
          record.status === "running" &&
          record.writable === true &&
          record.parentToolCallId !== undefined &&
          precedingTaskIds.has(record.parentToolCallId),
      );
      if (running.length === 0) return;
      const completions = Promise.all(running.map((record) => record.completion));
      if (!signal) {
        await completions;
        return;
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void completions.finally(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return;
    }
  
}

/**
   * Records what a prepared builtin call will touch so the batch can order it
   * (`withBatchTurn`). Runs after every check that can block the call. Tools
   * without claims are sequential, or Task, whose mixed batches pi already
   * runs sequentially.
   */
export async function registerBatchCallImpl(rtHost: RuntimeHost, context: BeforeToolCallContext, builtinToolNames?: ReadonlySet<string>, delegationId?: string): Promise<void> {
    const name = context.toolCall.name;
    if (!rtHost.batchPlanner.supported || !TOOL_EXECUTION_SPECS[name]?.file) return;
    // pi prepares/executes sequential batches one call at a time. They must
    // not seal a partial registration and later try to append to it.
    const calls = context.assistantMessage.content.filter((block) => block.type === "toolCall");
    if (resolveBatchExecutionMode(context.assistantMessage) === "sequential"
      || calls.some((call) => context.context?.tools?.find((tool) => tool.name === call.name)?.executionMode !== "parallel")) return;
    const selected = context.context?.tools?.find((tool) => tool.name === name);
    const builtin = builtinToolNames ? builtinToolNames.has(name) : selected && rtHost.builtinTools.has(selected);
    const batch: unknown = context.assistantMessage;
    if (!builtin || !isRecord(context.args) || !isRecord(batch)) return;
    await rtHost.batchPlanner.register(
      batch,
      context.args,
      { toolName: name, toolCallId: context.toolCall.id,
        ordinal: context.assistantMessage.content.findIndex((block) => block.type === "toolCall" && block.id === context.toolCall.id),
        args: normalizeToolParams(name, context.args), delegationId },
    );
  
}

export async function preparePathToolCallImpl(rtHost: RuntimeHost, context: BeforeToolCallContext, apply?: (instructions: ProjectInstructions | undefined) => void, builtinToolNames?: ReadonlySet<string>): Promise<void> {
    const name = context.toolCall.name;
    const selected = context.context?.tools?.find((tool) => tool.name === name);
    const builtin = builtinToolNames ? builtinToolNames.has(name) : selected && rtHost.builtinTools.has(selected);
    if (!builtin) return;
    if (!builtinToolNames && READ_ONLY_CORE_TOOLS.has(name)) {
      await rtHost.waitForBatchWritableDelegations(context.toolCall.id);
    }
    if (!PATH_SCOPED_INSTRUCTION_TOOLS.has(name)) return;
    const params = normalizeToolParams(name, context.args);
    requireAliasedParams(name, params);
    await rtHost.loadPathInstructions(name, params, apply);
    if (typeof context.args === "object" && context.args !== null) {
      rtHost.preparedPathToolArgs.set(context.args, params);
    }
  
}
