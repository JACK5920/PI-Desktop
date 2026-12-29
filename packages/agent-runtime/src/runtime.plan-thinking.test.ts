// Split from runtime.test.ts by behaviour domain; keep assertions and
// shared helpers identical when moving a describe block between files.
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";

import { tmpdir } from "node:os";

import { join } from "node:path";

import { describe, expect, it, vi, beforeEach } from "vitest";

import { Type } from "typebox";

import { type Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";

import {
  createAssistantMessageEventStream,
  getCurrentTools,
  getCurrentSystemMessage,
  normalizeContext,
  toToolDeclaration,
  type AssistantMessage,
} from "@earendil-works/pi-ai";

import { formatSessionMessage, type SessionMessageOrigin } from "@pi-desktop/shared";

import { estimateContextTokens as estimateTranscriptTokens } from "@earendil-works/pi-ai/utils/estimate";

import { buildSessionContext } from "./session-context.js";

import { estimateContextTokens as estimateAgentContextTokens, estimateTokens } from "./pi-runtime-estimates.js";

import {
  COMPACTION_FALLBACK_MARKER,
  DesktopAgentRuntime,
  PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
  isolatedWorkspaceGuidance,
  delegateWorktreeNote,
  looksLikePseudoToolCall,
  toolResultFromUi,
  type CompactionStrategy,
  type PluginToolDef,
  type RuntimeMatchConfig,
  type RuntimeProviderConfig,
} from "./runtime.js";

import { estimateOutputCapInputTokens, requestTranscript } from "./output-cap.js";

import { COMPACTION_SUMMARY_MAX_RETRIES } from "./compaction-summary-input.js";

import { loadInstructionChain, type ProjectInstructions } from "./project-instructions.js";

import { classifyAgentError } from "./agent-errors.js";

import {
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
} from "./provider-retry.js";

import { getGlobalDispatcher } from "undici";

import { describeProviderFetchFailure } from "./provider-transport-recovery.js";

import { resolveBatchExecutionMode } from "./tool-execution-policy.js";

import { BatchPlanner } from "./batch-planner.js";

import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";

/**
 * The delegate loop itself is covered in `subagent.test.ts`; here only the
 * `Task` wiring around it is under test, so `SubagentRun` is replaced by a
 * recorder. Every other export stays real.
 */
const subagentRuns = vi.hoisted(() => ({
  calls: [] as any[],
  result: undefined as any,
  /** When true, run() waits for resolveRun() so tests control settlement. */
  constructorError: undefined as unknown,
  ignoreAbort: false,
  deferred: false,
  instances: [] as Array<{ resolve: (r: unknown) => void; settled: boolean }>,
  /** Settles the oldest unresolved deferred run (tests control order). */
  resolveRun: undefined as ((result: unknown) => void) | undefined,
}));

vi.mock("./subagent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent.js")>();
  return {
    ...actual,
    SubagentRun: class {
      private signal?: AbortSignal;
      private options: any;
      constructor(options: unknown) {
        if (subagentRuns.constructorError !== undefined) {
          throw subagentRuns.constructorError;
        }
        subagentRuns.calls.push(options);
        this.options = options;
        // Per-instance: concurrent delegates must abort on their own signal.
        this.signal = (options as { signal?: AbortSignal }).signal;
      }
      setSystemPrompt(prompt: string) {
        this.options.systemPrompt = prompt;
      }
      run() {
        if (subagentRuns.deferred) {
          return new Promise((resolve) => {
            const instance = { resolve, settled: false };
            subagentRuns.instances.push(instance);
            subagentRuns.resolveRun = (result: unknown) => {
              const next = subagentRuns.instances.find((entry) => !entry.settled);
              if (next) {
                next.settled = true;
                next.resolve(result);
              }
            };
            if (!subagentRuns.ignoreAbort) {
              this.signal?.addEventListener(
                "abort",
                () => {
                  if (instance.settled) return;
                  instance.settled = true;
                  resolve({
                    agentName: "explorer",
                    status: "aborted",
                    report: "The delegated task was aborted.",
                    turns: 0,
                    toolCalls: 0,
                  });
                },
                { once: true },
              );
            }
          });
        }
        return Promise.resolve(
          subagentRuns.result ?? {
            agentName: "explorer",
            status: "completed",
            report: "done",
            turns: 1,
            toolCalls: 0,
          },
        );
      }
    },
  };
});

import {
  DEFAULT_SUBAGENT_IDLE_TIMEOUT_SECONDS,
  MAX_RESUMABLE_CHAINS_PER_AGENT,
  MAX_SUBAGENT_CONCURRENCY,
} from "@pi-desktop/shared";

import type {
  AgentEventEnvelope,
  ContextCompactionRecord,
  ContextCompactionSettings,
  CommandShellOption,
  Mode,
  PlanExecution,
  SessionThinkingLevel,
  SubagentDefinition,
  UiMessage,
} from "@pi-desktop/shared";

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  modelConfig: {
    source: "generic",
    name: "Local Catalog Model",
    baseUrl: "https://catalog.invalid/v1",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  },
};

function compactionTestProvider(): RuntimeProviderConfig {
  return {
    ...provider,
    modelConfig: {
      ...provider.modelConfig!,
      contextWindow: 32_000,
      maxTokens: 4_096,
    },
  };
}

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

function createRuntime(
  overrides: Partial<{
    provider: RuntimeProviderConfig;
    mode: Mode | "chat";
    thinkingLevel: SessionThinkingLevel;
    history: UiMessage[];
    compaction: ContextCompactionRecord;
    compactionSettings: ContextCompactionSettings;
    compactionStrategy: CompactionStrategy;
    projectPath: string;
    remoteWorkspace: { hostKey: string; path: string };
    workspaceRoot: string;
    scratchDir: string;
    visualizationsDir: string;
    customSystemPrompt: import("./custom-system-prompt.js").CustomSystemPrompt;
    projectInstructions: import("./project-instructions.js").ProjectInstructions;
    projectMemory: string;
    pluginTools: PluginToolDef[];
    subagents: SubagentDefinition[];
    subagentProviders: Record<string, RuntimeProviderConfig>;
    subagentModelKeys: string[];
    pluginSkills: import("./plugin-skills-prompt.js").PluginSkillDef[];
    commandShell: CommandShellOption;
    jevApiKey: string;
    computerUseEnabled: boolean;
    pluginModelContextEnabled: boolean;
    turnId: string;
    host: { call: ReturnType<typeof vi.fn>; onNotification?: ReturnType<typeof vi.fn> };
    onEvent: (envelope: unknown) => void;
  }> = {},
) {
  return new DesktopAgentRuntime({
    host: (overrides.host ?? { call: vi.fn(), onNotification: vi.fn(() => () => {}) }) as never,
    sessionId: "session-1",
    mode: overrides.mode === "chat" ? "plan" : overrides.mode ?? "agent",
    jevApiKey: overrides.jevApiKey,
    computerUseEnabled: overrides.computerUseEnabled,
    pluginModelContextEnabled: overrides.pluginModelContextEnabled,
    turnId: overrides.turnId,
    provider: overrides.provider ?? provider,
    commandShell: overrides.commandShell ?? commandShell,
    thinkingLevel: overrides.thinkingLevel ?? "medium",
    history: overrides.history,
    compaction: overrides.compaction,
    compactionSettings: overrides.compactionSettings,
    compactionStrategy: overrides.compactionStrategy,
    projectPath: overrides.projectPath,
    remoteWorkspace: overrides.remoteWorkspace,
    workspaceRoot: overrides.workspaceRoot,
    scratchDir: overrides.scratchDir,
    visualizationsDir: overrides.visualizationsDir,
    customSystemPrompt: overrides.customSystemPrompt,
    pluginTools: overrides.pluginTools,
    subagents: overrides.subagents,
    subagentProviders: overrides.subagentProviders,
    subagentModelKeys: overrides.subagentModelKeys,
    projectInstructions: overrides.projectInstructions,
    projectMemory: overrides.projectMemory,
    pluginSkills: overrides.pluginSkills,
    onEvent: overrides.onEvent ?? vi.fn(),
  });
}

function runtimeTool(runtime: DesktopAgentRuntime, name: string): AgentTool {
  const internal = runtime as unknown as { agent: { state: { tools: AgentTool[] } } };
  const tool = internal.agent.state.tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`Runtime tool not found: ${name}`);
  return tool;
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { type: "toolCall", id, name, arguments: args };
}

/**
 * pi stream that answers each request with the next scripted tool batch and,
 * once the script runs out, a final text reply. Records every request.
 */
function scriptedStream(batches: unknown[][], requests: AgentMessage[][] = []) {
  let turn = 0;
  return (_model: unknown, context: { messages: AgentMessage[] }) => {
    requests.push([...context.messages]);
    const calls = batches[turn++];
    const reason = calls ? "toolUse" : "stop";
    const message = assistantMessage({
      content: calls ?? [{ type: "text", text: "done" }],
      stopReason: reason,
    }) as AssistantMessage;
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason, message });
      stream.end(message);
    });
    return stream;
  };
}

/** Host whose `tools.execute` responses are held until the test releases them. */
function gatedHost(fileBatches = false) {
  const entered: string[] = [];
  const release = new Map<string, (result: unknown) => void>();
  // External Host fixture with declared virtual identities. Real filesystem
  // identity/admission is covered by Rust and the real-Host E2E suite.
  const tickets = new Map<string, { batch: string; id: string; name: string; path: string;
    tree: boolean; write: boolean; submitted: boolean; done: Promise<void>; finish: () => void }>();
  const aborted = new Set<string>();
  let draining = false;
  const host = {
    call: vi.fn(async (method: string, args: any) => {
      if (method === "project.instructions.resolve") return { entries: [] };
      if (method === "tools.fileBatchCapabilities") return { version: 1, supported: fileBatches };
      if (method === "tools.fileBatchRegister") {
        const ticket = `ticket-${tickets.size}`;
        let finish = () => {};
        const done = new Promise<void>((resolve) => { finish = resolve; });
        tickets.set(ticket, { batch: args.batchId, id: args.toolCallId, name: args.toolName,
          path: String(args.args.path ?? "").replace(/^\/root\//, "").replace(/^\.\//, ""),
          tree: ["Glob", "Grep"].includes(args.toolName) || /^(?:MV|REM)\b|@/m.test(args.args.ops ?? ""),
          write: ["Write", "Edit"].includes(args.toolName), submitted: false, done, finish });
        return { ticket };
      }
      if (method === "tools.fileBatchAbandon") {
        const slot = tickets.get(args.ticket);
        if (slot && !slot.submitted) slot.finish();
        return { ok: true };
      }
      if (method === "tools.fileBatchClose") {
        for (const slot of tickets.values()) if (slot.batch === args.batchId && !slot.submitted) slot.finish();
        return { ok: true };
      }
      if (method === "tools.fileBatchSeal") return { ok: true };
      if (method === "tools.abort") {
        aborted.add(args.toolCallId);
        const result = { ok: false, content: "TOOL_ABORTED", errorCode: "TOOL_ABORTED" };
        release.get(args.toolCallId)?.(result);
        for (const slot of tickets.values()) if (slot.id === args.toolCallId) slot.finish();
        return { ok: true };
      }
      if (method !== "tools.execute") return undefined;
      const slot = tickets.get(args.fileBatchTicket);
      if (slot) {
        slot.submitted = true;
        const predecessors = [];
        for (const prior of tickets.values()) {
          if (prior === slot) break;
          if (prior.batch === slot.batch && (prior.write || slot.write)
            && (prior.tree || slot.tree || prior.path === slot.path)) predecessors.push(prior.done);
        }
        await Promise.all(predecessors);
      }
      if (aborted.has(args.toolCallId)) return { ok: false, content: "TOOL_ABORTED", errorCode: "TOOL_ABORTED" };
      if (draining) return { ok: true, content: "cleanup" };
      entered.push(args.toolCallId);
      try { return await new Promise((resolve) => release.set(args.toolCallId, resolve)); }
      finally { slot?.finish(); }
    }),
  };
  const finish = (id: string, result: unknown = { ok: true, content: id }) => release.get(id)!(result);
  const drain = () => {
    draining = true;
    for (const resolve of release.values()) resolve({ ok: true, content: "cleanup" });
    for (const slot of tickets.values()) slot.finish();
  };
  return { host, entered, finish, drain };
}

function toolResults(request: AgentMessage[]) {
  return request
    .filter((message) => message.role === "toolResult")
    .map((message: any) => ({
      id: message.toolCallId as string,
      isError: message.isError as boolean,
      text: JSON.stringify(message.content),
    }));
}

/** Minimal pi-ai assistant message; overrides carry the shape under test. */
function assistantMessage(overrides: {
  content: unknown[];
  stopReason?: string;
  durationMs?: number;
}) {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: overrides.stopReason ?? "stop",
    timestamp: 2,
    ...(overrides.durationMs !== undefined ? { durationMs: overrides.durationMs } : {}),
    content: overrides.content,
  };
}

function runtimeMatches(
  runtime: DesktopAgentRuntime,
  overrides: Partial<RuntimeMatchConfig> = {},
): boolean {
  return runtime.matches({
    mode: runtime.getMode(),
    provider: (runtime as any).provider,
    thinkingLevel: (runtime as any).thinkingLevel,
    pluginTools: (runtime as any).pluginTools,
    pluginSkills: (runtime as any).pluginSkills,
    projectInstructions: (runtime as any).baseProjectInstructions,
    customSystemPrompt: (runtime as any).customSystemPrompt,
    projectMemory: (runtime as any).projectMemory,
    projectPath: (runtime as any).projectPath,
    workspaceRoot: (runtime as any).workspaceRoot,
    commandShell: (runtime as any).commandShell,
    subagents: (runtime as any).subagents,
    subagentProviders: (runtime as any).subagentProviders,
    subagentModelKeys: [...(runtime as any).subagentModelKeys],
    ...overrides,
  });
}

function runtimeFirstMismatch(
  runtime: DesktopAgentRuntime,
  overrides: Partial<RuntimeMatchConfig> = {},
): string | null {
  return runtime.firstMismatch({
    mode: runtime.getMode(),
    provider: (runtime as any).provider,
    thinkingLevel: (runtime as any).thinkingLevel,
    pluginTools: (runtime as any).pluginTools,
    pluginSkills: (runtime as any).pluginSkills,
    projectInstructions: (runtime as any).baseProjectInstructions,
    customSystemPrompt: (runtime as any).customSystemPrompt,
    projectMemory: (runtime as any).projectMemory,
    projectPath: (runtime as any).projectPath,
    workspaceRoot: (runtime as any).workspaceRoot,
    commandShell: (runtime as any).commandShell,
    subagents: (runtime as any).subagents,
    subagentProviders: (runtime as any).subagentProviders,
    subagentModelKeys: [...(runtime as any).subagentModelKeys],
    ...overrides,
  });
}

describe("DesktopAgentRuntime live activity", () => {
  it("keeps retry diagnostics bounded and falls back to captured HTTP status", async () => {
    const runtime = createRuntime({ onEvent: vi.fn() });
    (runtime as any).providerResponseStatus = 503;

    expect(
      (runtime as any).retryActivityError({
        code: "PROVIDER_ERROR",
        message: "503: upstream unavailable",
        retriable: true,
      }),
    ).toEqual({
      code: "PROVIDER_ERROR",
      message: "503: upstream unavailable",
      providerStatus: 503,
    });

    await runtime.dispose();
  });

  it("surfaces the transport errno while a network failure retries", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const classified = classifyAgentError(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(
          new Error("getaddrinfo ENOTFOUND api.example.com"),
          {
            code: "ENOTFOUND",
            syscall: "getaddrinfo",
            hostname: "api.example.com",
          },
        ),
      }),
    );
    const activityError = (runtime as any).retryActivityError(classified);

    // The retry popover renders exactly this object, so the user learns which
    // transport layer is failing instead of only that the provider is
    // unreachable.
    expect(activityError).toEqual({
      code: "NETWORK_ERROR",
      message: "fetch failed",
      networkCode: "ENOTFOUND",
    });

    (runtime as any).setAgentActivity({
      phase: "retrying",
      since: 100,
      attempt: 2,
      retryDelayMs: 2_000,
      error: activityError,
    });
    const statusEvent = onEvent.mock.calls
      .map(([envelope]) => (envelope as any).event)
      .find((event) => event.type === "status");
    expect(statusEvent?.status.activity).toMatchObject({
      phase: "retrying",
      error: { networkCode: "ENOTFOUND" },
    });

    await runtime.dispose();
  });

  it("stamps request size, message count and compaction generation on provider diagnostics", async () => {
    const runtime = createRuntime({ onEvent: vi.fn() });
    (runtime as any).providerRequestMessages = 42;
    (runtime as any).providerRequestBytes = 180_000;
    (runtime as any).activeCompaction = { details: { generation: 3 } };

    expect(
      (runtime as any).providerErrorWithDiagnostics(
        {
          code: "NETWORK_ERROR",
          message: "fetch failed",
          retriable: true,
          details: { networkCategory: "dns", networkCode: "ENOTFOUND" },
        },
        "stream",
        1_500,
        2,
      ).details,
    ).toEqual({
      networkCategory: "dns",
      networkCode: "ENOTFOUND",
      phase: "stream",
      requestMessages: 42,
      requestBytes: 180_000,
      compactionGeneration: 3,
      providerWaitMs: 1_500,
      streamMs: 2,
    });

    await runtime.dispose();
  });

  it("keeps the network diagnosis on the emitted assistant error", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const error = classifyAgentError(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNRESET"), {
          code: "ECONNRESET",
        }),
      }),
    );

    (runtime as any).finalizeCurrentAssistant("error", error);

    // The event envelope is what the logger persists as `agent/session.log`
    // and what the renderer shows, so this is the surface the diagnosis has to
    // survive on (ADR 0212).
    const events = onEvent.mock.calls.map(([envelope]) => envelope as any);
    expect(events.at(-1)?.event).toMatchObject({
      type: "message_end",
      message: {
        role: "assistant",
        error: {
          code: "NETWORK_ERROR",
          details: { networkCategory: "reset", networkCode: "ECONNRESET" },
        },
      },
    });

    await runtime.dispose();
  });

  it("reports the captured transport cause instead of the flattened message", async () => {
    const runtime = createRuntime({ onEvent: vi.fn() });
    // The reporter's log line (issue #234): a bare `fetch failed`, a stream
    // phase, a two-millisecond "stream", and 112s of provider wait. pi-ai had
    // already flattened the Error, so the text-only classifier can only say
    // "unknown" — the fetch wrapper still held the cause chain.
    const flattened = classifyAgentError("fetch failed");
    expect(flattened).toMatchObject({
      code: "NETWORK_ERROR",
      details: { networkCategory: "unknown" },
    });
    (runtime as any).providerFetchFailure = describeProviderFetchFailure(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
          syscall: "read",
        }),
      }),
      "https://chatgpt.com/backend-api/codex/responses",
    );

    expect(
      (runtime as any).providerErrorWithDiagnostics(
        flattened,
        "stream",
        112_442,
        2,
      ).details,
    ).toMatchObject({
      networkCategory: "reset",
      networkCode: "ECONNRESET",
      networkSyscall: "read",
      // No response ever arrived, so this is not a started stream — the
      // synthetic `message_start` pi-agent-core emits for a stream that ended
      // without `start` must not read as one.
      phase: "request",
      providerWaitMs: 112_442,
      streamMs: 2,
    });

    await runtime.dispose();
  });

  it("rebuilds the shared transport only once the same origin fails twice", async () => {
    const runtime = createRuntime({ onEvent: vi.fn() });
    const failure = describeProviderFetchFailure(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        }),
      }),
      "https://chatgpt.com/backend-api/codex/responses",
    );
    const before = getGlobalDispatcher();

    (runtime as any).recoverProviderTransport(failure);
    // One unanswered attempt is what a retry is for; the pool stays.
    expect(getGlobalDispatcher()).toBe(before);
    (runtime as any).recoverProviderTransport(failure);
    // The second one has spent its retry on the same dead pool.
    expect(getGlobalDispatcher()).not.toBe(before);

    await runtime.dispose();
  });

  it("emits status phases for quiet provider and delegation intervals", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const setActivity = (runtime as any).setAgentActivity.bind(runtime);

    setActivity({ phase: "starting", since: 50 });
    setActivity({ phase: "waiting-model", since: 100 });
    setActivity({ phase: "preparing", since: 150 });
    setActivity({
      phase: "compacting",
      since: 180,
      reason: "threshold",
    });
    setActivity({ phase: "recovering", since: 190 });
    setActivity({
      phase: "retrying",
      since: 200,
      attempt: 2,
      retryDelayMs: 4000,
      error: {
        code: "PROVIDER_RATE_LIMITED",
        message: "429: too many requests",
        providerStatus: 429,
      },
    });
    setActivity({
      phase: "waiting-subagents",
      since: 300,
      subagentCount: 2,
      agents: [
        { name: "explorer", lastPhase: "tool", lastToolName: "Read" },
        { name: "fixer", lastPhase: "thinking" },
      ],
    });

    const statuses = onEvent.mock.calls
      .map(([envelope]) => (envelope as any).event)
      .filter((event) => event.type === "status")
      .map((event) => event.status.activity);
    expect(statuses).toEqual([
      { phase: "starting", since: 50 },
      { phase: "waiting-model", since: 100 },
      { phase: "preparing", since: 150 },
      { phase: "compacting", since: 180, reason: "threshold" },
      { phase: "recovering", since: 190 },
      {
        phase: "retrying",
        since: 200,
        attempt: 2,
        retryDelayMs: 4000,
        error: {
          code: "PROVIDER_RATE_LIMITED",
          message: "429: too many requests",
          providerStatus: 429,
        },
      },
      {
        phase: "waiting-subagents",
        since: 300,
        subagentCount: 2,
        agents: [
          { name: "explorer", lastPhase: "tool", lastToolName: "Read" },
          { name: "fixer", lastPhase: "thinking" },
        ],
      },
    ]);
    expect(runtime.getStatus().activity).toEqual({
      phase: "waiting-subagents",
      since: 300,
      subagentCount: 2,
      agents: [
        { name: "explorer", lastPhase: "tool", lastToolName: "Read" },
        { name: "fixer", lastPhase: "thinking" },
      ],
    });

    (runtime as any).clearAgentActivity();
    expect(runtime.getStatus().activity).toBeUndefined();
    await runtime.dispose();
  });

  it("refreshes waiting-subagents with the child tool currently running", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const record = {
      delegationId: "explorer-id",
      agentName: "explorer",
      status: "running",
      startedAt: 1,
      completion: Promise.resolve(),
      resolveCompletion: () => {},
      abort: () => {},
      stopRequested: false,
      turns: 0,
      toolCalls: 0,
      lastActivityAt: 1,
      lastPhase: "waiting-model",
      startedEpoch: 1,
    };
    (runtime as any).delegations.set(record.delegationId, record);
    (runtime as any).beginDelegationWait([record]);
    expect(runtime.getStatus().activity).toEqual({
      phase: "waiting-subagents",
      since: expect.any(Number),
      subagentCount: 1,
      agents: [{ name: "explorer", lastPhase: "waiting-model" }],
    });

    (runtime as any).noteDelegationActivity(record, {
      sessionId: "s",
      ts: 1,
      event: {
        type: "tool_start",
        toolCallId: "t1",
        toolName: "Read",
        args: { path: "a.ts" },
      },
    });
    expect(runtime.getStatus().activity).toMatchObject({
      phase: "waiting-subagents",
      subagentCount: 1,
      agents: [
        { name: "explorer", lastPhase: "tool", lastToolName: "Read" },
      ],
    });

    (runtime as any).noteDelegationActivity(record, {
      sessionId: "s",
      ts: 2,
      event: {
        type: "message_update",
        message: {
          id: "m1",
          role: "assistant",
          content: "",
          thinking: "scan",
          createdAt: "2026-01-01T00:00:00.000Z",
          status: "streaming",
        },
        deltaThinking: "scan",
      },
    });
    expect(runtime.getStatus().activity).toMatchObject({
      agents: [
        { name: "explorer", lastPhase: "thinking", lastToolName: "Read" },
      ],
    });

    const statusCount = onEvent.mock.calls.filter(
      ([envelope]) => (envelope as any).event?.type === "status",
    ).length;
    (runtime as any).noteDelegationActivity(record, {
      sessionId: "s",
      ts: 3,
      event: {
        type: "message_update",
        message: {
          id: "m1",
          role: "assistant",
          content: "",
          thinking: "scan more",
          createdAt: "2026-01-01T00:00:00.000Z",
          status: "streaming",
        },
        deltaThinking: " more",
      },
    });
    expect(
      onEvent.mock.calls.filter(
        ([envelope]) => (envelope as any).event?.type === "status",
      ).length,
    ).toBe(statusCount);

    await runtime.dispose();
  });

  it("surfaces a pending follow-up while an earlier tool settles", async () => {
    const runtime = createRuntime();
    (runtime as any).setAgentActivity({ phase: "waiting-model", since: 100 });
    (runtime as any).pendingSteering.set(
      { role: "user", content: "follow up", timestamp: 250 },
      { id: "follow-up-message", toolNames: [] },
    );
    (runtime as any).activeToolCalls.set("tool-1", {
      toolName: "Read",
      args: { path: "note.md" },
      startedAt: 200,
    });
    expect(runtime.getStatus().activity).toEqual({
      phase: "steering-pending",
      since: 250,
      toolName: "Read",
    });
    (runtime as any).activeToolCalls.clear();
    expect(runtime.getStatus().activity).toEqual({
      phase: "steering-pending",
      since: 250,
    });
    (runtime as any).pendingSteering.clear();
    expect(runtime.getStatus().activity).toEqual({ phase: "waiting-model", since: 100 });
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime deferred tool catalog", () => {
  it("offers Jev only in Agent mode when an API key is supplied", async () => {
    type ToolResult = {
      content: Array<{ type: "text"; text: string }>;
      details: { activated: string[]; addedToolNames: string[] };
      isError?: boolean;
    };
    type RuntimeTestTool = {
      name: string;
      execute?: (id: string, input: { query: string }) => Promise<ToolResult>;
    };
    type RuntimeTestView = {
      agent: { state: { tools: RuntimeTestTool[]; systemPrompt: string } };
      prepareNextTurn: (input: never) => Promise<{
        context: { tools: RuntimeTestTool[] };
      }>;
    };

    const enabled = createRuntime({ jevApiKey: "fixture-key" });
    try {
      const view = enabled as unknown as RuntimeTestView;
      const tools = view.agent.state.tools;
      const search = tools.find((tool) => tool.name === "ToolSearch");
      expect(search).toBeDefined();
      expect(view.agent.state.systemPrompt).toContain("JevClassify");

      const result = await search?.execute?.("search-jev", {
        query: "JevClassify",
      });
      expect(result?.details.activated).toEqual(["JevClassify"]);
      const next = await view.prepareNextTurn({
        context: { systemPrompt: "", messages: [], tools },
        messages: [],
        newMessages: [],
        toolResults: [
          {
            role: "toolResult",
            toolCallId: "search-jev",
            toolName: "ToolSearch",
            content: result?.content ?? [],
            details: result?.details,
            isError: result?.isError ?? false,
            timestamp: Date.now(),
          },
        ],
      } as never);
      expect(next.context.tools.map((tool) => tool.name)).toContain(
        "JevClassify",
      );
    } finally {
      await enabled.dispose();
    }

    for (const mode of ["plan", "goal"] as const) {
      const restricted = createRuntime({ mode, jevApiKey: "fixture-key" });
      try {
        const view = restricted as unknown as RuntimeTestView;
        expect(view.agent.state.systemPrompt).not.toContain("JevClassify");
        expect(view.agent.state.tools.map((tool) => tool.name)).not.toContain(
          "JevClassify",
        );
      } finally {
        await restricted.dispose();
      }
    }

    const missingKey = createRuntime();
    try {
      const view = missingKey as unknown as RuntimeTestView;
      expect(view.agent.state.systemPrompt).not.toContain("JevClassify");
      expect(view.agent.state.tools.map((tool) => tool.name)).not.toContain(
        "JevClassify",
      );
    } finally {
      await missingKey.dispose();
    }
  });

  it("starts Agent with core tools plus workspace search and discovery", async () => {
    const runtime = createRuntime({
      pluginTools: [
        {
          name: "plugin_demo_validate",
          description: "Validate a plugin package.",
          parameters: {},
        },
      ],
      pluginSkills: [
        {
          id: "demo/release-notes",
          name: "Release notes",
          description: "Draft release notes.",
        },
      ],
    });
    const tools = (runtime as any).agent.state.tools as Array<{ name: string }>;
    const names = tools.map((tool) => tool.name);

    expect(names).toEqual([
      "Read",
      "Bash",
      "Edit",
      "Write",
      "Glob",
      "Grep",
      "asktool",
      "Skill",
      "EnterPlanMode",
      "EnterGoalMode",
      "TaskWait",
      "TaskList",
      "TaskStop",
      "new_context",
      "ToolSearch",
    ]);
    expect((runtime as any).deferredToolNames.has("Glob")).toBe(false);
    expect((runtime as any).deferredToolNames.has("Grep")).toBe(false);
    expect(names).not.toContain("A2A");
    expect(names).not.toContain("Peer");
    expect(names).not.toContain("BrowserPreview");
    expect(names).not.toContain("PluginCheck");
    expect(names).not.toContain("plugin_demo_validate");

    const prompt = (runtime as any).agent.state.systemPrompt as string;
    expect(prompt).toContain("# On-demand tools");
    expect(prompt).toContain("BrowserPreview");
    expect(prompt).toContain("plugin_demo_validate");
    // The skill catalog ships with the tool, so `Skill` is never a catalog row.
    expect(prompt).toContain("# Skills");
    expect(prompt).not.toMatch(/^- Skill:/m);

    await runtime.dispose();
  });

  it("pauses asktool until the renderer resolves every question", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const askTool = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "asktool",
    );
    const optionVariants =
      (askTool.parameters as any).properties.questions.items.properties.options.items.anyOf;
    expect(optionVariants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "string" }),
        expect.objectContaining({
          type: "object",
          properties: expect.objectContaining({
            label: expect.objectContaining({ type: "string" }),
            description: expect.objectContaining({ type: "string" }),
          }),
        }),
      ]),
    );
    const pending = askTool.execute("ask-call-1", {
      questions: [
        {
          question: "**Color?**",
          options: [
            { label: "**Blue**", description: "A calm, cool color." },
            "Green",
          ],
        },
        { question: "Targets?", options: ["Web", "Desktop"], multiSelect: true },
      ],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = onEvent.mock.calls
      .map(([envelope]) => envelope as any)
      .map((envelope) => envelope.event)
      .find((event) => event.type === "asktool_request")?.request;
    expect(request).toMatchObject({
      sessionId: "session-1",
      toolCallId: "ask-call-1",
      questions: [
        {
          question: "**Color?**",
          options: [
            { label: "**Blue**", description: "A calm, cool color." },
            "Green",
          ],
        },
        { question: "Targets?", options: ["Web", "Desktop"], multiSelect: true },
      ],
    });
    expect(
      runtime.resolveAskTool({
        requestId: request.requestId,
        sessionId: "session-1",
        answers: [["**Blue**"], null],
      }),
    ).toEqual({ ok: true });
    await expect(pending).resolves.toMatchObject({
      content: [{ text: "**Color?**：**Blue**\n---\nTargets?：" }],
      details: { answers: [["**Blue**"], null] },
    });
    await runtime.dispose();
  });

  it("rejects asktool questions over 300 Unicode characters before opening a card", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    type AskToolTestTool = {
      name: string;
      parameters: {
        properties: {
          questions: {
            items: { properties: { question: { maxLength?: number } } };
          };
        };
      };
      execute: (toolCallId: string, params: unknown) => Promise<unknown>;
    };
    const tools = (runtime as unknown as {
      agent: { state: { tools: AskToolTestTool[] } };
    }).agent.state.tools;
    const askTool = tools.find((tool) => tool.name === "asktool");
    if (!askTool) throw new Error("asktool is missing from the runtime");
    const questionSchema = askTool.parameters.properties.questions.items.properties.question;
    expect(questionSchema.maxLength).toBe(300);

    const result = await askTool.execute("ask-call-too-long", {
      questions: [{ question: "q".repeat(301), options: ["Continue"] }],
    });

    expect(result).toMatchObject({
      isError: true,
      details: { errorCode: "ASKTOOL_INVALID_ARGUMENT" },
    });
    const askRequests = () =>
      onEvent.mock.calls
        .map(([envelope]) =>
          (envelope as {
            event: {
              type: string;
              request?: { requestId: string; questions: Array<{ question: string }> };
            };
          }).event,
        )
        .filter((event) => event.type === "asktool_request");
    expect(askRequests()).toHaveLength(0);

    const validQuestion = "🧭".repeat(300);
    const pendingAtLimit = askTool.execute("ask-call-at-limit", {
      questions: [{ question: validQuestion, options: ["Continue"] }],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = askRequests()[0]?.request;
    if (!request) throw new Error("valid asktool question did not open a card");
    expect(request.questions[0].question).toBe(validQuestion);
    expect(
      runtime.resolveAskTool({
        requestId: request.requestId,
        sessionId: "session-1",
        answers: [["Continue"]],
      }),
    ).toEqual({ ok: true });
    await expect(pendingAtLimit).resolves.toMatchObject({
      content: [{ text: `${validQuestion}：Continue` }],
      details: { answers: [["Continue"]] },
    });
    await runtime.dispose();
  });

  it("normalizes legacy chat onto the Plan core", async () => {
    const runtime = createRuntime({
      mode: "chat",
      pluginTools: [
        { name: "plugin_demo_run", description: "demo", parameters: {} },
      ],
      pluginSkills: [{ id: "demo.skill", name: "Demo skill" }],
    });
    const names = (runtime as any).agent.state.tools.map(
      (tool: any) => tool.name,
    );

    expect(names).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "BrowserPreview",
        "Bash",
        "SubmitPlan",
      ]),
    );
    expect(names).toEqual(expect.arrayContaining(["Write", "Edit"]));
    expect(names).not.toContain("Skill");
    expect(names).not.toContain("PluginCheck");
    expect(names).not.toContain("plugin_demo_run");
    expect(names).not.toContain("PluginScaffold");
    expect(names).not.toContain("PluginPack");

    await runtime.dispose();
  });

  it("hides plugin tools without plan-safe actions in Plan mode", async () => {
    const runtime = createRuntime({
      mode: "plan",
      pluginTools: [
        {
          name: "plugin_demo_mutate",
          description: "mutates state",
          parameters: {},
        },
      ],
    });
    const names = (runtime as any).agent.state.tools.map(
      (tool: any) => tool.name,
    );
    expect(names).not.toContain("plugin_demo_mutate");
    await runtime.dispose();
  });

  it("exposes plugin tools with plan-safe actions in Plan mode", async () => {
    const runtime = createRuntime({
      mode: "plan",
      pluginTools: [
        {
          name: "plugin_demo_browser",
          description: "browser",
          parameters: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["navigate", "click"] },
            },
          },
          planSafeActions: ["navigate"],
        },
        {
          name: "plugin_demo_other",
          description: "unrelated plugin tool",
          parameters: {},
          // Empty array is treated as Plan-denied.
          planSafeActions: [],
        },
      ],
    });
    const tools = (runtime as any).agent.state.tools as Array<{
      name: string;
      description: string;
    }>;
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("plugin_demo_browser");
    expect(names).not.toContain("plugin_demo_other");
    const browser = tools.find((tool) => tool.name === "plugin_demo_browser");
    expect(browser?.description).toMatch(
      /plan mode: only navigate actions/,
    );
    await runtime.dispose();
  });

  it("activates matching tools for the next model turn", async () => {
    const runtime = createRuntime();
    const agent = (runtime as any).agent;
    const search = agent.state.tools.find(
      (tool: any) => tool.name === "ToolSearch",
    );

    const result = await search.execute("search-1", { query: "BrowserPreview" });
    expect(result.details.activated).toEqual(["BrowserPreview"]);
    expect(result.details.addedToolNames).toEqual(["BrowserPreview"]);
    expect(agent.state.tools.some((tool: any) => tool.name === "BrowserPreview")).toBe(
      false,
    );

    const next = await (runtime as any).prepareNextTurn({
      context: { systemPrompt: "", messages: [], tools: agent.state.tools },
      messages: [],
      newMessages: [],
      toolResults: [
        {
          role: "toolResult",
          toolCallId: "search-1",
          toolName: "ToolSearch",
          content: result.content,
          details: result.details,
          isError: false,
          timestamp: Date.now(),
        },
      ],
    });
    expect(next.context.tools.some((tool: any) => tool.name === "BrowserPreview")).toBe(
      true,
    );
    // The Pi loop declares changes immediately before conversion; preparation
    // only changes the executable tool catalog.
    expect(getCurrentTools(next.context.messages).some((tool) => tool.name === "BrowserPreview")).toBe(false);

    await runtime.dispose();
  });

  it("keeps deferred capabilities sticky at the beginning of a new prompt (#1225)", async () => {
    const runtime = createRuntime();
    const agent = (runtime as any).agent;
    const search = agent.state.tools.find(
      (tool: any) => tool.name === "ToolSearch",
    );
    await search.execute("search-1", { query: "BrowserPreview" });
    await (runtime as any).prepareNextTurn({
      context: { systemPrompt: "", messages: [], tools: agent.state.tools },
      messages: [],
      newMessages: [],
      toolResults: [],
    });
    expect(agent.state.tools.some((tool: any) => tool.name === "BrowserPreview")).toBe(
      true,
    );

    // Sticky activation: the next prompt does not drop what the model still
    // sees and calls, even when the announcing rows leave the context window.
    (runtime as any).resetDeferredToolsForPrompt();
    expect(agent.state.tools.some((tool: any) => tool.name === "BrowserPreview")).toBe(
      true,
    );
    // Reset retains executability; Pi declares it at the next dispatch, not
    // while this test calls preparation helpers outside the agent loop.
    expect(getCurrentTools(agent.state.messages).some((tool) => tool.name === "BrowserPreview")).toBe(false);
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime mode and tool composition", () => {
  it("switches one pi Agent between Agent and Plan tool sets", async () => {
    const runtime = createRuntime({
      pluginTools: [
        {
          name: "plugin_demo_run",
          description: "demo",
          parameters: { type: "object", properties: {} },
        },
      ],
    });
    const agent = (runtime as any).agent;
    const initialAgent = agent;
    const agentTools = agent.state.tools.map((tool: any) => tool.name);
    expect(agentTools).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "Write",
        "Edit",
        "Bash",
        "EnterPlanMode",
        "ToolSearch",
      ]),
    );
    expect(agentTools).not.toContain("SubmitPlan");
    expect(agentTools).not.toContain("SubmitGoal");

    runtime.setMode("plan");
    expect((runtime as any).agent).toBe(initialAgent);
    expect(runtime.getMode()).toBe("plan");
    const planTools = agent.state.tools.map((tool: any) => tool.name);
    expect(planTools).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "BrowserPreview",
        "Bash",
        "SubmitPlan",
      ]),
    );
    expect(planTools).toEqual(expect.arrayContaining(["Write", "Edit"]));
    expect(planTools).not.toContain("plugin_demo_run");
    expect(planTools).not.toContain("EnterPlanMode");
    expect(planTools).not.toContain("SubmitGoal");
    expect(agent.state.systemPrompt).toContain("SubmitPlan");
    expect(agent.state.systemPrompt).toContain("Do not use Write, Edit, Task");
    expect(agent.state.systemPrompt).toContain("plan-safe actions");
    expect(agent.state.systemPrompt).not.toContain("plugin_demo_run");
    expect(agent.state.systemPrompt).not.toContain("PluginCheck");

    runtime.setMode("agent");
    expect((runtime as any).agent).toBe(initialAgent);
    expect(agent.state.tools.map((tool: any) => tool.name)).toContain("EnterPlanMode");
    await runtime.dispose();
  });

  it("gives Goal mode the read-only core, guarded editing declarations, and SubmitGoal", async () => {
    const runtime = createRuntime({
      mode: "goal",
      pluginTools: [
        {
          name: "plugin_demo_run",
          description: "demo",
          parameters: { type: "object", properties: {} },
        },
      ],
    });
    const agent = (runtime as any).agent;
    const goalTools = agent.state.tools.map((tool: any) => tool.name);

    expect(goalTools).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "BrowserPreview",
        "Bash",
        "SubmitGoal",
      ]),
    );
    expect(goalTools).toEqual(expect.arrayContaining(["Write", "Edit"]));
    expect(goalTools).not.toContain("plugin_demo_run");
    expect(goalTools).not.toContain("SubmitPlan");
    expect(goalTools).not.toContain("EnterGoalMode");
    expect(runtime.getStatus().planningState).toBe("planning");
    expect(agent.state.systemPrompt).toContain("SubmitGoal");
    expect(agent.state.systemPrompt).toContain("acceptance criteria");

    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime tool schema completeness (#864)", () => {
  it("declares required for every object schema handed to the provider", async () => {
    // Plan mode keeps the read-only core (Read, Glob, Grep, BrowserPreview)
    // active instead of deferring it behind ToolSearch, and a plan-safe plugin
    // tool joins that same core set.
    const runtime = createRuntime({
      mode: "plan",
      pluginTools: [
        {
          name: "plugin_demo_read",
          description: "demo",
          planSafeActions: ["read"],
          // A manifest that spells out no `required` at all, like the built-ins
          // whose canonical argument is declared optional.
          parameters: { type: "object", properties: {} },
        },
      ],
    });
    type WireTool = {
      name: string;
      parameters?: { type?: unknown; required?: unknown };
    };
    const declarations = (
      (runtime as any).agent.state.tools as Array<unknown>
    ).map(
      (tool) => toToolDeclaration(tool as never) as unknown as WireTool,
    );
    const byName = new Map<string, WireTool>();
    for (const declaration of declarations) {
      byName.set(declaration.name, declaration);
    }

    // The alias tools require no argument, but the key still has to be an
    // array: a relay that decodes a missing key into a nil slice answers
    // `Invalid schema for function 'Read': null is not of type "array"`.
    for (const name of [
      "Read",
      "Glob",
      "Grep",
      "BrowserPreview",
      "plugin_demo_read",
    ]) {
      const declaration = byName.get(name);
      expect(
        declaration,
        `${name} missing from the active catalogue`,
      ).toBeDefined();
      expect(declaration!.parameters, name).toMatchObject({
        type: "object",
        required: [],
      });
    }
    for (const declaration of declarations) {
      const parameters = declaration.parameters;
      if (parameters?.type !== "object") continue;
      expect(
        Array.isArray(parameters.required),
        `${declaration.name}.required`,
      ).toBe(true);
    }
    // A tool that does have a required argument keeps exactly that list.
    expect(byName.get("Bash")!.parameters?.required).toEqual(["command"]);

    await runtime.dispose();
  });

  it("hands the same schema to a delegated Task run", async () => {
    // A delegate reads its tools straight from the tool catalogue, so a
    // normalisation applied only where the session agent is wired up would miss
    // it — and the default delegate toolset is exactly these read tools.
    const runtime = createRuntime({
      subagents: [
        {
          name: "worker",
          description: "Reads files.",
          tools: ["Read", "Glob", "Grep"],
          prompt: "Do the job.",
          source: "user",
        },
      ],
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    const task = (runtime as any).agent.state.tools.find(
      (tool: { name: string }) => tool.name === "Task",
    );
    await task.execute("delegate-1", { agent: "worker", task: "Read a file." });

    expect(subagentRuns.calls).toHaveLength(1);
    const delegateTools: Array<Record<string, any>> =
      subagentRuns.calls[0].tools;
    expect(delegateTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["Read", "Glob", "Grep"]),
    );
    for (const delegateTool of delegateTools) {
      expect(Array.isArray(delegateTool.parameters?.required)).toBe(true);
    }
    expect(
      delegateTools.find((tool) => tool.name === "Read")!.parameters.required,
    ).toEqual([]);

    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime plan transitions", () => {
  it.each(["plan", "goal"] as const)(
    "continues the %s user turn after a missing-workspace submission",
    async (kind) => {
      const host = {
        call: vi.fn(async (method: string) => {
          if (method === "plans.submit") {
            throw Object.assign(new Error("PLAN_WORKSPACE_REQUIRED"), {
              data: { errorCode: "PLAN_WORKSPACE_REQUIRED" },
            });
          }
          return undefined;
        }),
      };
      const runtime = createRuntime({ host, mode: kind });
      const requests: AgentMessage[][] = [];
      const internals = runtime as unknown as {
        agent: Agent;
        models: {
          streamSimple: (
            model: unknown,
            context: { messages: AgentMessage[] },
          ) => ReturnType<typeof createAssistantMessageEventStream>;
        };
      };
      internals.models = {
        streamSimple: (_model, context) => {
          requests.push([...context.messages]);
          const submit = requests.length % 2 === 1;
          const message = assistantMessage({
            content: submit
              ? [
                  {
                    type: "toolCall",
                    id: `submit-${requests.length}`,
                    name: kind === "plan" ? "SubmitPlan" : "SubmitGoal",
                    arguments: {
                      title: "Proposal",
                      markdown: "# Proposal",
                      question: "Proceed?",
                    },
                  },
                ]
              : [
                  {
                    type: "text",
                    text: "Bind a project workspace before submitting. Here is the proposal.",
                  },
                ],
            stopReason: submit ? "toolUse" : "stop",
          }) as unknown as AssistantMessage;
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            stream.push({ type: "start", partial: message });
            stream.push({
              type: "done",
              reason: submit ? "toolUse" : "stop",
              message,
            });
            stream.end(message);
          });
          return stream;
        },
      };
      try {
        await runtime.prompt(
          "Propose the work before changing anything.",
          "user-1",
          "turn-1",
        );
        expect(requests).toHaveLength(2);
        const result = requests[1].find(
          (message) => message.role === "toolResult",
        );
        expect(result).toMatchObject({ isError: true, toolCallId: "submit-1" });
        expect(JSON.stringify(result)).toContain(
          "Bind this session to a project workspace",
        );
        expect(internals.agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [
            {
              type: "text",
              text: expect.stringContaining("Here is the proposal"),
            },
          ],
        });
        expect(runtime.getStatus().planningState).toBe("planning");
        await runtime.prompt("Continue.", "user-2", "turn-2");
        expect(requests).toHaveLength(4);
        expect(internals.agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
        });
      } finally {
        await runtime.dispose();
      }
    },
  );

  it.each(["PLAN_ARTIFACT_WRITE_FAILED", "PLAN_SESSION_NOT_FOUND"])(
    "still terminates submission for %s",
    async (errorCode) => {
      const host = { call: vi.fn().mockRejectedValue({ data: { errorCode } }) };
      const runtime = createRuntime({ host, mode: "plan", turnId: "turn-1" });
      const { agent } = runtime as unknown as { agent: Agent };
      try {
        const tool = agent.state.tools.find(
          (entry) => entry.name === "SubmitPlan",
        );
        if (!tool) throw new Error("Missing submit tool");
        const result = await tool.execute("submit", {
          title: "Plan",
          markdown: "# Plan",
          question: "Proceed?",
        });
        expect(result).toMatchObject({
          isError: true,
          terminate: true,
          details: { errorCode },
        });
        expect(runtime.getStatus().planningState).toBe("planning");
      } finally {
        await runtime.dispose();
      }
    },
  );

  it("guards transition batches and terminates after durable plan submission", async () => {
    const host = { call: vi.fn() };
    const runtime = createRuntime({ host, turnId: "turn-1" });
    const agent = (runtime as any).agent;
    const beforeToolCall = agent.beforeToolCall as Function;

    const mixedBatch = {
      assistantMessage: {
        content: [
          { type: "toolCall", id: "enter-call", name: "EnterPlanMode", arguments: {} },
          { type: "toolCall", id: "read-call", name: "Read", arguments: { path: "a.txt" } },
        ],
      },
      toolCall: { id: "enter-call", name: "EnterPlanMode", arguments: {} },
      args: {},
      context: {},
    };
    await expect(beforeToolCall(mixedBatch)).resolves.toMatchObject({ block: true });

    host.call.mockResolvedValueOnce({ ok: true, state: "planning" });
    const enterTool = agent.state.tools.find((tool: any) => tool.name === "EnterPlanMode");
    const enterResult = await enterTool.execute("enter-call", {});
    expect(enterResult.terminate).toBeUndefined();
    expect(runtime.getMode()).toBe("plan");
    expect(agent.state.tools.map((tool: any) => tool.name)).toContain("SubmitPlan");
    expect(host.call).toHaveBeenNthCalledWith(1, "plans.enter", {
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "enter-call",
      kind: "plan",
    });

    const exactMarkdown = "  # Implement it\n\n1. Make the change.  \n";
    const proposal = {
      id: "proposal-1",
      sessionId: "session-1",
      turnId: "durable-turn-1",
      toolCallId: "submit-call-1",
      kind: "plan",
      title: "Implement it",
      markdown: exactMarkdown,
      plan: exactMarkdown,
      question: "Approve implementation?",
      artifact: {
        relativePath: ".pi/plan/proposal-1.md",
        sha256: "abc123",
        sizeBytes: 31,
      },
      version: 1,
      status: "pending",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    host.call.mockResolvedValueOnce({ status: "pending", proposal });
    const submitTool = agent.state.tools.find((tool: any) => tool.name === "SubmitPlan");
    expect(submitTool.description).toContain("immutable historical checkpoints");
    expect(submitTool.description).toContain("new full snapshot in this turn");
    const submitResult = await submitTool.execute("submit-call-1", {
      title: proposal.title,
      markdown: proposal.markdown,
      question: proposal.question,
    });
    expect(submitResult.terminate).toBe(true);
    expect(runtime.getMode()).toBe("plan");
    expect(runtime.getStatus().planningState).toBe("awaiting_approval");
    expect(agent.state.tools.map((tool: any) => tool.name)).toContain("SubmitPlan");
    expect(host.call).toHaveBeenLastCalledWith(
      "plans.submit",
      expect.objectContaining({
        sessionId: "session-1",
        toolCallId: "submit-call-1",
        kind: "plan",
        title: proposal.title,
        markdown: proposal.markdown,
        question: proposal.question,
      }),
    );
    expect(host.call).toHaveBeenCalledTimes(2);

    await runtime.dispose();
  });

  it("routes the Goal contract through the same host approval with kind goal", async () => {
    const host = { call: vi.fn() };
    const runtime = createRuntime({ host, turnId: "turn-1" });
    const agent = (runtime as any).agent;

    host.call.mockResolvedValueOnce({ ok: true, state: "planning" });
    const enterTool = agent.state.tools.find(
      (tool: any) => tool.name === "EnterGoalMode",
    );
    await enterTool.execute("enter-goal-call", {});
    expect(runtime.getMode()).toBe("goal");
    expect(host.call).toHaveBeenNthCalledWith(1, "plans.enter", {
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "enter-goal-call",
      kind: "goal",
    });

    const markdown = "# Goal\n\nCheckout works.\n\n## Acceptance criteria\n- tests pass\n";
    const proposal = {
      id: "proposal-goal-1",
      sessionId: "session-1",
      turnId: "durable-turn-1",
      toolCallId: "submit-goal-call",
      kind: "goal",
      title: "Checkout works",
      markdown,
      plan: markdown,
      question: "Approve this goal?",
      artifact: {
        relativePath: ".pi/goal/proposal-goal-1.md",
        sha256: "def456",
        sizeBytes: 42,
      },
      version: 1,
      status: "pending",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    host.call.mockResolvedValueOnce({ status: "pending", proposal });
    const submitTool = agent.state.tools.find(
      (tool: any) => tool.name === "SubmitGoal",
    );
    expect(submitTool.description).toContain("acceptance criteria");
    const submitResult = await submitTool.execute("submit-goal-call", {
      title: proposal.title,
      markdown: proposal.markdown,
      question: proposal.question,
    });

    expect(submitResult.terminate).toBe(true);
    expect(runtime.getMode()).toBe("goal");
    expect(runtime.getStatus().planningState).toBe("awaiting_approval");
    expect(host.call).toHaveBeenLastCalledWith(
      "plans.submit",
      expect.objectContaining({
        sessionId: "session-1",
        toolCallId: "submit-goal-call",
        kind: "goal",
        markdown: proposal.markdown,
      }),
    );

    await runtime.dispose();
  });

  it("blocks a submit tool that does not belong to the active contract mode", async () => {
    const runtime = createRuntime({ mode: "goal" });
    const beforeToolCall = (runtime as any).agent.beforeToolCall as Function;

    await expect(
      beforeToolCall({
        assistantMessage: {
          content: [
            { type: "toolCall", id: "s1", name: "SubmitPlan", arguments: {} },
          ],
        },
        toolCall: { id: "s1", name: "SubmitPlan", arguments: {} },
        args: {},
        context: {},
      }),
    ).resolves.toMatchObject({
      block: true,
      reason: "SubmitPlan is available only in Plan mode.",
    });

    await expect(
      beforeToolCall({
        assistantMessage: {
          content: [
            { type: "toolCall", id: "e1", name: "EnterGoalMode", arguments: {} },
          ],
        },
        toolCall: { id: "e1", name: "EnterGoalMode", arguments: {} },
        args: {},
        context: {},
      }),
    ).resolves.toMatchObject({ block: true });

    await runtime.dispose();
  });

  it("executes an approved plan in the same runtime without a visible user event", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    const originalAgent = agent;
    agent.continue = vi.fn(async () => undefined);
    agent.waitForIdle = vi.fn(async () => undefined);
    runtime.setMode("plan");

    const execution: PlanExecution = {
      id: "execution-1",
      proposalId: "proposal-1",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nUse the exact snapshot.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-1.md",
        sha256: "abc123",
        sizeBytes: 31,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    const result = await runtime.executeApprovedPlan(execution, "execution-turn-1");

    expect(result).toEqual({ turnId: "execution-turn-1" });
    expect((runtime as any).agent).toBe(originalAgent);
    expect(runtime.getMode()).toBe("agent");
    expect(runtime.getStatus().planningState).toBe("inactive");
    expect(agent.continue).toHaveBeenCalledOnce();
    const internal = (runtime as any).fullEntries.at(-1).message;
    expect(internal.role).toBe("user");
    expect(internal.content).toContain(execution.artifact.relativePath);
    expect(internal.content).toContain(execution.plan);
    expect(
      onEvent.mock.calls.some(
        ([envelope]) => (envelope as any).event?.message?.role === "user",
      ),
    ).toBe(false);

    await runtime.dispose();
  });

  it("counts request system prompt and tools once despite system transcript rows", async () => {
    const runtime = createRuntime();
    const internal = runtime as any;
    const agent = internal.agent;
    const messages: any[] = agent.state.messages;
    const requestMessages = messages.filter(
      (message) => message.role !== "system" && "content" in message,
    );
    const budget = internal.contextBudget(messages);
    const requestEstimate = estimateOutputCapInputTokens(
      {
        messages: requestMessages,
        systemPrompt: agent.state.systemPrompt,
        tools: internal.activeTools(),
      },
      internal.model,
    );
    const duplicatedEstimate = estimateOutputCapInputTokens(
      {
        messages: messages.filter((message) => "content" in message),
        systemPrompt: agent.state.systemPrompt,
        tools: internal.activeTools(),
      },
      internal.model,
    );

    expect(messages.some((message) => message.role === "system")).toBe(true);
    expect(agent.state.systemPrompt.length).toBeGreaterThan(0);
    expect(internal.activeTools().length).toBeGreaterThan(0);
    expect(duplicatedEstimate).toBeGreaterThan(requestEstimate);
    expect(budget.tokens).toBeGreaterThanOrEqual(requestEstimate);
    expect(budget.tokens).toBeLessThan(duplicatedEstimate);

    await runtime.dispose();
  });


  it("does not continue an approved plan when preflight cannot clear hardLimit", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const internal = runtime as any;
    const agent = internal.agent;
    agent.continue = vi.fn(async () => undefined);
    vi.spyOn(internal, "automaticCompactionNeeded").mockReturnValue(true);
    vi.spyOn(internal, "automaticCompactionWouldExceedHardLimit").mockReturnValue(true);
    const runCompaction = vi.spyOn(internal, "runCompaction").mockResolvedValue(false);
    const execution: PlanExecution = {
      id: "oversized-plan",
      proposalId: "proposal-oversized",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Very large approved snapshot",
      title: "Oversized plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-oversized.md",
        sha256: "abc123",
        sizeBytes: 31,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-oversized");

    expect(runCompaction).toHaveBeenCalledWith(
      "threshold",
      false,
      "active_turn",
    );
    expect((runtime as any).fullEntries.at(-1).message.content).toContain(
      execution.plan,
    );
    expect(onEvent.mock.calls.map(([envelope]) => (envelope as any).event)).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }),
      }),
    );
    await runtime.dispose();
  });

  it("re-runs a silent turn during approved plan execution", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    // The shape that ended a real plan execution: a conclusion written into
    // reasoning, empty visible text, no tool call. Recovery is armed inside
    // `message_end`, so an entry point that never acts on it leaves the run
    // with no `turn_end`, no `agent_end`, and nothing for the user to retry.
    const silentMessage = assistantMessage({
      content: [{ type: "thinking", thinking: "the plan is already done" }],
    });
    const recoveredMessage = assistantMessage({
      content: [{ type: "text", text: "Implemented the approved plan." }],
    });

    let attempts = 0;
    agent.waitForIdle = vi.fn(async () => undefined);
    agent.continue = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        agent.state.messages = [
          { role: "user", content: "execute the approved plan", timestamp: 1 },
          silentMessage,
        ];
      } else {
        // The silent assistant is popped before the re-run, and the nudge is
        // on the prompt that re-run actually sends.
        expect(agent.state.messages.filter((message: any) => message.role !== "system")).toHaveLength(1);
        expect(agent.state.systemPrompt).toContain("<no_output_recovery>");
      }
      await handleAgentEvent({ type: "agent_start" });
      await handleAgentEvent({ type: "turn_start" });
      await handleAgentEvent({
        type: "message_start",
        message: { role: "assistant", content: [] },
      });
      await handleAgentEvent({
        type: "message_end",
        message: attempts === 1 ? silentMessage : recoveredMessage,
      });
      await handleAgentEvent({ type: "turn_end" });
      await handleAgentEvent({ type: "agent_end", messages: [] });
    });

    const execution: PlanExecution = {
      id: "execution-silent",
      proposalId: "proposal-silent",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nDo the work.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-silent.md",
        sha256: "abc123",
        sizeBytes: 24,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-silent");

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(agent.continue).toHaveBeenCalledTimes(2);
    // The run closes exactly once, carrying the recovered text; the empty turn
    // leaves neither a bubble nor an error row behind.
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("agent_end");
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(
      events.filter(
        (event) =>
          event.type === "message_end" && event.message?.status === "complete",
      ),
    ).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          status: "complete",
          content: "Implemented the approved plan.",
        }),
      }),
    );
    // One-shot: the nudge does not ride along on later turns.
    expect(agent.state.systemPrompt).not.toContain("<no_output_recovery>");

    await runtime.dispose();
  });

  it("re-runs a progress-only turn once during approved plan execution", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    const progressMessage = assistantMessage({
      content: [
        { type: "text", text: "Staged YAML complete. Writing Owner Note now." },
      ],
    });
    const recoveredMessage = assistantMessage({
      content: [{ type: "text", text: "Implemented the approved plan." }],
    });

    let attempts = 0;
    agent.waitForIdle = vi.fn(async () => undefined);
    agent.continue = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        agent.state.messages = [
          { role: "user", content: "execute the approved plan", timestamp: 1 },
          progressMessage,
        ];
      } else {
        // The progress assistant is visible in the reused bubble but must be
        // removed before continue() rebuilds the model context.
        expect(agent.state.messages.filter((message: any) => message.role !== "system")).toHaveLength(1);
        expect(agent.state.messages.filter((message: AgentMessage) => message.role !== "system").at(-1)?.role).toBe("user");
        expect(agent.state.systemPrompt).toContain("<progress_only_recovery>");
      }
      await handleAgentEvent({ type: "agent_start" });
      await handleAgentEvent({ type: "turn_start" });
      await handleAgentEvent({
        type: "message_start",
        message: { role: "assistant", content: [] },
      });
      await handleAgentEvent({
        type: "message_end",
        message: attempts === 1 ? progressMessage : recoveredMessage,
      });
      await handleAgentEvent({ type: "turn_end" });
      await handleAgentEvent({ type: "agent_end", messages: [] });
    });

    const execution: PlanExecution = {
      id: "execution-progress",
      proposalId: "proposal-progress",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nDo the work.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-progress.md",
        sha256: "abc123",
        sizeBytes: 24,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-progress");

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(agent.continue).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "message_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);
    expect(
      events.filter((event) => event.type === "message_update")[1]?.message
        ?.content,
    ).toBe("Staged YAML complete. Writing Owner Note now.");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          status: "complete",
          content: "Implemented the approved plan.",
        }),
      }),
    );
    expect(agent.state.systemPrompt).not.toContain("<progress_only_recovery>");
    expect((runtime as any).progressTurnRerunInProgress).toBe(false);
    expect((runtime as any).pendingProgressTurnRerun).toBe(false);

    await runtime.dispose();
  });

  it("chains silent recovery after a progress-only turn", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    const progressMessage = assistantMessage({
      content: [{ type: "text", text: "Writing the remaining note." }],
    });
    const silentMessage = assistantMessage({
      content: [{ type: "thinking", thinking: "the work is complete" }],
    });
    const finalMessage = assistantMessage({
      content: [{ type: "text", text: "Implemented the approved plan." }],
    });

    let attempts = 0;
    agent.waitForIdle = vi.fn(async () => undefined);
    agent.continue = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        agent.state.messages = [
          { role: "user", content: "execute the approved plan", timestamp: 1 },
        ];
      } else {
        expect(agent.state.messages.filter((message: any) => message.role !== "system")).toHaveLength(1);
        expect(agent.state.messages.filter((message: AgentMessage) => message.role !== "system").at(-1)?.role).toBe("user");
        expect(agent.state.systemPrompt).toContain(
          attempts === 2 ? "<progress_only_recovery>" : "<no_output_recovery>",
        );
      }
      const message =
        attempts === 1 ? progressMessage : attempts === 2 ? silentMessage : finalMessage;
      agent.state.messages = [...agent.state.messages, message];
      await handleAgentEvent({ type: "agent_start" });
      await handleAgentEvent({ type: "turn_start" });
      await handleAgentEvent({
        type: "message_start",
        message: { role: "assistant", content: [] },
      });
      await handleAgentEvent({ type: "message_end", message });
      await handleAgentEvent({ type: "turn_end" });
      await handleAgentEvent({ type: "agent_end", messages: [] });
    });

    const execution: PlanExecution = {
      id: "execution-progress-silent",
      proposalId: "proposal-progress-silent",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nDo the work.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-progress-silent.md",
        sha256: "abc123",
        sizeBytes: 24,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-progress-silent");

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(agent.continue).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "message_start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          status: "complete",
          content: "Implemented the approved plan.",
        }),
      }),
    );
    expect(agent.state.systemPrompt).not.toContain("<progress_only_recovery>");
    expect(agent.state.systemPrompt).not.toContain("<no_output_recovery>");

    await runtime.dispose();
  });

  it("does not re-run a normal approved plan final report", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    const finalMessage = assistantMessage({
      content: [{ type: "text", text: "Implemented the approved plan." }],
    });

    agent.waitForIdle = vi.fn(async () => undefined);
    agent.continue = vi.fn(async () => {
      agent.state.messages = [
        { role: "user", content: "execute the approved plan", timestamp: 1 },
        finalMessage,
      ];
      await handleAgentEvent({ type: "agent_start" });
      await handleAgentEvent({ type: "turn_start" });
      await handleAgentEvent({
        type: "message_start",
        message: { role: "assistant", content: [] },
      });
      await handleAgentEvent({ type: "message_end", message: finalMessage });
      await handleAgentEvent({ type: "turn_end" });
      await handleAgentEvent({ type: "agent_end", messages: [] });
    });

    const execution: PlanExecution = {
      id: "execution-final",
      proposalId: "proposal-final",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nDo the work.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-final.md",
        sha256: "abc123",
        sizeBytes: 24,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-final");

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(agent.continue).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);
    expect(agent.state.systemPrompt).not.toContain("<progress_only_recovery>");

    await runtime.dispose();
  });

  it("starts each approved plan execution from clean recovery state", async () => {
    const runtime = createRuntime();
    const agent = (runtime as any).agent;
    // A run-end suppression left over from a previous turn would swallow this
    // execution's own `turn_end` and `agent_end`, ending it invisibly.
    (runtime as any).suppressSilentTurnRunEnd = true;
    (runtime as any).silentTurnRerunAttempted = true;
    (runtime as any).pendingSilentTurnRerun = true;
    (runtime as any).suppressProgressTurnRunEnd = true;
    (runtime as any).progressTurnRerunAttempted = true;
    (runtime as any).pendingProgressTurnRerun = true;
    (runtime as any).progressTurnRerunInProgress = true;
    agent.continue = vi.fn(async () => undefined);
    agent.waitForIdle = vi.fn(async () => undefined);

    const execution: PlanExecution = {
      id: "execution-clean",
      proposalId: "proposal-clean",
      sessionId: "session-1",
      kind: "plan",
      plan: "# Approved\n\nDo the work.",
      title: "Approved plan",
      question: "Proceed?",
      artifact: {
        relativePath: ".pi/plan/proposal-clean.md",
        sha256: "abc123",
        sizeBytes: 24,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-clean");

    expect((runtime as any).suppressSilentTurnRunEnd).toBe(false);
    expect((runtime as any).silentTurnRerunAttempted).toBe(false);
    expect((runtime as any).pendingSilentTurnRerun).toBe(false);
    expect((runtime as any).suppressProgressTurnRunEnd).toBe(false);
    expect((runtime as any).progressTurnRerunAttempted).toBe(false);
    expect((runtime as any).pendingProgressTurnRerun).toBe(false);
    expect((runtime as any).progressTurnRerunInProgress).toBe(false);

    await runtime.dispose();
  });

  it("tells an approved goal execution to verify every acceptance criterion", async () => {
    const runtime = createRuntime({ mode: "goal" });
    const agent = (runtime as any).agent;
    agent.continue = vi.fn(async () => undefined);
    agent.waitForIdle = vi.fn(async () => undefined);

    const execution: PlanExecution = {
      id: "execution-goal-1",
      proposalId: "proposal-goal-1",
      sessionId: "session-1",
      kind: "goal",
      plan: "# Goal\n\nCheckout works.\n\n## Acceptance criteria\n- tests pass\n",
      title: "Checkout works",
      question: "Approve this goal?",
      artifact: {
        relativePath: ".pi/goal/proposal-goal-1.md",
        sha256: "def456",
        sizeBytes: 42,
      },
      targetPermissionMode: "auto",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-2");

    expect(runtime.getMode()).toBe("agent");
    const internal = (runtime as any).fullEntries.at(-1).message;
    expect(internal.content).toContain("<approved-goal-markdown>");
    expect(internal.content).toContain(execution.artifact.relativePath);
    expect(internal.content).toContain("verify every acceptance criterion");
    expect(internal.content).toContain(
      "The Host enforces this Goal's saved round and time limits, and its token limit only when enabled.",
    );
    expect(internal.content).not.toContain("up to 8 rounds per cycle");
    expect(internal.content).not.toContain("Execute the approved implementation plan");

    await runtime.dispose();
  });

  it("offers GoalReport only during an approved Goal round and persists its evidence", async () => {
    const host = { call: vi.fn(async () => ({ goal: {} })) };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    agent.waitForIdle = vi.fn(async () => undefined);
    const report = {
      outcome: "complete",
      summary: "The required test suite passed.",
      criteria: [{
        criterion: "The goal-specific tests pass",
        status: "met",
        evidence: ["cargo test -p host-core goal_lifecycle: passed"],
      }],
    } as const;
    agent.continue = vi.fn(async () => {
      const tool = runtimeTool(runtime, "GoalReport");
      const result = await tool.execute("goal-report-call", report);
      expect(result).toMatchObject({
        terminate: true,
        details: { goalReport: report },
      });
    });
    const execution: PlanExecution = {
      id: "execution-goal-report",
      proposalId: "proposal-goal-report",
      sessionId: "session-1",
      kind: "goal",
      plan: "# Goal\n\n## Acceptance criteria\n- tests pass",
      title: "Verify Goal reports",
      question: "Approve?",
      artifact: {
        relativePath: ".pi/goal/proposal-goal-report.md",
        sha256: "def456",
        sizeBytes: 42,
      },
      targetPermissionMode: "ask",
      state: "running",
    };

    await runtime.executeApprovedPlan(execution, "execution-turn-goal-report");

    expect(host.call).toHaveBeenCalledWith("goals.report", {
      sessionId: "session-1",
      proposalId: execution.proposalId,
      executionId: execution.id,
      turnId: "execution-turn-goal-report",
      report,
    });
    expect(() => runtimeTool(runtime, "GoalReport")).toThrow(
      "Runtime tool not found: GoalReport",
    );
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime thinking configuration", () => {
  it("clamps the requested level and exposes model reasoning capability", async () => {
    const runtime = createRuntime({ thinkingLevel: "minimal" });
    const agent = (runtime as any).agent;

    expect(agent.state.thinkingLevel).toBe("low");
    expect(agent.state.model.reasoning).toBe(true);
    expect(agent.state.model.thinkingLevelMap.minimal).toBeNull();
    expect(agent.state.model.thinkingLevelMap.xhigh).toBeNull();

    await runtime.dispose();
  });

  it("forces off for providers without reasoning support", async () => {
    const noReasoning: RuntimeProviderConfig = {
      ...provider,
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
      modelConfig: undefined,
    };
    const runtime = createRuntime({
      provider: noReasoning,
      thinkingLevel: "high",
    });
    const agent = (runtime as any).agent;

    expect(agent.state.thinkingLevel).toBe("off");
    expect(agent.state.model.reasoning).toBe(false);

    await runtime.dispose();
  });

  it("omits the provider thinking override when the session level is omit", async () => {
    const responseProvider: RuntimeProviderConfig = {
      ...provider,
      id: "responses",
      name: "Responses",
      apiStyle: "responses",
      baseUrl: "https://example.invalid/v1",
      apiKey: "test-key",
      supportsReasoning: true,
      supportedThinkingLevels: ["off", "high"],
      modelConfig: {
        source: "generic",
        name: "Responses model",
        baseUrl: "https://example.invalid/v1",
        reasoning: true,
        thinkingLevelMap: { off: "none", high: "high" },
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 8_192,
      },
    };
    const runtime = createRuntime({ provider: responseProvider, thinkingLevel: "omit" });
    const agent = (runtime as any).agent;
    expect(agent.state.thinkingLevel).toBe("off");
    expect((runtime as any).thinkingLevel).toBe("omit");
    const requests: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
      return new Response("bad request", { status: 400 });
    });
    const stream = agent.streamFunction(agent.state.model, { systemPrompt: "system", messages: [], tools: [] }, { fetch });
    await stream.result();
    expect(requests).toHaveLength(1);
    expect(requests[0].reasoning).toBeUndefined();
    await runtime.dispose();
  });

  it("applies the complete models.dev model record while preserving endpoint identity", async () => {
    const mimo: RuntimeProviderConfig = {
      ...provider,
      modelId: "mimo-v2.5-pro-think",
      supportedThinkingLevels: ["off", "high"],
      modelConfig: {
        source: "models.dev",
        name: "MiMo-V2.5-Pro",
        baseUrl: "https://api.xiaomimimo.com/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 131_072,
        headers: { "X-Catalog-Model": "mimo-v2.5-pro" },
        compat: {
          thinkingFormat: "deepseek",
          requiresReasoningContentOnAssistantMessages: true,
        },
      },
    };
    const runtime = createRuntime({ provider: mimo, thinkingLevel: "off" });
    const model = (runtime as any).agent.state.model;

    expect(model.compat).toMatchObject({
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
    });
    expect(model.name).toBe("MiMo-V2.5-Pro");
    expect(model.baseUrl).toBe(provider.baseUrl);
    expect(model.contextWindow).toBe(1_048_576);
    expect(model.maxTokens).toBe(131_072);
    expect(model.input).toEqual(["text"]);
    expect(model.cost).toEqual({
      input: 0.435,
      output: 0.87,
      cacheRead: 0.0036,
      cacheWrite: 0,
    });
    expect(model.headers).toEqual({ "X-Catalog-Model": "mimo-v2.5-pro" });
    expect((runtime as any).thinkingLevel).toBe("off");

    await runtime.dispose();
  });

  it("preserves adaptive model metadata without desktop-side rewrites", async () => {
    const adaptive: RuntimeProviderConfig = {
      ...provider,
      apiStyle: "anthropic_messages",
      modelId: "claude-opus-4-6",
      supportedThinkingLevels: ["off", "minimal", "low", "medium", "high", "max"],
      modelConfig: {
        source: "models.dev",
        name: "Claude Opus 4.6",
        baseUrl: "https://api.anthropic.com",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        compat: { forceAdaptiveThinking: true },
        thinkingLevelMap: { max: "max" },
      },
    };
    const runtime = createRuntime({ provider: adaptive, thinkingLevel: "off" });
    const agent = (runtime as any).agent;

    expect(agent.state.thinkingLevel).toBe("off");
    expect(agent.state.model.compat.forceAdaptiveThinking).toBe(true);
    expect(agent.state.model.thinkingLevelMap).toEqual({ max: "max" });

    await runtime.dispose();
  });

  it("recreates the runtime when the models.dev model record changes", async () => {
    const mimo: RuntimeProviderConfig = {
      ...provider,
      modelConfig: {
        ...provider.modelConfig!,
        compat: { thinkingFormat: "deepseek" },
      },
    };
    const runtime = createRuntime({ provider: mimo, thinkingLevel: "medium" });

    expect(runtimeMatches(runtime)).toBe(true);
    expect(
      runtimeMatches(runtime, {
        provider: { ...mimo, modelConfig: undefined },
      }),
    ).toBe(false);

    await runtime.dispose();
  });

  it("restores assistant thinking blocks into the pi transcript", async () => {
    const runtime = createRuntime({
      history: [
        {
          id: "assistant-1",
          role: "assistant",
          content: "answer",
          thinking: "private plan",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
      ],
    });
    const agent = (runtime as any).agent;
    const assistant = agent.state.messages.find(
      (message: any) => message.role === "assistant",
    );

    expect(assistant.content).toEqual([
      { type: "thinking", thinking: "private plan" },
      { type: "text", text: "answer" },
    ]);

    await runtime.dispose();
  });

  it("stamps reasoning_content only for DeepSeek-compatible Completions history", async () => {
    const runtime = createRuntime({
      provider: {
        ...provider,
        vendorKey: "deepseek",
        baseUrl: "https://relay.example/v1",
        modelId: "deepseek-v4",
        modelConfig: {
          ...provider.modelConfig!,
          baseUrl: "https://relay.example/v1",
        },
      },
      history: [
        {
          id: "assistant-deepseek-1",
          role: "assistant",
          content: "answer",
          thinking: "private plan",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
      ],
    });
    const assistant = (runtime as any).agent.state.messages.find(
      (message: any) => message.role === "assistant",
    );

    expect(assistant.content).toEqual([
      {
        type: "thinking",
        thinking: "private plan",
        thinkingSignature: "reasoning_content",
      },
      { type: "text", text: "answer" },
    ]);

    await runtime.dispose();
  });

  it("does not replay an echoed reasoning placeholder as the model's own thinking (#1945)", async () => {
    const runtime = createRuntime({
      provider: {
        ...provider,
        vendorKey: "deepseek",
        baseUrl: "https://relay.example/v1",
        modelId: "deepseek-v4",
        modelConfig: {
          ...provider.modelConfig!,
          baseUrl: "https://relay.example/v1",
        },
      },
      history: [
        {
          id: "assistant-echo-only",
          role: "assistant",
          content: "first answer",
          thinking: "[reasoning not retained for this turn]",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
        {
          id: "assistant-echo-prefix",
          role: "assistant",
          content: "second answer",
          thinking: "[reasoning not retained for this turn]real plan",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
      ],
    });
    const assistants = (runtime as any).agent.state.messages.filter(
      (message: any) => message.role === "assistant",
    );

    expect(assistants.map((message: any) => message.content)).toEqual([
      [{ type: "text", text: "first answer" }],
      [
        { type: "thinking", thinking: "real plan", thinkingSignature: "reasoning_content" },
        { type: "text", text: "second answer" },
      ],
    ]);

    await runtime.dispose();
  });

  it("keeps provider-native thinking unsigned for Anthropic history", async () => {
    const runtime = createRuntime({
      provider: {
        ...provider,
        apiStyle: "anthropic_messages",
        modelId: "claude-opus-4-6",
        modelConfig: {
          ...provider.modelConfig!,
          baseUrl: "https://api.anthropic.com",
          compat: { forceAdaptiveThinking: true },
        },
      },
      history: [
        {
          id: "assistant-anthropic-1",
          role: "assistant",
          content: "answer",
          thinking: "private plan",
          createdAt: new Date().toISOString(),
          status: "complete",
        },
      ],
    });
    const assistant = (runtime as any).agent.state.messages.find(
      (message: any) => message.role === "assistant",
    );

    expect(assistant.content).toEqual([
      { type: "thinking", thinking: "private plan" },
      { type: "text", text: "answer" },
    ]);

    await runtime.dispose();
  });
});
