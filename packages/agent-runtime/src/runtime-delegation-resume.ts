// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { DesktopAgentRuntime } from "./runtime.js";
import { type AgentMessage, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { OAUTH_AUTH_KIND } from "@pi-desktop/shared";
import type { SubagentDefinition } from "@pi-desktop/shared";
import { DEFAULT_SUBAGENT_PERMISSION, resolveSubagentToolNames, subagentModelKey } from "@pi-desktop/shared";
import { buildProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import { contextBudgetLimitsFor } from "./context-budget.js";
import { originalTaskFromTranscript, selectChainRows, seedDelegateMessages, type DelegationChain } from "./delegation-history.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import { pluginSkillsPrompt, SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import { DELEGATION_DEFAULT_MODEL_GUIDANCE, DELEGATION_MODEL_OPT_IN_GUIDANCE, commandShellGuidance, formatScratchDirForShell, shellScratchVariable } from "./runtime-support.js";

type RuntimeHost = Pick<DesktopAgentRuntime, "commandShell" | "delegatePermissionScopes" | "delegateWorktrees" | "delegatedToolCallIds" | "delegationChains" | "disposed" | "failedHostToolCalls" | "host" | "instructionExecution" | "mutationOwners" | "pluginSkills" | "projectInstructions" | "provider" | "scratchDir" | "sessionId" | "subagentModelKeys" | "subagentOverrideProviders" | "subagentProviders" | "toolCatalog" | "transcriptHistory" | "availableSubagentModelKeys" | "resolveSubagentModel" | "runningDelegationIds" | "subagentProvider" | "unknownResumeMessage">;

/**
   * Resolve a `Task.resume` id to its chain, or fail with a message that tells
   * the model how to proceed (ADR 0276). The parent only ever sees
   * `delegationId`; the chain identity behind it stays internal.
   */
export function resolveResumeChainImpl(rtHost: RuntimeHost, resume: string, agentName: string): | { ok: true; chain: DelegationChain }
    | { ok: false; message: string } {
    const lookup = rtHost.delegationChains.resolveResume({
      resume,
      agentName,
      runningDelegationIds: rtHost.runningDelegationIds(),
    });
    if (lookup.ok) return lookup;
    const error = lookup.error;
    switch (error.kind) {
      case "unknown":
        return { ok: false, message: rtHost.unknownResumeMessage(resume) };
      case "running":
        return {
          ok: false,
          message: `Delegation ${error.delegationId} is still running. Call TaskWait to converge with it first, or start a new delegation. Resuming a running delegation is not queued.`,
        };
      case "not-resumable":
        return {
          ok: false,
          message:
            error.status === "interrupted"
              ? `Delegation ${resume} was interrupted — the app closed while it worked — so there is nothing to continue. Start a new delegation instead.`
              : `Delegation ${resume} ended as "${error.status}" and cannot be resumed. Only completed or failed delegations continue; start a new delegation instead.`,
        };
      case "agent-mismatch":
        return {
          ok: false,
          message: `Delegation ${resume} belongs to the ${error.expected} subagent, not ${error.actual}. Resume it with the matching agent name, or start a new delegation.`,
        };
      case "over-budget":
        return {
          ok: false,
          message: `Delegation ${resume} has read too much to resume cheaply. Start a new delegation and point it at the specific files it should re-read.`,
        };
    }
  
}

/**
   * The binding a resumed run keeps (ADR 0279 §4). A live chain records the
   * `providerId/modelId` key it resolved, which is preferred here; a chain
   * rebuilt from the transcript only knows the model id. Both paths are limited
   * to this definition's pins, session inheritance, and current override grants.
   */
export async function resumedChainProviderImpl(rtHost: RuntimeHost, chain: DelegationChain, definition: SubagentDefinition): Promise<RuntimeProviderConfig | undefined> {
    const modelId = chain.latestModelId?.trim().toLowerCase();
    if (!modelId) return undefined;
    const keys = new Set(rtHost.availableSubagentModelKeys());
    if (definition.model) keys.add(subagentModelKey(definition.model));
    for (const pin of definition.fallbackModels ?? []) keys.add(subagentModelKey(pin));
    const binding = (key: string) => keys.has(key)
      ? rtHost.subagentProviders[key] ?? rtHost.subagentOverrideProviders[key]
      : undefined;
    const matches = (candidate: RuntimeProviderConfig | undefined) =>
      candidate?.modelId.trim().toLowerCase() === modelId;
    if (chain.latestModelKey) {
      const keyed = binding(chain.latestModelKey) ??
        await rtHost.resolveSubagentModel(chain.latestModelKey);
      // A known binding must not silently become a different account with the
      // same model id after its grant disappears.
      return matches(keyed) ? keyed : undefined;
    }
    return [
      rtHost.subagentProvider(definition),
      rtHost.provider,
      ...[...keys].map(binding),
    ].find(matches);
  
}

/**
   * Rebuild the delegate's prior conversation from its transcript rows. The
   * rows carry `parentToolCallId` for exactly the chain's `Task` calls, so the
   * replay never picks up the parent's own rows or a sibling delegate's.
   */
export function seedResumedDelegateImpl(rtHost: RuntimeHost, chain: DelegationChain, provider: RuntimeProviderConfig): AgentMessage[] | undefined {
    const originalTask =
      chain.originalTask ??
      originalTaskFromTranscript(rtHost.transcriptHistory, chain);
    if (!originalTask) return undefined;
    const rows = selectChainRows(rtHost.transcriptHistory, chain);
    if (rows.length === 0) return undefined;
    // The seed is truncated against the delegate's own budget (ADR 0299 §7),
    // derived from the same model the resumed run will use, so the first
    // request fits the window instead of overflowing on arrival.
    const model = buildProviderModel(provider);
    return seedDelegateMessages({
      originalTask,
      rows,
      provider,
      model,
      budget: contextBudgetLimitsFor(model),
    });
  
}

/**
   * Repeating the target definition's own pin is omit, not an override. The
   * Task catalog prints that key, and models copy it back into `model`.
   */
export function isDefinitionPinOverrideImpl(rtHost: RuntimeHost, definition: SubagentDefinition, key: string): boolean {
    if (!definition.model) return false;
    if (key === subagentModelKey(definition.model)) return true;
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    const pinProvider = definition.model.providerId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    return (
      Boolean(requestedProvider) &&
      requestedProvider === pinProvider &&
      requestedModel === definition.model.modelId.toLowerCase()
    );
  
}

/**
   * An explicit override that names the session's own provider/model is
   * semantically the same as omitting `Task.model`. Models sometimes echo the
   * current model id even when the delegation catalog is empty; accepting this
   * exact inheritance case avoids turning that harmless echo into a false
   * "model is not available" tool error while keeping other overrides gated.
   */
export function isSessionModelOverrideImpl(rtHost: RuntimeHost, key: string): boolean {
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    if (!requestedProvider || requestedModel !== rtHost.provider.modelId.toLowerCase()) {
      return false;
    }
    return [rtHost.provider.id, rtHost.provider.vendorKey, rtHost.provider.name]
      .filter((value): value is string => Boolean(value))
      .some(
        (value) =>
          value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "") ===
          requestedProvider,
      );
  
}

/**
   * On-demand model resolution for Task-time model overrides. Asks Electron
   * main to authorize and resolve a `providerId/modelId` key outside the
   * opted-in launch catalog. Grants live in a separate cache so they cannot
   * rewrite definition pins or change launch-time reuse matching. Each new
   * parent turn replaces the cache so revoked grants must be authorized again.
   */
export async function resolveSubagentModelImpl(rtHost: RuntimeHost, key: string, signal?: AbortSignal): Promise<RuntimeProviderConfig | undefined> {
    signal?.throwIfAborted();
    const grants = rtHost.subagentOverrideProviders;
    const cached = grants[key];
    if (cached) return cached;
    try {
      const result = await (rtHost.host as any).call(
        "provider.resolveSubagentModel",
        { key },
      );
      // A late response cannot authorize work in a newer turn or after disposal.
      if (
        signal?.aborted ||
        rtHost.disposed ||
        grants !== rtHost.subagentOverrideProviders
      ) {
        signal?.throwIfAborted();
        return undefined;
      }
      if (result && typeof result === "object" && "modelId" in result) {
        const provider = result as RuntimeProviderConfig;
        const pinned = rtHost.subagentProviders[key];
        if (pinned && pinned.id !== provider.id) {
          // Another account's opt-in must use its exact provider-id key.
          return undefined;
        }
        // Vendor-account (OAuth) providers need a resolveAuth callback so
        // pi-ai can obtain short-lived credentials per request. The JSON-RPC
        // result does not carry the callback, so we attach one that calls
        // back to Electron main — the same pattern sidecar.ts uses at launch.
        if (provider.authKind === OAUTH_AUTH_KIND) {
          provider.resolveAuth = () =>
            (rtHost.host as any).call("provider.resolveAuth", {
              sessionId: rtHost.sessionId,
              providerId: provider.id,
            });
        }
        grants[key] = provider;
        return provider;
      }
    } catch {
      signal?.throwIfAborted();
      // Host does not support on-demand resolution or the key is invalid.
    }
    signal?.throwIfAborted();
    return undefined;
  
}

/**
   * Build a markdown summary of models available for delegation, so the parent
   * agent can make informed model choices for Task.model overrides.
   */
export function subagentModelSummaryImpl(rtHost: RuntimeHost): string | undefined {
    const keys = rtHost.availableSubagentModelKeys();
    if (keys.length === 0) {
      return [
        "No delegation model overrides are configured.",
        DELEGATION_DEFAULT_MODEL_GUIDANCE,
        DELEGATION_MODEL_OPT_IN_GUIDANCE,
      ].join(" ");
    }
    const lines: string[] = [
      "Available models for delegation (pass as `model` parameter on Task):\n",
    ];
    for (const key of keys) {
      const provider =
        rtHost.subagentProviders[key] ?? rtHost.subagentOverrideProviders[key];
      if (!provider) continue;
      const reasoning = provider.supportsReasoning ? "reasoning" : "standard";
      const levels = provider.supportedThinkingLevels?.length
        ? provider.supportedThinkingLevels.join("/")
        : "none";
      lines.push(
        `- \`${key}\` — ${provider.name}, ${reasoning}, thinking: ${levels}`,
      );
    }
    lines.push(
      "",
      "Pick cheaper/faster models for simple searches and read-only reviews. Reserve expensive reasoning models for complex multi-step analysis.",
    );
    return lines.join("\n");
  
}

/**
   * Keys explicitly enabled for Task.model at launch or authorized by main
   * on demand. A binding resolved only for a definition pin is not an opt-in.
   */
export function availableSubagentModelKeysImpl(rtHost: RuntimeHost): string[] {
    const keys = new Set<string>();
    for (const key of rtHost.subagentModelKeys) {
      if (rtHost.subagentProviders[key] || rtHost.subagentOverrideProviders[key]) {
        keys.add(key);
      }
    }
    for (const key of Object.keys(rtHost.subagentOverrideProviders)) keys.add(key);
    return [...keys];
  
}

/** The delegation-model key a resolved binding is registered under, if any. */
export function delegationModelKeyForImpl(rtHost: RuntimeHost, provider: RuntimeProviderConfig): string | undefined {
    for (const [key, candidate] of Object.entries(rtHost.subagentProviders)) {
      if (candidate === provider) return key;
    }
    for (const [key, candidate] of Object.entries(
      rtHost.subagentOverrideProviders,
    )) {
      if (candidate === provider) return key;
    }
    return undefined;
  
}

/** Provider a delegate runs on: the definition's pin resolved by Electron
   * main, or the session's own provider when it pins nothing. */
export function subagentProviderImpl(rtHost: RuntimeHost, definition: SubagentDefinition): RuntimeProviderConfig | undefined {
    if (!definition.model) return rtHost.provider;
    return rtHost.subagentProviders[subagentModelKey(definition.model)];
  
}

/**
   * Session facts a delegate needs and cannot discover: the shell dialect, the
   * scratch directory, and the project's own instruction chain. The parent's
   * collaboration rules are deliberately left out — a delegate has no user to
   * talk to, and its report format is set by `composeSubagentSystemPrompt`.
   */
export function subagentGuidanceImpl(rtHost: RuntimeHost, definition: SubagentDefinition, instructions: ProjectInstructions | null | undefined = rtHost.projectInstructions): string[] {
    const tools = new Set(
      resolveSubagentToolNames(definition, [...rtHost.toolCatalog.keys()]),
    );
    const blocks: string[] = [];
    if (tools.has("Read") || tools.has("Grep") || tools.has("Glob")) {
      blocks.push(
        "Searching and reading: prefer Read, Grep, and Glob over shell text utilities. Read accepts only an existing regular text file, never a directory. If a file name is uncertain or a directory must be listed, use Glob when it is available; otherwise use a bounded available search or listing tool instead of guessing a file name or reading the directory. Scope every call — Grep takes a file-or-directory `path` plus `include`, `outputMode`, and `headLimit`; Glob takes a directory `path` and `limit`; Read takes `offset` and `limit` and always reports `totalLines`; use Grep to locate content in large files before reading a targeted range. Use `outputMode: \"filesWithMatches\"` or `\"count\"` when contents are not needed. Grep uses the system's `rg` when installed and an in-process searcher otherwise — call Grep rather than shelling out to `rg`. Your context is finite too: an unscoped search over the whole workspace costs the tokens you need to finish.",
      );
    }
    if (tools.has("Edit") || tools.has("Write")) {
      blocks.push(
        "Editing: use Edit for one small unique replacement and Write for a coherent whole-file rewrite. Treat a failed edit as stale content — Read the file once, regenerate the change, and if it fails again report the exact mismatch instead of looping. Never write a file the task did not ask you to change; another agent may be working in the same tree.",
      );
    }
    if (tools.has("Bash")) {
      blocks.push(commandShellGuidance(rtHost.commandShell, rtHost.scratchDir));
    }
    if (rtHost.scratchDir && (tools.has("Bash") || tools.has("Write"))) {
      blocks.push(
        `Write temporary and intermediate files into the session scratch directory \`${formatScratchDirForShell(rtHost.commandShell, rtHost.scratchDir)}\` (in Bash: ${shellScratchVariable(rtHost.commandShell)}) using absolute paths, never into the workspace.`,
      );
    }
    if (tools.has(SKILL_TOOL_NAME)) {
      const skillsPrompt = pluginSkillsPrompt(rtHost.pluginSkills);
      if (skillsPrompt) blocks.push(skillsPrompt);
    }
    const projectPrompt = projectInstructionsPrompt(instructions ?? undefined);
    if (projectPrompt) blocks.push(projectPrompt);
    return blocks;
  
}

/** Wrap a delegate's tools with its permission and mutation-recovery scope. */
export function scopeDelegateToolsImpl(rtHost: RuntimeHost, tools: AgentTool[], definition: SubagentDefinition, mutationOwner: string, worktreeKeyOrApply?: string | ((instructions: ProjectInstructions | undefined) => void), applyInstructions?: (instructions: ProjectInstructions | undefined) => void): AgentTool[] {
    const worktreeKey = typeof worktreeKeyOrApply === "string" ? worktreeKeyOrApply : undefined;
    const apply = typeof worktreeKeyOrApply === "function" ? worktreeKeyOrApply : applyInstructions;
    const scope = definition.permission ?? DEFAULT_SUBAGENT_PERMISSION;
    return tools.map((tool) => ({
      ...tool,
      execute: async (toolCallId, args, signal, onUpdate) => {
        rtHost.delegatedToolCallIds.add(toolCallId);
        rtHost.mutationOwners.set(toolCallId, mutationOwner);
        if (scope !== DEFAULT_SUBAGENT_PERMISSION) {
          rtHost.delegatePermissionScopes.set(toolCallId, scope);
        }
        if (worktreeKey) rtHost.delegateWorktrees.set(toolCallId, worktreeKey);
        try {
          return await rtHost.instructionExecution.run(
            apply ?? (() => undefined),
            () => tool.execute(toolCallId, args, signal, onUpdate),
          );
        } finally {
          rtHost.delegatedToolCallIds.delete(toolCallId);
          rtHost.delegatePermissionScopes.delete(toolCallId);
          rtHost.delegateWorktrees.delete(toolCallId);
          rtHost.mutationOwners.delete(toolCallId);
        }
      },
    }));
  
}

/**
   * A `Task` call that never reached a delegate. pi ignores an `isError` field
   * on a tool result — only a thrown error or `afterToolCall` marks one — so
   * the failure is registered the same way host tool failures are, and throwing
   * is avoided to keep the explanation in the result the model reads.
   */
export function subagentToolErrorImpl(rtHost: RuntimeHost, toolCallId: string, text: string): AgentToolResult<unknown> {
    rtHost.failedHostToolCalls.add(toolCallId);
    return {
      content: [{ type: "text", text }],
      details: { error: text },
    };
  
}

/**
   * A chain resolved but has nothing to replay. The caller drops it first, so
   * the id can never be advertised as reusable in its own error (ADR 0279 §4).
   */
export function noHistoryResumeMessageImpl(rtHost: RuntimeHost, resume: string): string {
    return rtHost.delegationChains.noHistoryResumeError(
      resume,
      rtHost.delegationChains.resumableList({
        runningDelegationIds: rtHost.runningDelegationIds(),
      }),
    );
  
}

export function unknownResumeMessageImpl(rtHost: RuntimeHost, resume: string): string {
    return rtHost.delegationChains.unknownResumeError(
      resume,
      rtHost.delegationChains.resumableList({
        runningDelegationIds: rtHost.runningDelegationIds(),
      }),
    );
  
}
