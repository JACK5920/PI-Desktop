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

describe("DesktopAgentRuntime configuration matching", () => {
  // #1948: a bool leaves "why did my cache reset" unanswerable. The field name
  // is the diagnostic.
  it("firstMismatch names the field that changed", async () => {
    const runtime = createRuntime({ projectMemory: "Use the staging database." });
    expect(runtimeFirstMismatch(runtime)).toBeNull();
    expect(
      runtimeFirstMismatch(runtime, { projectMemory: "Use the production database." }),
    ).toBe("projectMemory");
    expect(runtimeFirstMismatch(runtime, { mode: "plan" })).toBe("mode");
    await runtime.dispose();
  });

  it("firstMismatch names the provider field, including a refreshed key", async () => {
    const runtime = createRuntime();
    const refreshedProvider = {
      ...(runtime as any).provider,
      apiKey: "sk-refreshed",
    };
    expect(runtimeFirstMismatch(runtime, { provider: refreshedProvider })).toBe(
      "provider.apiKey",
    );
    const otherModel = {
      ...(runtime as any).provider,
      modelId: "other-model",
    };
    expect(runtimeFirstMismatch(runtime, { provider: otherModel })).toBe(
      "provider.modelId",
    );
    await runtime.dispose();
  });

  it("a disposed runtime reports itself instead of a field", async () => {
    const runtime = createRuntime();
    await runtime.dispose();
    expect(runtimeFirstMismatch(runtime)).toBe("disposed");
  });
});

describe("DesktopAgentRuntime configuration matching", () => {
  it("retires an idle runtime when project memory changes", async () => {
    const runtime = createRuntime({ projectMemory: "Use the staging database." });
    expect(runtimeMatches(runtime, { projectMemory: "Use the staging database." })).toBe(true);
    expect(runtimeMatches(runtime, { projectMemory: "Use the production database." })).toBe(false);
    await runtime.dispose();
  });

  it("accepts no-auth providers and reuses only an exact pi configuration", async () => {
    const runtime = createRuntime();

    expect(runtimeMatches(runtime)).toBe(true);
    expect(runtimeMatches(runtime, { mode: "plan" })).toBe(false);
    expect(
      runtimeMatches(runtime, {
        provider: { ...provider, authKind: "api_key" },
      }),
    ).toBe(false);
    expect(
      runtimeMatches(runtime, {
        provider: { ...provider, modelId: "another-model" },
      }),
    ).toBe(false);
    expect(runtimeMatches(runtime, { thinkingLevel: "high" })).toBe(false);

    await runtime.dispose();
  });

  it("stops once at a successful finishTurn boundary and lets errors settle", async () => {
    const runtime = createRuntime();
    const agent = (runtime as any).agent;
    agent.state.isStreaming = true;

    expect(runtime.requestGracefulStop()).toEqual({ requested: true });
    expect(await agent.finishTurn({ message: { stopReason: "error" } })).toBeUndefined();
    expect(await agent.finishTurn({ message: { stopReason: "aborted" } })).toBeUndefined();
    expect(await agent.finishTurn({ message: { stopReason: "stop" } })).toEqual({ action: "end" });
    expect(await agent.finishTurn({ message: { stopReason: "stop" } })).toBeUndefined();

    agent.state.isStreaming = false;
    expect(runtime.requestGracefulStop()).toEqual({ requested: false });
    await runtime.dispose();
  });

  it("keeps a vendor-account runtime across turns despite a fresh auth resolver", async () => {
    // The sidecar injects a new `resolveAuth` closure on every launch. If that
    // counted as a configuration change, an OAuth session would rebuild its
    // runtime — and lose its warm state — once per turn.
    const oauthProvider: RuntimeProviderConfig = {
      ...provider,
      apiKey: "",
      authKind: "oauth",
      resolveAuth: async () => ({ apiKey: "token-turn-1" }),
    };
    const runtime = createRuntime({ provider: oauthProvider });

    expect(
      runtimeMatches(runtime, {
        provider: {
          ...oauthProvider,
          resolveAuth: async () => ({ apiKey: "token-turn-2" }),
        },
      }),
    ).toBe(true);
    // Everything else about the row still has to match.
    expect(
      runtimeMatches(runtime, {
        provider: { ...oauthProvider, modelId: "another-model" },
      }),
    ).toBe(false);
    expect(
      runtimeMatches(runtime, {
        provider: { ...oauthProvider, headers: { "User-Agent": "Custom/1" } },
      }),
    ).toBe(false);

    await runtime.dispose();
  });

  it("guides mutation tools away from patch repair loops", async () => {
    const runtime = createRuntime();
    const prompt = (runtime as any).agent.state.systemPrompt as string;

    expect(prompt).toContain("hand-edited unified-diff files");
    expect(prompt).toContain("Do not use shell apply_patch, git apply, patch");
    expect(prompt).toContain("Never modify the same path concurrently");
    expect(prompt).toContain("After three failed edit attempts on the same path");

    const edit = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Edit",
    );
    expect(edit.description).toContain("never old_string");
    expect(edit.description).toContain("same path concurrently");
    expect(edit.description).toContain("PUT N.=M:");
    expect(edit.description).toContain("PUT 48.=48:");
    expect(edit.description).toContain("followed by + rows is invalid");
    expect(edit.description).toContain("classify the error");
    expect(edit.parameters.properties.ops.description).toContain(
      "PUT 48.=48:",
    );
    expect(edit.parameters.properties).toEqual(
      expect.objectContaining({
        tag: expect.any(Object),
        ops: expect.any(Object),
      }),
    );

    await runtime.dispose();
  });

  it("requires visible progress updates and the user's language", async () => {
    const runtime = createRuntime();
    const prompt = (runtime as any).agent.state.systemPrompt as string;

    expect(prompt).toContain("Answer in the user's language");
    expect(prompt).toContain("Keep the user informed during long work");
    expect(prompt).toContain(
      "The final response must state the outcome, verification, and remaining blockers",
    );
    expect(prompt).toContain("Resolve recoverable blockers yourself");

    await runtime.dispose();
  });

  it("provides ToolSearch so deferred tools can be activated on demand", async () => {
    const runtime = createRuntime();
    const tools = (runtime as any).agent.state.tools as Array<any>;
    const toolSearch = tools.find((tool: any) => tool.name === "ToolSearch");

    expect(toolSearch).toBeDefined();
    expect(toolSearch.description).toContain("on-demand tool");

    await runtime.dispose();
  });

  it("exposes bounded, scopeable search parameters to the model", async () => {
    const runtime = createRuntime({ mode: "chat" });
    const tools = (runtime as any).agent.state.tools as Array<any>;
    const byName = (name: string) => tools.find((tool) => tool.name === name);

    expect(byName("Read").parameters.properties).toEqual(
      expect.objectContaining({ offset: expect.any(Object), limit: expect.any(Object) }),
    );
    expect(byName("Glob").parameters.properties).toEqual(
      expect.objectContaining({ path: expect.any(Object), limit: expect.any(Object) }),
    );
    expect(byName("Grep").parameters.properties).toEqual(
      expect.objectContaining({
        path: expect.any(Object),
        include: expect.any(Object),
        outputMode: expect.any(Object),
        headLimit: expect.any(Object),
      }),
    );
    expect(byName("Grep").parameters.properties.outputMode.anyOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ const: "filesWithMatches" }),
        expect.objectContaining({ const: "count" }),
      ]),
    );
    expect(byName("Read").description).toContain("never a directory");
    expect(byName("Read").description).toContain(
      "truncated` is true only when this window was cut short",
    );
    expect(byName("Read").parameters.properties.limit.description).toContain(
      "defaults to 2000",
    );
    expect(byName("Read").parameters.properties.path.description).toContain(
      "Existing regular file only",
    );
    expect(byName("Glob").parameters.properties.path.description).toContain(
      "Directory to search",
    );
    expect(byName("Grep").description).toContain(
      "one file or a directory tree",
    );
    expect(byName("Grep").parameters.properties.path.description).toContain(
      "File or directory to search",
    );

    await runtime.dispose();
  });

  it("recognizes a tool call leaked into assistant text", () => {
    expect(
      looksLikePseudoToolCall(
        'to=multi_tool_use.parallel code:{"tool_uses":[{"recipient_name":"functions.Read"}]}',
      ),
    ).toBe(true);
    expect(looksLikePseudoToolCall('{"tool_uses": [{"recipient_name": "x"}]}')).toBe(
      true,
    );
    expect(
      looksLikePseudoToolCall("I will read the file and then run the tests."),
    ).toBe(false);
  });

  it("preserves host failure diagnostics while marking the agent tool result", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 7, stderr: "diagnostic" },
      }),
    };
    const runtime = createRuntime({ host });
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );

    const result = await bash.execute("tool-failed", { command: "exit 7" });

    expect(result.details).toEqual({ exitCode: 7, stderr: "diagnostic" });
    expect(result.content[0].text).toContain('"exitCode": 7');
    await expect(
      (runtime as any).agent.afterToolCall({ toolCall: { id: "tool-failed" } }),
    ).resolves.toEqual({ isError: true });
    expect((runtime as any).failedHostToolCalls.size).toBe(0);

    await runtime.dispose();
  });

  it("terminates a repeated Edit mismatch on the third failed attempt", async () => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue({
          ok: false,
          isError: true,
          errorCode: "TOOL_FAILED",
          content: { error: "tag does not hash the live file" },
        }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const edit = agent.state.tools.find((tool: any) => tool.name === "Edit");
    const args = {
      path: "src/example.ts",
      tag: "ABCD",
      ops: "PUT 1.=1:\n+fresh\n",
    };

    const first = await edit.execute("edit-1", args);
    await expect(
      agent.afterToolCall({ toolCall: { id: "edit-1" } }),
    ).resolves.toEqual({ isError: true });
    expect(first.terminate).toBeUndefined();

    const second = await edit.execute("edit-2", args);
    expect(second.terminate).toBeUndefined();
    await expect(
      agent.afterToolCall({ toolCall: { id: "edit-2" } }),
    ).resolves.toEqual({ isError: true });

    const third = await edit.execute("edit-3", args);
    expect(third.terminate).toBe(true);
    await expect(
      agent.afterToolCall({ toolCall: { id: "edit-3" } }),
    ).resolves.toEqual({ isError: true, terminate: true });

    await runtime.dispose();
  });

  it.each(["lexical", "directory-link", ...(process.platform === "win32" ? ["windows-case"] : [])])(
    "shares Edit failure counts across %s file aliases", async (aliasKind) => {
      const root = await mkdtemp(join(tmpdir(), "pi-edit-identity-"));
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src", "example.ts"), "original\n");
      let aliases = ["src/example.ts", "src/./example.ts", join(root, "src", "..", "src", "example.ts")];
      if (aliasKind === "directory-link") {
        await symlink(join(root, "src"), join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
        aliases = ["src/example.ts", "linked/example.ts", join(root, "linked", "example.ts")];
      } else if (aliasKind === "windows-case") {
        aliases = ["src/example.ts", "SRC/EXAMPLE.TS", join(root, "SRC", "example.ts")];
      }
      const host = { call: vi.fn(async (method: string, _params?: unknown) => method === "tools.execute"
        ? { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} }
        : undefined) };
      const runtime = createRuntime({ host, projectPath: root });
      const edit = runtimeTool(runtime, "Edit");
      try {
        for (const [index, path] of aliases.entries()) {
          const result = await edit.execute(`alias-${index}`, { path, tag: "ABCD", ops: "bad ops" });
          expect(result.terminate).toBe(index === 2 ? true : undefined);
        }
        // Bookkeeping must not rewrite arguments or replace Host authority.
        expect(host.call.mock.calls.filter(([method]) => method === "tools.execute").map(([, params]) => (params as { args: { path: string } }).args.path)).toEqual(aliases);
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("shares recoverable Edit grace across file aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-edit-grace-"));
    await writeFile(join(root, "example.ts"), "original\n");
    const host = { call: vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: false, isError: true, errorCode: "EDIT_TAG_MISMATCH", content: {} }
      : undefined) };
    const runtime = createRuntime({ host, projectPath: root });
    const edit = runtimeTool(runtime, "Edit");
    try {
      const aliases = ["example.ts", "./example.ts", join(root, "example.ts"), "sub/../example.ts"];
      for (const [index, path] of aliases.entries()) {
        const result = await edit.execute(`grace-${index}`, { path, tag: "ABCD", ops: "PUT 1.=1:\n+fresh" });
        expect(result.terminate).toBe(index === 3 ? true : undefined);
      }
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["Edit", "Write"])("clears alias failure counts and graces after successful %s", async (toolName) => {
    const root = await mkdtemp(join(tmpdir(), "pi-edit-reset-"));
    await writeFile(join(root, "example.ts"), "original\n");
    let callIndex = 0;
    const host = { call: vi.fn(async (method: string) => {
      if (method !== "tools.execute") return undefined;
      return ++callIndex === 4
        ? { ok: true, content: { tag: "CDEF" } }
        : { ok: false, isError: true, errorCode: "EDIT_TAG_MISMATCH", content: {} };
    }) };
    const runtime = createRuntime({ host, projectPath: root });
    const edit = runtimeTool(runtime, "Edit");
    const succeedingTool = runtimeTool(runtime, toolName);
    try {
      const args = { path: "example.ts", tag: "ABCD", ops: "PUT 1.=1:\n+fresh", content: "fresh" };
      for (let i = 0; i < 3; i++) expect((await edit.execute(`before-${i}`, args)).terminate).toBeUndefined();
      expect((await succeedingTool.execute("success", { ...args, path: join(root, "example.ts") })).isError).toBe(false);
      for (let i = 0; i < 4; i++) {
        const result = await edit.execute(`after-${i}`, args);
        expect(result.terminate).toBe(i === 3 ? true : undefined);
      }
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps different files' Edit failure budgets independent", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-edit-independent-"));
    await writeFile(join(root, "a.ts"), "a\n");
    await writeFile(join(root, "b.ts"), "b\n");
    const host = { call: vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} }
      : undefined) };
    const runtime = createRuntime({ host, projectPath: root });
    const edit = runtimeTool(runtime, "Edit");
    try {
      for (const [index, path] of ["a.ts", "./a.ts", "b.ts", join(root, "a.ts")].entries()) {
        const result = await edit.execute(`independent-${index}`, { path, tag: "ABCD", ops: "bad ops" });
        expect(result.terminate).toBe(index === 3 ? true : undefined);
      }
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the scratch root for temporary-session Edit aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-scratch-edit-"));
    await writeFile(join(root, "example.ts"), "original\n");
    const host = { call: vi.fn(async (method: string) => method === "tools.execute"
      ? { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} }
      : undefined) };
    const runtime = createRuntime({ host, scratchDir: root });
    const edit = runtimeTool(runtime, "Edit");
    try {
      for (const [index, path] of ["example.ts", join(root, "example.ts"), "./example.ts"].entries()) {
        const result = await edit.execute(`scratch-${index}`, { path, tag: "ABCD", ops: "bad ops" });
        expect(result.terminate).toBe(index === 2 ? true : undefined);
      }
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears the pre-mutation identity when a successful Edit removes a linked target", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-remove-edit-"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "example.ts"), "original\n");
    await symlink(join(root, "src"), join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    let callIndex = 0;
    const host = { call: vi.fn(async (method: string) => {
      if (method !== "tools.execute") return undefined;
      if (++callIndex === 3) {
        await rm(join(root, "linked", "example.ts"));
        return { ok: true, content: {} };
      }
      return { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} };
    }) };
    const runtime = createRuntime({ host, projectPath: root });
    const edit = runtimeTool(runtime, "Edit");
    try {
      const args = { path: "src/example.ts", tag: "ABCD", ops: "bad ops" };
      expect((await edit.execute("remove-before-1", args)).terminate).toBeUndefined();
      expect((await edit.execute("remove-before-2", args)).terminate).toBeUndefined();
      expect((await edit.execute("remove-success", { ...args, path: "linked/example.ts", ops: "REM" })).isError).toBe(false);
      expect((await edit.execute("remove-after", args)).terminate).toBeUndefined();
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("terminates repeated failed shell patch recovery", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 128, stderr: "corrupt patch" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const firstArgs = { command: "apply_patch <<'PATCH'\n*** Begin Patch\nPATCH" };
    const secondArgs = {
      command: "git -C /tmp/project apply --check /tmp/change.patch",
    };

    const first = await bash.execute("patch-1", firstArgs);
    await expect(
      agent.afterToolCall({ toolCall: { id: "patch-1" } }),
    ).resolves.toEqual({ isError: true });
    expect(first.terminate).toBeUndefined();

    const second = await bash.execute("patch-2", secondArgs);
    expect(second.terminate).toBeUndefined();
    await expect(
      agent.afterToolCall({ toolCall: { id: "patch-2" } }),
    ).resolves.toEqual({ isError: true });

    const third = await bash.execute("patch-3", secondArgs);
    expect(third.terminate).toBe(true);
    await expect(
      agent.afterToolCall({ toolCall: { id: "patch-3" } }),
    ).resolves.toEqual({ isError: true, terminate: true });

    await runtime.dispose();
  });

  it("terminates repeated failed shell patch recovery for quoted git arguments", async () => {
    // #2016 review: a quoted option value (`-C "/tmp/my project"`) used to be
    // split on whitespace, its tail mistaken for the subcommand, so these real
    // patch failures bypassed the recovery budget entirely. The budget must
    // still terminate at MAX_MUTATION_RECOVERY_FAILURES.
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 128, stderr: "error: repository not found" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const quotedArgs = {
      command: 'git -C "/tmp/my project" apply --check /tmp/change.patch',
    };

    for (const [index, id] of ["quoted-patch-1", "quoted-patch-2", "quoted-patch-3"].entries()) {
      const result = await bash.execute(id, quotedArgs);
      const expected = index === 2 ? { isError: true, terminate: true } : { isError: true };
      await expect(agent.afterToolCall({ toolCall: { id } })).resolves.toEqual(expected);
      expect(result.terminate).toBe(index === 2 ? true : undefined);
    }

    await runtime.dispose();
  });

  it("never reaches the patch budget for failures of heredoc and comment text", async () => {
    // #2016 review round two: heredoc payload lines and comments used to be
    // classified as patch commands, so repeated ordinary failures could end
    // the turn. The guard must not engage for them at all.
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 1, stderr: "no match" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const inertArgs = [
      { command: "cat <<'EOF'\npatch notes\nEOF" },
      { command: 'printf "%s" x # ; patch notes' },
    ];
    for (const [index, args] of inertArgs.entries()) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const id = `inert-${index}-${attempt}`;
        const result = await bash.execute(id, args);
        await expect(agent.afterToolCall({ toolCall: { id } })).resolves.toEqual({
          isError: true,
        });
        expect(result.terminate).toBeUndefined();
      }
    }

    await runtime.dispose();
  });

  it("never reaches the patch budget for heredoc forms that only look closed", async () => {
    // #2016 review round three: a space-prefixed delimiter ended the body
    // early, and a second heredoc on the opening line was swallowed as the
    // first one's payload. In both scripts the `patch` lines are stdin, so
    // repeated ordinary failures must not terminate the turn.
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 1, stderr: "no match" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const payloadOnly = [
      { command: "cat <<'EOF'\n EOF\nordinary text\npatch notes\nEOF" },
      { command: "cat <<A <<B\nA\nordinary text\npatch notes\nB" },
      { command: "cat <<EOF\n\tEOF\npatch -p1 < x.diff" },
      // Spaced and escaped redirection words name the same delimiter (#2016
      // review round five); both bodies stay stdin.
      { command: "cat << EOF\npatch notes\nEOF" },
      { command: "cat <<\\EOF\npatch notes\nEOF" },
      { command: 'cat <<""\npatch notes' },
    ];
    for (const [index, args] of payloadOnly.entries()) {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const id = `looks-closed-${index}-${attempt}`;
        const result = await bash.execute(id, args);
        await expect(agent.afterToolCall({ toolCall: { id } })).resolves.toEqual({
          isError: true,
        });
        expect(result.terminate).toBeUndefined();
      }
    }

    await runtime.dispose();
  });

  it("terminates repeated failures of a patch on the heredoc opening line", async () => {
    // The reverse direction: heredocs start consuming bodies only after the
    // opening line ends, so a `git apply` on that line still counts and its
    // repeated failures must terminate at the budget.
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 128, stderr: "error: patch does not apply" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const args = { command: "cat <<EOF; git apply p.diff\nbody\nEOF" };

    for (const [index, id] of ["opening-patch-1", "opening-patch-2", "opening-patch-3"].entries()) {
      const result = await bash.execute(id, args);
      await expect(agent.afterToolCall({ toolCall: { id } })).resolves.toEqual(
        index === 2 ? { isError: true, terminate: true } : { isError: true },
      );
      expect(result.terminate).toBe(index === 2 ? true : undefined);
    }

    await runtime.dispose();
  });

  it("terminates repeated failures of an empty -C git apply at the budget", async () => {
    // The empty quoted argument occupies git's option-value slot, so this is
    // a real patch command whose failures must still terminate the turn.
    const host = {
      call: vi.fn().mockResolvedValue({
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { exitCode: 128, stderr: "error: repository not found" },
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const args = { command: 'git -C "" apply --check /tmp/change.patch' };

    for (const [index, id] of ["empty-c-1", "empty-c-2", "empty-c-3"].entries()) {
      const result = await bash.execute(id, args);
      await expect(agent.afterToolCall({ toolCall: { id } })).resolves.toEqual(
        index === 2 ? { isError: true, terminate: true } : { isError: true },
      );
      expect(result.terminate).toBe(index === 2 ? true : undefined);
    }

    await runtime.dispose();
  });

  it("spends one grace per recoverable Edit code before counting failures", async () => {
    const errorCodes = [
      "EDIT_TAG_MISMATCH",
      "EDIT_TAG_UNKNOWN",
      "EDIT_LINES_UNSEEN",
      "EDIT_TAG_MISMATCH",
      "EDIT_TAG_MISMATCH",
      "EDIT_TAG_MISMATCH",
    ];
    let editCall = 0;
    const host = {
      call: vi.fn(async (method: string) => {
        if (method !== "tools.execute") return undefined;
        return {
          ok: false,
          isError: true,
          errorCode: errorCodes[editCall++],
          content: { error: "stale tag" },
        };
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const edit = agent.state.tools.find((tool: any) => tool.name === "Edit");
    const args = { path: "src/example.ts", tag: "A1B2", ops: "PUT 1.=1:\n+fresh" };

    // Each recoverable code answers itself: the error carries the live tag or
    // the unseen content, so one honest retry per code is the designed path.
    const mismatch = await edit.execute("edit-1", args);
    expect(mismatch.terminate).toBeUndefined();
    const unknown = await edit.execute("edit-2", args);
    expect(unknown.terminate).toBeUndefined();
    const unseen = await edit.execute("edit-3", args);
    expect(unseen.terminate).toBeUndefined();

    // The same code twice is the model ignoring what the first error said.
    const repeat = await edit.execute("edit-4", args);
    expect(repeat.terminate).toBeUndefined();
    const stillRecovering = await edit.execute("edit-5", args);
    expect(stillRecovering.terminate).toBeUndefined();
    const exhausted = await edit.execute("edit-6", args);
    expect(exhausted.terminate).toBe(true);

    await runtime.dispose();
  });

  it.each(["default", "accept-edits"] as const)("keeps %s delegate recovery across a new parent prompt", async (permission) => {
    const host = {
      call: vi.fn(async (method: string) => method === "tools.execute"
        ? { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: { error: "bad ops" } }
        : undefined),
    };
    const runtime = createRuntime({ host });
    const internal = runtime as unknown as {
      agent: Agent;
      scopeDelegateTools: (tools: AgentTool[], definition: SubagentDefinition, owner: string) => AgentTool[];
      resetRunRecoveryState: () => void;
      pendingMutationTermination?: unknown;
    };
    const edit = internal.agent.state.tools.find((tool) => tool.name === "Edit")!;
    const definition: SubagentDefinition = {
      name: "writer", description: "Edits files", prompt: "Edit the file", source: "user", tools: ["Edit"],
      ...(permission === "accept-edits" ? { permission } : {}),
    };
    const [delegate] = internal.scopeDelegateTools([edit], definition, "writer-run");
    const args = { path: "src/example.ts", tag: "ABCD", ops: "PUT 1.=1:" };
    try {
      expect(await delegate.execute("child-1", args)).not.toHaveProperty("terminate", true);
      expect(await delegate.execute("child-2", args)).not.toHaveProperty("terminate", true);
      expect(await edit.execute("parent-1", args)).not.toHaveProperty("terminate", true);
      internal.resetRunRecoveryState();
      expect(await delegate.execute("child-3", args)).toHaveProperty("terminate", true);
      expect(internal.pendingMutationTermination).toBeUndefined();
      expect(await edit.execute("parent-2", args)).not.toHaveProperty("terminate", true);
      expect(await edit.execute("parent-3", args)).not.toHaveProperty("terminate", true);
      expect(await edit.execute("parent-4", args)).toHaveProperty("terminate", true);
    } finally {
      await runtime.dispose();
    }
  });

  it("clears the mutation strike once an edit on that path lands", async () => {
    const results = [
      { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} },
      { ok: true, isError: false, content: { tag: "C3D4" } },
      { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} },
      { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} },
      { ok: false, isError: true, errorCode: "EDIT_PARSE_FAILED", content: {} },
    ];
    let editCall = 0;
    const host = {
      call: vi.fn(async (method: string) => {
        if (method !== "tools.execute") return undefined;
        return results[editCall++];
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const edit = agent.state.tools.find((tool: any) => tool.name === "Edit");
    const args = { path: "src/example.ts", tag: "A1B2", ops: "PUT 1.=1:\n+fresh" };

    const failed = await edit.execute("edit-1", args);
    expect(failed.terminate).toBeUndefined();
    const landed = await edit.execute("edit-2", args);
    expect(landed.isError).toBe(false);

    // Without the reset this failure would be strike three and end the turn.
    const afterSuccess = await edit.execute("edit-3", args);
    expect(afterSuccess.terminate).toBeUndefined();
    expect((await edit.execute("edit-4", args)).terminate).toBeUndefined();
    expect((await edit.execute("edit-5", args)).terminate).toBe(true);

    await runtime.dispose();
  });

  it("executes an edit with legacy old_string and new_string parameters", async () => {
    let capturedArgs: any;
    const host = {
      call: vi.fn(async (method: string, params: any) => {
        if (method !== "tools.execute") return undefined;
        capturedArgs = params.args;
        return {
          ok: true,
          isError: false,
          content: { path: "src/example.ts", tag: "C3D4" },
        };
      }),
    };
    const runtime = createRuntime({ host });
    const agent = (runtime as any).agent;
    const edit = agent.state.tools.find((tool: any) => tool.name === "Edit");
    const args = {
      path: "src/example.ts",
      old_string: "const a = 1;",
      new_string: "const a = 2;",
    };

    const result = await edit.execute("edit-legacy", args);
    expect(result.isError).toBe(false);
    expect(capturedArgs).toMatchObject({
      path: "src/example.ts",
      old_string: "const a = 1;",
      new_string: "const a = 2;",
    });

    await runtime.dispose();
  });

  it("reports a visible error row when the mutation guard ends the turn", async () => {
    const onEvent = vi.fn();
    const host = {
      call: vi.fn(async (method: string) => {
        if (method !== "tools.execute") return undefined;
        return {
          ok: false,
          isError: true,
          errorCode: "EDIT_PARSE_FAILED",
          content: { error: "missing body row" },
        };
      }),
    };
    const runtime = createRuntime({ host, onEvent });
    const agent = (runtime as any).agent;
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);
    const edit = agent.state.tools.find((tool: any) => tool.name === "Edit");
    const args = { path: "src/example.ts", tag: "A1B2", ops: "PUT 1.=1:" };

    await edit.execute("edit-1", args);
    const second = await edit.execute("edit-2", args);
    expect(second.terminate).toBeUndefined();
    const third = await edit.execute("edit-3", args);
    expect(third.terminate).toBe(true);
    // pi-agent-core stops the loop on a terminating batch, so agent_end is the
    // last chance to say why instead of completing the turn in silence.
    await handleAgentEvent({ type: "agent_end", messages: [] });

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          status: "error",
          isError: true,
          error: expect.objectContaining({
            code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
            retriable: true,
            details: expect.objectContaining({
              kind: "edit",
              lastErrorCode: "EDIT_PARSE_FAILED",
            }),
          }),
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message_end",
        message: expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining(
              "A PUT with body rows must end its header with `:`",
            ),
            details: expect.objectContaining({
              recovery: expect.stringContaining("PUT 48.=48:"),
            }),
          }),
        }),
      }),
    );
    const visibleMessage = events.find(
      (event: any) => event.type === "message_end" && event.message?.error,
    )?.message?.error?.message;
    expect(visibleMessage).not.toContain("Re-read the file");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({
          code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
        }),
      }),
    );
    expect((runtime as any).turnHadError).toBe(true);
    // One row per termination: a second agent_end must not repeat it.
    onEvent.mockClear();
    await handleAgentEvent({ type: "agent_end", messages: [] });
    const repeated = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(
      repeated.filter((event: any) => event.type === "error"),
    ).toHaveLength(0);

    await runtime.dispose();
  });

  it("recreates the runtime when project instructions change", async () => {
    const projectInstructions = {
      entries: [{ source: "AGENTS.md", content: "Run unit tests." }],
    };
    const runtime = createRuntime({ projectInstructions });

    expect((runtime as any).agent.state.systemPrompt).toContain(
      "# Project instructions\n\n",
    );
    expect((runtime as any).agent.state.systemPrompt).toContain(
      "Run unit tests.",
    );
    expect(runtimeMatches(runtime)).toBe(true);
    expect(
      runtimeMatches(runtime, {
        projectInstructions: {
          entries: [{ source: "AGENTS.md", content: "Run lint." }],
        },
      }),
    ).toBe(false);

    await runtime.dispose();
  });

  it("keeps the root prompt after reading a file outside the project", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-desktop-instructions-"));
    const outside = await mkdtemp(join(tmpdir(), "pi-desktop-attachment-"));
    try {
      await mkdir(join(root, "nested"));
      await writeFile(join(root, "AGENTS.md"), "Use root rules.");
      await writeFile(join(root, "nested", "AGENTS.md"), "Use nested rules.");
      const globalPath = join(root, "nonexistent-global-file");
      const host = {
        call: vi.fn((method: string, params: { path?: string }) =>
          method === "project.instructions.resolve"
            ? loadInstructionChain(root, params.path, globalPath)
            : Promise.resolve({ ok: true, content: "fixture contents" })),
      };
      const runtime = createRuntime({
        host,
        projectPath: root,
        projectInstructions: await loadInstructionChain(root, undefined, globalPath),
      });
      try {
        const read = (runtime as any).agent.state.tools.find(
          (tool: any) => tool.name === "Read",
        );
        await read.execute("tool-in", { path: join(root, "nested", "file.ts") });
        expect((runtime as any).agent.state.systemPrompt).toContain("Use nested rules.");

        await read.execute("tool-out", { path: join(outside, "attached.txt") });
        expect((runtime as any).agent.state.systemPrompt).toContain("Use root rules.");
        expect((runtime as any).agent.state.systemPrompt).not.toContain("Use nested rules.");
        expect(host.call.mock.calls.filter(([method]) => method === "project.instructions.resolve"))
          .toHaveLength(2);
      } finally {
        await runtime.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("loads newly discovered nested instructions before a file tool runs", async () => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce({
          entries: [
            {
              source: "packages/api/AGENTS.md",
              content: "Run API tests.",
            },
          ],
        })
        .mockResolvedValueOnce({ ok: true, content: "file contents" }),
    };
    const runtime = createRuntime({ host });
    const read = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Read",
    );

    await read.execute("tool-1", { path: "packages/api/handler.ts" });

    expect(host.call.mock.calls[0][0]).toBe("project.instructions.resolve");
    expect((runtime as any).agent.state.systemPrompt).toContain(
      "packages/api/AGENTS.md",
    );
    expect((runtime as any).agent.state.systemPrompt).toContain("Run API tests.");
    await runtime.dispose();
  });

  it.each([
    ["Read", { path: "packages/api/handler.ts" }],
    ["Write", { path: "packages/api/handler.ts", content: "export {};" }],
    ["Edit", {
      path: "packages/api/handler.ts",
      tag: "ABCD",
      ops: "PUT 1.=1:\n+after\n",
    }],
    ["BrowserPreview", { path: "packages/api/index.html" }],
  ])("resolves path-scoped instructions before %s", async (toolName, params) => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce({
          entries: [{ source: "packages/api/AGENTS.md", content: "Use API rules." }],
        })
        .mockResolvedValueOnce({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({ host });
    let tool = (runtime as any).agent.state.tools.find(
      (candidate: any) => candidate.name === toolName,
    );
    if (!tool) {
      const search = (runtime as any).agent.state.tools.find(
        (candidate: any) => candidate.name === "ToolSearch",
      );
      await search.execute("search-1", { query: toolName });
      await (runtime as any).rebuiltAgentContext();
      tool = (runtime as any).agent.state.tools.find(
        (candidate: any) => candidate.name === toolName,
      );
    }

    await tool.execute(`tool-${toolName}`, params);

    expect(host.call.mock.calls[0][0]).toBe("project.instructions.resolve");
    expect((runtime as any).agent.state.systemPrompt).toContain("Use API rules.");
    await runtime.dispose();
  });

  it("replaces sibling-directory instructions for each file path", async () => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce({
          entries: [
            { source: "AGENTS.md", content: "Use root rules." },
            { source: "packages/a/AGENTS.md", content: "Use A rules." },
          ],
        })
        .mockResolvedValueOnce({ ok: true, content: "A contents" })
        .mockResolvedValueOnce({
          entries: [
            { source: "AGENTS.md", content: "Use root rules." },
            { source: "packages/b/AGENTS.md", content: "Use B rules." },
          ],
        })
        .mockResolvedValueOnce({ ok: true, content: "B contents" }),
    };
    const runtime = createRuntime({ host });
    const read = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Read",
    );

    await read.execute("tool-a", { path: "packages/a/file.ts" });
    expect((runtime as any).agent.state.systemPrompt).toContain("Use A rules.");

    await read.execute("tool-b", { path: "packages/b/file.ts" });
    expect((runtime as any).agent.state.systemPrompt).toContain("Use B rules.");
    expect((runtime as any).agent.state.systemPrompt).not.toContain("Use A rules.");
    await runtime.dispose();
  });

  it("claims one instruction chain per target directory within a prompt", async () => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce({
          entries: [{ source: "packages/api/AGENTS.md", content: "Use API rules." }],
        })
        .mockResolvedValue({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({ host, projectPath: "/workspace/project" });
    const read = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Read",
    );

    await read.execute("tool-a", { path: "packages/api/handler.ts" });
    await read.execute("tool-b", { path: "packages/api/routes.ts" });

    expect(
      host.call.mock.calls.filter(
        (call: unknown[]) => call[0] === "project.instructions.resolve",
      ),
    ).toHaveLength(1);
    expect(host.call.mock.calls[0][1]).toEqual({
      sessionId: "session-1",
      path: "packages/api/handler.ts",
      projectPath: "/workspace/project",
    });
    expect(host.call.mock.calls[1][0]).toBe("tools.execute");
    expect(host.call.mock.calls[2][0]).toBe("tools.execute");
    await runtime.dispose();
  });

  it("claims a fallback so one resolver failure cannot stall every sibling read", async () => {
    const host = {
      call: vi
        .fn()
        .mockRejectedValueOnce(new Error("resolver unavailable"))
        .mockResolvedValue({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({
      host,
      projectInstructions: {
        entries: [{ source: "AGENTS.md", content: "Use root rules." }],
      },
    });
    const read = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Read",
    );

    await read.execute("tool-a", { path: "packages/api/handler.ts" });
    await read.execute("tool-b", { path: "packages/api/routes.ts" });

    expect(
      host.call.mock.calls.filter(
        (call: unknown[]) => call[0] === "project.instructions.resolve",
      ),
    ).toHaveLength(1);
    expect((runtime as any).agent.state.systemPrompt).toContain("Use root rules.");
    await runtime.dispose();
  });

  it("keeps file tools moving when path instruction resolution times out", async () => {
    const host = {
      call: vi
        .fn()
        .mockResolvedValueOnce({
          entries: [
            { source: "AGENTS.md", content: "Use root rules." },
            { source: "packages/a/AGENTS.md", content: "Use A rules." },
          ],
        })
        .mockResolvedValueOnce({ ok: true, content: "A contents" })
        .mockRejectedValueOnce(new Error("parent host proxy timeout"))
        .mockResolvedValueOnce({ ok: true, content: "B contents" }),
    };
    const runtime = createRuntime({
      host,
      projectInstructions: {
        entries: [{ source: "AGENTS.md", content: "Use root rules." }],
      },
    });
    const read = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Read",
    );

    await read.execute("tool-a", { path: "packages/a/file.ts" });
    expect((runtime as any).agent.state.systemPrompt).toContain("Use A rules.");

    await read.execute("tool-b", { path: "packages/b/file.ts" });

    expect(host.call.mock.calls[2]).toEqual([
      "project.instructions.resolve",
      { sessionId: "session-1", path: "packages/b/file.ts" },
      PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
    ]);
    expect(host.call.mock.calls[3][0]).toBe("tools.execute");
    expect((runtime as any).agent.state.systemPrompt).toContain("Use root rules.");
    expect((runtime as any).agent.state.systemPrompt).not.toContain("Use A rules.");

  });

  it("uses the active shell dialect in prompts and runtime reuse", async () => {
    const powershell: CommandShellOption = {
      id: "windows-powershell",
      label: "Windows PowerShell",
      dialect: "powershell",
      available: true,
      isDefault: true,
    };
    const runtime = createRuntime({ commandShell: powershell });
    const systemPrompt = (runtime as any).agent.state.systemPrompt as string;
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );

    expect(systemPrompt).toContain("Windows PowerShell");
    expect(systemPrompt).toContain("$env:PI_SCRATCH_DIR");
    expect(systemPrompt).not.toContain("Git Bash (POSIX bash on Windows)");
    expect(bash.description).toContain("Windows PowerShell");
    expect((bash.parameters as any).properties.timeout).toMatchObject({
      type: "number",
      minimum: 1,
      // Accepts a millisecond value so the runtime can read it as seconds.
      maximum: 100_000_000,
    });
    expect(runtimeMatches(runtime, { commandShell: powershell })).toBe(true);
    expect(runtimeMatches(runtime, { commandShell })).toBe(false);

    await runtime.dispose();
  });

  it("formats scratch directory with forward slashes for POSIX shells", async () => {
    const gitBash: CommandShellOption = {
      id: "git-bash",
      label: "Git Bash",
      dialect: "posix",
      available: true,
      isDefault: false,
    };
    const windowsScratch = "C:\\Users\\User\\.pi-desktop\\scratch\\sess-123";
    const runtime = createRuntime({
      commandShell: gitBash,
      scratchDir: windowsScratch,
    });
    const systemPrompt = (runtime as any).agent.state.systemPrompt as string;
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );

    const posixScratch = "C:/Users/User/.pi-desktop/scratch/sess-123";
    expect(systemPrompt).toContain(`\`${posixScratch}\``);
    expect(systemPrompt).toContain("in Bash: $PI_SCRATCH_DIR");
    expect(systemPrompt).not.toContain(windowsScratch);
    expect(bash.description).toContain(posixScratch);

    await runtime.dispose();
  });

  it("sends the default Bash timeout and preserves explicit overrides", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({ host });
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );
    expect(bash.description).toContain("60-second timeout");
    expect((bash.parameters as any).properties.timeout.description).toContain(
      "defaults to 60 seconds",
    );

    await bash.execute("bash-default", { command: "printf default" });
    const defaultCall = host.call.mock.calls.at(-1)!;
    expect(defaultCall[0]).toBe("tools.execute");
    expect(defaultCall[1]).toMatchObject({
      toolName: "Bash",
      expectedCommandShellId: "bash",
      expectedCommandShellDialect: "posix",
      timeoutMs: 60_000,
    });

    await bash.execute("bash-timeout", { command: "printf timed", timeout: 1.25 });
    const timedCall = host.call.mock.calls.at(-1)!;
    expect(timedCall[1]).toMatchObject({
      expectedCommandShellId: "bash",
      expectedCommandShellDialect: "posix",
      timeoutMs: 1_250,
    });

    await runtime.dispose();
  });

  it("accepts Bash timeout bounds and rejects invalid values before host execution", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({ host });
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );

    await bash.execute("bash-min", { command: "printf min", timeout: 1 });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 1_000 }),
    );
    await bash.execute("bash-max", { command: "printf max", timeout: 21_600 });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 21_600_000 }),
    );
    await bash.execute("bash-half-hour", { command: "printf half", timeout: 1_800 });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 1_800_000 }),
    );

    for (const timeout of [Number.NaN, Number.POSITIVE_INFINITY, 0.999]) {
      await expect(
        bash.execute(`bash-invalid-${String(timeout)}`, {
          command: "printf invalid",
          timeout,
        }),
      ).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
    }
    expect(host.call).toHaveBeenCalledTimes(3);
    await runtime.dispose();
  });

  it("opts into background Bash without changing foreground timeout forwarding", async () => {
    const host = { call: vi.fn().mockResolvedValue({ ok: true, content: "done" }) };
    const runtime = createRuntime({ host });
    const agent = Reflect.get(runtime, "agent") as Agent;
    const bash = agent.state.tools.find((tool) => tool.name === "Bash");
    if (!bash) throw new Error("Bash tool is missing");
    try {
      await bash.execute("background", { command: "npm run dev", runInBackground: true });
      expect(host.call).toHaveBeenLastCalledWith("tools.execute", expect.objectContaining({
        toolName: "Bash",
        timeoutMs: 60_000,
        runInBackground: true,
        args: { command: "npm run dev", runInBackground: true },
      }));
      for (const args of [
        { command: "printf foreground" },
        { command: "printf foreground", runInBackground: false },
      ]) {
        await bash.execute("foreground", args);
        const request = host.call.mock.calls.at(-1)?.[1];
        expect(request).toMatchObject({ toolName: "Bash", timeoutMs: 60_000 });
        expect(request).not.toHaveProperty("runInBackground");
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("reads a millisecond Bash timeout as seconds and clamps it to the ceiling", async () => {
    const host = {
      call: vi.fn().mockResolvedValue({ ok: true, content: "done" }),
    };
    const runtime = createRuntime({ host });
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );

    await bash.execute("bash-ms", { command: "printf ms", timeout: 120_000 });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 120_000 }),
    );

    // 30 minutes in milliseconds: honour as 1800 seconds, no longer clamped to 300.
    await bash.execute("bash-ms-half-hour", {
      command: "printf over",
      timeout: 1_800_000,
    });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 1_800_000 }),
    );

    // Above the honoured seconds ceiling once converted: clamp.
    await bash.execute("bash-ms-over", {
      command: "printf over",
      timeout: 30_000_000,
    });
    expect(host.call).toHaveBeenLastCalledWith(
      "tools.execute",
      expect.objectContaining({ timeoutMs: 21_600_000 }),
    );

    expect(host.call).toHaveBeenCalledTimes(3);
    await runtime.dispose();
  });

  it("accepts aliased tool argument names and folds them onto the canonical ones", async () => {
    const host = {
      call: vi.fn().mockImplementation(async (method: string) =>
        method === "project.instructions.resolve"
          ? { entries: [] }
          : { ok: true, content: "done" },
      ),
    };
    const runtime = createRuntime({ host });
    // Read the full registry so aliases can be exercised independently of the
    // active set selected for a particular session mode.
    const tool = (name: string) => (runtime as any).toolCatalog.get(name);

    for (const name of ["Read", "Write", "Edit"]) {
      expect((tool(name).parameters as any).properties.file_path).toMatchObject({
        type: "string",
      });
    }
    for (const name of ["Glob", "Grep"]) {
      expect((tool(name).parameters as any).properties.query).toMatchObject({
        type: "string",
      });
    }

    const lastExecute = () =>
      host.call.mock.calls
        .filter((call: unknown[]) => call[0] === "tools.execute")
        .at(-1)![1] as Record<string, unknown>;

    await tool("Read").execute("read-alias", {
      file_path: "src/a.ts",
      limit: 10,
    });
    expect(lastExecute()).toMatchObject({
      toolName: "Read",
      args: { path: "src/a.ts", limit: 10 },
    });

    await tool("Grep").execute("grep-alias", { query: "foo", path: "src" });
    expect(lastExecute()).toMatchObject({
      toolName: "Grep",
      args: { pattern: "foo", path: "src" },
    });

    // The canonical name wins when a call somehow carries both.
    await tool("Read").execute("read-both", {
      path: "src/canonical.ts",
      file_path: "src/alias.ts",
    });
    expect(lastExecute()).toMatchObject({ args: { path: "src/canonical.ts" } });

    // Extra path spellings weaker models reach for (issue #454): every one of
    // these folds onto `path` so the model does not silently fall back to Bash
    // when its tokenizer prefers a non-canonical argument name.
    for (const alias of ["filepath", "filePath", "filename", "fileName", "file"]) {
      await tool("Read").execute(`read-${alias}`, {
        [alias]: `src/${alias}.ts`,
      });
      expect(lastExecute()).toMatchObject({
        toolName: "Read",
        args: { path: `src/${alias}.ts` },
      });
      const seen = lastExecute().args as Record<string, unknown>;
      expect(seen[alias]).toBeUndefined();
    }

    // Neither spelling present still fails, and before any host execution.
    // The message now names the accepted aliases and shows a minimal example
    // so the next call can self-correct instead of falling back to shell.
    await expect(
      tool("Read").execute("read-missing", { limit: 5 }),
    ).rejects.toMatchObject({
      errorCode: "INVALID_ARGUMENT",
      message: expect.stringMatching(
        /`path` is required.*(file_path|filepath).*Example.*"path"/s,
      ),
    });
    expect(
      host.call.mock.calls.filter((call: unknown[]) => call[0] === "tools.execute"),
    ).toHaveLength(3 + 5);

    await runtime.dispose();
  });

  it("routes matching Bash output through throttled progress and aborts", async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Set<(method: string, params: unknown) => void>();
      let finishExecution!: (value: unknown) => void;
      const execution = new Promise((resolve) => {
        finishExecution = resolve;
      });
      const host = {
        call: vi.fn((method: string) =>
          method === "tools.execute"
            ? execution
            : Promise.resolve({ ok: true, content: "abort requested" }),
        ),
        onNotification: vi.fn((handler: (method: string, params: unknown) => void) => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        }),
      };
      const updates: unknown[] = [];
      const runtime = createRuntime({ host });
      const bash = (runtime as any).agent.state.tools.find(
        (tool: any) => tool.name === "Bash",
      );
      const controller = new AbortController();
      const pending = bash.execute(
        "bash-progress",
        { command: "printf progress" },
        controller.signal,
        (update: unknown) => updates.push(update),
      );
      await vi.advanceTimersByTimeAsync(0);

      for (const listener of listeners) {
        listener("tools.output", {
          sessionId: "other-session",
          toolCallId: "bash-progress",
          commandShellId: "bash",
          stream: "stdout",
          chunk: "ignored",
        });
        listener("tools.output", {
          sessionId: "session-1",
          toolCallId: "bash-progress",
          commandShellId: "bash",
          stream: "stdout",
          chunk: "progress ",
        });
        listener("tools.output", {
          sessionId: "session-1",
          toolCallId: "bash-progress",
          commandShellId: "bash",
          stream: "stderr",
          chunk: "warning",
        });
      }
      expect(updates).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(99);
      expect(updates).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(updates).toHaveLength(1);
      expect((updates[0] as any).content[0].text).toBe("progress warning");

      controller.abort();
      expect(host.call).toHaveBeenCalledWith("tools.abort", {
        sessionId: "session-1",
        toolCallId: "bash-progress",
        toolName: "Bash",
      });
      expect(listeners.size).toBe(0);
      finishExecution({
        ok: false,
        isError: true,
        errorCode: "TOOL_ABORTED",
        content: { code: "TOOL_ABORTED" },
      });
      await expect(pending).resolves.toMatchObject({
        isError: true,
        details: { code: "TOOL_ABORTED" },
      });
      expect(listeners.size).toBe(0);

      await runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // Same 64Ki UTF-16 budget and 60/40 marker split as appendToolProgress.
  // Kept here so the tools.output path can lock the cap without exporting it.
  const TOOL_PROGRESS_CAP_CHARS = 64 * 1024;
  const TOOL_PROGRESS_CAP_MARKER = "\n\n[tool output progress truncated]\n\n";
  const LONE_SURROGATE =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  async function flushedBashProgress(chunks: readonly string[]): Promise<string[]> {
    vi.useFakeTimers();
    try {
      const listeners = new Set<(method: string, params: unknown) => void>();
      let finishExecution!: (value: unknown) => void;
      const execution = new Promise((resolve) => {
        finishExecution = resolve;
      });
      const host = {
        call: vi.fn((method: string) =>
          method === "tools.execute"
            ? execution
            : Promise.resolve({ ok: true, content: "done" }),
        ),
        onNotification: vi.fn((handler: (method: string, params: unknown) => void) => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        }),
      };
      const updates: unknown[] = [];
      const runtime = createRuntime({ host });
      const bash = runtimeTool(runtime, "Bash");
      const pending = bash.execute(
        "bash-progress-cap",
        { command: "printf progress" },
        undefined,
        (update: unknown) => updates.push(update),
      );
      await vi.advanceTimersByTimeAsync(0);
      for (const chunk of chunks) {
        for (const listener of listeners) {
          listener("tools.output", {
            sessionId: "session-1",
            toolCallId: "bash-progress-cap",
            commandShellId: "bash",
            stream: "stdout",
            chunk,
          });
        }
        await vi.advanceTimersByTimeAsync(100);
      }
      finishExecution({ ok: true, content: "done" });
      await pending;
      await runtime.dispose();
      return updates.map((update) => (update as { content: Array<{ text: string }> }).content[0]!.text);
    } finally {
      vi.useRealTimers();
    }
  }

  it("bounds supplementary-plane Bash progress to the UTF-16 cap without splitting pairs", async () => {
    const chunk = "😀".repeat(40_000);
    expect(chunk.length).toBe(80_000);
    const texts = await flushedBashProgress([chunk, "z"]);
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(TOOL_PROGRESS_CAP_CHARS);
      expect(text).not.toMatch(LONE_SURROGATE);
    }
    expect(texts[0]).toContain(TOOL_PROGRESS_CAP_MARKER);
    expect(texts[1]?.endsWith("z")).toBe(true);
  });

  it("keeps a surrogate pair whole when Bash progress truncation lands on it", async () => {
    const marker = TOOL_PROGRESS_CAP_MARKER;
    const remaining = TOOL_PROGRESS_CAP_CHARS - marker.length;
    const head = Math.ceil(remaining * 0.6);
    const tail = remaining - head;
    // One emoji starts on the last code unit of the head budget, and another
    // starts on the code unit just before the tail budget. A code-unit slice
    // would keep a lone surrogate; a code-point budget leaves both out.
    const chunk = `${"a".repeat(head - 1)}😀${"b".repeat(100)}😀${"c".repeat(tail - 1)}`;
    const [text] = await flushedBashProgress([chunk]);
    expect(text).toBeDefined();
    expect(text!.length).toBeLessThanOrEqual(TOOL_PROGRESS_CAP_CHARS);
    expect(text).not.toMatch(LONE_SURROGATE);
    expect(text!.indexOf(marker)).toBe(head - 1);
    expect(text!.endsWith("c".repeat(tail - 1))).toBe(true);
    expect(text).not.toContain("😀");
  });

  it("preserves ASCII truncation and in-cap concatenation for Bash progress", async () => {
    const marker = TOOL_PROGRESS_CAP_MARKER;
    const remaining = TOOL_PROGRESS_CAP_CHARS - marker.length;
    const head = Math.ceil(remaining * 0.6);
    const tail = remaining - head;
    const oversized = `${"H".repeat(head)}${"M".repeat(1_000)}${"T".repeat(tail)}`;
    const [truncated] = await flushedBashProgress([oversized]);
    const expected = `${"H".repeat(head)}${marker}${"T".repeat(tail)}`;
    expect(truncated).toBe(expected);
    expect(truncated?.length).toBe(TOOL_PROGRESS_CAP_CHARS);
    expect(truncated?.indexOf(marker)).toBe(head);

    const within = await flushedBashProgress(["hello ", "😀世界"]);
    expect(within).toEqual(["hello ", "hello 😀世界"]);

    const exact = "e".repeat(TOOL_PROGRESS_CAP_CHARS);
    const [atCap] = await flushedBashProgress([exact]);
    expect(atCap).toBe(exact);
  });

  it("removes streamed-output resources when the host dies or runtime is disposed", async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Set<(method: string, params: unknown) => void>();
      let closeHost!: () => void;
      let finishExecution!: (value: unknown) => void;
      const execution = new Promise((resolve) => {
        finishExecution = resolve;
      });
      const host = {
        call: vi.fn((method: string) =>
          method === "tools.execute"
            ? execution
            : Promise.resolve({ ok: true, content: "done" }),
        ),
        onNotification: vi.fn((handler: (method: string, params: unknown) => void) => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        }),
        onClose: vi.fn((handler: () => void) => {
          closeHost = handler;
          return () => undefined;
        }),
      };
      const updates: unknown[] = [];
      const runtime = createRuntime({ host });
      const bash = (runtime as any).agent.state.tools.find(
        (tool: any) => tool.name === "Bash",
      );
      const pending = bash.execute(
        "bash-host-death",
        { command: "printf progress" },
        undefined,
        (update: unknown) => updates.push(update),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(listeners.size).toBe(1);
      closeHost();
      expect(listeners.size).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(updates).toHaveLength(0);
      finishExecution({ ok: true, content: "done" });
      await pending;

      await runtime.dispose();
      expect((runtime as any).activeToolProgressCleanups.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates a tools.abort protocol error instead of hiding it", async () => {
    let finishExecution!: (value: { ok: boolean; content: unknown }) => void;
    const execution = new Promise<{ ok: boolean; content: unknown }>((resolve) => {
      finishExecution = resolve;
    });
    const host = {
      call: vi.fn((method: string) =>
        method === "tools.execute"
          ? execution
          : Promise.reject(new Error("tools.abort protocol failure")),
      ),
      onNotification: vi.fn(() => () => undefined),
    };
    const runtime = createRuntime({ host });
    const bash = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Bash",
    );
    const controller = new AbortController();
    const pending = bash.execute(
      "bash-abort-error",
      { command: "printf progress" },
      controller.signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    finishExecution({ ok: false, content: { code: "TOOL_ABORTED" } });
      await expect(pending).rejects.toThrow("tools.abort protocol failure");
    await runtime.dispose();
  });

  // #1767: a blocking read-only host call must not keep the user turn open.
  it("ends the turn when a stop lands while a read-only core tool is still running", async () => {
    let finishExecution!: (value: { ok: boolean; content: unknown }) => void;
    const execution = new Promise<{ ok: boolean; content: unknown }>((resolve) => {
      finishExecution = resolve;
    });
    const host = {
      call: vi.fn((method: string) =>
        method === "tools.execute"
          ? execution
          : method === "tools.abort"
            ? Promise.resolve({ ok: true, found: true })
            : Promise.resolve({ ok: true, content: "done" }),
      ),
      onNotification: vi.fn(() => () => undefined),
    };
    const runtime = createRuntime({ host });
    const grep = runtimeTool(runtime, "Grep");
    const controller = new AbortController();
    const pending = grep.execute("grep-stop", { query: "needle" }, controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));

    controller.abort();

    // The Grep is still running in host-core; only this turn stops waiting.
    await expect(pending).rejects.toMatchObject({ errorCode: "TOOL_ABORTED" });
    expect(host.call).toHaveBeenCalledWith("tools.abort", {
      sessionId: "session-1",
      toolCallId: "grep-stop",
      toolName: "Grep",
    });
    // The orphaned call settling later must not resurface as an unhandled
    // rejection or a second tool result.
    finishExecution({ ok: true, content: "late result" });
    await runtime.dispose();
  });

  it("stops waiting for a Bash call that ignores tools.abort once the grace window closes", async () => {
    vi.useFakeTimers();
    try {
      const host = {
        call: vi.fn((method: string) =>
          method === "tools.execute"
            ? new Promise<never>(() => undefined)
            : Promise.resolve({ ok: true, content: "abort requested" }),
        ),
        onNotification: vi.fn(() => () => undefined),
      };
      const runtime = createRuntime({ host });
      const bash = runtimeTool(runtime, "Bash");
      const controller = new AbortController();
      const pending = bash.execute(
        "bash-hung",
        { command: "sleep 600" },
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(0);

      controller.abort();
      const assertion = expect(pending).rejects.toMatchObject({
        errorCode: "TOOL_ABORTED",
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(host.call).toHaveBeenCalledWith("tools.abort", {
        sessionId: "session-1",
        toolCallId: "bash-hung",
        toolName: "Bash",
      });

      await runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases an in-flight tool when the stop lands without the tool signal firing", async () => {
    const host = {
      call: vi.fn((method: string) =>
        method === "tools.execute"
          ? new Promise<never>(() => undefined)
          : Promise.resolve({ ok: true, content: "abort requested" }),
      ),
      onNotification: vi.fn(() => () => undefined),
    };
    const runtime = createRuntime({ host });
    const grep = runtimeTool(runtime, "Grep");
    // A signal that never fires stands in for the field case: the stop reached
    // the runtime but not the tool, so the executor kept awaiting a host call
    // that would not return and the abort RPC never came back.
    const silent = new AbortController();
    const pending = grep.execute("grep-silent", { query: "needle" }, silent.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await runtime.abort();

    await expect(pending).rejects.toMatchObject({ errorCode: "TOOL_ABORTED" });
    expect(silent.signal.aborted).toBe(false);
    await runtime.dispose();
  });

  it("waits for an in-flight Write result after requesting host cancellation", async () => {
    let finishExecution!: (value: { ok: boolean; content: unknown }) => void;
    const execution = new Promise<{ ok: boolean; content: unknown }>((resolve) => {
      finishExecution = resolve;
    });
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    const host = {
      call: vi.fn((method: string) =>
        method === "tools.execute"
          ? (beginExecution(), execution)
          : method === "project.instructions.resolve"
            ? Promise.resolve(undefined)
          : Promise.resolve({ ok: true, found: true }),
      ),
      onNotification: vi.fn(() => () => undefined),
    };
    const runtime = createRuntime({ host });
    const write = runtimeTool(runtime, "Write");
    const controller = new AbortController();
    let settled = false;
    const pending = write
      .execute("write-stop", { path: "file.txt", content: "value" }, controller.signal)
      .then(
        () => { settled = true; },
        () => { settled = true; },
      );
    await executionStarted;

    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(host.call).toHaveBeenCalledWith("tools.abort", {
      sessionId: "session-1",
      toolCallId: "write-stop",
      toolName: "Write",
    });
    expect(settled).toBe(false);

    finishExecution({ ok: true, content: { path: "file.txt" } });
    await pending;
    expect(settled).toBe(true);
    await runtime.dispose();
  });
});
