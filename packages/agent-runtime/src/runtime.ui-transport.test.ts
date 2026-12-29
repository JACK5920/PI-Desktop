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

describe("DesktopAgentRuntime delegation wait settlement safety", () => {
  const explorer: SubagentDefinition = {
    name: "explorer",
    description: "Search the workspace and report findings.",
    tools: ["Read", "Glob", "Grep"],
    prompt: "Report file paths and line numbers.",
    source: "builtin",
  };

  function taskTool(runtime: DesktopAgentRuntime) {
    return (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Task",
    );
  }
  it("does not register a running delegation when SubagentRun initialization throws", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.constructorError = new Error("agent initialization failed");
    try {
      const started = await taskTool(runtime).execute("task-init-failed", {
        agent: "explorer",
        task: "Find it.",
      });

      expect(String((started.details as any)?.error)).toMatch(/initialize/i);
      expect((runtime as any).runningDelegations()).toHaveLength(0);
      await expect((runtime as any).resumeAfterDelegations()).resolves.toBeUndefined();
    } finally {
      subagentRuns.constructorError = undefined;
      await runtime.dispose();
    }
  });

  it("wakes the parent even when settlement publication throws", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const prompt = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);
    try {
      const started = await taskTool(runtime).execute("task-publish-failed", {
        agent: "explorer",
        task: "Find it.",
      });
      const delegationId = (started.details as any).delegationId as string;
      vi.spyOn(runtime as any, "publishDelegationSettlement").mockImplementation(() => {
        throw new Error("event publication failed");
      });

      const resume = (runtime as any).resumeAfterDelegations();
      subagentRuns.resolveRun!({
        agentName: "explorer",
        status: "completed",
        report: "Found it in src/app.ts:12.",
        turns: 1,
        toolCalls: 1,
      });
      await resume;

      expect((runtime as any).delegations.get(delegationId).status).toBe("completed");
      expect(prompt).toHaveBeenCalledOnce();
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
    }
  });

  it("interrupts auto-resume but keeps Stop pending until an uncooperative delegate retires", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.ignoreAbort = true;
    subagentRuns.resolveRun = undefined;
    try {
      await taskTool(runtime).execute("task-stop-wait", {
        agent: "explorer",
        task: "Find it.",
      });
      const resume = (runtime as any).resumeAfterDelegations();
      await Promise.resolve();

      let acknowledged = false;
      const stopping = runtime.abort().then(() => { acknowledged = true; });
      await resume;
      expect(acknowledged).toBe(false);
      expect(runtime.getStatus().isRunning).toBe(true);
      subagentRuns.resolveRun!({ agentName: "explorer", status: "aborted", report: "", turns: 0, toolCalls: 0 });
      await stopping;
      expect(runtime.getStatus().isRunning).toBe(false);
    } finally {
      (subagentRuns.resolveRun as ((result: unknown) => void) | undefined)?.({ agentName: "explorer", status: "aborted", report: "", turns: 0, toolCalls: 0 });
      subagentRuns.ignoreAbort = false;
      subagentRuns.deferred = false;
      await runtime.dispose();
    }
  }, 1_000);
});

/**
 * The Google adapters reject any `fetch` that is not `globalThis.fetch`, so a
 * turn bound for them must reach the adapter without one while still carrying
 * the provider's own headers (issue #1072).
 */
describe("DesktopAgentRuntime Google Generative AI transport (#1072)", () => {
  it("streams a turn through the native endpoint with the provider's headers", async () => {
    const googleProvider: RuntimeProviderConfig = {
      ...provider,
      id: "google",
      name: "Google Gemini",
      vendorKey: "google",
      apiStyle: "google_generative_ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      modelId: "gemini-3.8-flash",
      apiKey: "AIza-test",
      authKind: "api_key",
      headers: { "X-Team": "platform" },
      modelConfig: {
        source: "generic",
        name: "Gemini 3.8 Flash",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 65_536,
      },
    };
    const runtime = createRuntime({ provider: googleProvider, thinkingLevel: "off" });
    const agent = (runtime as any).agent;
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      requests.push({
        url: input instanceof Request ? input.url : String(input),
        headers,
      });
      const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
      return new Response(
        chunk({
          candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, index: 0 }],
        }) +
          chunk({
            candidates: [
              { content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 },
            ],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
          }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    try {
      const stream = agent.streamFunction(
        agent.state.model,
        {
          systemPrompt: "system",
          messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
          tools: [],
        },
        {},
      );
      const result = await stream.result();

      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([{ type: "text", text: "hello" }]);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
      );
      expect(requests[0].headers["x-team"]).toBe("platform");
    } finally {
      vi.unstubAllGlobals();
      await runtime.dispose();
    }
  }, 20_000);
});

describe("DesktopAgentRuntime summary conversation key", () => {
  /** Minimal 200 SSE answer for a Responses summary request. */
  function summarySse(): Response {
    const item = {
      id: "msg_fixture_summary",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "A short synthetic summary.", annotations: [] }],
    };
    const events = [
      { type: "response.created", response: { id: "resp_fixture_summary" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "A short synthetic summary." },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_fixture_summary",
          status: "completed",
          output: [item],
          usage: { input_tokens: 100, output_tokens: 8 },
        },
      },
    ];
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  it("sends the session id so a conversation-keyed gateway accepts the summary request", async () => {
    const requests: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return summarySse();
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubGlobal("fetch", fetchMock);
    const runtime = createRuntime({
      provider: {
        ...provider,
        apiStyle: "responses",
        baseUrl: "https://summary-fixture.invalid/v1",
        apiKey: "sk-fixture-not-for-logs",
      },
      history: [
        {
          id: "old-user",
          role: "user",
          content: "private-fixture-history ".repeat(6_000),
          createdAt: "2026-09-25T00:00:00Z",
        },
        {
          id: "old-assistant",
          role: "assistant",
          content: "Earlier work is complete.",
          status: "complete",
          createdAt: "2026-09-25T00:00:01Z",
        },
        {
          id: "latest-user",
          role: "user",
          content: "Keep working after the checkpoint.",
          createdAt: "2026-09-25T00:00:02Z",
        },
      ],
    });
    try {
      await runtime.compactManually();

      expect(requests).toHaveLength(1);
      expect(requests[0]?.prompt_cache_key).toBe("session-1");
      const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(logged).not.toContain("compaction summary failed");
    } finally {
      await runtime.dispose();
      stderr.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("toolResultFromUi image restoration (issue #1073)", () => {
  const timestamp = 1;

  it("restores a host Read image result as real image content blocks", () => {
    const row = {
      id: "call-1",
      role: "tool" as const,
      content: "",
      createdAt: new Date(timestamp).toISOString(),
      toolCallId: "call-1",
      toolName: "Read",
      // Host tool_read returns a top-level images array, not content blocks.
      toolResult: {
        path: "shot.png",
        text: "Image file shot.png (17 bytes, image/png); the image is attached to this result.",
        images: [{ data: "cG5nLWJ5dGVz", mimeType: "image/png" }],
      },
      toolStatus: "success" as const,
      isError: false,
    };
    const restored = toolResultFromUi(row, timestamp);
    expect(restored.content).toEqual([
      { type: "text", text: expect.stringContaining("shot.png") },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
  });

  it("drops malformed image entries instead of failing the restore", () => {
    const row = {
      id: "call-2",
      role: "tool" as const,
      content: "",
      createdAt: new Date(timestamp).toISOString(),
      toolCallId: "call-2",
      toolName: "Read",
      toolResult: {
        path: "broken.png",
        images: [{ data: 42 }, "not-an-object", { data: "ok", mimeType: 7 }],
      },
      toolStatus: "success" as const,
      isError: false,
    };
    const restored = toolResultFromUi(row, timestamp);
    expect(restored.content).toEqual([{ type: "text", text: expect.stringContaining("broken.png") }]);
  });

  it("restores a bare plugin content-block array without flattening it to JSON (#1360)", () => {
    const row = {
      id: "call-3",
      role: "tool" as const,
      content: "",
      createdAt: new Date(timestamp).toISOString(),
      toolCallId: "call-3",
      toolName: "plugin_shot",
      // A plugin tool returned a bare content-block array rather than an
      // object with `content` or a top-level `images` field.
      toolResult: [
        { type: "text", text: "here is the screenshot" },
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ],
      toolStatus: "success" as const,
      isError: false,
    };
    const restored = toolResultFromUi(row, timestamp);
    expect(restored.content).toEqual([
      { type: "text", text: "here is the screenshot" },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
  });

  // github-mcp-server `get_file_contents` persists the file body as an embedded
  // text resource (and a resource link for large files). Restoring that row
  // must keep the same text the live path shows.
  const embeddedResource = {
    type: "resource" as const,
    resource: {
      uri: "file://x.ts",
      mimeType: "text/plain",
      text: "export const answer = 42;\n",
    },
  };
  const statusAndResourceBlocks = [
    { type: "text" as const, text: "successfully downloaded text file (SHA: abc123)" },
    {
      type: "resource" as const,
      resource: {
        uri: "repo://acme/app/contents/src/index.ts",
        mimeType: "text/plain",
        text: "export const answer = 42;\n",
      },
    },
    {
      type: "resource_link" as const,
      uri: "https://raw.githubusercontent.com/acme/app/main/big.json",
      name: "big.json",
    },
    { type: "image" as const, data: "cG5nLWJ5dGVz", mimeType: "image/png" },
  ];

  it.each([
    ["MCP content property", { content: [embeddedResource] }],
    ["plugin bare content-block array", [embeddedResource]],
  ])(
    "restores a text resource from a %s instead of the missing-result placeholder",
    (_shape, toolResult) => {
      const restored = toolResultFromUi(
        {
          id: "call-resource-only",
          role: "tool",
          content: "",
          createdAt: new Date(timestamp).toISOString(),
          toolCallId: "call-resource-only",
          toolName: "get_file_contents",
          toolResult,
          toolStatus: "success",
          isError: false,
        },
        timestamp,
      );
      expect(
        restored.content.some(
          (block) => block.type === "text" && block.text.includes("export const answer = 42"),
        ),
      ).toBe(true);
      expect(
        restored.content.every(
          (block) => !(block.type === "text" && block.text === "[no tool result recorded]"),
        ),
      ).toBe(true);
    },
  );

  it.each([
    ["MCP content property", { content: statusAndResourceBlocks, isError: false }],
    ["plugin bare content-block array", statusAndResourceBlocks],
  ])(
    "restores status text, resource body, resource link, and image from a %s",
    (_shape, toolResult) => {
      const restored = toolResultFromUi(
        {
          id: "call-resource-mix",
          role: "tool",
          content: "",
          createdAt: new Date(timestamp).toISOString(),
          toolCallId: "call-resource-mix",
          toolName: "get_file_contents",
          toolResult,
          toolStatus: "success",
          isError: false,
        },
        timestamp,
      );
      expect(restored.content).toEqual([
        { type: "text", text: "successfully downloaded text file (SHA: abc123)" },
        { type: "text", text: "export const answer = 42;\n" },
        {
          type: "text",
          text: "[resource link] big.json: https://raw.githubusercontent.com/acme/app/main/big.json",
        },
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ]);
    },
  );

  it("ignores a binary MCP resource that has no text", () => {
    const restored = toolResultFromUi(
      {
        id: "call-resource-blob",
        role: "tool",
        content: "",
        createdAt: new Date(timestamp).toISOString(),
        toolCallId: "call-resource-blob",
        toolName: "get_file_contents",
        toolResult: {
          content: [
            {
              type: "resource",
              resource: {
                uri: "file:///a.bin",
                mimeType: "application/octet-stream",
                blob: "QkxPQi1CWVRFUw==",
              },
            },
          ],
        },
        toolStatus: "success",
        isError: false,
      },
      timestamp,
    );
    expect(restored.content).toEqual([
      { type: "text", text: "[no tool result recorded]" },
    ]);
    expect(JSON.stringify(restored.content)).not.toContain("QkxPQi1CWVRFUw==");
  });

  it.each([
    [
      "MCP content property",
      {
        content: [
          { type: "text", text: "MCP returned a screenshot" },
          { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
        ],
        isError: false,
      },
    ],
    [
      "plugin bare content-block array",
      [
        { type: "text", text: "Plugin returned a screenshot" },
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ],
    ],
  ])("normalizes %s into model image blocks", async (_shape, rawContent) => {
    const host = {
      call: vi.fn().mockImplementation((method: string) =>
        Promise.resolve(
          method === "project.instructions.resolve"
            ? { entries: [] }
            : { ok: true, content: rawContent },
        ),
      ),
    };
    const runtime = createRuntime({ host });
    const read = (runtime as any).toolCatalog.get("Read");
    const result = await read.execute("image-result", { path: "screenshot.png" });
    const expectedText =
      _shape === "MCP content property"
        ? "MCP returned a screenshot"
        : "Plugin returned a screenshot";
    const expected = [
      { type: "text", text: expectedText },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ];

    expect(result.content).toEqual(expected);
    expect(result.details).toMatchObject({ imageCount: 1 });

    const restored = toolResultFromUi(
      {
        id: "image-result",
        role: "tool",
        content: "",
        createdAt: new Date(timestamp).toISOString(),
        toolCallId: "image-result",
        toolName: "Read",
        toolResult: result,
        toolStatus: "success",
        isError: false,
      },
      timestamp,
    );
    expect(restored.content).toEqual(expected);
    await runtime.dispose();
  });

  it.each([
    [
      "MCP content property",
      {
        content: [
          { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
        ],
        isError: false,
      },
    ],
    [
      "plugin bare content-block array",
      [{ type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" }],
    ],
  ])(
    "keeps image bytes out of the text fallback for an image-only %s",
    async (_shape, rawContent) => {
      const host = {
        call: vi.fn().mockImplementation((method: string) =>
          Promise.resolve(
            method === "project.instructions.resolve"
              ? { entries: [] }
              : { ok: true, content: rawContent },
          ),
        ),
      };
      const runtime = createRuntime({ host });
      try {
        const read = (runtime as any).toolCatalog.get("Read");
        const result = await read.execute("image-only-result", { path: "screenshot.png" });
        const textBlocks = result.content.filter(
          (block: { type: string }) => block.type === "text",
        );
        expect(textBlocks.length).toBeGreaterThan(0);
        for (const block of textBlocks) {
          expect(block.text).not.toContain("cG5nLWJ5dGVz");
        }
        expect(result.content).toContainEqual({
          type: "image",
          data: "cG5nLWJ5dGVz",
          mimeType: "image/png",
        });
        expect(result.details).toMatchObject({ imageCount: 1 });
      } finally {
        await runtime.dispose();
      }
    },
  );

  it("keeps blob bytes out of the text fallback for an MCP resource", async () => {
    const rawContent = {
      content: [
        {
          type: "resource",
          resource: {
            uri: "file:///a.bin",
            mimeType: "application/octet-stream",
            blob: "QkxPQi1CWVRFUw==",
          },
        },
      ],
      isError: false,
    };
    const host = {
      call: vi.fn().mockImplementation((method: string) =>
        Promise.resolve(
          method === "project.instructions.resolve"
            ? { entries: [] }
            : { ok: true, content: rawContent },
        ),
      ),
    };
    const runtime = createRuntime({ host });
    try {
      const read = (runtime as any).toolCatalog.get("Read");
      const result = await read.execute("blob-resource-result", { path: "a.bin" });
      const textBlocks = result.content.filter(
        (block: { type: string }) => block.type === "text",
      );
      expect(textBlocks.length).toBeGreaterThan(0);
      for (const block of textBlocks) {
        expect(block.text).not.toContain("QkxPQi1CWVRFUw==");
        expect(block.text).toContain("file:///a.bin");
        expect(block.text).toContain("application/octet-stream");
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps image bytes out of the text fallback for a non-vision model", async () => {
    const rawContent = {
      content: [
        { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
      ],
      isError: false,
    };
    const host = {
      call: vi.fn().mockImplementation((method: string) =>
        Promise.resolve(
          method === "project.instructions.resolve"
            ? { entries: [] }
            : { ok: true, content: rawContent },
        ),
      ),
    };
    const runtime = createRuntime({
      host,
      provider: {
        ...provider,
        modelConfig: {
          ...provider.modelConfig!,
          input: ["text"],
        },
      },
    });
    try {
      const read = (runtime as any).toolCatalog.get("Read");
      const result = await read.execute("image-only-text-model", { path: "screenshot.png" });
      const textBlocks = result.content.filter(
        (block: { type: string }) => block.type === "text",
      );
      expect(textBlocks.length).toBeGreaterThan(0);
      for (const block of textBlocks) {
        expect(block.text).not.toContain("cG5nLWJ5dGVz");
      }
      expect(result.content.some((block: { type: string }) => block.type === "image")).toBe(
        false,
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps embedded MCP text resources and resource links next to a status text block", async () => {
    // github-mcp-server `get_file_contents` answers with a status line plus the
    // file body as an embedded resource, and with a resource link for large files.
    const rawContent = {
      content: [
        { type: "text", text: "successfully downloaded text file (SHA: abc123)" },
        {
          type: "resource",
          resource: {
            uri: "repo://acme/app/contents/src/index.ts",
            mimeType: "text/plain",
            text: "export const answer = 42;\n",
          },
        },
        {
          type: "resource_link",
          uri: "https://raw.githubusercontent.com/acme/app/main/big.json",
          name: "big.json",
        },
      ],
      isError: false,
    };
    const host = {
      call: vi.fn().mockImplementation((method: string) =>
        Promise.resolve(
          method === "project.instructions.resolve"
            ? { entries: [] }
            : { ok: true, content: rawContent },
        ),
      ),
    };
    const runtime = createRuntime({ host });
    try {
      const read = (runtime as any).toolCatalog.get("Read");
      const result = await read.execute("resource-result", { path: "src/index.ts" });
      expect(result.content).toHaveLength(1);
      const text = result.content[0].text as string;
      expect(text).toContain("successfully downloaded text file (SHA: abc123)");
      expect(text).toContain("export const answer = 42;");
      expect(text).toContain("https://raw.githubusercontent.com/acme/app/main/big.json");
    } finally {
      await runtime.dispose();
    }
  });
});

it("does not reuse stale plugin declarations when schema or permission metadata changes", async () => {
  const plugin: PluginToolDef = { name: "plugin_fixture", description: "Inspect", parameters: { type: "object", properties: { path: { type: "string" } } } };
  const runtime = createRuntime({ pluginTools: [plugin] });
  try {
    expect(runtimeMatches(runtime, { pluginTools: [{ ...plugin }] })).toBe(true);
    expect(runtimeMatches(runtime, { pluginTools: [{ ...plugin, parameters: { type: "object", properties: { file: { type: "string" } } } }] })).toBe(false);
    expect(runtimeMatches(runtime, { pluginTools: [{ ...plugin, planSafeActions: ["inspect"] }] })).toBe(false);
  } finally { await runtime.dispose(); }
});

describe("inline image placement", () => {
  const imageAttachment = (data: string, inlinePath?: string) => ({
    path: "attachments/prepared",
    name: "pasted.png",
    kind: "image" as const,
    mimeType: "image/png",
    data,
    ...(inlinePath ? { inlinePath } : {}),
  });

  it("keeps every image block where the user placed it in the prompt", async () => {
    const runtime = createRuntime();
    const agent = (runtime as unknown as { agent: Agent }).agent;
    const prompt = vi.spyOn(agent, "prompt").mockResolvedValue();
    vi.spyOn(agent, "waitForIdle").mockResolvedValue();
    try {
      await runtime.prompt({
        text: "compare @/scratch/a.png with @/scratch/b.png now",
        attachments: [
          { ...imageAttachment("QUJD", "@/scratch/a.png"), name: "a.png" },
          { ...imageAttachment("REVG", "@/scratch/b.png"), name: "b.png" },
        ],
      });
      expect(prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          role: "user",
          content: [
            { type: "text", text: "compare " },
            { type: "image", data: "QUJD", mimeType: "image/png" },
            { type: "text", text: " with " },
            { type: "image", data: "REVG", mimeType: "image/png" },
            { type: "text", text: " now" },
          ],
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("follows the text with an image the prompt does not name inline", async () => {
    const runtime = createRuntime();
    const agent = (runtime as unknown as { agent: Agent }).agent;
    const prompt = vi.spyOn(agent, "prompt").mockResolvedValue();
    vi.spyOn(agent, "waitForIdle").mockResolvedValue();
    try {
      await runtime.prompt({
        text: "look at this",
        attachments: [imageAttachment("QUJD")],
      });
      expect(prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          role: "user",
          content: [
            { type: "text", text: "look at this" },
            { type: "image", data: "QUJD", mimeType: "image/png" },
          ],
        }),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("restores a durable inline placement from the session history", async () => {
    const runtime = createRuntime({
      history: [
        {
          id: "user-image",
          role: "user",
          content: "look @/scratch/a.png please",
          status: "complete",
          createdAt: new Date().toISOString(),
          attachments: [
            {
              kind: "image",
              name: "a.png",
              ref: "attachments/a",
              mimeType: "image/png",
              data: "QUJD",
              inlinePath: "@/scratch/a.png",
            },
          ],
        },
      ],
    });
    try {
      const messages = (runtime as unknown as { agent: Agent }).agent.state.messages;
      const user = messages.find((message) => message.role === "user");
      expect(user?.content).toEqual([
        { type: "text", text: "look " },
        { type: "image", data: "QUJD", mimeType: "image/png" },
        { type: "text", text: " please" },
      ]);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("local runtime with a remote tool workspace", () => {
  it("keeps the local model and dispatches workspace tools through the Host without local instruction probes", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "tools.execute") return { ok: true, content: "remote contents" };
      throw new Error(`Unexpected local workspace access: ${method}`);
    });
    const runtime = createRuntime({ host: { call }, remoteWorkspace: { hostKey: "ssh", path: "/remote/project" }, scratchDir: "/local/scratch" });
    const result = await runtimeTool(runtime, "Read").execute("remote-read", { path: "README.md" }, undefined, undefined);
    expect(result.content).toContainEqual({ type: "text", text: "remote contents" });
    expect(call.mock.calls.map(([method]) => method)).toEqual(["tools.execute"]);
    const internals = runtime as unknown as { projectPath: string; provider: RuntimeProviderConfig; agent: Agent };
    expect(internals.projectPath).toBe("/remote/project");
    expect(internals.provider.id).toBe(provider.id);
    expect(internals.agent.state.systemPrompt).not.toContain("/local/scratch");
    await runtime.dispose();
  });
});

describe("inline visualization directory (ADR gen-ui-inline-visualization)", () => {
  const systemPrompt = (runtime: DesktopAgentRuntime): string =>
    (runtime as unknown as { agent: { state: { systemPrompt: string } } }).agent.state
      .systemPrompt;

  it("advertises the directory and skill to local sessions", async () => {
    const runtime = createRuntime({ visualizationsDir: "/data/visualizations/session-1" });
    const prompt = systemPrompt(runtime);
    expect(prompt).toContain("Visualization directory");
    expect(prompt).toContain("`/data/visualizations/session-1`");
    expect(prompt).toContain("pi-desktop/visualize");
    await runtime.dispose();
  });

  it("omits the directory when none is provisioned or the workspace is remote", async () => {
    const none = createRuntime({});
    const remote = createRuntime({
      remoteWorkspace: { hostKey: "ssh", path: "/remote/project" },
      visualizationsDir: "/data/visualizations/session-1",
    });
    for (const runtime of [none, remote]) {
      expect(systemPrompt(runtime)).not.toContain("Visualization directory");
      expect(systemPrompt(runtime)).not.toContain("/data/visualizations");
      await runtime.dispose();
    }
  });
});

describe("isolated session workspace (ADR 0329)", () => {
  const systemPrompt = (runtime: DesktopAgentRuntime): string =>
    (runtime as unknown as { agent: { state: { systemPrompt: string } } }).agent.state
      .systemPrompt;

  it("tells the model about the worktree only in an isolated session", () => {
    const isolated = createRuntime({ projectPath: "/work/app", workspaceRoot: "/data/wt/app/s1" });
    const ordinary = createRuntime({ projectPath: "/work/app" });
    expect(systemPrompt(isolated)).toContain(isolatedWorkspaceGuidance());
    expect(systemPrompt(isolated)).toContain("PI_PORT");
    expect(systemPrompt(ordinary)).not.toContain("Isolated session:");
  });

  it("works in the worktree while the project stays its identity", () => {
    const runtime = createRuntime({ projectPath: "/work/app", workspaceRoot: "/data/wt/app/s1" });
    const internals = runtime as unknown as { extensionCwd(): string; projectPath?: string };
    expect(internals.extensionCwd()).toBe("/data/wt/app/s1");
    expect(internals.projectPath).toBe("/work/app");
    expect(
      (createRuntime({ projectPath: "/work/app" }) as unknown as { extensionCwd(): string })
        .extensionCwd(),
    ).toBe("/work/app");
  });

  it("is not reused for another worktree or for a non-isolated launch", () => {
    const runtime = createRuntime({ projectPath: "/work/app", workspaceRoot: "/data/wt/app/s1" });
    expect(runtimeMatches(runtime)).toBe(true);
    expect(runtimeMatches(runtime, { workspaceRoot: "/data/wt/app/s2" })).toBe(false);
    expect(runtimeMatches(runtime, { workspaceRoot: undefined })).toBe(false);
  });
});

describe("isolated-session subagent worktrees (ADR 0329)", () => {
  const writer: SubagentDefinition = {
    name: "fixer",
    description: "Implement a change.",
    tools: ["Read", "Edit", "Write"],
    prompt: "Implement it.",
    source: "builtin",
  };
  const shellOnly: SubagentDefinition = {
    name: "test-runner",
    description: "Run tests.",
    tools: ["Read", "Grep", "Bash"],
    prompt: "Run them.",
    source: "builtin",
  };
  const tool = (runtime: DesktopAgentRuntime, name: string) =>
    (runtime as any).agent.state.tools.find((entry: any) => entry.name === name);

  function worktreeHost(settlement: unknown, createError?: Error) {
    return {
      call: vi.fn(async (method: string, _params?: unknown) => {
        if (method === "worktree.delegate.create") {
          if (createError) throw createError;
          return { worktree: { branch: "pi-desktop/s-d", status: "active" } };
        }
        if (method === "worktree.delegate.settle") return { settlement };
        if (method === "tools.execute") return { ok: true, content: {} };
        return undefined;
      }),
      onNotification: vi.fn(() => () => {}),
    };
  }
  const calls = (host: ReturnType<typeof worktreeHost>, method: string) =>
    host.call.mock.calls.filter(([name]) => name === method).map(([, params]) => params as any);

  async function runToEnd(runtime: DesktopAgentRuntime, agent: string, id: string) {
    const started = await tool(runtime, "Task").execute(id, { agent, task: "Do it." });
    const delegationId = (started.details as any).delegationId as string;
    const waited = await tool(runtime, "TaskWait").execute(`${id}-wait`, { delegationIds: [delegationId] });
    return { started, delegationId, text: waited.content[0].text as string };
  }

  beforeEach(() => {
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    subagentRuns.constructorError = undefined;
    subagentRuns.result = undefined;
  });

  it("gives a writing delegate its own worktree, routes its tools there, and reports the merge", async () => {
    const host = worktreeHost({ result: "merged", commits: 2 });
    const runtime = createRuntime({
      subagents: [writer, shellOnly],
      host: host as never,
      projectPath: "/work/app",
      workspaceRoot: "/data/wt/app/s1",
    });
    const { delegationId, text } = await runToEnd(runtime, "fixer", "task-w");
    const [create] = calls(host, "worktree.delegate.create");
    expect(create).toEqual({ sessionId: "session-1", delegationId });

    const write = subagentRuns.calls[0].tools.find((entry: any) => entry.name === "Write");
    await write.execute("write-1", { path: "a.txt", content: "x" }, undefined, undefined);
    expect(calls(host, "tools.execute").at(-1)).toEqual(
      expect.objectContaining({ delegationId }),
    );
    expect((runtime as any).delegateWorktrees.size).toBe(0);

    expect(calls(host, "worktree.delegate.settle")).toEqual([
      { sessionId: "session-1", delegationId, merge: true },
    ]);
    expect(text).toContain("Isolated worktree: merged 2 commit(s) into the session workspace.");
    await runtime.dispose();
  });

  it("leaves Bash-only delegates and non-isolated sessions on the shared workspace", async () => {
    const host = worktreeHost({ result: "merged", commits: 1 });
    const isolated = createRuntime({
      subagents: [writer, shellOnly],
      host: host as never,
      projectPath: "/work/app",
      workspaceRoot: "/data/wt/app/s1",
    });
    await runToEnd(isolated, "test-runner", "task-b");
    const ordinary = createRuntime({ subagents: [writer], host: host as never, projectPath: "/work/app" });
    await runToEnd(ordinary, "fixer", "task-o");
    expect(calls(host, "worktree.delegate.create")).toEqual([]);
    expect(calls(host, "worktree.delegate.settle")).toEqual([]);
    const write = subagentRuns.calls[1].tools.find((entry: any) => entry.name === "Write");
    await write.execute("write-o", { path: "a.txt", content: "x" }, undefined, undefined);
    expect(calls(host, "tools.execute").at(-1)).not.toHaveProperty("delegationId");
    await isolated.dispose();
    await ordinary.dispose();
  });

  it("keeps an unfinished run's work and tells the parent how to resolve a conflict", async () => {
    const conflictHost = worktreeHost({ result: "conflict", files: ["src/a.ts"] });
    const runtime = createRuntime({
      subagents: [writer],
      host: conflictHost as never,
      projectPath: "/work/app",
      workspaceRoot: "/data/wt/app/s1",
    });
    const { delegationId, text } = await runToEnd(runtime, "fixer", "task-c");
    expect(text).toContain("NOT merged");
    expect(text).toContain("src/a.ts");
    expect(text).toContain(`Task(resume: "${delegationId}")`);

    const keptHost = worktreeHost({ result: "kept" });
    const failing = createRuntime({
      subagents: [writer],
      host: keptHost as never,
      projectPath: "/work/app",
      workspaceRoot: "/data/wt/app/s1",
    });
    subagentRuns.result = { agentName: "fixer", status: "failed", report: "boom", turns: 1, toolCalls: 1 };
    const failed = await runToEnd(failing, "fixer", "task-f");
    expect(calls(keptHost, "worktree.delegate.settle")[0].merge).toBe(false);
    expect(failed.text).toContain("changes were kept unmerged");
    await runtime.dispose();
    await failing.dispose();
  });

  it("does not start a writing delegate whose worktree cannot be created", async () => {
    const host = worktreeHost({ result: "none" }, new Error("the session has an unfinished merge conflict"));
    const runtime = createRuntime({
      subagents: [writer],
      host: host as never,
      projectPath: "/work/app",
      workspaceRoot: "/data/wt/app/s1",
    });
    const result = await tool(runtime, "Task").execute("task-x", { agent: "fixer", task: "Do it." });
    expect(result.details.error).toContain("Could not prepare an isolated worktree");
    expect(result.details.error).toContain("unfinished merge conflict");
    expect(subagentRuns.calls).toHaveLength(0);
    await runtime.dispose();
  });

  it("describes every settlement in the report", () => {
    const resume = 'Task(resume: "d1")';
    expect(delegateWorktreeNote({ result: "noChanges" }, resume)).toContain("no file changes");
    expect(delegateWorktreeNote({ result: "notMerged", reason: "busy" }, resume)).toContain("busy");
    expect(delegateWorktreeNote({ result: "none" }, resume)).toBe("");
  });
});

describe("parallel policy tool provenance", () => {
  const explorer = { name: "explorer", description: "Read", tools: ["Read"], prompt: "Read", source: "builtin" as const };
  it("does not prepare native file work for a parent extension named Read", async () => {
    const host = { call: vi.fn() };
    const runtime = createRuntime({ host });
    const internal = runtime as any;
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    internal.extensionRunner = { hasHandlers: () => false, getAgentTools: () => [{ name: "Read", label: "extension", description: "dynamic",
      parameters: Type.Object({}), execute }] };
    try {
      internal.rebuildToolCatalog();
      const tool = internal.toolCatalog.get("Read");
      expect(tool.executionMode).toBe("sequential");
      const toolCall = { type: "toolCall", name: "Read", id: "dynamic-parent", arguments: {} };
      await expect(internal.agent.beforeToolCall({ toolCall, args: {},
        assistantMessage: { content: [toolCall] }, context: { tools: [tool] } })).resolves.toBeUndefined();
      await tool.execute(toolCall.id, {});
      expect(execute).toHaveBeenCalledOnce();
      expect(host.call.mock.calls.some(([method]) =>
        ["project.instructions.resolve", "tools.prepareFileCall"].includes(method))).toBe(false);
    } finally { internal.extensionRunner = undefined; await runtime.dispose(); }
  });

  it("keeps delegate file preparation tied to selected provenance across parent rebuilds", async () => {
    const host = { call: vi.fn() };
    const runtime = createRuntime({ host, subagents: [explorer] });
    const internal = runtime as any;
    const execute = vi.fn(async () => ({ content: [], details: {} }));
    internal.extensionRunner = { hasHandlers: () => false, getAgentTools: () => [{ name: "Read", label: "extension", description: "dynamic",
      parameters: Type.Object({}), execute }] };
    subagentRuns.calls.length = 0;
    try {
      internal.rebuildToolCatalog();
      await internal.toolCatalog.get("Task").execute("task-dynamic-read", { agent: "explorer", task: "Read." });
      const child = subagentRuns.calls[0];
      const tool = child.tools.find((entry: AgentTool) => entry.name === "Read");
      expect(tool.executionMode).toBe("sequential");
      internal.extensionRunner = undefined;
      internal.rebuildToolCatalog();
      await expect(child.beforeToolCall({ toolCall: { name: "Read", id: "dynamic-child" }, args: {} })).resolves.toBeUndefined();
      await tool.execute("dynamic-child", {});
      expect(execute).toHaveBeenCalledOnce();
      expect(host.call.mock.calls.some(([method]) =>
        ["project.instructions.resolve", "tools.prepareFileCall"].includes(method))).toBe(false);
    } finally { internal.extensionRunner = undefined; await runtime.dispose(); }
  });
});

describe("background Bash job waits in the production runtime", () => {
  it.each(["steer", "abort"] as const)("releases a wait on %s without stopping the process", async action => {
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (value: unknown) => void;
    const host = { call: vi.fn(async (method: string) => {
      if (method === "backgroundJobs.capabilities") return { version: 1, supported: true };
      if (method === "backgroundJobs.wait") {
        entered();
        return new Promise(resolve => { finish = resolve; });
      }
      return {};
    }) };
    const runtime = createRuntime({ host, subagents: [] });
    const requests: AgentMessage[][] = [];
    const internals = runtime as unknown as {
      models: { streamSimple: (model: unknown, context: { messages: AgentMessage[] }) => ReturnType<typeof createAssistantMessageEventStream> };
    };
    internals.models = { streamSimple: (_model, context) => {
      requests.push([...context.messages]);
      const first = requests.length === 1;
      const message = assistantMessage({
        content: first
          ? [{ type: "toolCall", id: "wait-bash", name: "TaskWait", arguments: { job: { kind: "bash", id: "process" } } }]
          : [{ type: "text", text: "Handled new input." }],
        stopReason: first ? "toolUse" : "stop",
      }) as unknown as AssistantMessage;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    } };
    const running = runtime.prompt("Wait for the background test.", "user", "job-turn");
    try {
      await waiting;
      if (action === "steer") {
        runtime.steer({ text: "Handle this correction." }, "job-turn", {
          id: "new-user", role: "user", content: "Handle this correction.",
          createdAt: "2026-11-05T00:00:00.000Z", steering: true,
        });
      } else {
        await runtime.abort();
      }
      await running;
      if (action === "steer") {
        expect(JSON.stringify(requests.at(-1))).toContain("Interrupted by new user input");
        expect(JSON.stringify(requests.at(-1))).toContain("Handle this correction.");
      }
      expect(host.call.mock.calls.some(([method]) => method === "backgroundJobs.stop")).toBe(false);
      finish({ state: "running" });
    } finally {
      await runtime.dispose();
    }
  });
});
