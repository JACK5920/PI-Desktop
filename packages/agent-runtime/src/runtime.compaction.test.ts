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

describe("DesktopAgentRuntime per-turn context protection", () => {
  const toolResult = {
    role: "toolResult" as const,
    toolCallId: "tool-call-1",
    toolName: "Read",
    content: [{ type: "text" as const, text: "large result" }],
    isError: false,
    timestamp: 2,
  };
  const assistant = {
    role: "assistant" as const,
    content: [],
    api: "openai-completions" as const,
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
    stopReason: "toolUse" as const,
    timestamp: 1,
  };
  const nextTurn = {
    message: assistant,
    toolResults: [toolResult],
    context: { systemPrompt: "base", messages: [], tools: [] },
    newMessages: [assistant, toolResult],
  };

  it("derives the hard limit from provider-request headroom", async () => {
    const runtime = createRuntime();

    expect((runtime as any).contextBudget([])).toMatchObject({
      tokens: expect.any(Number),
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 44_800,
    });

    await runtime.dispose();
  });

  it("clamps the retained tail for a small model context window", async () => {
    const runtime = createRuntime({
      provider: {
        ...provider,
        modelConfig: {
          ...provider.modelConfig!,
          contextWindow: 32_000,
          maxTokens: 8_000,
        },
      },
    });

    expect((runtime as any).contextBudget([])).toMatchObject({
      hardLimit: 16_000,
      requestHeadroom: 16_000,
      keepRecentTokens: 8_000,
    });

    await runtime.dispose();
  });

  it("keeps the context budget reminder out of the collapsed request prefix", async () => {
    const runtime = createRuntime();
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 195_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
    });
    const model = (runtime as any).model;
    const before = requestTranscript(model, normalizeContext({ messages: [...(runtime as any).agent.state.messages] }));
    const reminded = await (runtime as any).prepareNextTurn(nextTurn);
    const after = requestTranscript(model, normalizeContext({ messages: reminded.context.messages }));

    expect(after.messages[0]).toEqual(before.messages[0]);
    expect(JSON.stringify(after.messages[0])).not.toContain("<context_budget>");
    expect(JSON.stringify(after.messages.at(-1))).toContain("<context_budget>");
    await runtime.dispose();
  });

  it("keeps the reminder as a system section when mid-conversation system messages stay in place", async () => {
    const runtime = createRuntime();
    (runtime as any).model = { ...(runtime as any).model, compat: { supportsMidConvoSystemMessages: true } };
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 195_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
    });

    const reminded = await (runtime as any).prepareNextTurn(nextTurn);

    expect(reminded.context.messages.at(-1)).toMatchObject({
      role: "system",
      content: "",
      sections: { context_budget: expect.stringContaining("<context_budget>") },
    });
    expect(getCurrentSystemMessage(reminded.context.messages)?.sections?.context_budget).toContain("new_context");
    expect(reminded.context.systemPrompt).not.toContain("<context_budget>");
    await runtime.dispose();
  });

  it("compacts a long tool loop at the soft threshold after a reminder", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const prepareNextTurn = (runtime as any).prepareNextTurn.bind(runtime);
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce({
        tokens: 195_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
      })
      .mockReturnValueOnce({
        tokens: 198_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
      })
      .mockReturnValue({
        tokens: 100_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
      });
    const runCompaction = vi
      .spyOn(runtime as any, "runCompaction")
      .mockResolvedValue(true);

    await handleAgentEvent({ type: "turn_end", message: assistant, toolResults: [toolResult] });
    const below = await prepareNextTurn(nextTurn);
    await handleAgentEvent({ type: "turn_end", message: assistant, toolResults: [toolResult] });
    const stillBelow = await prepareNextTurn(nextTurn);
    await handleAgentEvent({ type: "turn_end", message: assistant, toolResults: [toolResult] });

    // 29k left is inside the first reminder tier but still below the 90%
    // compaction trigger, so the model can close out before host compaction.
    expect(below.context.systemPrompt).not.toContain("<context_budget>");
    expect(below.context.messages.at(-1)).toMatchObject({
      role: "user",
      content: [{ type: "text", text: expect.stringContaining("<context_budget>") }],
    });
    expect(JSON.stringify(below.context.messages.at(-1))).toContain("new_context");
    expect(stillBelow.context.messages.at(-1)?.role).not.toBe("user");
    // The prompt baseline stays unchanged and nothing is persisted in Agent state.
    expect((runtime as any).agent.state.systemPrompt).not.toContain(
      "<context_budget>",
    );
    expect(JSON.stringify((runtime as any).agent.state.messages)).not.toContain("<context_budget>");
    expect(runCompaction).not.toHaveBeenCalled();

    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce({
        tokens: 225_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
      })
      .mockReturnValue({
        tokens: 40_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
      });
    const hard = await prepareNextTurn(nextTurn);

    expect(hard.context.systemPrompt).not.toContain("<context_budget>");
    expect(runCompaction).toHaveBeenCalledOnce();
    expect(runCompaction).toHaveBeenCalledWith(
      "threshold",
      false,
      "active_turn",
    );
    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(3);
    expect(events.some((event) => event.type === "agent_end")).toBe(false);

    await runtime.dispose();
  });

  it("keeps parent message usage provider-only and reports subagent usage on turn_end", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    const settleDelegation = (runtime as any).settleDelegation.bind(runtime);

    settleDelegation(
      {
        delegationId: "del-1",
        toolCallId: "tool-1",
        agentName: "explorer",
        prompt: "sub-prompt",
        startedAt: Date.now(),
        status: "running",
        resolveCompletion: () => {},
        abort: () => {},
      },
      {
        agentName: "explorer",
        status: "completed",
        report: "subagent done",
        turns: 1,
        toolCalls: 0,
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
        },
      },
    );

    (runtime as any).currentAssistant = {
      id: "asst-1",
      role: "assistant",
      content: "Hello",
      status: "streaming",
    };

    await handleAgentEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
        usage: {
          input: 200,
          output: 80,
          totalTokens: 280,
        },
      },
    });

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    const endEvent = events.find((e) => e.type === "message_end");
    expect(endEvent).toBeDefined();
    expect(endEvent.message.usage).toMatchObject({
      inputTokens: 200,
      outputTokens: 80,
      totalTokens: 280,
    });

    onEvent.mockClear();
    await handleAgentEvent({ type: "turn_end" });
    const turnEnd = onEvent.mock.calls
      .map(([envelope]) => (envelope as any).event)
      .find((e) => e.type === "turn_end");
    expect(turnEnd.subagentUsage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    onEvent.mockClear();
    await handleAgentEvent({ type: "turn_end" });
    const secondTurnEnd = onEvent.mock.calls
      .map(([envelope]) => (envelope as any).event)
      .find((e) => e.type === "turn_end");
    expect(secondTurnEnd.subagentUsage).toBeUndefined();

    await runtime.dispose();
  });

  it("lets the model ask for a new window, and compacts at the next boundary", async () => {
    const runtime = createRuntime();
    const tool = (runtime as any).agent.state.tools.find(
      (candidate: any) => candidate.name === "new_context",
    );

    // Codex's tool takes no arguments: the model cannot steer the checkpoint,
    // it can only ask for one.
    expect(tool).toBeDefined();
    expect(Object.keys(tool.parameters.properties ?? {})).toEqual([]);
    const result = await tool.execute("call-1", {});
    expect(result.content[0].text).toContain("A new context window will start");
    expect((runtime as any).pendingModelCompaction).toBe(true);

    // Well under the hard limit, so only the model's request drives this.
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 10_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 44_800,
    });
    const runCompaction = vi
      .spyOn(runtime as any, "runCompaction")
      .mockResolvedValue(true);

    await (runtime as any).prepareNextTurn(nextTurn);
    expect(runCompaction).toHaveBeenCalledWith(
      "threshold",
      false,
      "active_turn",
    );
    expect((runtime as any).pendingModelCompaction).toBe(false);

    // The request is consumed, so the next boundary compacts nothing.
    await (runtime as any).prepareNextTurn(nextTurn);
    expect(runCompaction).toHaveBeenCalledOnce();

    await runtime.dispose();
  });

  it("does not fail the turn when a model-requested compaction fails", async () => {
    const runtime = createRuntime();
    (runtime as any).pendingModelCompaction = true;
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 10_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 44_800,
    });
    vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(false);

    // Nothing is over the boundary, so a failed courtesy compaction is not a
    // reason to refuse the request the way the hard-limit guard is.
    await expect(
      (runtime as any).prepareNextTurn(nextTurn),
    ).resolves.toBeDefined();
    await runtime.dispose();
  });

  it("automatically compacts at the early threshold before the final reminder", async () => {
    const runtime = createRuntime();
    vi.spyOn(runtime as any, "contextBudget")
      .mockReturnValueOnce({
        tokens: 223_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
        keepRecentTokens: 44_800,
      })
      .mockReturnValueOnce({
        tokens: 40_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
        keepRecentTokens: 44_800,
      })
      .mockReturnValue({
        tokens: 40_000,
        hardLimit: 224_000,
        requestHeadroom: 32_000,
        keepRecentTokens: 44_800,
      });
    const compact = vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(true);

    const first = await (runtime as any).prepareNextTurn(nextTurn);
    await (runtime as any).prepareNextTurn(nextTurn);

    expect(compact).toHaveBeenCalledOnce();
    expect(first.context.systemPrompt).not.toContain("<context_budget>");
    await runtime.dispose();
  });

  it("keeps only user messages in the model context past a boundary", async () => {
    const runtime = createRuntime();
    const toolAssistant = {
      ...assistant,
      content: [
        {
          type: "toolCall" as const,
          id: "large-tool-call",
          name: "Read",
          arguments: { path: "large.log" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    const largeToolResult = {
      ...toolResult,
      toolCallId: "large-tool-call",
      content: [{ type: "text" as const, text: "x".repeat(200_000) }],
    };
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "old-user",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-07-28T00:00:00Z"),
        message: { role: "user", content: "old context", timestamp: 1 },
      },
      {
        type: "message",
        id: "current-user",
        seq: 1,
        parentId: "old-user",
        timestamp: Date.parse("2026-07-28T00:00:01Z"),
        message: { role: "user", content: "inspect the log", timestamp: 2 },
      },
      {
        type: "message",
        id: "tool-assistant",
        seq: 2,
        parentId: "current-user",
        timestamp: Date.parse("2026-07-28T00:00:02Z"),
        message: toolAssistant,
      },
      {
        type: "message",
        id: "large-tool-call",
        seq: 3,
        parentId: "tool-assistant",
        timestamp: Date.parse("2026-07-28T00:00:03Z"),
        message: largeToolResult,
      },
    ];

    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      entries.map((entry: any) => entry.message),
    );
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      budget,
      20_000,
      "active_turn",
    );

    expect(preparation.ok).toBe(true);
    // Everything is summarized as one range, so nothing leaves the context
    // without the summary covering it.
    expect(preparation.value.isSplitTurn).toBe(false);
    expect(preparation.value.turnPrefixMessages).toEqual([]);
    expect(
      preparation.value.messagesToSummarize.map((message: any) => message.role),
    ).toEqual(["user", "user", "assistant", "toolResult"]);
    // The anchor becomes the next boundary.
    expect(preparation.value.firstKeptEntryId).toBe("large-tool-call");
    expect(
      preparation.value.retainedTail.map((message: any) => message.content),
    ).toEqual(["inspect the log"]);

    const checkpoint = (runtime as any).createCheckpoint(
      preparation.value,
      "large-tool-call",
      "Older work was summarized.",
      undefined,
      { retainedTailMode: "active_turn" },
    );
    const compacted = buildSessionContext(
      (runtime as any).entriesWithCompaction(checkpoint),
    ).messages;
    expect(compacted.map((message: any) => message.role)).toEqual([
      "user",
      "compactionSummary",
    ]);
    // No assistant message means no toolCall block, so no orphaned tool call can
    // reach a provider.
    expect(
      compacted.flatMap((message: any) =>
        Array.isArray(message.content)
          ? message.content.filter((block: any) => block.type === "toolCall")
          : [],
      ),
    ).toEqual([]);
    await runtime.dispose();
  });

  /**
   * Read of `src/a.ts`, then Edit of `src/b.ts`, then a trailing user message.
   * A large `keepRecentTokens` parks the calls in pi's retained tail; a tiny
   * one leaves them in `messagesToSummarize`. Codex folds both ranges into the
   * summary, so the file lists have to agree.
   */
  function recentFileOperationEntries() {
    const readAssistant = {
      ...assistant,
      content: [
        {
          type: "toolCall" as const,
          id: "read-a",
          name: "Read",
          arguments: { path: "src/a.ts" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    const readResult = {
      ...toolResult,
      toolCallId: "read-a",
      toolName: "Read",
      content: [{ type: "text" as const, text: "contents of a" }],
    };
    const editAssistant = {
      ...assistant,
      timestamp: 3,
      content: [
        {
          type: "toolCall" as const,
          id: "edit-b",
          name: "Edit",
          arguments: { path: "src/b.ts" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    const editResult = {
      ...toolResult,
      toolCallId: "edit-b",
      toolName: "Edit",
      timestamp: 4,
      content: [{ type: "text" as const, text: "edited b" }],
    };
    return [
      {
        type: "message",
        id: "user-1",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-07-28T00:00:00Z"),
        message: { role: "user", content: "update the files", timestamp: 1 },
      },
      {
        type: "message",
        id: "read-assistant",
        seq: 1,
        parentId: "user-1",
        timestamp: Date.parse("2026-07-28T00:00:01Z"),
        message: readAssistant,
      },
      {
        type: "message",
        id: "read-a",
        seq: 2,
        parentId: "read-assistant",
        timestamp: Date.parse("2026-07-28T00:00:02Z"),
        message: readResult,
      },
      {
        type: "message",
        id: "edit-assistant",
        seq: 3,
        parentId: "read-a",
        timestamp: Date.parse("2026-07-28T00:00:03Z"),
        message: editAssistant,
      },
      {
        type: "message",
        id: "edit-b",
        seq: 4,
        parentId: "edit-assistant",
        timestamp: Date.parse("2026-07-28T00:00:04Z"),
        message: editResult,
      },
      {
        type: "message",
        id: "user-next",
        seq: 5,
        parentId: "edit-b",
        timestamp: Date.parse("2026-07-28T00:00:05Z"),
        message: { role: "user", content: "next", timestamp: 5 },
      },
    ];
  }

  function summarizedToolCalls(messages: any[]) {
    return messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content
            .filter((block: any) => block.type === "toolCall")
            .map((block: any) => ({ name: block.name, path: block.arguments.path }))
        : [],
    );
  }

  function prepareRecentFileOperations(
    runtime: DesktopAgentRuntime,
    keepRecentTokens: number,
  ) {
    (runtime as any).fullEntries = recentFileOperationEntries();
    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      entries.map((entry: any) => entry.message),
    );
    return (runtime as any).prepareCompactionInput(
      entries,
      { ...budget, keepRecentTokens },
      20_000,
      "completed_turn",
    );
  }

  it("records file operations from tool calls folded out of the retained tail", async () => {
    const runtime = createRuntime();
    // Larger than the whole history, so pi leaves the Read/Edit calls in
    // `retainedTail`. The shaped preparation still summarizes them.
    const preparation = prepareRecentFileOperations(runtime, 1_000_000);

    expect(preparation.ok).toBe(true);
    expect(summarizedToolCalls(preparation.value.messagesToSummarize)).toEqual([
      { name: "read", path: "src/a.ts" },
      { name: "edit", path: "src/b.ts" },
    ]);
    expect([...preparation.value.fileOps.read]).toEqual(["src/a.ts"]);
    expect([...preparation.value.fileOps.edited]).toEqual(["src/b.ts"]);
    expect([...preparation.value.fileOps.written]).toEqual([]);

    (runtime as any).models = {
      completeSimple: async () =>
        assistantMessage({ content: [{ type: "text", text: "Older work." }] }),
    };
    const summary = await (runtime as any).generateCompaction(
      preparation.value,
      new AbortController().signal,
    );
    expect(summary.ok).toBe(true);
    expect(summary.value.summary).toContain(
      "<modified-files>\nsrc/b.ts\n</modified-files>",
    );
    expect(summary.value.details.modifiedFiles).toEqual(["src/b.ts"]);
    await runtime.dispose();
  });

  it("does not duplicate file operations already collected before the fold", async () => {
    const runtime = createRuntime();
    // The trailing user message is the only thing that fits, so the calls stay
    // in pi's `messagesToSummarize` and are collected before the fold.
    const preparation = prepareRecentFileOperations(runtime, 1);

    expect(preparation.ok).toBe(true);
    expect(summarizedToolCalls(preparation.value.messagesToSummarize)).toEqual([
      { name: "read", path: "src/a.ts" },
      { name: "edit", path: "src/b.ts" },
    ]);
    expect([...preparation.value.fileOps.read]).toEqual(["src/a.ts"]);
    expect([...preparation.value.fileOps.edited]).toEqual(["src/b.ts"]);
    expect([...preparation.value.fileOps.written]).toEqual([]);
    expect(preparation.value.fileOps.read.size).toBe(1);
    expect(preparation.value.fileOps.edited.size).toBe(1);
    await runtime.dispose();
  });

  it("records aliased path arguments on the checkpoint file lists", async () => {
    const runtime = createRuntime();
    const readAssistant = {
      ...assistant,
      content: [
        {
          type: "toolCall" as const,
          id: "read-a",
          name: "Read",
          arguments: { file_path: "src/a.txt" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    const editAssistant = {
      ...assistant,
      timestamp: 3,
      content: [
        {
          type: "toolCall" as const,
          id: "edit-b",
          name: "Edit",
          arguments: { filepath: "src/b.ts" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    const writeAssistant = {
      ...assistant,
      timestamp: 5,
      content: [
        {
          type: "toolCall" as const,
          id: "write-c",
          name: "Write",
          arguments: { file: "src/c.ts" },
        },
      ],
      stopReason: "toolUse" as const,
    };
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "user-1",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-07-28T00:00:00Z"),
        message: { role: "user", content: "update the files", timestamp: 1 },
      },
      {
        type: "message",
        id: "read-assistant",
        seq: 1,
        parentId: "user-1",
        timestamp: Date.parse("2026-07-28T00:00:01Z"),
        message: readAssistant,
      },
      {
        type: "message",
        id: "edit-assistant",
        seq: 2,
        parentId: "read-assistant",
        timestamp: Date.parse("2026-07-28T00:00:03Z"),
        message: editAssistant,
      },
      {
        type: "message",
        id: "write-assistant",
        seq: 3,
        parentId: "edit-assistant",
        timestamp: Date.parse("2026-07-28T00:00:05Z"),
        message: writeAssistant,
      },
      {
        type: "message",
        id: "user-next",
        seq: 4,
        parentId: "write-assistant",
        timestamp: Date.parse("2026-07-28T00:00:06Z"),
        message: { role: "user", content: "next", timestamp: 6 },
      },
    ];
    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      entries.map((entry: any) => entry.message),
    );
    // Larger than the history, so the calls sit in pi's retained tail and the
    // shaped preparation is what records them.
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      { ...budget, keepRecentTokens: 1_000_000 },
      20_000,
      "completed_turn",
    );

    expect(preparation.ok).toBe(true);
    expect([...preparation.value.fileOps.read]).toEqual(["src/a.txt"]);
    expect([...preparation.value.fileOps.edited]).toEqual(["src/b.ts"]);
    expect([...preparation.value.fileOps.written]).toEqual(["src/c.ts"]);

    (runtime as any).models = {
      completeSimple: async () =>
        assistantMessage({ content: [{ type: "text", text: "Older work." }] }),
    };
    const summary = await (runtime as any).generateCompaction(
      preparation.value,
      new AbortController().signal,
    );
    expect(summary.ok).toBe(true);
    expect(summary.value.details.readFiles).toEqual(["src/a.txt"]);
    expect(summary.value.details.modifiedFiles).toEqual(["src/b.ts", "src/c.ts"]);
    expect(summary.value.summary).toContain(
      "<read-files>\nsrc/a.txt\n</read-files>",
    );
    expect(summary.value.summary).toContain(
      "<modified-files>\nsrc/b.ts\nsrc/c.ts\n</modified-files>",
    );
    await runtime.dispose();
  });

  it("retains only the active user message and truncates it at the retention cap", async () => {
    const runtime = createRuntime();
    // Historical user messages are summarized. The active prompt is retained
    // only when the provider still needs another turn, and it is truncated if
    // it alone crosses the 20k retention cap.
    const asks = ["oldest", "third", "second", "newest"].map(
      (label, index) => ({
        type: "message",
        id: `ask-${index}`,
        parentId: index === 0 ? null : `ask-${index - 1}`,
        timestamp: `2026-07-30T00:00:0${index}Z`,
        message: {
          role: "user",
          content: `${label}:${"x".repeat(index === 3 ? 100_000 : 100)}`,
          timestamp: index + 1,
        },
      }),
    );
    (runtime as any).fullEntries = asks;

    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      entries.map((entry: any) => entry.message),
    );
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      budget,
      20_000,
      "active_turn",
    );
    const retained = preparation.value.retainedTail;

    expect(retained).toHaveLength(1);
    expect(
      retained.reduce(
        (sum: number, message: any) => sum + estimateTokens(message),
        0,
      ),
    ).toBeLessThanOrEqual(20_000);
    expect(retained[0].content.slice(0, 7)).toBe("newest:");
    expect(retained[0].content).toContain("[checkpoint truncated:");
    await runtime.dispose();
  });

  it("still sees the user messages an earlier checkpoint retained", async () => {
    const runtime = createRuntime();
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "anchor-user",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-07-31T00:00:00Z"),
        message: { role: "user", content: "anchor ask", timestamp: 1 },
      },
      {
        type: "message",
        id: "later-user",
        seq: 1,
        parentId: "anchor-user",
        timestamp: Date.parse("2026-07-31T00:00:01Z"),
        message: { role: "user", content: "later ask", timestamp: 2 },
      },
    ];
    (runtime as any).activeCompaction = {
      id: "checkpoint-1",
      summary: "First summary.",
      firstKeptMessageId: "anchor-user",
      throughMessageId: "anchor-user",
      tokensBefore: 240_000,
      retainedTail: [
        { role: "user", content: "remembered ask", timestamp: 0 },
      ],
      details: { generation: 1 },
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-07-31T00:00:00Z",
    };

    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      buildSessionContext(entries).messages,
    );
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      budget,
      20_000,
      "active_turn",
    );

    // "anchor ask" is the message the previous checkpoint was filed against, so
    // it sits behind the boundary and "First summary." already covers it. pi
    // 0.84 starts the compactable range at the checkpoint entry (replaying its
    // retained tail as virtual entries) instead of walking back to the anchor,
    // so the one-entry overlap 0.82 produced is gone. What matters to this test
    // still holds: only the latest active user message survives into the next
    // tail, so an older checkpoint tail cannot reintroduce another request.
    expect(
      preparation.value.retainedTail.map((message: any) => message.content),
    ).toEqual(["later ask"]);
    await runtime.dispose();
  });

  it("summarizes an atomic parallel tool batch rather than carrying it forward", async () => {
    const constrainedProvider: RuntimeProviderConfig = {
      ...provider,
      modelConfig: {
        ...provider.modelConfig!,
        contextWindow: 128_000,
        maxTokens: 8_192,
      },
    };
    const runtime = createRuntime({ provider: constrainedProvider });
    const resultSizes = [2_687, 90_920, 41_099, 155_573];
    const toolCalls = resultSizes.map((_, index) => ({
      type: "toolCall" as const,
      id: `parallel-tool-${index}`,
      name: "Read",
      arguments: { path: `large-${index}.txt` },
    }));
    const toolCarrier = {
      ...assistant,
      content: toolCalls,
      usage: {
        ...assistant.usage,
        input: 110_000,
        totalTokens: 110_000,
      },
      stopReason: "toolUse" as const,
    };
    const largeResults = resultSizes.map((size, index) => ({
      ...toolResult,
      toolCallId: `parallel-tool-${index}`,
      content: [
        { type: "text" as const, text: `${index}${"x".repeat(size - 1)}` },
      ],
      details: { duplicatedDiagnostic: "x".repeat(size) },
    }));
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "old-user",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-07-29T00:00:00Z"),
        message: { role: "user", content: "inspect the repository", timestamp: 1 },
      },
      {
        type: "message",
        id: "parallel-carrier",
        seq: 1,
        parentId: "old-user",
        timestamp: Date.parse("2026-07-29T00:00:01Z"),
        message: toolCarrier,
      },
      ...largeResults.map((message, index) => ({
        type: "message",
        id: message.toolCallId,
        seq: index + 2,
        parentId:
          index === 0
            ? "parallel-carrier"
            : largeResults[index - 1].toolCallId,
        timestamp: Date.parse(`2026-07-29T00:00:0${index + 2}Z`),
        message,
      })),
    ];

    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      entries.map((entry: any) => entry.message),
    );
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      budget,
      20_000,
      "active_turn",
    );
    const retainedTail = preparation.value.retainedTail;

    expect(budget.tokens).toBeGreaterThan(budget.hardLimit);
    expect(preparation.ok).toBe(true);
    expect(preparation.value.firstKeptEntryId).toBe("parallel-tool-3");
    // The batch that used to force a full-tail retention is now summary input.
    expect(
      preparation.value.messagesToSummarize.map((message: any) => message.role),
    ).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "toolResult",
      "toolResult",
    ]);
    expect(retainedTail.map((message: any) => message.role)).toEqual(["user"]);
    expect(retainedTail[0].content).toBe("inspect the repository");
    // The visible transcript keeps the complete results either way.
    expect(
      (runtime as any).fullEntries.at(-1).message.content[0].text,
    ).toHaveLength(155_573);
    expect((runtime as any).fullEntries.at(-1).message.details).toEqual({
      duplicatedDiagnostic: "x".repeat(155_573),
    });
    await runtime.dispose();
  });

  it("rechecks the hard budget after a reported successful compaction", async () => {
    const runtime = createRuntime();
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 225_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 44_800,
    });
    vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(true);

    await expect((runtime as any).prepareNextTurn(nextTurn)).rejects.toThrow(
      "checkpoint remained above the safe model context budget",
    );
    await runtime.dispose();
  });

  it("persists a retained-tail fallback when automatic summary generation fails", async () => {
    const onEvent = vi.fn();
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({
      provider: compactionTestProvider(),
      host,
      onEvent,
      history: [
        {
          id: "old-user",
          role: "user",
          content: `older task context ${"x".repeat(80_000)}`,
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "recent-user",
          role: "user",
          content: "continue the task",
          createdAt: "2026-07-28T00:00:01Z",
          status: "complete",
        },
      ],
    });
    vi.spyOn(runtime as any, "generateCompaction").mockResolvedValue({
      ok: false,
      error: {
        code: "summarization_failed",
        message: "provider terminated the summary request",
      },
    });

    await expect((runtime as any).runCompaction("threshold", false)).resolves.toBe(
      true,
    );

    const checkpoint = host.call.mock.calls[0]?.[0] === "session.appendCompaction"
      ? (host.call.mock.calls[0]?.[1] as any).compaction
      : undefined;
    expect(checkpoint).toEqual(
      expect.objectContaining({
        throughMessageId: "recent-user",
        details: expect.objectContaining({
          fallback: "retained_tail",
          failureCode: "CONTEXT_COMPACTION_FAILED",
          retainedTailMode: "completed_turn",
        }),
      }),
    );
    expect((runtime as any).fullEntries).toHaveLength(2);
    expect((runtime as any).agent.state.messages.filter((message: any) => message.role !== "system")[0]).toEqual(
      expect.objectContaining({ role: "compactionSummary" }),
    );
    expect(onEvent.mock.calls.map(([envelope]) => (envelope as any).event)).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        ok: true,
        fallback: "retained_tail",
      }),
    );
    expect(
      onEvent.mock.calls.some(
        ([envelope]) => (envelope as any).event.type === "error",
      ),
    ).toBe(false);
    await runtime.dispose();
  });

  it("does not write a redundant checkpoint when a terminal tail has no history to compact", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({
      host,
      history: [
        {
          id: "old-user",
          role: "user",
          content: "older task context",
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "recent-user",
          role: "user",
          content: "recent context",
          createdAt: "2026-07-28T00:00:01Z",
          status: "complete",
        },
      ],
      compaction: {
        id: "compact-1",
        summary: "The previous task summary.",
        throughMessageId: "recent-user",
        tokensBefore: 220_000,
        retainedTail: [
          { role: "user", content: "recent context", timestamp: 2 },
        ],
        createdAt: "2026-07-28T00:00:02Z",
      },
    });
    const generateCompaction = vi.spyOn(
      runtime as any,
      "generateCompaction",
    );

    await expect((runtime as any).runCompaction("threshold", false)).resolves.toBe(false);

    expect(generateCompaction).not.toHaveBeenCalled();
    expect(host.call).not.toHaveBeenCalled();
    expect((runtime as any).activeCompaction.summary).toBe("The previous task summary.");
    await runtime.dispose();
  });

  it("keeps the summary a fallback checkpoint carries forward", async () => {
    // A fallback checkpoint stores any carried-forward summary ahead of its
    // recovery notice (see `createFallbackCheckpoint`). The next preparation
    // must strip only the notice: preparation cannot rebuild the older context
    // from the transcript on its own, so dropping the carried summary would
    // lose it permanently (#224).
    const runtime = createRuntime();
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "anchor-user",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-08-01T00:00:00Z"),
        message: { role: "user", content: "anchor ask", timestamp: 1 },
      },
      {
        type: "message",
        id: "later-user",
        seq: 1,
        parentId: "anchor-user",
        timestamp: Date.parse("2026-08-01T00:00:01Z"),
        message: { role: "user", content: "later ask", timestamp: 2 },
      },
    ];
    (runtime as any).activeCompaction = {
      id: "fallback-1",
      summary: [
        "The earlier task summary.",
        COMPACTION_FALLBACK_MARKER,
        "The automatic summary request did not complete.",
      ].join("\n\n"),
      firstKeptMessageId: "anchor-user",
      throughMessageId: "anchor-user",
      tokensBefore: 240_000,
      retainedTail: [{ role: "user", content: "remembered ask", timestamp: 0 }],
      details: { generation: 1, fallback: "retained_tail" },
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-08-01T00:00:00Z",
    };

    const entries = (runtime as any).entriesWithCompaction();
    const budget = (runtime as any).contextBudget(
      buildSessionContext(entries).messages,
    );
    const preparation = (runtime as any).prepareCompactionInput(
      entries,
      budget,
      20_000,
      "active_turn",
    );

    expect(preparation.value.previousSummary).toBe("The earlier task summary.");
    await runtime.dispose();
  });

  it("keeps a terminal fallback summary untouched when no smaller checkpoint can be admitted", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({
      host,
      history: [
        {
          id: "old-user",
          role: "user",
          content: "older task context",
          createdAt: "2026-08-01T00:00:00Z",
          status: "complete",
        },
        {
          id: "recent-user",
          role: "user",
          content: "recent context",
          createdAt: "2026-08-01T00:00:01Z",
          status: "complete",
        },
      ],
      compaction: {
        id: "fallback-1",
        summary: [
          "The earlier task summary.",
          COMPACTION_FALLBACK_MARKER,
          "The automatic summary request did not complete.",
        ].join("\n\n"),
        throughMessageId: "recent-user",
        tokensBefore: 220_000,
        retainedTail: [
          { role: "user", content: "recent context", timestamp: 2 },
        ],
        details: { generation: 1, fallback: "retained_tail" },
        createdAt: "2026-08-01T00:00:02Z",
      },
    });
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");

    const originalSummary = (runtime as any).activeCompaction.summary;
    await expect((runtime as any).runCompaction("threshold", false)).resolves.toBe(false);

    expect(generateCompaction).not.toHaveBeenCalled();
    expect(host.call).not.toHaveBeenCalled();
    expect((runtime as any).activeCompaction.summary).toBe(originalSummary);
    await runtime.dispose();
  });

  it("keeps manual compaction failures terminal instead of silently dropping context", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent });
    vi.spyOn(runtime as any, "generateCompaction").mockResolvedValue({
      ok: false,
      error: {
        code: "summarization_failed",
        message: "summary unavailable",
      },
    });

    await expect((runtime as any).runCompaction("manual", false)).resolves.toBe(
      false,
    );
    expect(host.call).not.toHaveBeenCalled();
    expect(onEvent.mock.calls.map(([envelope]) => (envelope as any).event)).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        reason: "manual",
        ok: false,
        error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }),
      }),
    );
    await runtime.dispose();
  });

  it("does not issue another model turn when hard-limit compaction fails", async () => {
    const runtime = createRuntime();
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 225_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
    });
    vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(false);

    await expect((runtime as any).prepareNextTurn(nextTurn)).rejects.toThrow(
      "CONTEXT_COMPACTION_FAILED",
    );
    await runtime.dispose();
  });

  it("blocks an over-budget continuation when automatic compaction is disabled", async () => {
    const runtime = createRuntime({
      compactionSettings: {
        enabled: false,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
    });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 225_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
    });
    const runCompaction = vi.spyOn(runtime as any, "runCompaction");

    await expect((runtime as any).prepareNextTurn(nextTurn)).rejects.toThrow(
      "CONTEXT_TOO_LARGE",
    );
    expect(runCompaction).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("withdraws the compaction tool when automatic protection is disabled", async () => {
    const runtime = createRuntime();
    const before = (runtime as any).agent.state.tools.map(
      (tool: any) => tool.name,
    );
    expect(before).toContain("new_context");

    runtime.setCompactionSettings({
      enabled: false,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });

    const after = (runtime as any).agent.state.tools.map(
      (tool: any) => tool.name,
    );
    // With protection off there is no checkpoint to ask for, so the tool would
    // only ever return a promise the host does not keep.
    expect(after).toEqual(before.filter((name: string) => name !== "new_context"));
    await runtime.dispose();
  });

  it("rejects an over-budget first prompt when automatic compaction is disabled", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({
      onEvent,
      compactionSettings: {
        enabled: false,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
    });
    const agent = (runtime as any).agent;
    agent.prompt = vi.fn();
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 225_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
    });

    await runtime.prompt("oversized request", "user-disabled-compaction");

    expect(agent.prompt).not.toHaveBeenCalled();
    expect(onEvent.mock.calls.map(([envelope]) => (envelope as any).event)).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "CONTEXT_TOO_LARGE" }),
      }),
    );
    await runtime.dispose();
  });

  it("keeps a preflight-rejected user message in reusable runtime context", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    agent.prompt = vi.fn();
    vi.spyOn(runtime as any, "automaticCompactionNeeded").mockReturnValue(true);
    vi.spyOn(runtime as any, "automaticCompactionWouldExceedHardLimit").mockReturnValue(true);
    vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(false);

    await runtime.prompt("oversized request", "user-preflight");

    expect(agent.prompt).not.toHaveBeenCalled();
    expect((runtime as any).fullEntries).toEqual([
      expect.objectContaining({
        id: "user-preflight",
        message: expect.objectContaining({
          role: "user",
          content: "oversized request",
        }),
      }),
    ]);
    expect(agent.state.messages.filter((message: any) => message.role !== "system")).toEqual([
      expect.objectContaining({ role: "user", content: "oversized request" }),
    ]);
    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          role: "assistant",
          status: "error",
          error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "CONTEXT_COMPACTION_FAILED" }),
      }),
    );
    await runtime.dispose();
  });

  it("reports a Stop during pre-flight compaction as an aborted turn, not a compaction failure", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const agent = (runtime as any).agent;
    agent.prompt = vi.fn();
    vi.spyOn(runtime as any, "automaticCompactionNeeded").mockReturnValue(true);
    let releaseCheckpoint!: () => void;
    let checkpointStarted!: () => void;
    const checkpointGate = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    const checkpointReady = new Promise<void>((resolve) => {
      checkpointStarted = resolve;
    });
    // The summary request is in flight when the user presses Stop.
    vi.spyOn(runtime as any, "buildCheckpoint").mockImplementation(
      async (...args: unknown[]) => {
        const signal = args[0] as AbortSignal;
        checkpointStarted();
        await checkpointGate;
        return {
          ok: false,
          entries: [],
          budget: { tokens: 0, hardLimit: 1, requestHeadroom: 0 },
          message: "The operation was aborted",
          recoverable: !signal.aborted,
        };
      },
    );

    const prompt = runtime.prompt("stopped request", "user-stopped");
    await checkpointReady;
    const abort = runtime.abort();
    releaseCheckpoint();
    await expect(prompt).rejects.toMatchObject({
      name: "AbortError",
    });
    await abort;

    expect(agent.prompt).not.toHaveBeenCalled();
    expect((runtime as any).fullEntries).toEqual([
      expect.objectContaining({
        id: "user-stopped",
        message: expect.objectContaining({ role: "user", content: "stopped request" }),
      }),
    ]);
    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        ok: false,
        error: expect.objectContaining({ code: "TURN_ABORTED" }),
      }),
    );
    expect(
      events.some(
        (event) =>
          JSON.stringify(event).includes("CONTEXT_COMPACTION_FAILED") ||
          event.type === "error",
      ),
    ).toBe(false);
    expect(runtime.getStatus().isRunning).toBe(false);
    await runtime.dispose();
  });

  it("waits for the aborted prompt to settle before accepting a follow-up", async () => {
    const runtime = createRuntime();
    const testRuntime = runtime as unknown as {
      agent: {
        prompt: () => Promise<void>;
        abort: () => void;
      };
      handleAgentEvent: (event: { type: "agent_end" }) => Promise<void>;
    };
    const agent = testRuntime.agent;
    let rejectFirstPrompt!: (error: Error) => void;
    let firstPromptStarted!: () => void;
    const firstPromptGate = new Promise<void>((_resolve, reject) => {
      rejectFirstPrompt = reject;
    });
    const firstPromptReady = new Promise<void>((resolve) => {
      firstPromptStarted = resolve;
    });
    let promptCount = 0;
    agent.prompt = vi.fn(async () => {
      promptCount += 1;
      if (promptCount === 1) {
        firstPromptStarted();
        await firstPromptGate;
        return;
      }
      await testRuntime.handleAgentEvent({ type: "agent_end" });
    });
    agent.abort = vi.fn();

    const firstPrompt = runtime.prompt("first task", "user-first", "turn-first");
    await firstPromptReady;
    let abortSettled = false;
    const abort = runtime.abort().then(() => {
      abortSettled = true;
    });
    await Promise.resolve();
    expect(abortSettled).toBe(false);

    rejectFirstPrompt(Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
    }));
    await expect(firstPrompt).rejects.toMatchObject({ name: "AbortError" });
    await abort;
    expect(abortSettled).toBe(true);

    await expect(runtime.prompt("continue", "user-next", "turn-next")).resolves.toEqual({
      turnId: "turn-next",
    });
    expect(agent.prompt).toHaveBeenCalledTimes(2);
    await runtime.dispose();
  });

  it("closes an overflow recovery cut short by Stop as aborted", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    vi.spyOn(runtime as any, "runCompaction").mockImplementation(async () => {
      (runtime as any).compactionInProgress = true;
      await runtime.abort();
      (runtime as any).compactionInProgress = false;
      return false;
    });
    (runtime as any).pendingOverflow = true;
    (runtime as any).currentAssistant = {
      id: "assistant-overflow",
      role: "assistant",
      content: "partial",
      createdAt: new Date().toISOString(),
      status: "streaming",
    };

    await expect((runtime as any).runPendingRecoveries()).resolves.toBe(false);

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({ id: "assistant-overflow", status: "aborted" }),
      }),
    );
    expect(events.some((event) => event.type === "agent_end")).toBe(true);
    expect(events.some((event) => event.type === "error")).toBe(false);
    await runtime.dispose();
  });

  it("rejects prompt() and executeApprovedPlan() as AGENT_BUSY before touching turn state", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent, turnId: "turn-live" });
    const agent = (runtime as any).agent;
    agent.prompt = vi.fn();
    agent.continue = vi.fn();
    agent.state.isStreaming = true;
    const epochBefore = (runtime as any).turnEpoch;

    await expect(runtime.prompt("second prompt", "user-2", "turn-2")).rejects.toMatchObject({
      errorCode: "AGENT_BUSY",
    });
    await expect(
      runtime.executeApprovedPlan(
        {
          id: "plan-1",
          sessionId: "session-1",
          kind: "plan",
          title: "t",
          question: "q",
          plan: "p",
          artifact: { relativePath: ".pi/plan.md" },
        } as unknown as PlanExecution,
        "turn-3",
      ),
    ).rejects.toMatchObject({ errorCode: "AGENT_BUSY" });

    expect((runtime as any).turnId).toBe("turn-live");
    expect((runtime as any).turnEpoch).toBe(epochBefore);
    expect(agent.prompt).not.toHaveBeenCalled();
    expect(agent.continue).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();

    agent.state.isStreaming = false;
    await runtime.dispose();
  });

  it("logs a throwing event handler against the session instead of rejecting the run", async () => {
    const runtime = createRuntime();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      vi.spyOn(runtime as any, "handleAgentEvent").mockRejectedValue(
        new Error("handler exploded"),
      );
      const listeners = [...((runtime as any).agent.listeners as Set<Function>)];
      expect(listeners).toHaveLength(1);
      await expect(
        listeners[0]({ type: "agent_start" }, new AbortController().signal),
      ).resolves.toBeUndefined();
      const line = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(line).toContain("event handler failed");
      expect(line).toContain("session=session-1");
      expect(line).toContain("event=agent_start");
      expect(line).toContain("handler exploded");
    } finally {
      stderr.mockRestore();
      await runtime.dispose();
    }
  });
});

describe("DesktopAgentRuntime inline context compaction", () => {
  const history: UiMessage[] = [
    {
      id: "old-user",
      role: "user",
      content: "older task context",
      createdAt: "2026-07-28T00:00:00Z",
      status: "complete",
    },
    {
      id: "recent-user",
      role: "user",
      content: "continue the task",
      createdAt: "2026-07-28T00:00:01Z",
      status: "complete",
    },
  ];
  const nextTurn = {
    context: { systemPrompt: "base", messages: [], tools: [] },
    newMessages: [],
  };
  const SUMMARY = "Older work was summarized.";

  /** Past the hard boundary, so the next turn cannot be issued as-is. */
  function overBudget(tokens = 240_000) {
    return {
      tokens,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 1,
    };
  }

  function summaryResult(summary = SUMMARY) {
    return {
      ok: true,
      value: { summary, tokensBefore: 240_000 },
    };
  }

  /** Over the boundary until the checkpoint's summary is part of the context. */
  function budgetSpy(runtime: DesktopAgentRuntime) {
    return vi.spyOn(runtime as any, "contextBudget").mockImplementation(
      ((messages: unknown) =>
        JSON.stringify(messages).includes(SUMMARY)
          ? { ...overBudget(), tokens: 40_000 }
          : overBudget()) as never,
    );
  }

  it("compacts at the turn boundary rather than ahead of it", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({ host, onEvent, history });
    budgetSpy(runtime);
    const generateCompaction = vi
      .spyOn(runtime as any, "generateCompaction")
      .mockResolvedValue(summaryResult());

    // A running tool is an idle provider connection, but compaction has no
    // off-critical-path variant: nothing may happen here.
    await (runtime as any).handleAgentEvent({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "Read",
      args: {},
    });
    expect(generateCompaction).not.toHaveBeenCalled();
    expect(host.call).not.toHaveBeenCalled();

    await (runtime as any).prepareNextTurn(nextTurn);

    expect(generateCompaction).toHaveBeenCalledOnce();
    expect(host.call).toHaveBeenCalledWith(
      "session.appendCompaction",
      expect.objectContaining({
        compaction: expect.objectContaining({
          summary: SUMMARY,
          throughMessageId: "recent-user",
          // The compacted request estimate survives a reload (#2015).
          details: expect.objectContaining({ contextTokens: 40_000 }),
        }),
      }),
    );
    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual({ type: "compaction_start", reason: "threshold" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        reason: "threshold",
        ok: true,
        mark: {
          id: expect.any(String),
          throughMessageId: "recent-user",
          providerId: "local",
          modelId: "local-model",
          generation: 1,
          summaryTokens: 7,
          contextTokens: 40_000,
          summarized: true,
        },
      }),
    );
    await runtime.dispose();
  });

  it("counts checkpoint generations so the inspector can show how often a session compacted", async () => {
    const runtime = createRuntime({
      host: { call: vi.fn().mockResolvedValue(undefined), onNotification: vi.fn(() => () => {}) },
      history,
    });
    const preparation = {
      firstKeptEntryId: "recent-user",
      tokensBefore: 160_000,
      retainedTail: [],
    };

    const first = (runtime as any).createCheckpoint(
      preparation,
      "recent-user",
      "first summary",
    );
    expect((first.details as { generation: number }).generation).toBe(1);

    (runtime as any).activeCompaction = first;
    const second = (runtime as any).createCheckpoint(
      preparation,
      "recent-user",
      "second summary",
      undefined,
      { readFiles: ["a.ts"] },
    );
    expect(second.details).toEqual({ readFiles: ["a.ts"], generation: 2 });
    await runtime.dispose();
  });

  it("reports the session as running while it compacts", async () => {
    const runtime = createRuntime({
      host: { call: vi.fn().mockResolvedValue(undefined), onNotification: vi.fn(() => () => {}) },
      history,
    });
    budgetSpy(runtime);
    let release: (value: unknown) => void = () => {};
    vi.spyOn(runtime as any, "generateCompaction").mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const pending = (runtime as any).prepareNextTurn(nextTurn);
    await Promise.resolve();

    expect(runtime.getStatus().isRunning).toBe(true);

    release(summaryResult());
    await pending;
    expect(runtime.getStatus().isRunning).toBe(false);
    await runtime.dispose();
  });

  it("does not compact an in-budget turn when automatic protection is disabled", async () => {
    const runtime = createRuntime({
      host: { call: vi.fn().mockResolvedValue(undefined), onNotification: vi.fn(() => () => {}) },
      history,
      compactionSettings: {
        enabled: false,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
      },
    });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue({
      tokens: 100_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 20_000,
    });
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");

    await (runtime as any).prepareNextTurn(nextTurn);

    expect(generateCompaction).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("rolls the context over without a summary request in the fresh-window family", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const onEvent = vi.fn();
    const runtime = createRuntime({
      host,
      onEvent,
      history,
      compactionStrategy: "fresh_window",
    });
    vi.spyOn(runtime as any, "contextBudget").mockImplementation(
      ((messages: unknown) =>
        JSON.stringify(messages).includes("context rollover")
          ? { ...overBudget(), tokens: 40_000 }
          : overBudget()) as never,
    );
    const generateCompaction = vi.spyOn(runtime as any, "generateCompaction");
    const agent = (runtime as any).agent as Agent;
    const index = agent.state.messages.findIndex((message) => message.role === "system");
    const prefix = { ...agent.state.messages[index], sections: { rules: "Keep checkpoint rules" } };
    agent.state.messages[index] = prefix as any;

    await (runtime as any).prepareNextTurn(nextTurn);

    // The point of this family: the window is bought back without paying for a
    // summary, so no provider request is made at all.
    expect(agent.state.messages[0]).toEqual(prefix);
    expect(getCurrentTools(agent.state.messages)).toEqual(agent.state.tools.map(toToolDeclaration));
    expect(getCurrentSystemMessage(agent.state.messages)?.sections).toEqual({ rules: "Keep checkpoint rules" });
    expect((runtime as any).rebuiltAgentContext().messages[0]).toEqual(prefix);
    expect(generateCompaction).not.toHaveBeenCalled();
    const compaction = host.call.mock.calls.find(
      ([method]) => method === "session.appendCompaction",
    )?.[1].compaction;
    expect(compaction.summary).toContain("[context rollover:");
    expect(compaction.retainedTail).toEqual([]);
    expect(compaction.usage).toBeUndefined();
    expect(compaction.details).toMatchObject({
      strategy: "fresh_window",
      generation: 1,
    });
    // Nothing but the rollover notice survives, matching Codex clearing history.
    expect(
      buildSessionContext((runtime as any).entriesWithCompaction()).messages.map(
        (message: any) => message.role,
      ),
    ).toEqual(["system", "compactionSummary"]);
    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "compaction_end",
        reason: "threshold",
        ok: true,
      }),
    );
    await runtime.dispose();
  });

  it("stamps the summary family on its checkpoint too", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, history });
    budgetSpy(runtime);
    vi.spyOn(runtime as any, "generateCompaction").mockResolvedValue(
      summaryResult(),
    );

    await (runtime as any).prepareNextTurn(nextTurn);

    expect(
      host.call.mock.calls.find(
        ([method]) => method === "session.appendCompaction",
      )?.[1].compaction.details,
    ).toMatchObject({ strategy: "summary" });
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime plugin skills (D174)", () => {
  const pluginSkills = [
    {
      id: "demo.hello/release-notes",
      name: "Release notes",
      description: "Draft release notes from the changelog.",
    },
  ];

  it("advertises the catalog and ships the Skill tool with the first request (D404)", async () => {
    const runtime = createRuntime({
      pluginSkills,
      projectInstructions: {
        entries: [{ source: "AGENTS.md", content: "Run unit tests." }],
      },
    });
    const agent = (runtime as any).agent;
    const prompt = agent.state.systemPrompt as string;

    expect(prompt).toContain("# Skills");
    expect(prompt).toContain("`demo.hello/release-notes`");
    expect(prompt).toContain("Run unit tests.");
    // Only the catalog line travels up front; the body loads on demand.
    expect(prompt).not.toContain("Skill: Release notes");
    // The catalog is useless behind a search: the tool is callable on turn one.
    expect(agent.state.tools.some((tool: any) => tool.name === "Skill")).toBe(true);
    // The user's own instructions come last, so they keep the final word.
    expect(prompt.indexOf("# Skills")).toBeLessThan(
      prompt.indexOf("# Project instructions"),
    );

    await runtime.dispose();
  });

  it("omits the Skill tool and section when no plugin taught a skill", async () => {
    const runtime = createRuntime();
    const agent = (runtime as any).agent;

    expect(agent.state.systemPrompt).not.toContain("# Skills");
    expect(agent.state.tools.some((tool: any) => tool.name === "Skill")).toBe(false);

    await runtime.dispose();
  });

  it("keeps the catalog through a nested instruction reload", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({
        entries: [{ source: "src/AGENTS.md", content: "Use tabs." }],
      }),
    };
    const runtime = createRuntime({ pluginSkills, host });

    await (runtime as any).loadPathInstructions("Read", { path: "src/a.ts" });

    const prompt = (runtime as any).agent.state.systemPrompt;
    expect(prompt).toContain("# Skills");
    expect(prompt).toContain("Use tabs.");

    await runtime.dispose();
  });

  it("reuses an idle runtime when the skill catalog changes", async () => {
    const runtime = createRuntime({ pluginSkills });

    expect(runtimeMatches(runtime, { pluginSkills })).toBe(true);
    // Revoking agent.prompt.inject empties the catalog.
    expect(runtimeMatches(runtime, { pluginSkills: [] })).toBe(true);
    expect(
      runtimeMatches(runtime, {
        pluginSkills: [...pluginSkills, { id: "demo.hello/other", name: "Other" }],
      }),
    ).toBe(true);
    // A renamed skill rewrites the catalog line the model reads.
    expect(
      runtimeMatches(runtime, {
        pluginSkills: [{ ...pluginSkills[0], name: "Renamed" }],
      }),
    ).toBe(true);

    await runtime.dispose();
  });

  it("routes a Skill call to the host tool bridge", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({ ok: true, content: "# Skill: Release notes" }),
    };
    const runtime = createRuntime({ pluginSkills, host });
    const tool = (runtime as any).agent.state.tools.find(
      (entry: any) => entry.name === "Skill",
    );

    const result = await tool.execute("call-1", { id: "demo.hello/release-notes" });

    expect(host.call).toHaveBeenCalledWith(
      "tools.execute",
      expect.objectContaining({
        toolName: "Skill",
        args: { id: "demo.hello/release-notes" },
      }),
    );
    expect(result.content).toEqual([
      { type: "text", text: "# Skill: Release notes" },
    ]);

    await runtime.dispose();
  });
});
