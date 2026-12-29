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

describe("DesktopAgentRuntime deferred tool restore (#225)", () => {
  const now = () => new Date().toISOString();
  const searchRow = (overrides: Partial<UiMessage> = {}): UiMessage => ({
    id: "tool-search-1",
    role: "tool",
    content: "",
    createdAt: now(),
    status: "complete",
    toolName: "ToolSearch",
    toolCallId: "call-search-1",
    toolStatus: "success",
    toolArgs: { query: "BrowserPreview" },
    toolResult: {
      content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
      details: {
        addedToolNames: ["BrowserPreview"],
      },
    },
    ...overrides,
  });
  const assistantRow: UiMessage = {
    id: "assistant-1",
    role: "assistant",
    content: "Loading the preview tool.",
    createdAt: now(),
    status: "complete",
  };
  const hasTool = (runtime: DesktopAgentRuntime, name: string) =>
    (runtime as any).agent.state.tools.some((tool: any) => tool.name === name);

  it("keeps a tool active across prompts while its ToolSearch activation is in context", async () => {
    const runtime = createRuntime({ history: [assistantRow, searchRow()] });

    (runtime as any).resetDeferredToolsForPrompt();

    expect(hasTool(runtime, "BrowserPreview")).toBe(true);
    await runtime.dispose();
  });

  it("keeps an activated tool sticky across prompts after its activation rows leave the context (#1225)", async () => {
    // The tool was activated and used earlier in the session, but those rows
    // have since fallen out of the visible context (compaction, long turns).
    // The prompt-time restore finds nothing to reactivate, so sticky
    // activation is what keeps the tool in the schema and prevents the
    // intermittent "Tool BrowserPreview not found" 0 ms rejection.
    const runtime = createRuntime({ history: [] });
    (runtime as any).activeDeferredToolNames.add("BrowserPreview");

    (runtime as any).resetDeferredToolsForPrompt();

    expect(hasTool(runtime, "BrowserPreview")).toBe(true);
    await runtime.dispose();
  });

  it("does not resurrect a sticky activation after the catalog prunes the tool", async () => {
    // rebuildToolCatalog prunes both sets when a tool leaves the catalog
    // (mode switch, extension reload); the prompt-time restore must not
    // re-add a name the catalog no longer holds.
    const runtime = createRuntime({ history: [] });
    (runtime as any).activeDeferredToolNames.add("BrowserPreview");
    (runtime as any).deferredToolNames.delete("BrowserPreview");
    (runtime as any).activeDeferredToolNames.delete("BrowserPreview");

    (runtime as any).resetDeferredToolsForPrompt();

    expect(hasTool(runtime, "BrowserPreview")).toBe(false);
    await runtime.dispose();
  });

  it("restores legacy activation markers for an unused tool", async () => {
    const fixtures: Array<{ details: Record<string, unknown>; addedToolNames?: string[] }> = [
      { details: { activated: ["BrowserPreview"] } },
      { details: { activated: [] }, addedToolNames: ["BrowserPreview"] },
    ];

    for (const [index, fixture] of fixtures.entries()) {
      const runtime = createRuntime({
        history: [
          assistantRow,
          searchRow({
            id: `tool-search-legacy-${index}`,
            toolCallId: `call-search-legacy-${index}`,
            toolResult: {
              content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
              details: fixture.details,
              ...(fixture.addedToolNames
                ? { addedToolNames: fixture.addedToolNames }
                : {}),
            },
          }),
        ],
      });

      (runtime as any).resetDeferredToolsForPrompt();
      expect(hasTool(runtime, "BrowserPreview")).toBe(true);
      await runtime.dispose();
    }
  });

  it("restores all activated tools when only some have been called", async () => {
    const runtime = createRuntime({
      history: [
        assistantRow,
        searchRow({
          toolResult: {
            content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview, PluginCheck." }],
            details: {
              addedToolNames: ["BrowserPreview", "PluginCheck"],
            },
          },
        }),
        {
          id: "tool-preview-ok",
          role: "tool",
          content: "",
          createdAt: now(),
          status: "complete",
          toolName: "BrowserPreview",
          toolCallId: "call-preview-ok",
          toolStatus: "success",
          toolArgs: {},
          toolResult: { content: [{ type: "text", text: "opened" }] },
        },
      ],
    });

    (runtime as any).resetDeferredToolsForPrompt();
    expect(hasTool(runtime, "BrowserPreview")).toBe(true);
    expect(hasTool(runtime, "PluginCheck")).toBe(true);
    await runtime.dispose();
  });

  it("restores a tool from its own successful result, not from failed or empty rows", async () => {
    const runtime = createRuntime({
      history: [
        assistantRow,
        searchRow({ id: "tool-search-failed", toolCallId: "call-failed", toolStatus: "error" }),
        {
          id: "tool-preview-empty",
          role: "tool",
          content: "",
          createdAt: now(),
          status: "complete",
          toolName: "BrowserPreview",
          toolCallId: "call-preview-empty",
          toolStatus: "success",
          toolArgs: {},
        },
      ],
    });

    (runtime as any).resetDeferredToolsForPrompt();
    expect(hasTool(runtime, "BrowserPreview")).toBe(false);

    (runtime as any).fullEntries.push(
      ...(createRuntime({
        history: [
          assistantRow,
          {
            id: "tool-preview-ok",
            role: "tool",
            content: "",
            createdAt: now(),
            status: "complete",
            toolName: "BrowserPreview",
            toolCallId: "call-preview-ok",
            toolStatus: "success",
            toolArgs: {},
            toolResult: { content: [{ type: "text", text: "opened" }] },
          },
        ],
      }) as any).fullEntries,
    );
    (runtime as any).resetDeferredToolsForPrompt();
    expect(hasTool(runtime, "BrowserPreview")).toBe(true);
    await runtime.dispose();
  });

  it("restores the activation again after a mode round trip", async () => {
    const runtime = createRuntime({ history: [assistantRow, searchRow()] });
    (runtime as any).resetDeferredToolsForPrompt();
    expect(hasTool(runtime, "BrowserPreview")).toBe(true);

    runtime.setMode("plan");
    runtime.setMode("agent");

    expect(hasTool(runtime, "BrowserPreview")).toBe(true);
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime compaction request headers", () => {
  const openCodeProvider: RuntimeProviderConfig = {
    ...provider,
    id: "row-uuid",
    name: "OpenCode Go",
    vendorKey: "opencode-go",
    apiStyle: "opencode_go",
    baseUrl: "https://opencode.ai/zen/go/v1",
    headers: { "X-Team": "platform" },
  };

  /** The shape `prepareCompaction` returns for a single-turn history. */
  function preparation() {
    return {
      messagesToSummarize: [
        {
          role: "user",
          content: [{ type: "text", text: "older task context" }],
          timestamp: 1,
        },
      ],
      turnPrefixMessages: [],
      retainedTail: [],
      isSplitTurn: false,
      tokensBefore: 240_000,
      fileOps: {
        read: new Set<string>(),
        edited: new Set<string>(),
        written: new Set<string>(),
      },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    };
  }

  /** Replaces the collection with a recorder; only `completeSimple` is used. */
  function captureSummaryRequest(runtime: DesktopAgentRuntime) {
    const calls: any[] = [];
    (runtime as any).models = {
      completeSimple: async (_model: unknown, _context: unknown, options: unknown) => {
        calls.push(options);
        return assistantMessage({ content: [{ type: "text", text: "Older work." }] });
      },
    };
    return calls;
  }

  it("sends the session's OpenCode header on the summary request", async () => {
    const runtime = createRuntime({ provider: openCodeProvider });
    const calls = captureSummaryRequest(runtime);

    const result = await (runtime as any).generateCompaction(
      preparation(),
      new AbortController().signal,
    );

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sessionId).toBe("session-1");
    expect(calls[0]?.headers).toMatchObject({
      "x-opencode-session": "session-1",
      "x-opencode-client": "pi-desktop",
      "X-Team": "platform",
    });
    await runtime.dispose();
  });

  it("sends a provider row's own headers without adding OpenCode's", async () => {
    const runtime = createRuntime({
      provider: { ...provider, headers: { "X-Team": "platform" } },
    });
    const calls = captureSummaryRequest(runtime);

    await (runtime as any).generateCompaction(
      preparation(),
      new AbortController().signal,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers).toEqual({ "X-Team": "platform" });
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime compaction summary retry and sizing (#543, ADR 0282)", () => {
  /** The shape `prepareCompaction` returns for a single-turn history. */
  function preparation(messagesToSummarize: unknown[] = [
    {
      role: "user",
      content: [{ type: "text", text: "older task context" }],
      timestamp: 1,
    },
  ]) {
    return {
      messagesToSummarize,
      turnPrefixMessages: [],
      retainedTail: [],
      isSplitTurn: false,
      tokensBefore: 240_000,
      fileOps: {
        read: new Set<string>(),
        edited: new Set<string>(),
        written: new Set<string>(),
      },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    };
  }

  function providerError(errorMessage: string) {
    return {
      ...assistantMessage({ content: [], stopReason: "error" }),
      errorMessage,
    };
  }

  /** Scripted `completeSimple` responses; the recorder returns them in order. */
  function scriptSummaryRequests(runtime: DesktopAgentRuntime, responses: unknown[]) {
    const calls: unknown[] = [];
    (runtime as any).models = {
      completeSimple: async (_model: unknown, _context: unknown, options: unknown) => {
        calls.push(options);
        const next = responses.shift();
        if (!next) throw new Error("unexpected summary request");
        return next;
      },
    };
    return calls;
  }

  function toolResultOf(text: string, index: number) {
    return {
      role: "toolResult" as const,
      toolCallId: `tool-${index}`,
      toolName: "Read",
      content: [{ type: "text" as const, text }],
      isError: false,
      timestamp: index + 2,
    };
  }

  it("retries a transient summary failure and installs the real summary", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createRuntime();
      const calls = scriptSummaryRequests(runtime, [
        providerError("503 Service Unavailable"),
        assistantMessage({ content: [{ type: "text", text: "Older work." }] }),
      ]);

      const pending = (runtime as any).generateCompaction(
        preparation(),
        new AbortController().signal,
      );
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(calls).toHaveLength(2);
      expect(result.ok).toBe(true);
      expect(result.value.summary).toContain("Older work.");
      await runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a deterministic provider rejection", async () => {
    const runtime = createRuntime();
    const calls = scriptSummaryRequests(runtime, [
      providerError("Invalid API key"),
    ]);

    const result = await (runtime as any).generateCompaction(
      preparation(),
      new AbortController().signal,
    );

    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("summarization_failed");
    await runtime.dispose();
  });

  it("gives up after the bounded retry budget", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createRuntime();
      const calls = scriptSummaryRequests(
        runtime,
        Array.from({ length: COMPACTION_SUMMARY_MAX_RETRIES + 1 }, () =>
          providerError("upstream connect error or disconnect/reset before headers"),
        ),
      );

      const pending = (runtime as any).generateCompaction(
        preparation(),
        new AbortController().signal,
      );
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(calls).toHaveLength(COMPACTION_SUMMARY_MAX_RETRIES + 1);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("summarization_failed");
      await runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying when the compaction is aborted during the backoff", async () => {
    vi.useFakeTimers();
    try {
      const runtime = createRuntime();
      const calls = scriptSummaryRequests(runtime, [
        providerError("503 Service Unavailable"),
        assistantMessage({ content: [{ type: "text", text: "never sent" }] }),
      ]);
      const controller = new AbortController();

      const pending = (runtime as any).generateCompaction(
        preparation(),
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(calls).toHaveLength(1);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("aborted");
      await runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sizes the budget guard on the serialized prompt, not the raw tool output", async () => {
    const runtime = createRuntime();
    // 128k window: the raw estimate of one 600k-character tool result is
    // 150k tokens and used to fail the guard outright; pi caps the result at
    // 2 000 characters when it serializes the prompt, so the request fits.
    const budget = { hardLimit: 111_616, requestHeadroom: 16_384 };
    const input = preparation([
      { role: "user", content: "read the log", timestamp: 1 },
      toolResultOf("x".repeat(600_000), 0),
    ]);

    expect((runtime as any).compactionSummaryWouldExceedBudget(input, budget)).toBe(
      false,
    );
    expect((runtime as any).fitSummaryInputToBudget(input, budget)).toBe(input);
    await runtime.dispose();
  });

  it("reduces an oversized prompt once before giving up on the summary", async () => {
    const runtime = createRuntime();
    // 8k window leaves ~4-6k tokens for the prompt; 15 capped tool results
    // serialize to ~30k characters and overshoot, the reduced prefixes fit.
    const budget = { hardLimit: 6_000, requestHeadroom: 2_000 };
    const input = preparation(
      Array.from({ length: 15 }, (_, index) => toolResultOf("y".repeat(5_000), index)),
    );

    expect((runtime as any).compactionSummaryWouldExceedBudget(input, budget)).toBe(true);
    const fitted = (runtime as any).fitSummaryInputToBudget(input, budget);
    expect(fitted).toBeDefined();
    expect(fitted).not.toBe(input);
    expect(fitted.messagesToSummarize).toHaveLength(15);
    for (const message of fitted.messagesToSummarize) {
      expect(message.content[0].text.length).toBeLessThan(600);
    }
    // The original preparation is untouched: the checkpoint still files the
    // complete messages behind its boundary.
    expect((input.messagesToSummarize[0] as any).content[0].text).toHaveLength(5_000);
    await runtime.dispose();
  });

  it("falls back only when even the reduced prompt cannot fit", async () => {
    const runtime = createRuntime();
    const budget = { hardLimit: 6_000, requestHeadroom: 2_000 };
    const userText = preparation(
      Array.from({ length: 15 }, (_, index) => ({
        role: "user",
        content: "u".repeat(5_000),
        timestamp: index + 1,
      })),
    );
    // User text is never reduced, so there is no second attempt to make.
    expect((runtime as any).fitSummaryInputToBudget(userText, budget)).toBeUndefined();

    const tooManyResults = preparation(
      Array.from({ length: 120 }, (_, index) => toolResultOf("z".repeat(5_000), index)),
    );
    expect(
      (runtime as any).fitSummaryInputToBudget(tooManyResults, budget),
    ).toBeUndefined();
    await runtime.dispose();
  });

  it("sends the reduced prompt to the model instead of skipping the summary", async () => {
    const constrainedProvider: RuntimeProviderConfig = {
      ...provider,
      modelConfig: {
        ...provider.modelConfig!,
        contextWindow: 32_000,
        maxTokens: 4_096,
      },
    };
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, provider: constrainedProvider });
    const resultCount = 60;
    const toolCalls = Array.from({ length: resultCount }, (_, index) => ({
      type: "toolCall" as const,
      id: `tool-${index}`,
      name: "Read",
      arguments: { path: `large-${index}.txt` },
    }));
    const carrier = {
      ...assistantMessage({ content: toolCalls, stopReason: "toolUse" }),
      usage: {
        ...assistantMessage({ content: [] }).usage,
        input: 80_000,
        totalTokens: 80_000,
      },
    };
    const results = Array.from({ length: resultCount }, (_, index) =>
      toolResultOf("r".repeat(5_000), index),
    );
    (runtime as any).fullEntries = [
      {
        type: "message",
        id: "old-user",
        seq: 0,
        parentId: null,
        timestamp: Date.parse("2026-09-18T00:00:00Z"),
        message: { role: "user", content: "inspect the repository", timestamp: 1 },
      },
      {
        type: "message",
        id: "carrier",
        seq: 1,
        parentId: "old-user",
        timestamp: Date.parse("2026-09-18T00:00:01Z"),
        message: carrier,
      },
      ...results.map((message, index) => ({
        type: "message",
        id: message.toolCallId,
        seq: index + 2,
        parentId: index === 0 ? "carrier" : results[index - 1].toolCallId,
        timestamp: Date.parse("2026-09-18T00:00:02Z") + index,
        message,
      })),
    ];
    const generate = vi
      .spyOn(runtime as any, "generateCompaction")
      .mockResolvedValue({
        ok: true,
        value: { summary: "Sixty reads, summarized.", tokensBefore: 80_000 },
      });

    const build = await (runtime as any).buildCheckpoint(
      new AbortController().signal,
      "active_turn",
    );

    expect(build.ok).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    const sent = generate.mock.calls[0]?.[0] as any;
    const sentResults = sent.messagesToSummarize.filter(
      (message: any) => message.role === "toolResult",
    );
    expect(sentResults).toHaveLength(resultCount);
    for (const message of sentResults) {
      expect(message.content[0].text.length).toBeLessThan(600);
    }
    // The checkpoint itself still covers every message and carries no
    // fallback marker: this was a real summary, not retained-tail recovery.
    expect(build.checkpoint.throughMessageId).toBe(`tool-${resultCount - 1}`);
    expect(build.checkpoint.summary).toContain("Sixty reads, summarized.");
    expect(build.checkpoint.details).not.toHaveProperty("fallback");
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime hosted web search rounds (ADR 0297)", () => {
  it("emits each search round as it happens and closes open rounds on message_end", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ onEvent });
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);

    const round = (id: string, status: string, query: string, sources: unknown[] = []) => ({
      type: "hostedSearch",
      phase: "web_search_call",
      blockId: id,
      status,
      wire: {
        type: "web_search_call",
        id,
        status,
        action: { type: "search", query, ...(sources.length ? { sources } : {}) },
      },
    });

    await handleAgentEvent({ type: "agent_start" });
    await handleAgentEvent({ type: "turn_start" });
    // Round 1 starts searching.
    await handleAgentEvent({
      type: "message_start",
      message: { role: "assistant", content: [round("ws_1", "in_progress", "first query")] },
    });
    // Round 1 completes and round 2 starts, still without any text.
    await handleAgentEvent({
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          round("ws_1", "completed", "first query", [
            { url: "https://example.com/a", title: "A" },
          ]),
          round("ws_2", "in_progress", "second query"),
        ],
      },
    });
    // The turn ends while round 2 is still open; text arrived meanwhile.
    await handleAgentEvent({
      type: "message_end",
      message: assistantMessage({
        content: [
          round("ws_1", "completed", "first query", [
            { url: "https://example.com/a", title: "A" },
          ]),
          round("ws_2", "in_progress", "second query"),
          { type: "text", text: "The answer." },
        ],
      }),
    });
    await handleAgentEvent({ type: "turn_end" });
    await handleAgentEvent({ type: "agent_end", messages: [] });

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    const searchUpdates = events.filter(
      (event: any) => event.type === "message_update" && event.message?.hostedSearch,
    );
    // Round 1 streamed the moment it started; round 2 the moment it appeared.
    expect(searchUpdates[0]?.message?.hostedSearch?.rounds).toEqual([
      { id: "ws_1", status: "searching", query: "first query", sources: [] },
    ]);
    expect(searchUpdates.at(-1)?.message?.hostedSearch?.rounds).toEqual([
      {
        id: "ws_1",
        status: "completed",
        query: "first query",
        sources: [{ url: "https://example.com/a", title: "A" }],
      },
      { id: "ws_2", status: "searching", query: "second query", sources: [] },
    ]);

    const end = events.find((event: any) => event.type === "message_end");
    // A round still open when the turn ends closes as completed, not left
    // blinking "searching" in a settled transcript.
    expect(end?.message?.hostedSearch).toEqual({
      status: "completed",
      rounds: [
        {
          id: "ws_1",
          status: "completed",
          query: "first query",
          sources: [{ url: "https://example.com/a", title: "A" }],
        },
        { id: "ws_2", status: "completed", query: "second query", sources: [] },
      ],
      replay: [
        round("ws_1", "completed", "first query", [
          { url: "https://example.com/a", title: "A" },
        ]),
        round("ws_2", "in_progress", "second query"),
      ],
    });
    await runtime.dispose();
  });

  it("replays persisted hostedSearch blocks into model context on restore", async () => {
    const restored = createRuntime({
      history: [
        {
          id: "u1",
          role: "user",
          content: "news?",
          status: "complete",
          createdAt: "2026-09-19T00:00:00.000Z",
        },
        {
          id: "a1",
          role: "assistant",
          content: "here is the news",
          status: "complete",
          createdAt: "2026-09-19T00:00:01.000Z",
          hostedSearch: {
            status: "completed",
            rounds: [
              { id: "srvtoolu_01", status: "completed", query: "news", sources: [] },
            ],
            replay: [
              {
                type: "hostedSearch",
                phase: "server_tool_use",
                blockId: "srvtoolu_01",
                name: "web_search",
                input: { query: "news" },
              },
              {
                type: "hostedSearch",
                phase: "web_search_tool_result",
                blockId: "srvtoolu_01",
                wire: {
                  type: "web_search_tool_result",
                  content: [{ type: "web_search_result", encrypted_content: "enc-1", title: "News", url: "https://example.test/news" }],
                },
              },
            ],
          },
        },
      ],
    });
    const assistant = (restored as unknown as { agent: Agent }).agent.state.messages.find(
      (message) => message.role === "assistant",
    ) as { content: unknown[] } | undefined;
    expect(assistant?.content).toEqual([
      {
        type: "hostedSearch",
        phase: "server_tool_use",
        blockId: "srvtoolu_01",
        name: "web_search",
        input: { query: "news" },
      },
      {
        type: "hostedSearch",
        phase: "web_search_tool_result",
        blockId: "srvtoolu_01",
        isError: false,
        wire: {
          type: "web_search_tool_result",
          content: [{ type: "web_search_result", encrypted_content: "enc-1", title: "News", url: "https://example.test/news" }],
        },
      },
      { type: "text", text: "here is the news" },
    ]);
    await restored.dispose();
  });

describe("context estimate calibration", () => {
  /** A request-level usage report: the shape `usageFromPi` hands the runtime. */
  const report = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: inputTokens + 1,
  });

  const messages = [
    { role: "user" as const, content: "x".repeat(40_000), timestamp: 1 },
  ];

  it("moves the gate by what past requests actually cost", async () => {
    const runtime = createRuntime();
    const raw = estimateAgentContextTokens(messages).tokens;
    const initialBudget = (runtime as any).contextBudget(messages).tokens;
    expect(initialBudget).toBeGreaterThan(raw);

    // Two unanchored reports, each costing three times the estimate: CJK text
    // against pi-ai's 3.5-characters-per-token estimate. Below the sample threshold
    // the gate has to stay exactly where it was.
    for (let i = 0; i < 2; i++) {
      (runtime as any).inFlightContextEstimate = {
        tokens: raw,
        usageTokens: 0,
        trailingTokens: raw,
        lastUsageIndex: null,
      };
      (runtime as any).recordContextCalibration(report(raw * 3), false);
    }
    expect((runtime as any).contextBudget(messages).tokens).toBe(initialBudget);

    (runtime as any).inFlightContextEstimate = {
      tokens: raw,
      usageTokens: 0,
      trailingTokens: raw,
      lastUsageIndex: null,
    };
    (runtime as any).recordContextCalibration(report(raw * 3), false);
    expect((runtime as any).contextBudget(messages).tokens).toBe(
      Math.max(raw * 3, initialBudget),
    );

    await runtime.dispose();
  });

  it("ignores a failed attempt, a missing report, and a consumed park", async () => {
    const runtime = createRuntime();
    const raw = (runtime as any).contextBudget(messages).tokens;
    const parked = {
      tokens: raw,
      usageTokens: 0,
      trailingTokens: raw,
      lastUsageIndex: null,
    };
    const overhead = () => (runtime as any).contextCalibration.overheadTokens();

    // Two usable observations, then four that must not count. If any of them
    // did, the series would already be trusted and the overhead non-zero.
    for (let i = 0; i < 2; i++) {
      (runtime as any).inFlightContextEstimate = { ...parked };
      (runtime as any).recordContextCalibration(report(raw * 3), false);
    }
    (runtime as any).inFlightContextEstimate = { ...parked };
    // A failed stream never carried the request...
    (runtime as any).recordContextCalibration(report(raw * 3), true);
    // ...and it still consumed the park, so this report has nothing to pair
    // with rather than reusing the failed attempt's estimate.
    (runtime as any).recordContextCalibration(report(raw * 3), false);
    // A settled attempt whose response carried no usage at all.
    (runtime as any).inFlightContextEstimate = { ...parked };
    (runtime as any).recordContextCalibration(undefined, false);
    // A report with nothing parked.
    (runtime as any).recordContextCalibration(report(raw * 10), false);
    expect(overhead()).toBe(0);

    // The third usable observation crosses the threshold: the two above plus
    // this one, each measuring `3 * raw - raw`.
    (runtime as any).inFlightContextEstimate = { ...parked };
    (runtime as any).recordContextCalibration(report(raw * 3), false);
    expect(overhead()).toBe(raw * 2);

    await runtime.dispose();
  });
});
});

describe("compaction fallback retention (#827)", () => {
  function messageEntry(
    id: string,
    parentId: string | null,
    message: unknown,
    seq: number,
  ) {
    return {
      type: "message" as const,
      id,
      seq,
      parentId,
      timestamp: Date.parse("2026-09-21T18:00:00Z") + seq * 1_000,
      message,
    };
  }

  function userNote(text: string, timestamp: number) {
    return { role: "user", content: [{ type: "text", text }], timestamp };
  }

  function assistantNote(text: string, timestamp: number) {
    return { ...assistantMessage({ content: [{ type: "text", text }] }), timestamp };
  }

  /**
   * `toolName` is what pi's file-operation extraction matches on, and it knows
   * the lowercase names: a chunk test that asserts the file list has to use one.
   */
  function toolStep(ids: string[], timestamp: number, toolName = "Read") {
    return {
      ...assistantMessage({
        content: ids.map((id, index) => ({
          type: "toolCall" as const,
          id,
          name: toolName,
          arguments: { path: `large-${index}.txt` },
        })),
        stopReason: "toolUse",
      }),
      timestamp,
    };
  }

  function toolOutput(toolCallId: string, text: string, timestamp: number) {
    return {
      role: "toolResult" as const,
      toolCallId,
      toolName: "Read",
      content: [{ type: "text" as const, text }],
      isError: false,
      timestamp,
    };
  }

  function appendedCheckpoint(host: { call: ReturnType<typeof vi.fn> }) {
    const call = host.call.mock.calls.find(
      ([method]) => method === "session.appendCompaction",
    );
    return (call?.[1] as any)?.compaction;
  }

  function failingSummary(runtime: DesktopAgentRuntime) {
    return vi.spyOn(runtime as any, "generateCompaction").mockResolvedValue({
      ok: false,
      error: {
        code: "summarization_failed",
        message: "provider terminated the summary request",
      },
    });
  }

  function replayedMessages(runtime: DesktopAgentRuntime) {
    return (runtime as any).agent.state.messages.filter(
      (message: any) => message.role !== "system",
    );
  }

  it("keeps the real recent window when an automatic summary fails", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, provider: compactionTestProvider() });
    (runtime as any).fullEntries = [
      messageEntry("old-user", null, userNote("prior work", 0), 0),
      messageEntry("old-assistant", "old-user", assistantNote("x".repeat(80_000), 1), 1),
      messageEntry("user-1", "old-assistant", userNote("start the migration", 2), 2),
      messageEntry("assistant-1", "user-1", assistantNote("I mapped the schema.", 3), 3),
      messageEntry("assistant-2", "assistant-1", toolStep(["tool-1"], 4), 4),
      messageEntry(
        "tool-1",
        "assistant-2",
        toolOutput("tool-1", "CREATE TABLE projects (id TEXT)", 5),
        5,
      ),
      messageEntry("user-2", "tool-1", userNote("now rename the column", 6), 6),
    ];
    failingSummary(runtime);

    await expect(
      (runtime as any).runCompaction("threshold", false, "active_turn"),
    ).resolves.toBe(true);

    const checkpoint = appendedCheckpoint(host);
    expect(checkpoint.details).toMatchObject({
      fallback: "retained_tail",
      failureCode: "CONTEXT_COMPACTION_FAILED",
      failureReason: "summary_provider",
      retainedTailMode: "active_turn",
      retainedTailShape: "recent_window",
      retainedTailCount: 5,
    });
    // The whole window survives, not the one latest user line: the earlier
    // decision, the tool output, and the in-flight request all outlive the
    // failed summary.
    expect(checkpoint.retainedTail.map((message: any) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "toolResult",
      "user",
    ]);
    expect(checkpoint.summary).toContain(COMPACTION_FALLBACK_MARKER);
    // A failed summary must not tell the model that one leftover user line is
    // the source of truth for the whole continuation.
    expect(checkpoint.summary).not.toContain("source of truth");

    const replayed = replayedMessages(runtime);
    expect(replayed.map((message: any) => message.role)).toEqual([
      "compactionSummary",
      "user",
      "assistant",
      "assistant",
      "toolResult",
      "user",
    ]);
    expect(
      replayed
        .filter((message: any) => message.role === "toolResult")
        .map((message: any) => message.content[0].text),
    ).toEqual(["CREATE TABLE projects (id TEXT)"]);
    await runtime.dispose();
  });

  it("shrinks a retained-tail fallback until the calibrated context estimate fits", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    const largeRequest = userNote("x".repeat(10_000), 1);
    const preparation = {
      messagesToSummarize: [largeRequest],
      previousSummary: "older work",
      tokensBefore: 8_000,
      firstKeptEntryId: "large-user",
      fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    };
    (runtime as any).fullEntries = [messageEntry("large-user", null, largeRequest, 0)];
    vi.spyOn(runtime as any, "fallbackPreparation").mockReturnValue(preparation);
    const attemptedTokens: number[] = [];
    vi.spyOn(runtime as any, "contextBudget").mockImplementation((input: unknown) => {
      const messages = input as any[];
      const content = messages.map((message) => {
        if (message.role === "compactionSummary") return message.summary;
        if (message.role !== "user") return "";
        if (typeof message.content === "string") return message.content;
        return Array.isArray(message.content)
          ? message.content.map((block: any) => block.type === "text" ? block.text : "").join("")
          : "";
      }).join("");
      const tokens = content.length * 3;
      attemptedTokens.push(tokens);
      return { tokens, hardLimit: 2_000, requestHeadroom: 100, keepRecentTokens: 400 };
    });

    await expect((runtime as any).recoverCompactionFailure(
      (runtime as any).fullEntries,
      { tokens: 8_000, hardLimit: 2_000, requestHeadroom: 100, keepRecentTokens: 400 },
      "threshold",
      false,
      undefined,
      "summary generation failed",
      "completed_turn",
      "summary_provider",
    )).resolves.toBe(true);

    expect(attemptedTokens.length).toBeGreaterThan(1);
    expect(attemptedTokens.some((tokens) => tokens >= 2_000)).toBe(true);
    expect(attemptedTokens.slice(0, -1).every((tokens) => tokens >= 1_800)).toBe(true);
    expect(attemptedTokens.at(-1)).toBeLessThan(1_800);
    const checkpoint = appendedCheckpoint(host);
    expect(checkpoint.details).toMatchObject({ fallback: "retained_tail" });
    expect(checkpoint.retainedTail[0].content[0].text.length).toBeLessThan(10_000);
    await runtime.dispose();
  });

  it("restores the same window for a completed turn without inventing a request", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, provider: compactionTestProvider() });
    (runtime as any).fullEntries = [
      messageEntry("old-user", null, userNote("prior work", 0), 0),
      messageEntry("old-assistant", "old-user", assistantNote("x".repeat(80_000), 1), 1),
      messageEntry("user-1", "old-assistant", userNote("start the migration", 2), 2),
      messageEntry("assistant-1", "user-1", assistantNote("I mapped the schema.", 3), 3),
      messageEntry("assistant-2", "assistant-1", toolStep(["tool-1"], 4), 4),
      messageEntry(
        "tool-1",
        "assistant-2",
        toolOutput("tool-1", "CREATE TABLE projects (id TEXT)", 5),
        5,
      ),
      messageEntry(
        "assistant-3",
        "tool-1",
        assistantNote("The migration is complete: 3 files changed.", 6),
        6,
      ),
    ];
    failingSummary(runtime);

    await expect((runtime as any).runCompaction("threshold", false)).resolves.toBe(
      true,
    );

    const checkpoint = appendedCheckpoint(host);
    const replayed = replayedMessages(runtime);
    expect(replayed.map((message: any) => message.role)).toEqual([
      "compactionSummary",
      "user",
      "assistant",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    // The window ends on the finished assistant message, so nothing in it reads
    // as a request the next task still has to answer (#563, #224).
    expect(replayed.at(-1).role).toBe("assistant");
    await runtime.dispose();
  });

  it("summarizes a range no single prompt can carry instead of skipping it", async () => {
    const constrained: RuntimeProviderConfig = {
      ...provider,
      modelConfig: {
        ...provider.modelConfig!,
        contextWindow: 32_000,
        maxTokens: 4_096,
      },
    };
    const runtime = createRuntime({ provider: constrained });
    const resultCount = 600;
    (runtime as any).fullEntries = [
      messageEntry(
        "old-user",
        null,
        { role: "user", content: "inspect the repository", timestamp: 1 },
        0,
      ),
      messageEntry(
        "carrier",
        "old-user",
        toolStep(
          Array.from({ length: resultCount }, (_, index) => `tool-${index}`),
          2,
          "read",
        ),
        1,
      ),
      ...Array.from({ length: resultCount }, (_, index) =>
        messageEntry(
          `tool-${index}`,
          index === 0 ? "carrier" : `tool-${index - 1}`,
          toolOutput(`tool-${index}`, "r".repeat(2_000), 3),
          index + 2,
        ),
      ),
    ];
    const generate = vi
      .spyOn(runtime as any, "generateCompaction")
      .mockImplementation(async () => ({
        ok: true,
        value: {
          summary: `part ${generate.mock.calls.length}`,
          tokensBefore: 80_000,
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          details: { readFiles: ["large-0.txt"], modifiedFiles: [] },
        },
      }));

    const build = await (runtime as any).buildCheckpoint(
      new AbortController().signal,
      "active_turn",
    );

    expect(build.ok).toBe(true);
    const calls = generate.mock.calls.map(([preparation]: any[]) => preparation);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(16);
    // Every request after the first carries its predecessor's summary, so the
    // chain converges on one summary for the whole range.
    expect(calls[0].previousSummary).toBeUndefined();
    for (let index = 1; index < calls.length; index += 1) {
      expect(calls[index].previousSummary).toBe(`part ${index}`);
    }
    // Coverage: the chunks are contiguous and together carry every message, so
    // nothing leaves the context without the summary covering it.
    const summarized = calls.flatMap(
      (preparation: any) => preparation.messagesToSummarize,
    );
    expect(summarized).toHaveLength(resultCount + 2);
    expect(summarized[0].content).toBe("inspect the repository");
    expect(
      summarized.filter((message: any) => message.role === "toolResult"),
    ).toHaveLength(resultCount);
    // The range's file operations ride on the last request only, so pi appends
    // the file list to the installed summary exactly once.
    expect(calls[0].fileOps.read.size).toBe(0);
    expect(calls.at(-1)!.fileOps).toBe((build as any).preparation.fileOps);
    // One checkpoint, not a fallback: the model still summarized the range.
    const checkpoint = (build as any).checkpoint;
    expect(checkpoint.summary).toBe(`part ${calls.length}`);
    expect(checkpoint.usage).toMatchObject({ totalTokens: 15 * calls.length });
    expect(checkpoint.details).toMatchObject({
      strategy: "summary",
      retainedTailMode: "active_turn",
      readFiles: ["large-0.txt"],
    });
    expect(checkpoint.details.fallback).toBeUndefined();
    await runtime.dispose();
  });

  it("records why a fallback had to run", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, provider: compactionTestProvider() });
    (runtime as any).fullEntries = [
      messageEntry("user-1", null, userNote(`continue the migration ${"x".repeat(80_000)}`, 1), 0),
    ];

    await expect(
      (runtime as any).recoverCompactionFailure(
        (runtime as any).entriesWithCompaction(),
        (runtime as any).contextBudget(
          (runtime as any).liveSessionContext().messages,
        ),
        "threshold",
        false,
        undefined,
        "Compaction summary input exceeds the safe model budget",
        "active_turn",
        "summary_budget",
      ),
    ).resolves.toBe(true);

    expect(appendedCheckpoint(host).details).toMatchObject({
      failureReason: "summary_budget",
      retainedTailMode: "active_turn",
      retainedTailShape: "recent_window",
    });
    await runtime.dispose();
  });
});

describe("DesktopAgentRuntime loop context ownership (D620)", () => {
  /**
   * Rounds 1 and 2 answer with a tool call and round 3 closes the turn; with
   * `stopAfterFirstRound` the run ends on the tool round instead, the way a
   * user Stop does. Every round records the request view the provider saw.
   */
  function scriptCallRounds(
    runtime: DesktopAgentRuntime,
    requests: AgentMessage[][],
    options: { stopAfterRound?: number; reuseCallId?: boolean } = {},
  ): void {
    let round = 0;
    (runtime as any).models = {
      streamSimple: (_model: unknown, context: { messages: AgentMessage[] }) => {
        round += 1;
        const current = round;
        requests.push([...context.messages]);
        if (current === options.stopAfterRound) {
          runtime.requestGracefulStop();
        }
        const withCall = current <= 2;
        const message = assistantMessage({
          content: withCall
            ? [
                { type: "text", text: `round ${current}` },
                {
                  type: "toolCall",
                  id: options.reuseCallId ? "call-reused" : `call-${current}`,
                  name: options.reuseCallId ? "Bash" : "plugin_demo_probe",
                  arguments: options.reuseCallId ? { command: "printf probe" } : {},
                },
              ]
            : [{ type: "text", text: `round ${current}` }],
          stopReason: withCall ? "toolUse" : "stop",
        }) as unknown as AssistantMessage;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({
            type: "done",
            reason: withCall ? "toolUse" : "stop",
            message,
          });
          stream.end(message);
        });
        return stream;
      },
    };
  }

  function probeRuntime(
    requests: AgentMessage[][],
    options: { stopAfterRound?: number; reuseCallId?: boolean } = {},
  ): DesktopAgentRuntime {
    const runtime = createRuntime({
      host: {
        call: vi.fn(async (method: string) =>
          method === "tools.execute"
            ? {
                ok: true,
                content: {
                  content: [{ type: "text", text: "probe ok" }],
                  details: {},
                },
              }
            : undefined,
        ),
      } as never,
      pluginTools: [
        { name: "plugin_demo_probe", description: "probe", parameters: {} },
      ],
    });
    scriptCallRounds(runtime, requests, options);
    return runtime;
  }

  function textBlocks(messages: AgentMessage[]): string[] {
    return messages.flatMap((message) =>
      message.role === "assistant"
        ? ((message as { content: unknown[] }).content ?? [])
            .filter(
              (block): block is { type: string; text: string } =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: string }).type === "text",
            )
            .map((block) => block.text)
        : [],
    );
  }

  function toolCallIds(messages: AgentMessage[]): string[] {
    return messages.flatMap((message) =>
      message.role === "assistant"
        ? ((message as { content: unknown[] }).content ?? [])
            .filter(
              (block): block is { type: string; id: string } =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: string }).type === "toolCall",
            )
            .map((block) => block.id)
        : [],
    );
  }

  function resultIds(messages: AgentMessage[]): string[] {
    return messages
      .filter((message) => message.role === "toolResult")
      .map((message) => (message as { toolCallId?: string }).toolCallId ?? "");
  }

  /** Every result has to sit directly behind the assistant that carries its call. */
  function expectResultsFollowTheirCalls(messages: AgentMessage[]): void {
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index] as { role?: string; toolCallId?: string };
      if (message.role !== "toolResult") continue;
      let previous = index - 1;
      while (
        previous >= 0 &&
        (messages[previous] as { role?: string }).role === "system"
      ) {
        previous -= 1;
      }
      const carrier = messages[previous] as { role?: string; content?: unknown[] };
      expect(carrier?.role).toBe("assistant");
      expect(
        (carrier?.content ?? []).some(
          (block) =>
            typeof block === "object" &&
            block !== null &&
            (block as { type?: string }).type === "toolCall" &&
            (block as { id?: string }).id === message.toolCallId,
        ),
      ).toBe(true);
    }
  }

  it("keeps both executed results in the next request when the provider reuses a call id", async () => {
    const requests: AgentMessage[][] = [];
    const runtime = probeRuntime(requests, { reuseCallId: true });
    try {
      await runtime.prompt("run the probe twice", "user-1", "turn-1");

      expect(requests).toHaveLength(3);
      expect(resultIds(requests[1]!)).toHaveLength(1);
      const finalRequest = requests[2]!;
      const ids = toolCallIds(finalRequest);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(resultIds(finalRequest)).toEqual(ids);
      expect(finalRequest.filter((m) => m.role === "toolResult").map((m) => m.content))
        .toEqual([[{ type: "text", text: "probe ok" }], [{ type: "text", text: "probe ok" }]]);
      expectResultsFollowTheirCalls(finalRequest);
    } finally {
      await runtime.dispose();
    }
  });

  it("stores one copy of every message the loop appends", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const requests: AgentMessage[][] = [];
      const runtime = probeRuntime(requests);

      await runtime.prompt("first task", "user-1", "turn-1");

      // The loop appends the streamed assistant message and the tool results to
      // the context it was handed; pi's `message_end` listener appends the same
      // object to the state. Sharing one array stored every message of the
      // later rounds twice (D620).
      const state = (runtime as any).agent.state.messages as AgentMessage[];
      expect(textBlocks(state)).toEqual(["round 1", "round 2", "round 3"]);
      expect(toolCallIds(state)).toEqual(["call-1", "call-2"]);
      expect(resultIds(state)).toEqual(["call-1", "call-2"]);
      // Nothing was duplicated, so the request guard had nothing to report.
      const log = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(log).not.toContain("duplicate tool call");

      await runtime.dispose();
    } finally {
      stderr.mockRestore();
    }
  });

  it("opens the next turn from a stopped tool round without guard repairs", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const requests: AgentMessage[][] = [];
      const runtime = probeRuntime(requests, { stopAfterRound: 2 });

      // A Stop ends the run on the second tool round, so those messages are the
      // ones the next turn's first request is built from — the request that
      // production rejected with `Duplicate tool output for call_id` (D620).
      await runtime.prompt("first task", "user-1", "turn-1");

      requests.length = 0;
      await runtime.prompt("second task", "user-2", "turn-2");

      // `streamSimple` sees the view `convertToLlm` produced, so this is the
      // request the guard let through unrepaired, not the adapter's output: the
      // second output pi-ai synthesizes for an unanswered call is pinned
      // directly in `tool-call-dedupe.test.ts` (request wire contract).
      const wire = requests[0]!;
      expect(toolCallIds(wire)).toEqual(["call-1", "call-2"]);
      expect(resultIds(wire)).toEqual(["call-1", "call-2"]);
      expectResultsFollowTheirCalls(wire);
      const log = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(log).not.toContain("duplicate tool call");

      await runtime.dispose();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("DesktopAgentRuntime early context compaction", () => {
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
  const softBudget = {
    tokens: 205_000,
    hardLimit: 224_000,
    requestHeadroom: 32_000,
    keepRecentTokens: 44_800,
  };

  it("compacts a follow-up turn before the hard limit", async () => {
    const runtime = createRuntime({ history });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue(softBudget);
    const compact = vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(true);

    await (runtime as any).prepareNextTurn({
      context: { systemPrompt: "base", messages: [], tools: [] },
      newMessages: [],
    });

    expect(softBudget.tokens).toBeLessThan(softBudget.hardLimit);
    expect(compact).toHaveBeenCalledOnce();
    await runtime.dispose();
  });

  it("preflights a new prompt at the same early trigger", async () => {
    const runtime = createRuntime({ history });
    const events: string[] = [];
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue(softBudget);
    const compact = vi.spyOn(runtime as any, "runCompaction").mockImplementation(async () => {
      events.push("compact");
      return true;
    });
    const prompt = vi.spyOn((runtime as any).agent, "prompt").mockImplementation(async () => {
      events.push("prompt");
    });

    await runtime.prompt("next user request");

    expect(compact).toHaveBeenCalledOnce();
    expect(prompt).toHaveBeenCalledOnce();
    expect(events).toEqual(["compact", "prompt"]);
    await runtime.dispose();
  });
});

it("continues a soft-trigger preflight when compaction fails below the hard limit", async () => {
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
    const softBudget = {
      tokens: 205_000,
      hardLimit: 224_000,
      requestHeadroom: 32_000,
      keepRecentTokens: 44_800,
    };
    const runtime = createRuntime({ history });
    vi.spyOn(runtime as any, "contextBudget").mockReturnValue(softBudget);
    vi.spyOn(runtime as any, "runCompaction").mockResolvedValue(false);
    const prompt = vi.spyOn((runtime as any).agent, "prompt").mockResolvedValue(undefined);

    await runtime.prompt("next user request");

    expect(prompt).toHaveBeenCalledOnce();
    await runtime.dispose();
  });
