// Extension bridge hooks extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns the extension protocol.

import type { RuntimeInternals } from "./runtime-internal.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { type AgentEvent, type AgentMessage, type AfterToolCallContext, type AfterToolCallResult, type BeforeToolCallContext, type BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import { type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { type TrustedExtensionCommand, type TrustedExtensionDiagnostic, type TrustedExtensionUiResponse } from "@pi-desktop/shared";
import type { TrustedExtensionRunner, RegisteredTrustedExtensionAgent, TrustedExtensionBridge } from "./extensions/runner.js";
import type { ThinkingLevel } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import { createExtensionAgentModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { agentThinkingLevel, clampThinkingLevel } from "./thinking-level.js";
import { genericModelConfig } from "./model-capabilities.js";
import { mergeProviderHeaders } from "./provider-headers.js";
import type { RuntimePrompt } from "./runtime-support.js";

type RuntimeHost = Pick<RuntimeInternals, "activeDeferredToolNames" | "agent" | "deferredToolNames" | "disposed" | "extensionProviderHeaders" | "extensionRunner" | "extensionSessionName" | "extensionTurnIndex" | "fastMode" | "host" | "mode" | "model" | "models" | "pendingModelCompaction" | "projectPath" | "provider" | "remoteWorkspace" | "runCancelled" | "scratchDir" | "sessionId" | "thinkingLevel" | "toolCatalog" | "trustedExtensionLoad" | "trustedExtensionSpecs" | "workspaceRoot" | "abort" | "activeTools" | "applyExtensionAgent" | "composeSystemPrompt" | "contextBudget" | "createExtensionBridge" | "extensionCwd" | "extensionModelRegistry" | "extensionProviderFor" | "extensionToolResult" | "isIdle" | "loadTrustedExtensionsForSession" | "rebuildToolCatalog" | "resolveOwnToolOutcome" | "setAgentSystemPrompt" | "setAgentTools" | "setExtensionModel">;

export async function afterToolCallImpl(rtHost: RuntimeHost, context: AfterToolCallContext): Promise<AfterToolCallResult | undefined> {
    const own = rtHost.resolveOwnToolOutcome(context);
    const fromExtensions = await rtHost.extensionToolResult(context, own);
    if (!fromExtensions) return own;
    return { ...(own ?? {}), ...fromExtensions };
}

/** `tool_call` hook: an extension may block a call with a reason (spec 16 §6). */
export async function extensionToolCallImpl(rtHost: RuntimeHost, context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
    const runner = rtHost.extensionRunner;
    if (!runner?.hasHandlers("tool_call")) return undefined;
    const result = await runner.emit<BeforeToolCallResult>("tool_call", {
      type: "tool_call",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
    }, (acc, next) => (acc?.block ? acc : next));
    if (!result?.block) return undefined;
    return { block: true, reason: result.reason ?? "blocked by a trusted extension" };
}

/** `tool_result` hook: an extension may replace content, details, or the error flag. */
export async function extensionToolResultImpl(rtHost: RuntimeHost, context: AfterToolCallContext, own: AfterToolCallResult | undefined): Promise<AfterToolCallResult | undefined> {
    const runner = rtHost.extensionRunner;
    if (!runner?.hasHandlers("tool_result")) return undefined;
    const result = await runner.emit<AfterToolCallResult>("tool_result", {
      type: "tool_result",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
      content: context.result.content,
      details: context.result.details,
      isError: own?.isError ?? context.isError,
    }, (acc, next) => ({ ...(acc ?? {}), ...next }));
    if (!result) return undefined;
    const out: AfterToolCallResult = {};
    if (result.content !== undefined) out.content = result.content;
    if (result.details !== undefined) out.details = result.details;
    if (result.isError !== undefined) out.isError = result.isError;
    return Object.keys(out).length ? out : undefined;
}

/**
   * `context` hook: extensions may rewrite the message list of one provider
   * request. The replacement only shapes that request; the run's working
   * context and the transcript keep the original messages.
   */
export async function extensionContextImpl(rtHost: RuntimeHost, messages: AgentMessage[]): Promise<AgentMessage[]> {
    const runner = rtHost.extensionRunner;
    if (!runner?.hasHandlers("context")) return messages;
    const result = await runner.emit<{ messages?: AgentMessage[] }>(
      "context",
      { type: "context", messages },
      (_acc, next) => next,
    );
    return Array.isArray(result?.messages) ? result.messages : messages;
}

/** Mirror pi-agent-core events to extension handlers (spec 16 §6). */
export function forwardAgentEventToExtensionsImpl(rtHost: RuntimeHost, event: AgentEvent): void {
    const runner = rtHost.extensionRunner;
    if (!runner) return;
    const payload: Record<string, unknown> | undefined = (() => {
      switch (event.type) {
        case "agent_start":
          return { type: "agent_start" };
        case "agent_end":
          return { type: "agent_end", messages: (event as { messages?: unknown }).messages ?? [] };
        case "turn_start":
          rtHost.extensionTurnIndex += 1;
          return { type: "turn_start", turnIndex: rtHost.extensionTurnIndex, timestamp: Date.now() };
        case "turn_end":
          return {
            type: "turn_end",
            turnIndex: rtHost.extensionTurnIndex,
            message: (event as { message?: unknown }).message,
            toolResults: (event as { toolResults?: unknown }).toolResults ?? [],
          };
        case "message_start":
        case "message_update":
        case "message_end":
          return { type: event.type, message: (event as { message?: unknown }).message };
        case "tool_execution_start":
        case "tool_execution_update":
        case "tool_execution_end":
          return { ...(event as unknown as Record<string, unknown>) };
        default:
          return undefined;
      }
    })();
    if (!payload || !runner.hasHandlers(payload.type as string)) return;
    void runner.emit(payload.type as any, payload);
}

export function createExtensionBridgeImpl(rtHost: RuntimeHost): TrustedExtensionBridge {
    const runtime = rtHost;
    return {
      sessionId: rtHost.sessionId,
      cwd: rtHost.extensionCwd(),
      remoteWorkspace: Boolean(rtHost.remoteWorkspace),
      getModel: () => runtime.model,
      setModel: (model, signal) => runtime.setExtensionModel(model, signal),
      modelRegistry: runtime.extensionModelRegistry(),
      getThinkingLevel: () => agentThinkingLevel(runtime.thinkingLevel),
      setThinkingLevel: (level) => {
        runtime.thinkingLevel = clampThinkingLevel(runtime.provider, level as ThinkingLevel);
        runtime.agent.state.thinkingLevel = agentThinkingLevel(runtime.thinkingLevel);
      },
      isIdle: () => !runtime.agent.state.isStreaming,
      abort: () => {
        void runtime.abort();
      },
      hasPendingMessages: () => false,
      getContextUsage: () => {
        const budget = runtime.contextBudget(runtime.agent.state.messages);
        return {
          tokens: budget.tokens,
          contextWindow: budget.hardLimit,
          percent: budget.hardLimit > 0 ? Math.round((budget.tokens / budget.hardLimit) * 100) : null,
        };
      },
      compact: () => {
        runtime.pendingModelCompaction = true;
      },
      getSystemPrompt: () => runtime.agent.state.systemPrompt,
      getActiveTools: () => runtime.activeTools().map((tool) => tool.name),
      getAllTools: () => {
        const active = new Set(runtime.activeTools().map((tool) => tool.name));
        return [...runtime.toolCatalog.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          active: active.has(tool.name),
        }));
      },
      setActiveTools: (names) => {
        const wanted = new Set(names);
        for (const name of runtime.deferredToolNames) {
          if (wanted.has(name)) runtime.activeDeferredToolNames.add(name);
          else runtime.activeDeferredToolNames.delete(name);
        }
        runtime.setAgentTools(runtime.activeTools());
      },
      getSessionName: () => runtime.extensionSessionName,
      setSessionName: async (name, signal) => {
        await runtime.host.call("session.rename", { id: runtime.sessionId, title: name });
        if (signal?.aborted || runtime.disposed) return;
        runtime.extensionSessionName = name;
        void runtime.extensionRunner?.emit("session_info_changed", {
          type: "session_info_changed",
          name,
        });
      },
      sendUserMessage: async (content, options, signal) => {
        const text = Array.isArray(content)
          ? content
              .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
              .join("")
          : String(content);
        // Host-owned queue (D386): Electron main routes this to the Agent
        // Host module, which drains it at the next turn boundary, or right
        // away when the session is idle. `steer` moves it to the head.
        const pushed = await runtime.host.call<{ id?: string }>("session.queuePush", {
          sessionId: runtime.sessionId,
          idempotencyKey: randomUUID(),
          content: text,
        });
        if (!signal?.aborted && !runtime.disposed && options?.deliverAs === "steer" && pushed?.id) {
          await runtime.host
            .call("session.queuePrioritize", { sessionId: runtime.sessionId, id: pushed.id })
            .catch(() => undefined);
        }
      },
      waitForIdle: () => runtime.agent.waitForIdle(),
      newSession: async () => {
        try {
          await runtime.host.call("session.create", {
            projectPath: runtime.projectPath,
            mode: runtime.mode,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      fork: async (entryId) => {
        try {
          await runtime.host.call("session.fork", {
            sessionId: runtime.sessionId,
            throughMessageId: entryId || undefined,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      requestUi: (extension, request, signal) => requestExtensionUi(
        (envelope) => runtime.host.call<TrustedExtensionUiResponse>("extensions.ui.request", envelope), {
          sessionId: runtime.sessionId,
          extensionId: extension.id,
          extensionLabel: extension.label,
          request,
        }, signal),
      publishCommands: (commands: TrustedExtensionCommand[]) => {
        void runtime.host
          .call("extensions.commands.publish", { sessionId: runtime.sessionId, commands })
          .catch(() => undefined);
      },
      publishDiagnostics: (diagnostics: TrustedExtensionDiagnostic[]) => {
        void runtime.host
          .call("extensions.diagnostics.publish", {
            sessionId: runtime.sessionId,
            diagnostics,
            reports: runtime.extensionRunner?.getLoadReports() ?? [],
          })
          .catch(() => undefined);
      },
    };
}

/**
   * The working directory extensions see: the project root, or the session
   * scratch for a temporary session. Scratch is otherwise created lazily by the
   * first host tool call (D114), so it is created here; a failure leaves the
   * path in place, because loading extensions must not fail the session.
   */
export function extensionCwdImpl(rtHost: RuntimeHost): string {
    const root = rtHost.workspaceRoot ?? rtHost.projectPath;
    if (root) return root;
    if (!rtHost.scratchDir) return process.cwd();
    try {
      mkdirSync(rtHost.scratchDir, { recursive: true });
    } catch {
      // pi.exec reports the missing directory itself.
    }
    return rtHost.scratchDir;
}

export function extensionProviderForImpl(rtHost: RuntimeHost, agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
    const supportedThinkingLevels: ThinkingLevel[] = model.reasoning
      ? ["off", "low", "medium", "high"]
      : ["off"];
    return {
      id: agent.providerId,
      name: agent.name,
      modelId: model.id,
      apiKey: "",
      authKind: "none",
      extensionAgentKey: agent.key,
      supportsReasoning: model.reasoning,
      supportedThinkingLevels,
      modelConfig: genericModelConfig(model.id, ""),
    };
}

export function extensionModelRegistryImpl(rtHost: RuntimeHost): Record<string, unknown> {
    const getRunner = () => rtHost.extensionRunner;
    const models = () => [rtHost.model, ...(getRunner()?.getAgentModels() ?? [])];
    const hasConfiguredProvider = (providerId: string) =>
      providerId === rtHost.provider.id ||
      providerId === rtHost.model.provider ||
      (getRunner()?.getAgents().some((agent) => agent.providerId === providerId) ?? false);
    return {
      getAll: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      getAvailable: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      find: (providerId: string, modelId: string) =>
        models().find((model) => model.provider === providerId && model.id === modelId),
      getProviderDisplayName: (providerId: string) =>
        getRunner()?.getAgents().find((agent) => agent.providerId === providerId)?.name ??
        (providerId === rtHost.provider.id ? rtHost.provider.name : providerId),
      getProviderAuthStatus: (providerId: string) => ({
        configured: hasConfiguredProvider(providerId),
        source: "plugin",
      }),
      hasConfiguredAuth: (model: { provider?: string }) =>
        typeof model.provider === "string" && hasConfiguredProvider(model.provider),
    };
}

export async function setExtensionModelImpl(rtHost: RuntimeHost, model: unknown, signal?: AbortSignal): Promise<boolean> {
    if (!rtHost.extensionRunner || !rtHost.isIdle()) return false;
    const agent = rtHost.extensionRunner.findAgentModel(model);
    if (!agent) return false;
    const modelId = model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string"
      ? (model as { id: string }).id
      : "";
    const candidate = agent.models.find((item) => item.id === modelId);
    if (!candidate) return false;
    try {
      const result = await rtHost.host.call<{ ok?: boolean }>("extensions.model.configure", {
        sessionId: rtHost.sessionId,
        mode: rtHost.mode,
        providerId: agent.providerId,
        modelId: candidate.id,
        thinkingLevel: rtHost.thinkingLevel,
      });
      if (signal?.aborted || rtHost.disposed || result?.ok === false) return false;
      rtHost.applyExtensionAgent(agent, candidate);
      return true;
    } catch {
      return false;
    }
}

export function applyExtensionAgentImpl(rtHost: RuntimeHost, agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
    // `/fast` was authorized for the model the session launched with: Main only
    // sends it when that binding has `fastModeAllowed` (ADR 0334). An extension
    // model has no such opt-in, so switching to it must not carry the priority
    // tier along. The next launch re-applies the switch from the session's
    // stored model through `setFastMode`.
    rtHost.fastMode = false;
    rtHost.provider = rtHost.extensionProviderFor(agent, model);
    rtHost.model = model;
    rtHost.models = createExtensionAgentModels({
      providerId: agent.providerId,
      providerName: agent.name,
      model,
      stream: { stream: agent.stream, streamSimple: agent.stream },
    });
    rtHost.thinkingLevel = clampThinkingLevel(rtHost.provider, rtHost.thinkingLevel);
    rtHost.agent.state.model = model;
    rtHost.agent.state.thinkingLevel = agentThinkingLevel(rtHost.thinkingLevel);
}

export async function activateTrustedExtensionAgentImpl(rtHost: RuntimeHost, agentKey: string, modelId: string): Promise<boolean> {
    const found = rtHost.extensionRunner?.findAgent(agentKey, modelId);
    if (!found) return false;
    rtHost.applyExtensionAgent(found.agent, found.model);
    return true;
}

/**
   * Load the enabled trusted extensions (D387). Called once by the sidecar
   * after construction; a failing entry is reported through diagnostics and
   * never fails the session.
   */
export async function loadTrustedExtensionsImpl(rtHost: RuntimeHost): Promise<void> {
    if (rtHost.disposed || rtHost.extensionRunner || rtHost.trustedExtensionSpecs.length === 0) return;
    if (rtHost.trustedExtensionLoad) return rtHost.trustedExtensionLoad;
    const loading = rtHost.loadTrustedExtensionsForSession();
    rtHost.trustedExtensionLoad = loading;
    try {
      await loading;
    } finally {
      if (rtHost.trustedExtensionLoad === loading) rtHost.trustedExtensionLoad = undefined;
    }
}

export async function loadTrustedExtensionsForSessionImpl(rtHost: RuntimeHost): Promise<void> {
    const { TrustedExtensionRunner } = await import("./extensions/runner.js");
    if (rtHost.disposed || rtHost.extensionRunner || rtHost.trustedExtensionSpecs.length === 0) return;
    const runner = new TrustedExtensionRunner({
      specs: rtHost.trustedExtensionSpecs,
      bridge: rtHost.createExtensionBridge(),
      reservedToolNames: () => rtHost.toolCatalog.keys(),
    });
    rtHost.extensionRunner = runner;
    await runner.load();
    if (rtHost.disposed) return;
    rtHost.rebuildToolCatalog();
    rtHost.setAgentTools(rtHost.activeTools());
}

/** Run a registered extension slash command in this session (spec 16 §8). */
export async function runTrustedExtensionCommandImpl(rtHost: RuntimeHost, name: string, args: string): Promise<{ handled: boolean }> {
    if (!rtHost.extensionRunner) return { handled: false };
    return { handled: await rtHost.extensionRunner.runCommand(name, args) };
}

export function getTrustedExtensionReportsImpl(rtHost: RuntimeHost) {
    return rtHost.extensionRunner?.getLoadReports() ?? [];
}

/**
   * `before_provider_request` rides pi-ai's `onPayload`, `after_provider_response`
   * its `onResponse`, and the per-turn `before_provider_headers` result merges
   * into the request headers (spec 16 §6).
   */
export function withExtensionProviderHooksImpl(rtHost: RuntimeHost, options: SimpleStreamOptions, model: Model<any>): SimpleStreamOptions {
    const runner = rtHost.extensionRunner;
    if (!runner) return options;
    const next: SimpleStreamOptions = { ...options };
    if (rtHost.extensionProviderHeaders) {
      next.headers = mergeProviderHeaders(options.headers, rtHost.extensionProviderHeaders);
    }
    if (runner.hasHandlers("before_provider_request")) {
      next.onPayload = async (payload, payloadModel) => {
        const base = await options.onPayload?.(payload, payloadModel);
        const current = base ?? payload;
        const replaced = await runner.emit<unknown>(
          "before_provider_request",
          { type: "before_provider_request", payload: current },
          (_acc, value) => value,
        );
        return replaced ?? base;
      };
    }
    if (runner.hasHandlers("after_provider_response")) {
      next.onResponse = async (response, responseModel) => {
        await options.onResponse?.(response, responseModel);
        void runner.emit("after_provider_response", {
          type: "after_provider_response",
          response,
          model: model as unknown,
        });
      };
    }
    return next;
}

export async function extensionBeforeAgentStartImpl(rtHost: RuntimeHost, input: string | RuntimePrompt): Promise<void> {
    const runner = rtHost.extensionRunner;
    if (!runner) return;
    rtHost.extensionProviderHeaders = undefined;
    if (runner.hasHandlers("before_provider_headers")) {
      // Handlers edit the headers object in place, as they do in the pi CLI.
      const headers: Record<string, string> = { ...(rtHost.provider.headers ?? {}) };
      await runner.emit("before_provider_headers", { type: "before_provider_headers", headers });
      if (rtHost.runCancelled || rtHost.disposed) return;
      rtHost.extensionProviderHeaders = { ...headers };
    }
    if (!runner.hasHandlers("before_agent_start")) return;
    const base = rtHost.composeSystemPrompt();
    const prompt = await runner.emitBeforeAgentStart(
      typeof input === "string" ? input : input.text,
      base,
    );
    rtHost.setAgentSystemPrompt(prompt ?? base);
}
