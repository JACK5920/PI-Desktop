// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { RuntimeInternals } from "./runtime-internal.js";
import { MAX_MUTATION_RECOVERY_FAILURES, BASH_PATCH_FAILURE_KEY, RECOVERABLE_MUTATION_ERROR_CODES, mutationFailureKey, isPatchCommand, mutationTerminationMessage } from "./mutation-recovery.js";
import { buildJobTools } from "./background-job-tools.js";
import { imageGenerationDescription } from "./image-generation/tool.js";
import { todoWriteDescription } from "./todo-tool.js";
import { createJevClassifierTool } from "./jev-classifier-tool.js";
import { scheduledToolParameters, scheduledToolDescriptions } from "./scheduled-tools.js";
import { remoteMutationIdentity } from "./remote-workspace.js";
import { randomUUID } from "node:crypto";
import { type AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { AskToolRequest } from "@pi-desktop/shared";
import { formatAskToolOutput, isToolsOutputParams, MAX_ASK_TOOL_QUESTION_CHARS } from "@pi-desktop/shared";
import { checkGenUiFragment, genUiFragmentCheckNote, isGenUiFragmentPath } from "./gen-ui-fragment-check.js";
import { isRecord } from "./agent-messages.js";
import { hostContentBlockText } from "./tool-result-content.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import { SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import { ASK_TOOL_NAME, PATH_MUTATING_TOOLS, READ_ONLY_CORE_TOOLS, TASKWAIT_DEFAULT_TIMEOUT_SECONDS, TASKWAIT_MAX_TIMEOUT_SECONDS, TOOL_ABORT_GRACE_MS, TOOL_OUTPUT_UPDATE_THROTTLE_MS, appendToolProgress, commandShellToolDescription, commandTimeoutMs, compactionEnabled, normalizeToolParams, requireAliasedParams, withoutInlineBinary } from "./runtime-support.js";
import { buildToolParameters } from "./runtime-tool-parameters.js";

type RuntimeHost = Pick<RuntimeInternals, "activeApprovedExecution" | "activeGoalExecution" | "activeToolAborts" | "activeToolCalls" | "activeToolProgressCleanups" | "batchPlanner" | "builtinTools" | "commandShell" | "compactionEnabled" | "computerUseEnabled" | "delegateMutationTerminations" | "delegatePermissionScopes" | "delegateWorktrees" | "delegatedToolCallIds" | "disposed" | "extensionRunner" | "failedHostToolCalls" | "host" | "instructionExecution" | "jevApiKey" | "mode" | "mutationFailureCounts" | "mutationOwners" | "mutationRecoveryGraces" | "pendingMutationTermination" | "pendingSteering" | "pluginSkills" | "pluginTools" | "preparedPathToolArgs" | "projectPath" | "provider" | "remoteWorkspace" | "runCancelled" | "scratchDir" | "sessionId" | "steeringAdmission" | "steeringWaitAbort" | "subagents" | "terminatingToolCalls" | "turnHadError" | "turnId" | "visualizationsDir" | "workspaceRoot" | "writeLocks" | "buildContextCompactionTool" | "buildEnterModeTool" | "buildGoalReportTool" | "buildSubagentListTool" | "buildSubagentStopTool" | "buildSubagentTool" | "buildSubagentWaitTool" | "buildSubmitTool" | "loadPathInstructions" | "normalizeAskQuestions" | "pathLockKey" | "waitForAskTool" | "waitForBatchWritableDelegations">;

export function buildToolDefinitionsImpl(rtHost: RuntimeHost): AgentTool[] {
    // With a scratch dir provisioned, file tools accept absolute paths into
    // it as a second root (D114); keep the wording in sync with host-core.
    const scratchPathHint = rtHost.scratchDir
      ? " `path` is workspace-relative, or an absolute path inside the session scratch directory."
      : "";
    const externalPathHint =
      " An explicit path outside the workspace and session scratch roots requires permission unless the effective mode is Auto.";
    const describe = (toolName: string): string => {
      if (toolName === "GenerateImages") return imageGenerationDescription;
      if (scheduledToolDescriptions[toolName]) return scheduledToolDescriptions[toolName];
      switch (toolName) {
        case "Computer":
          return "Use this for the currently approved desktop-control capability only when the user explicitly requests interaction with a native application. State your intended action, use the host's bounded grant, and stop immediately when the host refuses or the user presses Stop.";
        case "BrowserPreview":
          return "Open an HTML file in PI-Desktop's built-in browser panel. `path` may be relative to a project folder or this session's scratch directory, or an absolute path inside those roots. No project is required for scratch previews. The preview live-reloads on later edits to the file or its sibling assets, so call once per page.";
        case "Read":
          return (
            "Read a bounded window from an existing regular text file, never a directory. " +
            "The result always includes `totalLines` so you know the file\'s scale upfront. " +
            "`content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. " +
            "`truncated` is true only when this window was cut short, not merely because the file continues. " +
            "For files beyond the default window, use Grep to locate the target content first, then Read " +
            "the relevant range with `offset` and `limit`. Activate and use Glob " +
            "when a directory must be listed or the file name is uncertain." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Glob":
          return (
            "List files by glob pattern, newest first. Use `path` to scope the " +
            "directory and `limit` to bound results; patterns use `/` as a " +
            "portable separator." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Grep":
          return (
            "Search file contents with a Rust-compatible regex. `path` may name one file " +
            "or a directory tree. Use `path` and " +
            "`include` to narrow the scan, `headLimit` to bound results, and " +
            'outputMode: "filesWithMatches" or "count" when content is unnecessary; ' +
            "`path` accepts portable relative paths." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Write":
          return `Create or overwrite a file. Deliverables go into the workspace; temporary/intermediate files go into the scratch directory.${scratchPathHint}${externalPathHint}`;
        case "Edit":
          return `Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. Ops: PUT N.=M: replace inclusive lines N–M; PUT <N: insert before N; PUT >N: insert after N; PUT >$: append; CUT N.=M delete; REM delete the file; MV DEST rename after other ops. Body rows are + plus the final line text. Every PUT with body rows must include the trailing colon, for example PUT 48.=48:; PUT 48.=48 followed by + rows is invalid. A colonless PUT is only for a register paste such as PUT <1 @name. No -old or context rows. Ranges name only the lines being changed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess. Do not edit the same path concurrently.${scratchPathHint}${externalPathHint}`;
        case "Bash":
          return `${commandShellToolDescription(rtHost.commandShell, rtHost.scratchDir)} Use Edit or Write instead of apply_patch, git apply, or patch; do not retry a failed shell patch command repeatedly.`;
        case "TodoWrite":
          return todoWriteDescription;
        case ASK_TOOL_NAME:
          return `Ask the user one or more questions. Keep each question to ${MAX_ASK_TOOL_QUESTION_CHARS} characters or fewer. Use Markdown in question text and option labels when formatting helps (for example, emphasis, inline code, or lists); the desktop card renders it safely. Plain strings and existing { label, description? } options are accepted; descriptions remain plain text and answers return the selected source label. The card always provides a custom user-input option.`;
        case "PluginScaffold":
          return "Create a PI-Desktop plugin from a template and load it for development. `directory` is workspace-relative and must be empty or new; `template` is one of panel-basic, agent-tool-basic, skill-pack, full-demo. Use this instead of hand-writing plugin files.";
        case "PluginCheck":
          return "Validate a PI-Desktop plugin directory against every rule the installer enforces (manifest, entry file, panel, skills, permissions, package limits). `directory` is workspace-relative. Run this before packaging.";
        case "PluginPack":
          return "Package a PI-Desktop plugin directory into an installable dist/<id>-<version>.piplug. `directory` is workspace-relative. Runs the same validation as PluginCheck first and refuses to package a plugin with errors. Never build a .piplug with shell tools — the installer only accepts uncompressed archives.";
        default:
          return `${toolName} tool via PI-Desktop host-core`;
      }
    };
    // One entry per tool: the shapes diverge enough that a chain of ternaries
    // stopped being readable.
    const parameters = buildToolParameters();
    const exec = (toolName: string): AgentTool => {
      const run: AgentTool["execute"] = async (
        toolCallId,
        params,
        signal,
        onUpdate,
      ) => {
        const mutationPath = PATH_MUTATING_TOOLS.has(toolName) && isRecord(params) && typeof params.path === "string"
          ? rtHost.remoteWorkspace
            ? remoteMutationIdentity(rtHost.remoteWorkspace, params.path)
            : await mutationFailureKey(
                params.path,
                rtHost.workspaceRoot ?? rtHost.projectPath ?? rtHost.scratchDir,
              )
          : undefined;
        const isBash = toolName === "Bash";
        const timeoutMs = isBash ? commandTimeoutMs(params) : undefined;
        let progress = "";
        let progressDirty = false;
        let progressTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let abortRequested = false;
        let cleaned = false;
        let abortError: unknown;
        let abortPromise: Promise<void> | undefined;
        let cleanup: (flush: boolean) => void = () => undefined;
        const flushProgress = () => {
          progressTimer = undefined;
          if (!onUpdate || !progress || !progressDirty) return;
          progressDirty = false;
          try {
            onUpdate({
              content: [{ type: "text", text: progress }],
              details: { output: progress },
            });
          } catch {
            // Progress is advisory; a renderer callback must not fail the tool.
          }
        };
        const scheduleProgress = () => {
          if (!onUpdate || progressTimer || settled) return;
          progressTimer = setTimeout(flushProgress, TOOL_OUTPUT_UPDATE_THROTTLE_MS);
        };
        const unsubscribeOutput = isBash && rtHost.host.onNotification
          ? rtHost.host.onNotification((method, params) => {
              if (
                settled ||
                method !== "tools.output" ||
                !isToolsOutputParams(params) ||
                params.sessionId !== rtHost.sessionId ||
                params.toolCallId !== toolCallId ||
                params.commandShellId !== rtHost.commandShell.id
              ) {
                return;
              }
              progress = appendToolProgress(progress, params.chunk);
              progressDirty = true;
              scheduleProgress();
            })
          : undefined;
        // Read-only core tools may be abandoned locally if host-core is still
        // waiting on a blocking read/search. Mutating, MCP, and plugin calls
        // must settle before the turn is reported stopped. Bash and image
        // generation retain their host process-abort path and grace window.
        const hostAbortsProcess = isBash || toolName === "GenerateImages" || toolName === "Computer";
        const canAbandonWait = READ_ONLY_CORE_TOOLS.has(toolName);
        const abortedMarker = Symbol("tool-aborted");
        let resolveAborted: (marker: typeof abortedMarker) => void = () => undefined;
        const aborted = new Promise<typeof abortedMarker>((resolve) => {
          resolveAborted = resolve;
        });
        let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
        let stopped = false;
        let admissionId: string | undefined;
        const abort = () => {
          if (abortRequested || settled) return;
          abortRequested = true;
          abortPromise = rtHost.host
            .call("tools.abort", {
              sessionId: rtHost.sessionId,
              toolCallId,
              toolName,
            })
            .then(
              () => undefined,
              (error) => {
                abortError = error;
              },
            );
          // Release progress/output resources before arming the grace window:
          // cleanup is idempotent and must not race the timer it would clear.
          cleanup(true);
          if (hostAbortsProcess) {
            // Bounded window for the partial output the host collected before
            // the kill; past it the turn ends regardless.
            abortGraceTimer = setTimeout(
              () => resolveAborted(abortedMarker),
              TOOL_ABORT_GRACE_MS,
            );
          } else if (canAbandonWait) {
            // These tools are read-only, so returning before their host-side
            // work drains cannot leave a write or external action behind.
            resolveAborted(abortedMarker);
          }
        };

        cleanup = (flush: boolean) => {
          if (cleaned) return;
          cleaned = true;
          settled = true;
          if (progressTimer) clearTimeout(progressTimer);
          if (flush) flushProgress();
          unsubscribeOutput?.();
          signal?.removeEventListener("abort", abort);
          rtHost.activeToolProgressCleanups.delete(cleanup);
          rtHost.activeToolAborts.delete(abort);
          rtHost.steeringAdmission.settle(admissionId);
        };
        rtHost.activeToolProgressCleanups.add(cleanup);
        if (signal?.aborted) {
          cleanup(false);
          throw Object.assign(new Error("tool execution aborted before it started"), {
            errorCode: "TOOL_ABORTED",
          });
        }
        if (signal) {
          signal.addEventListener("abort", abort, { once: true });
        }
        rtHost.activeToolAborts.add(abort);
        if (!rtHost.delegatedToolCallIds.has(toolCallId) && rtHost.activeToolCalls.has(toolCallId)) {
          if (rtHost.pendingSteering.size > 0) {
            cleanup(false);
            return rtHost.steeringAdmission.skip(toolCallId);
          }
          admissionId = rtHost.steeringAdmission.register(toolCallId);
        }

        let result: {
          ok: boolean;
          content: unknown;
          isError?: boolean;
          errorCode?: string;
          denied?: boolean;
        } | undefined;
        let executionError: unknown;
        let executionFailed = false;
        try {
          const execution = rtHost.host.call<{
              ok: boolean;
              content: unknown;
              isError?: boolean;
              errorCode?: string;
              denied?: boolean;
            }>("tools.execute", {
              sessionId: rtHost.sessionId,
              turnId: rtHost.turnId,
              ...(admissionId ? { admissionId } : {}),
              toolCallId,
              toolName,
              args: params,
              ...(rtHost.batchPlanner.ticket(toolCallId) ? { fileBatchTicket: rtHost.batchPlanner.ticket(toolCallId) } : {}),
              mode: rtHost.mode,
              ...(isBash
                ? {
                    expectedCommandShellId: rtHost.commandShell.id,
                    expectedCommandShellDialect: rtHost.commandShell.dialect,
                    timeoutMs,
                    ...(isRecord(params) && params.runInBackground === true
                      ? { runInBackground: true }
                      : {}),
                  }
                : {}),
              ...(toolName.startsWith("plugin_")
                ? (() => {
                    const def = rtHost.pluginTools.find(
                      (tool) => tool.name === toolName,
                    );
                    return {
                      declaredRisk: def?.risk,
                      // Plan-safe action list lets host-core admit the
                      // plugin tool in Plan/Goal modes (ADR 0211).
                      ...(Array.isArray(def?.planSafeActions) &&
                      def!.planSafeActions.length > 0
                        ? { planSafeActions: [...def!.planSafeActions] }
                        : {}),
                    };
                  })()
                : {}),
              // A delegate's tool call carries its definition's permission
              // scope (ADR 0089); the host resolves the call under that scope
              // instead of the session mode. Parent calls never carry it.
              ...(rtHost.delegatePermissionScopes.has(toolCallId)
                ? { permissionScope: rtHost.delegatePermissionScopes.get(toolCallId) }
                : {}),
              // A Write/Edit delegate of an isolated session runs in its own
              // worktree; host-core resolves the key against its registry.
              ...(rtHost.delegateWorktrees.has(toolCallId)
                ? { delegationId: rtHost.delegateWorktrees.get(toolCallId) }
                : {}),
            });
          // #1767: read-only host work must not keep the user-facing turn open
          // indefinitely. Other tool classes deliberately wait for the Host
          // result so a write or extension action cannot outlive a reported
          // stop.
          const raced = await Promise.race([execution, aborted]);
          if (raced === abortedMarker) {
            stopped = true;
          } else {
            result = raced;
          }
        } catch (error) {
          executionFailed = true;
          executionError = error;
        } finally {
          rtHost.delegatePermissionScopes.delete(toolCallId);
          cleanup(true);
          // cleanup is a no-op once the abort path has run, so the grace timer
          // it armed is released here instead.
          if (abortGraceTimer) clearTimeout(abortGraceTimer);
        }
        // A local read-only stop cannot depend on the same Host answering a
        // second RPC. Its abort request already observes late rejections.
        // Other tools retain Host settlement ownership for their side effects.
        if (!canAbandonWait) {
          if (abortPromise) await abortPromise;
          if (abortError) throw abortError;
        }
        if (stopped) {
          throw Object.assign(
            new Error(`tool execution aborted while ${toolName} was running`),
            { errorCode: "TOOL_ABORTED" },
          );
        }
        if (executionFailed) throw executionError;
        if (!result) throw new Error("tool execution returned no result");
        if (!stopped && result.errorCode === "TOOL_SKIPPED" && admissionId) {
          return rtHost.steeringAdmission.skip(toolCallId);
        }
        const recordParams = isRecord(params) ? params : undefined;
        const failedToolExecution = !result.ok && result.denied !== true;
        const failedEditPath =
          toolName === "Edit" &&
          failedToolExecution &&
          typeof recordParams?.path === "string"
            ? recordParams.path
            : undefined;
        const failedPatchCommand =
          toolName === "Bash" &&
          failedToolExecution &&
          isPatchCommand(recordParams?.command);
        const mutationOwner = rtHost.mutationOwners.get(toolCallId);
        const targetKey = failedEditPath
          ? mutationPath
          : failedPatchCommand
            ? BASH_PATCH_FAILURE_KEY
            : undefined;
        const failureKey = targetKey
          ? `${mutationOwner ?? "parent"}\0${targetKey}`
          : undefined;
        const mutationFailureKind = failedEditPath
          ? "edit"
          : failedPatchCommand
            ? "patch-command"
            : undefined;
        // A recoverable code is forgiven once per path, not once per call: a
        // stale tag followed by unseen lines is two different honest failures,
        // while the same code twice on the same path is a model that ignored
        // what the first error told it.
        const graceKey =
          failureKey !== undefined &&
          typeof result.errorCode === "string" &&
          RECOVERABLE_MUTATION_ERROR_CODES.has(result.errorCode)
            ? `${failureKey}\u0000${result.errorCode}`
            : undefined;
        const grantedRecoveryGrace =
          graceKey !== undefined && !rtHost.mutationRecoveryGraces.has(graceKey);
        if (graceKey !== undefined && grantedRecoveryGrace) {
          rtHost.mutationRecoveryGraces.add(graceKey);
        }
        const mutationFailureAttempt =
          failureKey && !grantedRecoveryGrace
            ? (rtHost.mutationFailureCounts.get(failureKey) ?? 0) + 1
            : undefined;
        const terminateAfterMutationFailure =
          mutationFailureAttempt !== undefined &&
          mutationFailureAttempt >= MAX_MUTATION_RECOVERY_FAILURES;
        if (failureKey && mutationFailureAttempt !== undefined) {
          rtHost.mutationFailureCounts.set(failureKey, mutationFailureAttempt);
        }
        // The guard counts consecutive failures. A write that landed is
        // progress, so it clears that path's history instead of leaving one
        // stale strike to terminate the next unrelated failure.
        if (!failureKey && result.ok) {
          const succeededTarget =
            PATH_MUTATING_TOOLS.has(toolName) && typeof recordParams?.path === "string"
              ? mutationPath
              : toolName === "Bash" && isPatchCommand(recordParams?.command)
                ? BASH_PATCH_FAILURE_KEY
                : undefined;
          const succeededKey = succeededTarget
            ? `${mutationOwner ?? "parent"}\0${succeededTarget}`
            : undefined;
          if (succeededKey !== undefined) {
            rtHost.mutationFailureCounts.delete(succeededKey);
            for (const key of rtHost.mutationRecoveryGraces) {
              if (key.startsWith(`${succeededKey}\u0000`)) {
                rtHost.mutationRecoveryGraces.delete(key);
              }
            }
          }
        }
        if (terminateAfterMutationFailure) {
          rtHost.terminatingToolCalls.add(toolCallId);
          // The loop stops after this batch, so nothing downstream would
          // explain why. Hold the reason for agent_end to turn into a visible
          // row instead of a turn that just ends.
          if (!mutationOwner) {
            rtHost.pendingMutationTermination = {
              kind: mutationFailureKind ?? "edit",
              target: failedEditPath ?? "the patch command",
              ...(typeof result.errorCode === "string"
                ? { lastErrorCode: result.errorCode }
                : {}),
            };
          } else {
            const kind = mutationFailureKind ?? "edit";
            rtHost.delegateMutationTerminations.set(toolCallId, {
              code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
              message: mutationTerminationMessage(
                kind,
                failedEditPath ?? "the patch command",
                result.errorCode,
              ),
            });
          }
        }
        const rawContent = result.content;
        const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
        let text: string;
        let details: unknown = rawContent;
        const vision = visionFromModelConfig(rtHost.provider.modelConfig);
        // Collect image blocks from a content-block array; only well-formed
        // image entries ({ type, data, mimeType }) are accepted.
        const collectImageBlocks = (blocks: unknown[]): void => {
          for (const block of blocks) {
            if (
              isRecord(block) &&
              block.type === "image" &&
              typeof block.data === "string" &&
              typeof block.mimeType === "string"
            ) {
              if (vision) {
                imageBlocks.push({
                  type: "image",
                  data: block.data,
                  mimeType: block.mimeType,
                });
              }
            }
          }
        };
        if (typeof rawContent === "string") {
          text = rawContent;
        } else if (Array.isArray(rawContent)) {
          // Plugin tools may return a bare content-block array
          // ([{ type: "text" }, { type: "image" }]); render the text blocks
          // and hand images to the model instead of stringifying (#1360).
          const textParts: string[] = [];
          for (const block of rawContent) {
            const blockText = hostContentBlockText(block);
            if (blockText !== undefined) textParts.push(blockText);
          }
          collectImageBlocks(rawContent);
          text =
            textParts.join("\n") ||
            JSON.stringify(withoutInlineBinary(rawContent), null, 2);
          details = { blocks: rawContent, imageCount: imageBlocks.length };
        } else if (isRecord(rawContent) && Array.isArray(rawContent.content)) {
          // MCP tools return `content: [{ type: "image" | "text", ... }]`.
          const contentBlocks = rawContent.content;
          const textParts: string[] = [];
          for (const block of contentBlocks) {
            const blockText = hostContentBlockText(block);
            if (blockText !== undefined) textParts.push(blockText);
          }
          collectImageBlocks(contentBlocks);
          text =
            textParts.join("\n") ||
            JSON.stringify(withoutInlineBinary(rawContent), null, 2);
          details = { ...rawContent, imageCount: imageBlocks.length };
        } else if (isRecord(rawContent) && Array.isArray(rawContent.images)) {
          text =
            typeof rawContent.text === "string"
              ? rawContent.text
              : JSON.stringify(
                  { ...rawContent, images: undefined },
                  null,
                  2,
                );
          for (const image of rawContent.images) {
            if (
              !isRecord(image) ||
              typeof image.data !== "string" ||
              typeof image.mimeType !== "string"
            ) {
              continue;
            }
            if (vision) {
              imageBlocks.push({
                type: "image",
                data: image.data,
                mimeType: image.mimeType,
              });
            }
          }
          const { images: _images, ...rest } = rawContent;
          details = {
            ...rest,
            ...(typeof rawContent.path === "string" ? { path: rawContent.path } : {}),
            imageCount: imageBlocks.length,
          };
        } else {
          text = JSON.stringify(rawContent, null, 2);
        }
        if (!result.ok) rtHost.failedHostToolCalls.add(toolCallId);
        // A visualization fragment gets one cheap static check in its Write
        // result, so a broken card is fixed in one Edit instead of left blank.
        if (
          toolName === "Write" &&
          result.ok &&
          typeof recordParams?.content === "string" &&
          isGenUiFragmentPath(recordParams.path, rtHost.visualizationsDir)
        ) {
          const issues = checkGenUiFragment(recordParams.content);
          if (issues.length > 0) text += `\n${genUiFragmentCheckNote(issues)}`;
        }
        return {
          content: [{ type: "text", text }, ...imageBlocks],
          details,
          ...(terminateAfterMutationFailure ? { terminate: true } : {}),
          isError: result.isError === true || result.ok === false,
        };
      };
      return {
        name: toolName,
        label: toolName,
        description: describe(toolName),
        parameters: Type.Object(
          scheduledToolParameters[toolName] ?? parameters[toolName] ?? { command: Type.String() },
        ),
        // Normalizing here, above the write lock, means every consumer below
        // this line — the lock key, the host call, the transcript record — sees
        // canonical argument names only (D273).
        execute: async (toolCallId, rawParams, signal, onUpdate) => {
          const prepared = typeof rawParams === "object" && rawParams !== null
            && rtHost.preparedPathToolArgs.has(rawParams);
          const params = prepared
            ? rtHost.preparedPathToolArgs.get(rawParams as object)
            : normalizeToolParams(toolName, rawParams);
          if (prepared) rtHost.preparedPathToolArgs.delete(rawParams as object);
          requireAliasedParams(toolName, params);
          if (READ_ONLY_CORE_TOOLS.has(toolName)) {
            await rtHost.waitForBatchWritableDelegations(toolCallId, signal);
          }
          // Direct/internal invocations retain preflight. pi invocations have
          // already committed instructions in the ordered preparation phase.
          if (!prepared) await rtHost.loadPathInstructions(toolName, params, rtHost.instructionExecution.getStore());
          if (!rtHost.batchPlanner.supported && PATH_MUTATING_TOOLS.has(toolName)) {
            return rtHost.writeLocks.run(
              rtHost.pathLockKey(toolCallId, params),
              () => run(toolCallId, params, signal, onUpdate),
            );
          }
          if (!rtHost.batchPlanner.supported && toolName === "Read") {
            return rtHost.writeLocks.read(
              rtHost.pathLockKey(toolCallId, params),
              () => run(toolCallId, params, signal, onUpdate),
            );
          }
          return run(toolCallId, params, signal, onUpdate);
        },
      };
    };

    const askTool: AgentTool = {
      name: ASK_TOOL_NAME,
      label: "Ask questions",
      description: describe(ASK_TOOL_NAME),
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({
            question: Type.String({ maxLength: MAX_ASK_TOOL_QUESTION_CHARS }),
            options: Type.Array(
              Type.Union([
                Type.String(),
                Type.Object({
                  label: Type.String(),
                  description: Type.Optional(Type.String()),
                }),
              ]),
            ),
            multiSelect: Type.Optional(Type.Boolean()),
          }),
        ),
      }),
      executionMode: "sequential",
      execute: async (toolCallId, params, signal) => {
        const questions = rtHost.normalizeAskQuestions(params);
        if (!questions) {
          return {
            content: [
              {
                type: "text",
                text: `${ASK_TOOL_NAME} requires 1–20 questions. Each question must contain 1–${MAX_ASK_TOOL_QUESTION_CHARS} characters and at least one option.`,
              },
            ],
            details: { errorCode: "ASKTOOL_INVALID_ARGUMENT" },
            isError: true,
          };
        }
        const request: AskToolRequest = {
          requestId: randomUUID(),
          sessionId: rtHost.sessionId,
          toolCallId,
          questions,
        };
        const answers = await rtHost.waitForAskTool(request, signal);
        const text = formatAskToolOutput(questions, answers);
        return {
          content: [{ type: "text", text }],
          details: { questions, answers },
        };
      },
    };

    // BrowserPreview is non-mutating (renders an existing workspace file in
    // the work panel browser), so it ships in every mode. PluginCheck only
    // reads a directory; PluginScaffold and PluginPack write and remain
    // Agent-only. Write/Edit keep guarded declarations in contract modes.
    const tools =
      rtHost.mode === "agent"
        ? [
            "Read",
            "Bash",
            "Edit",
            "Write",
            "Glob",
            "Grep",
            "BrowserPreview",
            "PluginCheck",
            "TodoWrite",
          ]
        : ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Write", "Edit"];
    if (rtHost.mode === "agent") {
      tools.push("PluginScaffold", "PluginPack", "GenerateImages", ...Object.keys(scheduledToolParameters));
      if (rtHost.computerUseEnabled && !rtHost.activeApprovedExecution) tools.push("Computer");
    }
    const builtins = tools.map(exec);
    for (const tool of builtins) rtHost.builtinTools.add(tool);
    const jevTools: AgentTool[] =
      rtHost.mode === "agent" && rtHost.jevApiKey
        ? [createJevClassifierTool(rtHost.jevApiKey)]
        : [];

    // Plugins contribute Agent tools by default. Plan/Goal modes only
    // expose plugins that declare plan-safe actions (ADR 0211); the
    // host still enforces the per-action restriction at execute time.
    const visiblePluginTools =
      rtHost.mode === "agent"
        ? rtHost.pluginTools
        : rtHost.pluginTools.filter(
            (def) =>
              Array.isArray(def.planSafeActions) &&
              def.planSafeActions.length > 0,
          );
    const pluginTools: AgentTool[] = visiblePluginTools.map((def) => {
      // Plan/Goal modes annotate the description so the model knows which
      // actions it may actually call.
      const baseDescription =
        def.description || `${def.name} plugin tool`;
      const description =
        rtHost.mode !== "agent" &&
        Array.isArray(def.planSafeActions) &&
        def.planSafeActions.length > 0
          ? `${baseDescription} (${rtHost.mode} mode: only ${def.planSafeActions.join(", ")} actions)`
          : baseDescription;
      return {
        name: def.name,
        label: def.name,
        description,
        parameters: (def.parameters ??
          Type.Object({})) as AgentTool["parameters"],
        executionMode: "sequential" as const,
        execute: exec(def.name).execute,
      };
    });
    // Only offered when a plugin actually taught a skill; Electron main serves
    // it locally (host-core never sees the skill documents).
    const skillTools: AgentTool[] =
      rtHost.mode === "agent" && rtHost.pluginSkills.length
      ? [
          {
            name: SKILL_TOOL_NAME,
            label: "Skill",
            description:
              "Load the full instructions of one skill listed in the Skills section of your system prompt. Pass its exact id (for example \"demo.hello/release-notes\"). Returns the skill document; follow it for the current task.",
            parameters: Type.Object({
              id: Type.String({
                description: "Skill id exactly as listed in the Skills section.",
              }),
            }),
            execute: exec(SKILL_TOOL_NAME).execute,
          },
        ]
      : [];
    const modeTools =
      rtHost.mode === "agent"
        ? [rtHost.buildEnterModeTool("plan"), rtHost.buildEnterModeTool("goal")]
        : [rtHost.buildSubmitTool(rtHost.mode)];
    const goalTools =
      rtHost.activeGoalExecution?.kind === "goal"
        ? [rtHost.buildGoalReportTool()]
        : [];
    // Job controls are available without configured subagents. Contract modes
    // retain the declarations for transcript compatibility and reject calls.
    const subagentTools = [
      ...(rtHost.subagents.length ? [rtHost.buildSubagentTool()] : []),
      ...buildJobTools({
        wait: rtHost.buildSubagentWaitTool(),
        list: rtHost.buildSubagentListTool(),
        stop: rtHost.buildSubagentStopTool(),
      }, {
        host: rtHost.host,
        sessionId: rtHost.sessionId,
        remote: Boolean(rtHost.remoteWorkspace),
        defaultTimeoutSeconds: TASKWAIT_DEFAULT_TIMEOUT_SECONDS,
        maxTimeoutSeconds: TASKWAIT_MAX_TIMEOUT_SECONDS,
        wait: async (run, signal) => {
          const steeringAbort = new AbortController();
          rtHost.steeringWaitAbort = steeringAbort;
          if (rtHost.pendingSteering.size) steeringAbort.abort();
          try {
            return await run(signal ? AbortSignal.any([signal, steeringAbort.signal]) : steeringAbort.signal);
          } catch (error) {
            const interruptedByInput = isRecord(error) && error.errorCode === "TOOL_ABORTED" &&
              steeringAbort.signal.aborted && !signal?.aborted &&
              !rtHost.runCancelled && !rtHost.disposed && !rtHost.turnHadError;
            if (!interruptedByInput) throw error;
            return {
              content: [{ type: "text", text: "Interrupted by new user input. The background command keeps running; handle the user's message before waiting again." }],
              details: { status: "interrupted" },
            };
          } finally {
            if (rtHost.steeringWaitAbort === steeringAbort) rtHost.steeringWaitAbort = undefined;
          }
        },
      }),
    ];
    for (const tool of subagentTools) rtHost.builtinTools.add(tool);
    const contextTools = rtHost.compactionEnabled
      ? [rtHost.buildContextCompactionTool()]
      : [];
    // Trusted extension tools are non-core: the per-mode allowlist and
    // ToolSearch deferral treat them like plugin tools (spec 16 §7).
    const extensionTools = rtHost.extensionRunner?.getAgentTools() ?? [];
    return [
      ...builtins,
      ...jevTools,
      askTool,
      ...pluginTools,
      ...skillTools,
      ...modeTools,
      ...goalTools,
      ...subagentTools,
      ...contextTools,
      ...extensionTools,
    ];

}
