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

describe("DesktopAgentRuntime subagents", () => {
  const explorer: SubagentDefinition = {
    name: "explorer",
    description: "Search the workspace and report findings.",
    tools: ["Read", "Glob", "Grep"],
    prompt: "Report file paths and line numbers.",
    source: "builtin",
  };
  const pinned: SubagentDefinition = {
    name: "reviewer",
    description: "Review a diff.",
    tools: ["Read", "Bash"],
    model: { providerId: "remote", modelId: "remote-model" },
    prompt: "Review the change.",
    source: "user",
    filePath: "/home/.agents/subagents/reviewer.md",
  };

  function taskTool(runtime: DesktopAgentRuntime) {
    return (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "Task",
    );
  }

  it.each(["Delegate single-file lookups.", "Do not use subagents."])(
    "keeps explicit delegation preferences without task-size gates: %s",
    async (content) => {
      const { loadSubagentDefinitions } = await import("./subagent-definitions.js");
      const { SUBAGENT_PRESETS } = await import("@pi-desktop/shared");
      const { definitions } = await loadSubagentDefinitions(null);
      expect(definitions).toHaveLength(SUBAGENT_PRESETS.length);
      const runtime = createRuntime({
        subagents: definitions,
        projectInstructions: { entries: [{ source: "AGENTS.md", content }] },
      });
      try {
        const prompt = runtime["agent"].state.systemPrompt;
        expect(prompt).toContain(content);
        expect(prompt).toContain("whether and how to delegate");
        expect(prompt).toContain("No recursive delegation");
        expect(prompt).not.toMatch(/Do the work yourself by default|at most one optional review/i);
        const description = taskTool(runtime).description;
        expect(description).toContain("TaskWait");
        expect(description).not.toMatch(/prefer doing the work yourself|only delegate when|does not warrant delegation|do not delegate what/i);
        for (const role of definitions) {
          expect(description).toContain(role.description);
          expect(SUBAGENT_PRESETS.find((preset) => preset.id === role.name)?.description).toBe(role.description);
          expect(role.description).not.toMatch(/sweep over many files|output is long|multi-file change|spans several files|visual work should run in its own context/i);
        }
      } finally {
        await runtime.dispose();
      }
    },
  );

  it("offers Task as a core Agent-mode tool that advertises every definition", async () => {
    const runtime = createRuntime({ subagents: [explorer, pinned] });
    const tool = taskTool(runtime);

    // Core, so delegation needs no ToolSearch round trip first.
    expect(tool).toBeDefined();
    expect((runtime as any).deferredToolNames.has("Task")).toBe(false);
    expect(tool.description).toContain(
      "- explorer (tools: Read, Glob, Grep): Search the workspace and report findings.",
    );
    expect(tool.description).toContain("- reviewer (tools: Read, Bash): Review a diff.");

    await runtime.dispose();
  });

  it("opts a definition with tools: inherit into the parent catalog minus the deny list", async () => {
    const inheritor: SubagentDefinition = {
      name: "worker",
      description: "Uses the parent toolset.",
      tools: [],
      inheritTools: true,
      prompt: "Do the job.",
      source: "user",
    };
    const runtime = createRuntime({
      subagents: [inheritor],
      pluginSkills: [
        {
          id: "demo.hello/release-notes",
          name: "Release notes",
          description: "Draft release notes.",
        },
      ],
      pluginTools: [
        {
          name: "plugin_demo_ping",
          description: "Ping a plugin.",
          parameters: {},
        },
      ],
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    await taskTool(runtime).execute("inherit-1", {
      agent: "worker",
      task: "Use Skill.",
    });

    expect(subagentRuns.calls).toHaveLength(1);
    const names = subagentRuns.calls[0].tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("Skill");
    expect(names).toContain("plugin_demo_ping");
    expect(names).toContain("Read");
    expect(names).not.toContain("Task");
    expect(names).not.toContain("TaskWait");
    expect(names).not.toContain("ToolSearch");
    expect(names).not.toContain("new_context");
    expect(names).not.toContain("asktool");
    expect(subagentRuns.calls[0].systemPrompt).toContain("Skill");
    expect(subagentRuns.calls[0].systemPrompt).toContain("demo.hello/release-notes");
    expect(subagentRuns.calls[0].systemPrompt).toContain("You may change files");
    expect(taskTool(runtime).description).toContain("(tools: inherit)");

    await runtime.dispose();
  });

  it("keeps a private definition pin out of the override catalog and other delegates (#286)", async () => {
    const remote = { ...provider, id: "remote", name: "Remote", modelId: "remote-model", modelConfig: undefined };
    const host = { call: vi.fn().mockRejectedValue(new Error("not enabled for delegation")) };
    const runtime = createRuntime({
      subagents: [explorer, pinned],
      subagentProviders: { "remote/remote-model": remote },
      subagentModelKeys: [],
      host,
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    subagentRuns.result = undefined;
    expect((runtime as any).subagentModelSummary()).not.toContain("remote/remote-model");
    const result = await taskTool(runtime).execute("cross-pin", {
      agent: "explorer", task: "Search.", model: "remote/remote-model",
    });
    expect(result.details.error).toContain("not available for delegation");
    expect(subagentRuns.calls).toHaveLength(0);
    expect(host.call).toHaveBeenCalledWith("provider.resolveSubagentModel", { key: "remote/remote-model" });
    await taskTool(runtime).execute("own-pin", { agent: "reviewer", task: "Review." });
    expect(subagentRuns.calls[0].provider).toBe(remote);
    expect(taskTool(runtime).description).toContain("Default model: remote/remote-model");
    const echoed = await taskTool(runtime).execute("own-pin-echo", {
      agent: "reviewer", task: "Review.", model: "remote/remote-model",
    });
    expect(echoed.details.error).toBeUndefined();
    expect(subagentRuns.calls[1].provider).toBe(remote);
    expect(host.call).toHaveBeenCalledTimes(1);
  });

  it("guides empty override catalogs to model opt-in without blocking default delegation (#1043)", async () => {
    const host = { call: vi.fn().mockRejectedValue(new Error("not enabled for delegation")) };
    const runtime = createRuntime({ subagents: [explorer], subagentModelKeys: [], host });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    subagentRuns.result = undefined;
    const tool = taskTool(runtime);
    const denied = await tool.execute("empty-override", {
      agent: "explorer", task: "Search.", model: "guessed/model",
    });
    for (const guidance of [
      denied.details.error, tool.description, (runtime as any).agent.state.systemPrompt,
    ]) {
      expect(guidance).toContain("Settings → Models");
      expect(guidance).toContain("Advanced");
      expect(guidance).toContain("Available for AI delegation");
      expect(guidance).toContain("save");
      expect(guidance).toContain("Omit");
    }
    expect(denied.details.error).toContain("not available for delegation");
    expect(subagentRuns.calls).toHaveLength(0);
    const inherited = await tool.execute("inherit-after-denial", { agent: "explorer", task: "Search." });
    expect(inherited.details.error).toBeUndefined();
    expect(subagentRuns.calls).toHaveLength(1);
    expect(subagentRuns.calls[0].provider).toBe(provider);
    await runtime.dispose();
  });

  it("lists exact authorized keys instead of empty-catalog guidance for an invalid override (#1043)", async () => {
    const runtime = createRuntime({
      subagents: [explorer],
      subagentProviders: { "allowed/selected-model": provider },
      subagentModelKeys: ["allowed/selected-model"],
      host: { call: vi.fn().mockRejectedValue(new Error("not enabled for delegation")) },
    });
    const denied = await taskTool(runtime).execute("unknown-override", {
      agent: "explorer", task: "Search.", model: "guessed/model",
    });
    expect(denied.details.error).toContain("Available: allowed/selected-model.");
    expect(denied.details.error).not.toContain("Settings → Models");
    await runtime.dispose();
  });

  it("allows an opted-in model to override a definition pin without changing D278", async () => {
    const pinnedProvider = { ...provider, modelId: "remote-model", modelConfig: undefined };
    const selected = { ...provider, modelId: "selected-model", modelConfig: undefined };
    const runtime = createRuntime({
      subagents: [pinned],
      subagentProviders: { "remote/remote-model": pinnedProvider, "allowed/selected-model": selected },
      subagentModelKeys: ["allowed/selected-model"],
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    expect((runtime as any).subagentModelSummary()).toContain("allowed/selected-model");
    expect((runtime as any).subagentModelSummary()).not.toContain("remote/remote-model");
    await taskTool(runtime).execute("allowed", { agent: "reviewer", task: "Review.", model: "allowed/selected-model" });
    expect(subagentRuns.calls[0].provider).toBe(selected);
    expect(runtimeMatches(runtime)).toBe(true);
    expect(runtimeMatches(runtime, { subagentModelKeys: [] })).toBe(false);
    await runtime.dispose();
  });

  it("caches only successfully authorized on-demand overrides", async () => {
    const selected = { ...provider, modelId: "new-model", modelConfig: undefined };
    const host = { call: vi.fn().mockResolvedValue(selected) };
    const runtime = createRuntime({ subagents: [explorer], host });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    for (const id of ["first", "cached"]) {
      await taskTool(runtime).execute(id, { agent: "explorer", task: "Search.", model: "new/new-model" });
    }
    expect(subagentRuns.calls).toHaveLength(2);
    expect(host.call).toHaveBeenCalledTimes(1);
    expect((runtime as any).availableSubagentModelKeys()).toEqual(["new/new-model"]);
    expect((runtime as any).subagentModelKeys.has("new/new-model")).toBe(false);
    expect(runtimeMatches(runtime)).toBe(true);
    await runtime.dispose();
  });

  it("does not replace a private pin with another account's on-demand binding (#286)", async () => {
    const pin = { ...provider, id: "account-a", name: "A", modelId: "remote-model", modelConfig: undefined };
    const other = { ...provider, id: "account-b", name: "B", modelId: "remote-model", modelConfig: undefined };
    const host = { call: vi.fn().mockResolvedValue(other) };
    const runtime = createRuntime({
      subagents: [explorer, pinned],
      subagentProviders: { "remote/remote-model": pin },
      subagentModelKeys: [],
      host,
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    subagentRuns.result = undefined;
    const denied = await taskTool(runtime).execute("cross", {
      agent: "explorer", task: "Search.", model: "remote/remote-model",
    });
    expect(denied.details.error).toContain("not available for delegation");
    expect(subagentRuns.calls).toHaveLength(0);
    await taskTool(runtime).execute("own", { agent: "reviewer", task: "Review." });
    expect(subagentRuns.calls[0].provider).toBe(pin);
    expect((runtime as any).subagentProviders["remote/remote-model"]).toBe(pin);
    expect(runtimeMatches(runtime)).toBe(true);
    await runtime.dispose();
  });

  it("rechecks an on-demand grant after revocation on the next prompt (#841)", async () => {
    const selected = { ...provider, modelId: "new-model", modelConfig: undefined };
    const host = { call: vi.fn().mockResolvedValue(selected) };
    const runtime = createRuntime({ subagents: [explorer], host });
    const agent = (runtime as unknown as { agent: Agent }).agent;
    vi.spyOn(agent, "prompt").mockResolvedValue();
    vi.spyOn(agent, "waitForIdle").mockResolvedValue();
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    try {
      await taskTool(runtime).execute("granted", { agent: "explorer", task: "Search.", model: "new/new-model" });
      expect(subagentRuns.calls).toHaveLength(1);
      host.call.mockImplementation(async (method: string) => {
        if (method === "provider.resolveSubagentModel") throw new Error("model is not enabled for delegation");
        return undefined;
      });
      expect(runtimeMatches(runtime)).toBe(true);
      await runtime.prompt("Search again.");
      const denied = await taskTool(runtime).execute("revoked", { agent: "explorer", task: "Search.", model: "new/new-model" });
      expect(denied.details.error).toContain("not available for delegation");
      expect(subagentRuns.calls).toHaveLength(1);
      expect(host.call).toHaveBeenLastCalledWith("provider.resolveSubagentModel", { key: "new/new-model" });
    } finally { await runtime.dispose(); }
  });

  it("discards an on-demand grant returned after its prompt ended (#841)", async () => {
    let resolveGrant: (value: RuntimeProviderConfig) => void = () => {};
    const host = { call: vi.fn().mockImplementation((method: string) => method === "provider.resolveSubagentModel"
      ? new Promise<RuntimeProviderConfig>((resolve) => { resolveGrant = resolve; }) : Promise.resolve(undefined)) };
    const runtime = createRuntime({ subagents: [explorer], host });
    const agent = (runtime as unknown as { agent: Agent }).agent;
    vi.spyOn(agent, "prompt").mockResolvedValue();
    vi.spyOn(agent, "waitForIdle").mockResolvedValue();
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    try {
      const pending = taskTool(runtime).execute("pending", { agent: "explorer", task: "Search.", model: "new/new-model" });
      await runtime.prompt("A new turn.");
      resolveGrant({ ...provider, modelId: "new-model", modelConfig: undefined });
      const expired = await pending;
      expect(expired.details.error).toContain("not available for delegation");
      host.call.mockRejectedValue(new Error("model is not enabled for delegation"));
      const denied = await taskTool(runtime).execute("revoked", { agent: "explorer", task: "Search.", model: "new/new-model" });
      expect(denied.details.error).toContain("not available for delegation");
      expect(subagentRuns.calls).toHaveLength(0);
    } finally { await runtime.dispose(); }
  });

  it("discards an on-demand grant returned after the Task was cancelled", async () => {
    let resolveGrant: (value: RuntimeProviderConfig) => void = () => {};
    const host = { call: vi.fn().mockImplementation((method: string) => method === "provider.resolveSubagentModel"
      ? new Promise<RuntimeProviderConfig>((resolve) => { resolveGrant = resolve; }) : Promise.resolve(undefined)) };
    const runtime = createRuntime({ subagents: [explorer], host });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    const controller = new AbortController();

    try {
      const pending = taskTool(runtime).execute(
        "cancelled-task",
        { agent: "explorer", task: "Search.", model: "new/new-model" },
        controller.signal,
      );
      controller.abort();
      resolveGrant({ ...provider, modelId: "new-model", modelConfig: undefined });

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect((runtime as any).subagentOverrideProviders["new/new-model"]).toBeUndefined();
      expect(subagentRuns.calls).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps Write/Edit sequential until Host file batch support is negotiated", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    const catalog = (runtime as any).toolCatalog as Map<string, any>;

    expect(catalog.get("Task").executionMode).toBe("parallel");
    for (const [name, tool] of catalog) {
      if (["Task", "Read", "Glob", "Grep"].includes(name)) {
        expect(tool.executionMode).toBe("parallel");
        continue;
      }
      expect(tool.executionMode).toBe("sequential");
    }

    await runtime.dispose();
  });

  it("withholds undefined delegates but rejects declared Task execution in contract modes", async () => {
    const withoutDefinitions = createRuntime();
    expect(taskTool(withoutDefinitions)).toBeUndefined();
    await withoutDefinitions.dispose();

    // Plan and Goal are read-only contract negotiations (D198): a delegate
    // with Bash or Edit would drive straight through them.
    for (const mode of ["plan", "goal"] as const) {
      const runtime = createRuntime({ mode, subagents: [explorer] });
      expect(taskTool(runtime)).toBeDefined();
      await expect(taskTool(runtime).execute("blocked-task", { agent: "explorer", task: "Inspect." }))
        .rejects.toThrow(`not allowed in ${mode}`);
      await runtime.dispose();
    }
  });

  it("rebuilds the Task catalog on a mode switch", async () => {
    const runtime = createRuntime({ subagents: [explorer] });

    const staleTask = taskTool(runtime);
    runtime.setMode("plan");
    expect(taskTool(runtime)).toBeDefined();
    await expect(staleTask.execute("stale-task", { agent: "explorer", task: "Inspect." }))
      .rejects.toThrow("not allowed in plan");
    runtime.setMode("agent");
    expect(taskTool(runtime)).toBeDefined();

    await runtime.dispose();
  });

  it("treats a differing definition set as a different configuration", async () => {
    const runtime = createRuntime({ subagents: [explorer] });

    expect(runtimeMatches(runtime)).toBe(true);
    expect(runtimeMatches(runtime, { subagents: [] })).toBe(false);
    // Definitions are compared by value, body included.
    expect(
      runtimeMatches(runtime, {
        subagents: [{ ...explorer, description: "Search other things." }],
      }),
    ).toBe(false);
    expect(
      runtimeMatches(runtime, {
        subagentProviders: { "remote/remote-model": provider },
      }),
    ).toBe(false);

    await runtime.dispose();
  });

  it("rejects an unknown agent and an empty brief as tool errors", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    const agent = (runtime as any).agent;
    const tool = taskTool(runtime);

    const unknown = await tool.execute("task-1", {
      agent: "Researcher",
      task: "Find it.",
    });
    expect(unknown.content[0].text).toContain('Unknown subagent "Researcher"');
    expect(unknown.content[0].text).toContain("explorer");
    await expect(
      agent.afterToolCall({ toolCall: { id: "task-1" } }),
    ).resolves.toEqual({ isError: true });

    const empty = await tool.execute("task-2", { agent: "explorer", task: "  " });
    expect(empty.content[0].text).toContain("needs a non-empty `task` brief");
    await expect(
      agent.afterToolCall({ toolCall: { id: "task-2" } }),
    ).resolves.toEqual({ isError: true });

    await runtime.dispose();
  });

  it("inherits the session model when the parent echoes it as an override", async () => {
    const current = { ...provider, vendorKey: "openai", modelId: "gpt-4o-mini" };
    const runtime = createRuntime({ provider: current, subagents: [explorer] });
    const tool = taskTool(runtime);
    subagentRuns.calls.length = 0;
    subagentRuns.result = undefined;

    expect((runtime as any).agent.state.systemPrompt).toContain(
      "Omit the `model` parameter on Task to use the definition's default model, or inherit the parent conversation's selected model when no default is pinned.",
    );
    const result = await tool.execute("task-1", {
      agent: "explorer",
      task: "Inspect the project.",
      model: "openai/gpt-4o-mini",
    });

    expect(subagentRuns.calls).toHaveLength(1);
    expect(subagentRuns.calls[0].provider).toBe(current);
    expect(result.content[0].text).toContain("in the background");
    await runtime.dispose();
  });

  it("refuses to silently downgrade an unresolved pinned model", async () => {
    const runtime = createRuntime({ subagents: [pinned] });
    const tool = taskTool(runtime);

    const result = await tool.execute("task-1", {
      agent: "reviewer",
      task: "Review src/app.ts.",
    });

    expect(result.content[0].text).toContain("pins remote/remote-model");
    expect(result.content[0].text).toContain("not configured");
    await expect(
      (runtime as any).agent.afterToolCall({ toolCall: { id: "task-1" } }),
    ).resolves.toEqual({ isError: true });

    await runtime.dispose();
  });

  it("resolves the provider and guidance each definition asks for", async () => {
    const remote: RuntimeProviderConfig = {
      ...provider,
      id: "remote",
      name: "Remote",
      modelId: "remote-model",
      modelConfig: undefined,
    };
    const runtime = createRuntime({
      subagents: [explorer, pinned],
      subagentProviders: { "remote/remote-model": remote },
      scratchDir: "/scratch/session-1",
      projectInstructions: {
        entries: [{ source: "AGENTS.md", content: "Use project rules." }],
      } as ProjectInstructions,
    });

    // No pin means the session's own provider; a pin means exactly that model.
    expect((runtime as any).subagentProvider(explorer).modelId).toBe("local-model");
    expect((runtime as any).subagentProvider(pinned).modelId).toBe("remote-model");

    const readOnly = ((runtime as any).subagentGuidance(explorer) as string[]).join(
      "\n\n",
    );
    expect(readOnly).toContain("prefer Read, Grep, and Glob");
    expect(readOnly).toContain(
      "Read accepts only an existing regular text file, never a directory",
    );
    expect(readOnly).toContain("Grep takes a file-or-directory `path`");
    expect(readOnly).not.toContain("use Edit for one small unique replacement");
    expect(readOnly).toContain("Use project rules.");

    const withShell = ((runtime as any).subagentGuidance(pinned) as string[]).join(
      "\n\n",
    );
    expect(withShell).toContain("bash");
    expect(withShell).toContain("/scratch/session-1");

    await runtime.dispose();
  });

  it("preserves a definition's no-pass thinking selection", async () => {
    const remote: RuntimeProviderConfig = {
      ...provider,
      id: "remote",
      name: "Remote",
      modelId: "remote-model",
      modelConfig: undefined,
    };
    const runtime = createRuntime({
      subagents: [{ ...pinned, thinkingLevel: "omit" }],
      subagentProviders: { "remote/remote-model": remote },
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = false;
    subagentRuns.result = undefined;

    const result = await taskTool(runtime).execute("task-omit", {
      agent: "reviewer",
      task: "Inspect the provider request.",
    });

    expect(result.details).toMatchObject({
      agent: "reviewer",
      status: "running",
      thinkingLevel: "omit",
    });
    expect(subagentRuns.calls[0].thinkingLevel).toBe("omit");
    await runtime.dispose();
  });

  it("starts the delegate in the background and returns a delegation id", async () => {
    const remote: RuntimeProviderConfig = {
      ...provider,
      id: "remote",
      name: "Remote",
      modelId: "remote-model",
      modelConfig: undefined,
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };
    const runtime = createRuntime({
      subagents: [pinned],
      subagentProviders: { "remote/remote-model": remote },
      thinkingLevel: "high",
    });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);

    const result = await tool.execute("task-1", {
      agent: "reviewer",
      task: "Review src/app.ts.",
      description: "review app",
    });

    expect(subagentRuns.calls).toHaveLength(1);
    const options = subagentRuns.calls[0];
    expect(options.parentToolCallId).toBe("task-1");
    expect(options.provider.modelId).toBe("remote-model");
    expect(options.task).toBe("Review src/app.ts.");
    expect(options.tools.map((entry: any) => entry.name)).toEqual([
      "Read",
      "Bash",
    ]);
    // The remote provider advertises no reasoning, so the session level is
    // clamped rather than passed through.
    expect(options.thinkingLevel).toBe("off");
    expect(options.systemPrompt).toContain('You are the "reviewer" subagent');
    expect(options.systemPrompt).toContain("Review the change.");
    // Task is non-blocking (ADR 0089): it returns a started notice, not the
    // report, and the delegate is still running.
    expect(result.content[0].text).toContain("Delegation");
    expect(result.content[0].text).toContain("in the background");
    expect(result.details).toMatchObject({
      agent: "reviewer",
      status: "running",
      modelId: "remote-model",
      thinkingLevel: "off",
    });
    const delegationId = (result.details as any).delegationId as string;
    expect(delegationId.length).toBeGreaterThan(0);
    expect((runtime as any).delegations.get(delegationId).status).toBe(
      "running",
    );
    // A started delegation is not a tool error.
    await expect(
      (runtime as any).agent.afterToolCall({ toolCall: { id: "task-1" } }),
    ).resolves.toBeUndefined();

    // Settle the delegate; the registry records the outcome for TaskWait.
    subagentRuns.resolveRun!({
      agentName: "reviewer",
      status: "completed",
      report: "src/app.ts:12 misses the null check.",
      turns: 2,
      toolCalls: 3,
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
      },
    });
    await vi.waitFor(() => {
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "completed",
      );
    });
    subagentRuns.deferred = false;

    await runtime.dispose();
  });

  it.each([false, true])(
    "publishes a settled Task snapshot without polling (settles early: %s)",
    async (settlesEarly) => {
      const onEvent = vi.fn();
      const runtime = createRuntime({ subagents: [explorer], onEvent, turnId: "original-turn" });
      subagentRuns.instances.length = 0;
      subagentRuns.deferred = true;
      const task = taskTool(runtime);
      const args = { agent: "explorer", task: "Find it." };
      const started = await task.execute("task-live", args);
      const sibling = await task.execute("task-sibling", args);
      const internals = runtime as unknown as {
        handleAgentEvent: (event: unknown) => Promise<void>;
        delegations: Map<string, { status: string }>;
      };
      const handle = internals.handleAgentEvent.bind(runtime);
      const settle = async () => {
        subagentRuns.resolveRun!({
          agentName: "explorer", status: "completed", report: "Done", turns: 1, toolCalls: 0,
        });
        await vi.waitFor(() =>
          expect(internals.delegations.get(started.details.delegationId)?.status).toBe("completed"),
        );
      };
      try {
        await handle({ type: "tool_execution_start", toolName: "Task", toolCallId: "task-live", args });
        if (settlesEarly) await settle();
        await handle({
          type: "tool_execution_end", toolName: "Task", toolCallId: "task-live",
          result: started, isError: false,
        });
        if (!settlesEarly) await settle();
        const events = onEvent.mock.calls.map(([envelope]) => envelope);
        const snapshots = events.filter((envelope) =>
          envelope.event.type === "message_end" && envelope.event.message.role === "tool",
        );
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
          turnId: "original-turn",
          event: { message: {
            id: "task-live", toolName: "Task", toolArgs: args, toolStatus: "success",
            toolResult: { details: {
              delegationId: started.details.delegationId,
              status: "completed", completedAt: expect.any(Number),
            } },
          } },
        });
        const initialStart = events.find((envelope) => envelope.event.type === "tool_start");
        const initialEnd = events.find((envelope) => envelope.event.type === "tool_end");
        expect(snapshots[0].event.message).toMatchObject({
          createdAt: new Date(initialStart.ts).toISOString(),
          toolCompletedAt: new Date(initialEnd.ts).toISOString(),
          toolDurationMs: initialEnd.ts - initialStart.ts,
          toolUsage: initialEnd.event.toolUsage,
        });
        expect(internals.delegations.get(sibling.details.delegationId)?.status).toBe("running");
        const types = events.map((envelope) => envelope.event.type);
        expect(types.indexOf("tool_end")).toBeLessThan(types.indexOf("message_end"));
      } finally {
        await runtime.dispose();
        subagentRuns.deferred = false;
      }
    },
  );

  it.each(["during", "before"] as const)("handles steering %s TaskWait while its delegate continues running", async (timing) => {
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.result = undefined;
    let waiting!: () => void;
    const beganWaiting = new Promise<void>((resolve) => { waiting = resolve; });
    const runtime = createRuntime({ subagents: [explorer], onEvent: (value) => {
      const envelope = value as AgentEventEnvelope;
      if (envelope.event.type === "status" && envelope.event.status.activity?.phase === "waiting-subagents") waiting();
    } });
    const correct = () => runtime.steer({ text: "Correct the plan now." }, "active-turn", {
      id: "correction-user", role: "user", content: "Correct the plan now.",
      createdAt: "2026-10-13T00:00:00.000Z", steering: true,
    });
    const requests: AgentMessage[][] = [];
    const internals = runtime as unknown as {
      models: { streamSimple: (model: unknown, context: { messages: AgentMessage[] }) => ReturnType<typeof createAssistantMessageEventStream> };
    };
    internals.models = { streamSimple: (_model, context) => {
      requests.push([...context.messages]);
      const round = requests.length;
      const message = assistantMessage({
        content: round === 1
          ? [{ type: "toolCall", id: "delegate", name: "Task", arguments: { agent: "explorer", task: "Inspect the fixture." } }]
          : round === 2
            ? [{ type: "toolCall", id: "wait", name: "TaskWait", arguments: {} }]
            : [{ type: "text", text: "I have adjusted the plan." }],
        stopReason: round <= 2 ? "toolUse" : "stop",
      }) as unknown as AssistantMessage;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (round === 2 && timing === "before") correct();
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: round <= 2 ? "toolUse" : "stop", message });
        stream.end(message);
      });
      return stream;
    } };
    const running = runtime.prompt("Start the inspection.", "initial-user", "active-turn");
    try {
      await beganWaiting;
      if (timing === "during") {
        expect(requests).toHaveLength(2);
        correct();
      }
      await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3));
      expect(JSON.stringify(requests[2])).toContain("Correct the plan now.");
      expect(JSON.stringify(requests[2])).toContain(
        timing === "before"
          ? "Skipped because new user input is waiting."
          : "Interrupted by new user input.",
      );
      const delegate = subagentRuns.calls[0] as { signal: AbortSignal };
      expect(delegate.signal.aborted).toBe(false);
      expect(runtime.getStatus().currentTurnId).toBe("active-turn");
      expect(runtime.getStatus().isRunning).toBe(true);
      subagentRuns.resolveRun?.({ agentName: "explorer", status: "completed", report: "Fixture inspected.", turns: 1, toolCalls: 0 });
      await running;
      expect(JSON.stringify(requests.at(-1))).toContain("Fixture inspected.");
    } finally {
      await runtime.abort();
      await running;
      await runtime.dispose();
      subagentRuns.deferred = false;
    }
  });

  it("converges through TaskWait with reports and statuses", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.result = {
      agentName: "explorer",
      status: "failed",
      report: "The explorer subagent failed after 1 turn(s): no route.",
      turns: 1,
      toolCalls: 0,
      scratchReportPath: "/tmp/session-scratch/delegations/task-1/report.md",
      error: { code: "NETWORK_ERROR", message: "no route" },
    };
    const task = taskTool(runtime);
    const wait = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "TaskWait",
    );
    expect(wait).toBeDefined();
    expect((runtime as any).deferredToolNames.has("TaskWait")).toBe(false);

    const started = await task.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;
    // A failed delegate is no longer a failed Task call: the failure is
    // reported through TaskWait, which also carries the partial report.
    await expect(
      (runtime as any).agent.afterToolCall({ toolCall: { id: "task-1" } }),
    ).resolves.toBeUndefined();

    const converged = await wait.execute("wait-1", {
      delegationIds: [delegationId],
    });
    expect(converged.content[0].text).toContain("explorer");
    expect(converged.content[0].text).toContain("failed");
    expect(converged.content[0].text).toContain(
      "The explorer subagent failed after 1 turn(s): no route.",
    );
    expect(converged.details).toMatchObject({
      status: "completed",
      delegations: [
        {
          delegationId,
          agent: "explorer",
          status: "failed",
          startedAt: expect.any(Number),
          completedAt: expect.any(Number),
          scratchReportPath: "/tmp/session-scratch/delegations/task-1/report.md",
        },
      ],
    });

    subagentRuns.result = {
      agentName: "explorer",
      status: "aborted",
      report: "The explorer subagent was aborted after 6 turn(s).",
      turns: 6,
      toolCalls: 6,
    };
    const second = await task.execute("task-2", {
      agent: "explorer",
      task: "Find it.",
    });
    const secondId = (second.details as any).delegationId as string;
    const aborted = await wait.execute("wait-2", {
      delegationIds: [secondId],
    });
    // A settled run's own status reaches TaskWait unchanged; `truncated` went
    // with the turn limit (ADR 0253), so the partial-report status a stopped
    // delegate reports is `aborted`.
    expect(aborted.details).toMatchObject({
      delegations: [{ delegationId: secondId, status: "aborted" }],
    });

    subagentRuns.result = {
      agentName: "explorer",
      status: "timed_out",
      report: "The explorer subagent timed out after 2 turn(s).",
      turns: 2,
      toolCalls: 1,
      error: {
        code: "SUBAGENT_IDLE_TIMEOUT",
        message: `The subagent produced no activity for ${DEFAULT_SUBAGENT_IDLE_TIMEOUT_SECONDS} seconds.`,
      },
    };
    const third = await task.execute("task-3", {
      agent: "explorer",
      task: "Find it one more time.",
    });
    const thirdId = (third.details as any).delegationId as string;
    const timedOut = await wait.execute("wait-3", {
      delegationIds: [thirdId],
    });
    expect(timedOut.content[0].text).toContain("timed out");
    expect(timedOut.details).toMatchObject({
      delegations: [
        {
          delegationId: thirdId,
          status: "timed_out",
          error: { code: "SUBAGENT_IDLE_TIMEOUT" },
        },
      ],
    });

    await runtime.dispose();
  });

  it("waits for running delegates with mode all/any and stops them with TaskStop", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const task = taskTool(runtime);
    const wait = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "TaskWait",
    );
    const stop = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "TaskStop",
    );
    expect(stop).toBeDefined();

    const first = await task.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const second = await task.execute("task-2", {
      agent: "explorer",
      task: "Find it too.",
    });
    const firstId = (first.details as any).delegationId as string;
    const secondId = (second.details as any).delegationId as string;

    // mode "any" with minCompleted 1 converges as soon as one settles.
    const waiting = wait.execute("wait-1", {
      mode: "any",
      minCompleted: 1,
      timeoutSeconds: 5,
    });
    subagentRuns.resolveRun!({
      agentName: "explorer",
      status: "completed",
      report: "Found it in src/app.ts:12.",
      turns: 1,
      toolCalls: 2,
    });
    const converged = await waiting;
    expect(converged.details.status).toBe("completed");
    expect(converged.content[0].text).toContain("src/app.ts:12");

    const noOpStop = await stop.execute("stop-completed", {
      delegationIds: [firstId],
    });
    expect(noOpStop.content[0].text).toContain("No matching running");
    expect((runtime as any).delegations.get(firstId).status).toBe("completed");

    // TaskStop stops the still-running second delegate and reports "stopped".
    const stopped = await stop.execute("stop-1", { delegationIds: [secondId] });
    expect(stopped.details.stopped).toHaveLength(1);
    expect((stopped.details.stopped as Array<{ status: string }>)[0].status).toBe(
      "stopped",
    );
    expect((runtime as any).delegations.get(secondId).status).toBe("stopped");
    const afterStop = await wait.execute("wait-2", {
      delegationIds: [secondId],
    });
    expect(afterStop.content[0].text).toContain("stopped");
    expect(firstId).not.toBe(secondId);
    subagentRuns.deferred = false;

    await runtime.dispose();
  });

  it("scopes direct cancellation to selected IDs and the owning session", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    const other = createRuntime({ subagents: [explorer] });
    subagentRuns.deferred = true;
    subagentRuns.instances.length = 0;
    try {
      const start = async (owner: typeof runtime, callId: string) => {
        const result = await taskTool(owner).execute(callId, { agent: "explorer", task: callId });
        return String(result.details.delegationId);
      };
      const first = await start(runtime, "direct-A");
      const second = await start(runtime, "direct-B");
      const foreign = await start(other, "other-session");
      const stopped = await runtime.stopSubagents([first, first, foreign]);
      expect(stopped.details.stopped).toMatchObject([{ delegationId: first, status: "stopped" }]);
      expect((await runtime.stopSubagents([first])).details.stopped).toEqual([]);
      // Both remaining delegates must still be running to be selected by stop-all.
      expect((await runtime.stopSubagents()).details.stopped).toMatchObject([
        { delegationId: second, status: "stopped" },
      ]);
      expect((await other.stopSubagents()).details.stopped).toMatchObject([
        { delegationId: foreign, status: "stopped" },
      ]);
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
      await other.dispose();
    }
  });

  it.each(["tool", "desktop"])("returns pending cancellation when a delegate ignores %s stop", async (entry) => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.ignoreAbort = true;
    subagentRuns.resolveRun = undefined;
    const task = taskTool(runtime);
    const stop = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "TaskStop",
    );
    const started = await task.execute("task-unresponsive", {
      agent: "explorer",
      task: "Keep working unless cancellation reaches you.",
    });
    const delegationId = (started.details as any).delegationId as string;

    vi.useFakeTimers();
    try {
      const stopping = entry === "desktop"
        ? runtime.stopSubagents([delegationId])
        : stop.execute("stop-unresponsive", { delegationIds: [delegationId] });
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await stopping;
      expect(result.content[0].text).toContain("remain running");
      expect(result.details.stopped).toEqual([]);
      expect(result.details.stopPending).toMatchObject([
        { delegationId, status: "running" },
      ]);
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "running",
      );
    } finally {
      vi.useRealTimers();
      subagentRuns.ignoreAbort = false;
      subagentRuns.deferred = false;
    }

    (subagentRuns as any).resolveRun?.({
      agentName: "explorer",
      status: "aborted",
      report: "The delegated task was aborted.",
      turns: 0,
      toolCalls: 0,
    });
    await Promise.resolve();
    await Promise.resolve();
    await runtime.dispose();
  });

  it("caps running delegates per session at MAX_SUBAGENT_CONCURRENCY", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);
    const MAX = MAX_SUBAGENT_CONCURRENCY;

    const ids: string[] = [];
    for (let index = 0; index < MAX; index += 1) {
      const result = await tool.execute(`task-${index}`, {
        agent: "explorer",
        task: "Find it.",
      });
      ids.push((result.details as any).delegationId as string);
    }
    const over = await tool.execute("task-over", {
      agent: "explorer",
      task: "Find it.",
    });
    expect(over.content[0].text).toContain(
      `${MAX} subagents are already running`,
    );
    await expect(
      (runtime as any).agent.afterToolCall({ toolCall: { id: "task-over" } }),
    ).resolves.toEqual({ isError: true });
    expect((runtime as any).runningDelegations()).toHaveLength(MAX);

    // Freeing one slot (via stop) makes room again.
    const stop = (runtime as any).agent.state.tools.find(
      (tool: any) => tool.name === "TaskStop",
    );
    await stop.execute("stop-1", { delegationIds: [ids[0]] });
    await vi.waitFor(() => {
      expect((runtime as any).runningDelegations()).toHaveLength(MAX - 1);
    });
    const again = await tool.execute("task-again", {
      agent: "explorer",
      task: "Find it.",
    });
    expect((again.details as any).delegationId).toBeDefined();
    subagentRuns.deferred = false;

    await runtime.dispose();
  });

  it("keeps running delegates after the parent run ends", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);

    const started = await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;
    expect((runtime as any).runningDelegations()).toHaveLength(1);

    await (runtime as any).handleAgentEvent({ type: "agent_end" });
    expect((runtime as any).delegations.get(delegationId).status).toBe(
      "running",
    );
    expect((runtime as any).runningDelegations()).toHaveLength(1);

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("aborts running delegates on user abort or dispose, not on parent idle", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);

    const started = await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;

    await runtime.abort();
    await vi.waitFor(() => {
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "aborted",
      );
    });
    expect((runtime as any).runningDelegations()).toHaveLength(0);

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("keeps interrupted delegates resumable after parent rate-limit exhaustion", async () => {
    const onEvent = vi.fn();
    const runtime = createRuntime({ subagents: [explorer], onEvent });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);
    const handleAgentEvent = (runtime as any).handleAgentEvent.bind(runtime);

    const started = await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;
    expect((runtime as any).runningDelegations()).toHaveLength(1);

    (runtime as any).providerRateLimitRetryAttempt =
      PROVIDER_RATE_LIMIT_MAX_RETRIES;
    const rateLimitedMessage = {
      role: "assistant",
      content: [{ type: "text", text: "partial response" }],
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
      stopReason: "error",
      errorMessage: '429: {"error":{"type":"rate_limit_error"}}',
      timestamp: 2,
    };

    await handleAgentEvent({ type: "message_start", message: rateLimitedMessage });
    await handleAgentEvent({ type: "message_end", message: rateLimitedMessage });
    await handleAgentEvent({ type: "turn_end" });
    await handleAgentEvent({ type: "agent_end", messages: [] });

    const events = onEvent.mock.calls.map(([envelope]) => (envelope as any).event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "PROVIDER_RATE_LIMITED" }),
      }),
    );
    expect(events.some((event) => event.type === "agent_end")).toBe(true);
    expect(runtime.getStatus().isRunning).toBe(false);

    await vi.waitFor(() => {
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "failed",
      );
    });
    expect((runtime as any).delegationChains.resolveResume({
      resume: delegationId, agentName: "explorer", runningDelegationIds: new Set(),
    }).ok).toBe(true);

    const prompt = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);
    await (runtime as any).resumeAfterDelegations();
    expect(prompt).not.toHaveBeenCalled();

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("feeds finished reports back after the parent run ends", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);
    const prompt = vi.fn(async () => undefined);
    const waitForIdle = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = waitForIdle;

    await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });

    const resume = (runtime as any).resumeAfterDelegations();
    subagentRuns.resolveRun!({
      agentName: "explorer",
      status: "completed",
      report: "src/app.ts:12 misses the null check.",
      turns: 2,
      toolCalls: 3,
    });
    await resume;

    expect(prompt).toHaveBeenCalledTimes(1);
    const delivered = String(
      (prompt.mock.calls as unknown as unknown[][])[0]?.[0] ?? "",
    );
    expect(delivered).toContain("src/app.ts:12 misses the null check.");
    expect(delivered).toContain("Integrate their reports");

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("feeds a report that settled before the parent idled (#226)", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);
    const prompt = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);

    const started = await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;

    // The explorer finishes while the parent is still on its own line of work…
    subagentRuns.resolveRun!({
      agentName: "explorer",
      status: "completed",
      report: "src/app.ts:12 misses the null check.",
      turns: 1,
      toolCalls: 1,
    });
    await vi.waitFor(() => {
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "completed",
      );
    });
    expect((runtime as any).keepTurnOpenForDelegates()).toBe(true);

    // …and the parent then idles without a TaskWait. The settled report is
    // "done and unpublished", not "unfinished": it must still reach the parent.
    await (runtime as any).resumeAfterDelegations();

    expect(prompt).toHaveBeenCalledTimes(1);
    const delivered = String(
      (prompt.mock.calls as unknown as unknown[][])[0]?.[0] ?? "",
    );
    expect(delivered).toContain("src/app.ts:12 misses the null check.");
    expect((runtime as any).keepTurnOpenForDelegates()).toBe(false);

    // Single shot: a later idle does not replay it.
    await (runtime as any).resumeAfterDelegations();
    expect(prompt).toHaveBeenCalledTimes(1);

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("does not replay a report that TaskWait already returned", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const tool = taskTool(runtime);
    const wait = (runtime as any).agent.state.tools.find(
      (entry: any) => entry.name === "TaskWait",
    );
    const prompt = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);

    const started = await tool.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const delegationId = (started.details as any).delegationId as string;
    subagentRuns.resolveRun!({
      agentName: "explorer",
      status: "completed",
      report: "src/app.ts:12 misses the null check.",
      turns: 1,
      toolCalls: 1,
    });
    await vi.waitFor(() => {
      expect((runtime as any).delegations.get(delegationId).status).toBe(
        "completed",
      );
    });

    const result = await wait.execute("wait-1", { delegationIds: [delegationId] });
    expect(result.content[0].text).toContain("src/app.ts:12 misses the null check.");
    expect((runtime as any).keepTurnOpenForDelegates()).toBe(false);

    await (runtime as any).resumeAfterDelegations();
    expect(prompt).not.toHaveBeenCalled();

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("auto-delivers TaskWait reports omitted by the bounded result", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const task = taskTool(runtime);
    const wait = (runtime as any).agent.state.tools.find(
      (entry: any) => entry.name === "TaskWait",
    );
    const prompt = vi.fn(async () => undefined);
    (runtime as any).agent.prompt = prompt;
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);

    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const started = await task.execute(`task-${index}`, {
        agent: "explorer",
        task: "Find it.",
      });
      ids.push((started.details as any).delegationId as string);
    }
    for (let index = 0; index < 5; index += 1) {
      subagentRuns.resolveRun!({
        agentName: "explorer",
        status: "completed",
        report: `report-${index}-${"x".repeat(12_000)}`,
        turns: 1,
        toolCalls: 1,
      });
      await vi.waitFor(() => {
        expect((runtime as any).delegations.get(ids[index]).status).toBe(
          "completed",
        );
      });
    }

    const result = await wait.execute("wait-1", { delegationIds: ids });
    expect(result.content[0].text).toContain("more result");
    expect((runtime as any).delegations.get(ids[0]).reportDelivered).toBe(true);
    expect((runtime as any).delegations.get(ids[4]).reportDelivered).toBe(false);
    expect((runtime as any).keepTurnOpenForDelegates()).toBe(true);

    await (runtime as any).resumeAfterDelegations();

    expect(prompt).toHaveBeenCalledTimes(1);
    const delivered = String(
      (prompt.mock.calls as unknown as unknown[][])[0]?.[0] ?? "",
    );
    expect(delivered).toContain("report-4-");
    expect((runtime as any).delegations.get(ids[4]).reportDelivered).toBe(true);
    expect((runtime as any).keepTurnOpenForDelegates()).toBe(false);

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("lists a heartbeat for a running delegate", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const task = taskTool(runtime);
    const list = (runtime as any).agent.state.tools.find(
      (candidate: { name: string }) => candidate.name === "TaskList",
    );

    const started = await task.execute("task-1", {
      agent: "explorer",
      task: "Find it.",
    });
    const listed = await list.execute("list-1", {});
    expect(listed.content[0].text).toContain("running");
    expect(listed.content[0].text).toContain("explorer");
    expect(listed.content[0].text).toContain(
      (started.details as { delegationId: string }).delegationId,
    );

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("keeps a running delegation out of the resumable list TaskList reports", async () => {
    const runtime = createRuntime({ subagents: [explorer] });
    const internals = runtime as any;
    subagentRuns.calls.length = 0;
    subagentRuns.instances.length = 0;
    subagentRuns.deferred = true;
    subagentRuns.resolveRun = undefined;
    const started = await internals.agent.state.tools
      .find((candidate: { name: string }) => candidate.name === "Task")
      .execute("task-1", { agent: "explorer", task: "Find it." });
    const delegationId = (started.details as { delegationId: string }).delegationId;

    const listed = await internals.agent.state.tools
      .find((candidate: { name: string }) => candidate.name === "TaskList")
      .execute("list-1", {});
    // The running delegation is reported as progress, never as a resume target:
    // resuming it is a tool error the parent must not be lured into.
    expect(listed.details.delegations).toContainEqual(
      expect.objectContaining({ delegationId, status: "running" }),
    );
    expect(listed.details.resumable).toEqual([]);
    expect(listed.content[0].text).not.toContain("Reusable subagent sessions");
    expect(listed.content[0].text).toContain(`delegationIds=["${delegationId}"]`);
    expect(listed.content[0].text).not.toContain("job=");

    subagentRuns.deferred = false;
    await runtime.dispose();
  });

  it("scopes a mutating delegate's tool calls with its permission", async () => {
    const mutator: SubagentDefinition = {
      name: "fixer",
      description: "Implement a multi-file change.",
      tools: ["Read", "Edit", "Write"],
      permission: "accept-edits",
      prompt: "Implement it.",
      source: "builtin",
    };
    const host = {
      call: vi.fn((method: string) => {
        if (method === "project.instructions.resolve") {
          return Promise.resolve(undefined);
        }
        if (method === "tools.execute") {
          return Promise.resolve({ ok: true, content: {} });
        }
        return Promise.resolve({ ok: true, content: {} });
      }),
      onNotification: vi.fn(() => () => {}),
    };
    const runtime = createRuntime({
      subagents: [mutator],
      host: host as never,
    });
    subagentRuns.calls.length = 0;
    const tool = taskTool(runtime);

    await tool.execute("task-1", { agent: "fixer", task: "Do it." });
    const options = subagentRuns.calls[0];
    // The delegate's tools are wrapped; the wrapper forwards the permission
    // scope into the host RPC while the call runs, then clears it.
    const wrappedRead = options.tools.find((entry: any) => entry.name === "Read");
    await wrappedRead.execute("read-1", { path: "src/app.ts" }, undefined, undefined);
    expect(host.call).toHaveBeenCalledWith(
      "tools.execute",
      expect.objectContaining({ permissionScope: "accept-edits" }),
    );
    expect((runtime as any).delegatePermissionScopes.has("read-1")).toBe(false);

    // Definitions without a permission stay unwrapped: the delegate's tools
    // are the catalog's own tools, so their RPC carries no scope.
    const plainRuntime = createRuntime({ subagents: [explorer] });
    subagentRuns.calls.length = 0;
    await taskTool(plainRuntime).execute("task-2", {
      agent: "explorer",
      task: "Find it.",
    });
    const plainOptions = subagentRuns.calls[0];
    expect(
      plainOptions.tools.some((entry: any) => entry.name === "Read"),
    ).toBe(true);

    await runtime.dispose();
    await plainRuntime.dispose();
  });

  it("keeps subagent rows out of the parent model context", async () => {
    const history: UiMessage[] = [
      {
        id: "user-1",
        role: "user",
        content: "Review the diff.",
        createdAt: "2026-08-06T00:00:00.000Z",
        status: "complete",
      },
      {
        id: "assistant-child",
        role: "assistant",
        content: "Reading src/app.ts",
        createdAt: "2026-08-06T00:00:01.000Z",
        status: "complete",
        parentToolCallId: "task-1",
        agentName: "reviewer",
      },
      {
        id: "assistant-parent",
        role: "assistant",
        content: "The reviewer found one issue.",
        createdAt: "2026-08-06T00:00:02.000Z",
        status: "complete",
      },
    ];
    const runtime = createRuntime({ subagents: [explorer], history });

    const ids = ((runtime as any).fullEntries as Array<any>).map(
      (entry) => entry.id,
    );
    expect(ids).toContain("user-1");
    expect(ids).toContain("assistant-parent");
    expect(ids).not.toContain("assistant-child");

    await runtime.dispose();
  });

  describe("resume (ADR 0279)", () => {
    /** Rows a delegate left in the transcript, tagged with its `Task` call. */
    function delegateRow(
      id: string,
      parentToolCallId: string,
      overrides: Partial<UiMessage> = {},
    ): UiMessage {
      return {
        id,
        role: "assistant",
        content: "reading src/app.ts",
        createdAt: "2026-08-06T00:00:01.000Z",
        status: "complete",
        parentToolCallId,
        agentName: "explorer",
        ...overrides,
      };
    }

    async function startTask(
      runtime: DesktopAgentRuntime,
      toolCallId: string,
      args: Record<string, unknown>,
    ) {
      return taskTool(runtime).execute(toolCallId, args);
    }

    it("seeds a resumed run with the chain's prior messages and keeps its model", async () => {
      const history: UiMessage[] = [
        delegateRow("child-1", "task-1"),
        {
          id: "tool-1",
          role: "tool",
          content: "",
          createdAt: "2026-08-06T00:00:02.000Z",
          toolCallId: "read-1",
          toolName: "Read",
          toolArgs: { path: "src/app.ts" },
          toolResult: {
            content: [{ type: "text", text: "line one\nline two" }],
          },
          toolStatus: "success",
          parentToolCallId: "task-1",
          agentName: "explorer",
        },
      ];
      const runtime = createRuntime({ subagents: [explorer], history });
      (runtime as any).transcriptHistory.push({
        id: "task-1",
        role: "tool",
        content: "",
        createdAt: "2026-08-06T00:00:00.000Z",
        toolCallId: "task-1",
        toolName: "Task",
        toolArgs: { agent: "explorer", task: "Explore the parser." },
        toolResult: { details: { delegationId: "del-1", agent: "explorer" } },
        toolStatus: "success",
      });
      (runtime as any).delegationChains.hydrate(
        (await import("./delegation-history.js")).rebuildChainsFromTranscript(
          (runtime as any).transcriptHistory,
        ),
      );

      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;
      const started = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      subagentRuns.deferred = false;

      expect((started.details as any).resumedFrom).toBe("del-1");
      expect(subagentRuns.calls).toHaveLength(1);
      const options = subagentRuns.calls[0];
      // The resumed delegate replays the original brief plus its own rows; the
      // new brief is the user turn `prompt()` adds, not part of the seed.
      expect(options.task).toBe("Now cover the lexer.");
      expect(options.initialMessages[0]).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "Explore the parser." }],
      });
      expect(
        options.initialMessages.some(
          (message: any) =>
            message.role === "assistant" &&
            message.content.some(
              (block: any) => block.type === "toolCall" && block.name === "Read",
            ),
        ),
      ).toBe(true);
      const internals = runtime as any;
      const delegationId = (started.details as any).delegationId as string;
      const record = internals.delegations.get(delegationId);
      expect(record.resumedFrom).toBe("del-1");
      expect(record.delegateSessionId).toBe("del-1");
      // The chain owns its calls now (ADR 0279); the id resolves to both.
      expect(internals.delegationChains.lookup(delegationId).toolCallIds).toEqual([
        "task-1",
        "task-2",
      ]);

      await runtime.dispose();
    });

    it("rejects a model override on resume", async () => {
      const history: UiMessage[] = [delegateRow("child-1", "task-1")];
      const runtime = createRuntime({ subagents: [explorer], history });
      (runtime as any).transcriptHistory.push({
        id: "task-1",
        role: "tool",
        content: "",
        createdAt: "2026-08-06T00:00:00.000Z",
        toolCallId: "task-1",
        toolName: "Task",
        toolArgs: { agent: "explorer", task: "Explore." },
        toolResult: { details: { delegationId: "del-1" } },
        toolStatus: "success",
      });

      subagentRuns.calls.length = 0;
      const result = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "More.",
        resume: "del-1",
        model: "local/local-model",
      });

      expect(String((result.details as any).error)).toContain(
        "cannot change its model",
      );
      expect(subagentRuns.calls).toHaveLength(0);
      await runtime.dispose();
    });

    it("reports an unknown resume id without starting a delegate", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      subagentRuns.calls.length = 0;
      const result = await startTask(runtime, "task-1", {
        agent: "explorer",
        task: "Continue.",
        resume: "missing",
      });
      const message = String((result.details as any).error);
      expect(message).toContain("Unknown delegation");
      expect(message).toContain("No reusable subagent sessions");
      expect(subagentRuns.calls).toHaveLength(0);
      await runtime.dispose();
    });

    it("refuses to resume a running delegation", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;
      const first = await startTask(runtime, "task-1", {
        agent: "explorer",
        task: "Find it.",
      });
      const delegationId = (first.details as any).delegationId as string;
      const second = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Again.",
        resume: delegationId,
      });
      expect(String((second.details as any).error)).toContain("still running");
      expect(subagentRuns.calls).toHaveLength(1);
      subagentRuns.resolveRun?.({
        agentName: "explorer",
        status: "completed",
        report: "done",
        turns: 1,
        toolCalls: 0,
      });
      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    it("marks a chain resumable only after it settles", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;
      const started = await startTask(runtime, "task-1", {
        agent: "explorer",
        task: "Find it.",
      });
      const delegationId = (started.details as any).delegationId as string;
      const internals = runtime as any;
      expect(
        internals.delegationChains.lookup(delegationId).latestStatus,
      ).toBe("running");
      subagentRuns.resolveRun?.({
        agentName: "explorer",
        status: "completed",
        report: "done",
        turns: 1,
        toolCalls: 0,
      });
      await vi.waitFor(() => {
        expect(
          internals.delegationChains.lookup(delegationId).latestStatus,
        ).toBe("completed");
      });
      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    it("lists a settled delegation through TaskList, not in the system prompt", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;
      const started = await startTask(runtime, "task-1", {
        agent: "explorer",
        task: "Find it.",
        description: "find the bug",
      });
      const delegationId = (started.details as any).delegationId as string;
      const promptWhileRunning = internals.composedSystemPrompt;
      subagentRuns.resolveRun?.({
        agentName: "explorer",
        status: "completed",
        report: "done",
        turns: 1,
        toolCalls: 0,
      });
      // ADR 0337: a settlement must not rewrite the request prefix providers
      // cache on, so the instructions stay byte-identical and the list is read
      // on demand instead.
      await vi.waitFor(() => {
        expect(internals.delegations.get(delegationId)?.status).toBe("completed");
      });
      expect(internals.composedSystemPrompt).toBe(promptWhileRunning);
      expect(internals.agent.state.systemPrompt).toBe(promptWhileRunning);
      expect(internals.agent.state.systemPrompt).not.toContain(delegationId);

      const listed = await internals.agent.state.tools
        .find((tool: any) => tool.name === "TaskList")
        .execute("list-1", {});
      expect(listed.content[0].text).toContain(
        `explorer / ${delegationId}: find the bug`,
      );
      expect(listed.details.resumable).toContainEqual(
        expect.objectContaining({
          agent: "explorer",
          delegationId,
          objective: "find the bug",
        }),
      );
      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    /** A `Task` row a restart rebuilds its chains from. */
    function restartedTaskRow(
      taskCallId: string,
      delegationId: string,
      details: Record<string, unknown> = {},
    ): UiMessage {
      return {
        id: `row-${taskCallId}`,
        role: "tool",
        content: "",
        createdAt: "2026-08-06T00:00:00.000Z",
        toolCallId: taskCallId,
        toolName: "Task",
        toolArgs: { agent: "explorer", task: "Explore the parser." },
        toolResult: {
          details: { delegationId, agent: "explorer", ...details },
        },
        toolStatus: "success",
      };
    }

    /** The envelope shape a delegate's own `SubagentRun` sends. */
    function delegateEnvelope(
      parentToolCallId: string,
      event: Record<string, unknown>,
    ): AgentEventEnvelope {
      return {
        sessionId: "session-1",
        turnId: "turn-1",
        ts: Date.now(),
        event: event as unknown as AgentEventEnvelope["event"],
        parentToolCallId,
        agentName: "explorer",
      };
    }

    it("resumes both delegates interrupted by parent failure with their own history", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.instances.length = 0;
      subagentRuns.result = undefined;
      subagentRuns.deferred = true;
      try {
        const ids: string[] = [];
        for (let index = 0; index < 2; index++) {
          const callId = `original-${index}`;
          const started = await startTask(runtime, callId, { agent: "explorer", task: `Task ${index}` });
          ids.push((started.details as any).delegationId);
          subagentRuns.calls[index].onEvent(delegateEnvelope(callId, { type: "message_end", message: {
            id: `child-${index}`, role: "assistant", content: `Finding ${index}`,
            createdAt: "2026-10-04T00:00:00.000Z", status: "complete",
          } }));
        }
        internals.terminateParentTurn();
        await vi.waitFor(() => {
          expect(ids.map((id) => internals.delegations.get(id).status)).toEqual(["failed", "failed"]);
        });
        expect(internals.runningDelegations()).toHaveLength(0);
        for (const id of ids) {
          expect(internals.delegations.get(id).result).toMatchObject({ status: "failed",
            error: { code: "SUBAGENT_PARENT_FAILED", resumeId: id } });
        }
        internals.agent.prompt = vi.fn(async () => undefined);
        internals.agent.waitForIdle = vi.fn(async () => undefined);
        await runtime.prompt("Continue the failed delegates");
        subagentRuns.deferred = false;
        for (let index = 0; index < 2; index++) {
          const result = await startTask(runtime, `resumed-${index}`, {
            agent: "explorer", task: "Continue", resume: ids[index],
          });
          expect((result.details as any).resumedFrom).toBe(ids[index]);
          const context = JSON.stringify(subagentRuns.calls.at(-1).initialMessages);
          expect(context).toContain(`Finding ${index}`);
          expect(context).not.toContain(`Finding ${1 - index}`);
        }
      } finally {
        subagentRuns.deferred = false;
        await runtime.dispose();
      }
    });

    it.each(["abort", "TaskStop"])("explicit %s wins over a pending parent-error interruption", async (action) => {
      const runtime = createRuntime({ subagents: [explorer] });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.instances.length = 0;
      subagentRuns.deferred = true;
      subagentRuns.ignoreAbort = true;
      try {
        const started = await startTask(runtime, "original", { agent: "explorer", task: "Find it" });
        const id = (started.details as any).delegationId;
        internals.terminateParentTurn();
        const cancelled = action === "abort" ? runtime.abort() : internals.agent.state.tools
          .find((tool: any) => tool.name === "TaskStop").execute("stop", { delegationIds: [id] });
        subagentRuns.resolveRun?.({ agentName: "explorer", status: "aborted", report: "Aborted",
          turns: 1, toolCalls: 0 });
        await cancelled;
        await vi.waitFor(() => expect(internals.delegations.get(id).status).toBe(action === "abort" ? "aborted" : "stopped"));
        expect(internals.delegationChains.resolveResume({ resume: id, agentName: "explorer",
          runningDelegationIds: new Set() }).ok).toBe(false);
      } finally {
        subagentRuns.ignoreAbort = false;
        subagentRuns.deferred = false;
        await runtime.dispose();
      }
    });

    it("records a delegate's reads in-session so the same session can resume them", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.instances.length = 0;
      subagentRuns.result = undefined;
      subagentRuns.deferred = true;

      const started = await startTask(runtime, "task-1", {
        agent: "explorer",
        task: "Find it.",
        description: "find the bug",
      });
      const delegationId = (started.details as any).delegationId as string;
      // A live delegate's tool events reach the runtime through the Task wiring.
      const onEvent = subagentRuns.calls[0].onEvent as (
        envelope: AgentEventEnvelope,
      ) => void;
      onEvent(
        delegateEnvelope("task-1", {
          type: "tool_start",
          toolCallId: "read-1",
          toolName: "Read",
          args: { path: "src/deep.ts" },
        }),
      );
      onEvent(
        delegateEnvelope("task-1", {
          type: "tool_end",
          toolCallId: "read-1",
          result: { content: [{ type: "text", text: "line one\nline two" }] },
          isError: false,
        }),
      );

      // The row a later resume replays keeps the call's arguments.
      const row = (internals.transcriptHistory as UiMessage[]).find(
        (entry) => entry.toolCallId === "read-1",
      );
      expect(row).toMatchObject({
        role: "tool",
        toolName: "Read",
        toolArgs: { path: "src/deep.ts" },
        parentToolCallId: "task-1",
        agentName: "explorer",
      });
      expect(internals.delegationChains.lookup(delegationId)).toMatchObject({
        readFiles: ["src/deep.ts"],
        readLineCount: 2,
      });

      subagentRuns.resolveRun?.({
        agentName: "explorer",
        status: "completed",
        report: "done",
        turns: 1,
        toolCalls: 1,
      });
      // The resumable list moved out of the system prompt into `TaskList`
      // (ADR 0337): the instructions must not change when a delegation settles,
      // or every settlement would invalidate the cached request prefix.
      const promptBeforeSettlement = internals.composedSystemPrompt;
      await vi.waitFor(() => {
        expect(internals.agent.state.systemPrompt).toBe(promptBeforeSettlement);
      });
      expect(internals.agent.state.systemPrompt).not.toContain(
        "Files read: src/deep.ts",
      );
      const listed = await internals.agent.state.tools
        .find((tool: any) => tool.name === "TaskList")
        .execute("list-1", {});
      expect(listed.content[0].text).toContain("Files read: src/deep.ts");
      expect(listed.details.resumable).toContainEqual(
        expect.objectContaining({
          agent: "explorer",
          delegationId,
          files: ["src/deep.ts"],
        }),
      );
      expect(
        internals.delegationChains
          .resumableList({ runningDelegationIds: new Set() })
          .find(
            (chain: { latestDelegationId: string }) =>
              chain.latestDelegationId === delegationId,
          )?.readFiles,
      ).toEqual(["src/deep.ts"]);

      // No restart in between: the same runtime resumes and replays that read.
      subagentRuns.calls.length = 0;
      const resumed = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Now the rest.",
        resume: delegationId,
      });
      expect((resumed.details as any).resumedFrom).toBe(delegationId);
      expect(subagentRuns.calls).toHaveLength(1);
      const initial = subagentRuns.calls[0].initialMessages as Array<any>;
      expect(
        initial.some(
          (message: any) =>
            message.role === "assistant" &&
            message.content.some(
              (block: any) =>
                block.type === "toolCall" && block.arguments?.path === "src/deep.ts",
            ),
        ),
      ).toBe(true);

      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    it("refuses to resume a chain a restart rebuilt from a stopped Task row", async () => {
      const history: UiMessage[] = [
        restartedTaskRow("task-1", "del-1", { status: "stopped" }),
        delegateRow("child-1", "task-1"),
      ];
      const runtime = createRuntime({ subagents: [explorer], history });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = false;

      const result = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Continue.",
        resume: "del-1",
      });

      expect(String((result.details as any).error)).toContain(
        'ended as "stopped"',
      );
      expect(String((result.details as any).error)).toContain("cannot be resumed");
      expect(subagentRuns.calls).toHaveLength(0);
      await runtime.dispose();
    });

    it.each(["completed", "failed"])("resumes a chain a restart rebuilt from a %s Task row", async (status) => {
      const history: UiMessage[] = [
        restartedTaskRow("task-1", "del-1", { status,
          ...(status === "failed" ? { error: { code: "SUBAGENT_PARENT_FAILED" } } : {}) }),
        delegateRow("child-1", "task-1"),
      ];
      const runtime = createRuntime({ subagents: [explorer], history });
      subagentRuns.calls.length = 0;
      subagentRuns.result = undefined;
      subagentRuns.deferred = false;

      const result = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Continue.",
        resume: "del-1",
      });

      expect((result.details as any).error).toBeUndefined();
      expect((result.details as any).resumedFrom).toBe("del-1");
      expect(subagentRuns.calls).toHaveLength(1);
      expect(subagentRuns.calls[0].initialMessages).toBeDefined();
      await runtime.dispose();
    });

    it.each(["session", "opt-in", "definition", "fallback", "missing"])("resumes only an authorized %s binding with a colliding private pin (#841)", async (source) => {
      const privatePin = { ...provider, id: "other-account", modelId: "recorded-model", modelConfig: undefined };
      const authorized = { ...privatePin, id: "authorized-account" };
      const own = { providerId: authorized.id, modelId: authorized.modelId };
      const target = {
        ...explorer,
        ...(source === "definition" ? { model: own } : {}),
        ...(source === "fallback" ? { fallbackModels: [own] } : {}),
      };
      const runtime = createRuntime({
        provider: source === "session" ? authorized : provider,
        subagents: [target],
        subagentProviders: {
          "other/recorded-model": privatePin,
          ...(source !== "missing" ? { "authorized-account/recorded-model": authorized } : {}),
        },
        subagentModelKeys: source === "opt-in" ? ["authorized-account/recorded-model"] : [],
        history: [restartedTaskRow("task-1", "del-1", { status: "completed", modelId: "recorded-model" }), delegateRow("child-1", "task-1")],
      });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = false;
      try {
        const result = await startTask(runtime, "task-2", { agent: "explorer", task: "Continue.", resume: "del-1" });
        expect(result.details.error).toBeUndefined();
        expect(subagentRuns.calls[0].provider).toBe(source === "missing" ? provider : authorized);
        const records = (runtime as unknown as { delegations: Map<string, { modelChangedFrom?: string }> }).delegations;
        expect(records.get(result.details.delegationId)?.modelChangedFrom).toBe(source === "missing" ? "recorded-model" : undefined);
      } finally { await runtime.dispose(); }
    });

    it.each([true, false])("reauthorizes a live resume key after its turn grant expires: allowed=%s (#841)", async (allowed) => {
      const selected = { ...provider, id: "dynamic", modelId: "dynamic-model", modelConfig: undefined };
      const host = { call: allowed ? vi.fn().mockResolvedValue(selected) : vi.fn().mockRejectedValue(new Error("revoked")) };
      const runtime = createRuntime({
        subagents: [explorer], host,
        history: [restartedTaskRow("task-1", "del-1", { status: "completed", modelId: selected.modelId }), delegateRow("child-1", "task-1")],
      });
      const registry = (runtime as unknown as { delegationChains: { lookup(id: string): { latestModelKey?: string } | undefined } }).delegationChains;
      const chain = registry.lookup("del-1");
      if (!chain) throw new Error("fixture chain missing");
      chain.latestModelKey = "dynamic/dynamic-model";
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = false;
      try {
        await startTask(runtime, "task-2", { agent: "explorer", task: "Continue.", resume: "del-1" });
        expect(host.call).toHaveBeenCalledWith("provider.resolveSubagentModel", { key: "dynamic/dynamic-model" });
        expect(subagentRuns.calls[0].provider).toBe(allowed ? selected : provider);
      } finally { await runtime.dispose(); }
    });

    it("does not start a resumed delegate after Stop during authorization (#841)", async () => {
      let resolveGrant: (value: RuntimeProviderConfig) => void = () => {};
      const host = { call: vi.fn().mockImplementation(() => new Promise<RuntimeProviderConfig>((resolve) => { resolveGrant = resolve; })) };
      const runtime = createRuntime({ subagents: [explorer], host,
        history: [restartedTaskRow("task-1", "del-1", { status: "completed", modelId: provider.modelId }), delegateRow("child-1", "task-1")],
      });
      const registry = (runtime as unknown as { delegationChains: { lookup(id: string): { latestModelKey?: string } | undefined } }).delegationChains;
      const chain = registry.lookup("del-1");
      if (!chain) throw new Error("fixture chain missing");
      chain.latestModelKey = "dynamic/local-model";
      subagentRuns.calls.length = 0;
      try {
        const pending = startTask(runtime, "task-2", { agent: "explorer", task: "Continue.", resume: "del-1" });
        await runtime.abort();
        resolveGrant(provider);
        expect((await pending).details.error).toContain("parent turn ended");
        expect(subagentRuns.calls).toHaveLength(0);
      } finally { await runtime.dispose(); }
    });

    it("allows only one parallel resume while model authorization yields (#841)", async () => {
      const runtime = createRuntime({
        subagents: [explorer],
        history: [restartedTaskRow("task-1", "del-1", { status: "completed", modelId: provider.modelId }), delegateRow("child-1", "task-1")],
      });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;
      try {
        const results = await Promise.all(["task-2", "task-3"].map((id) => startTask(runtime, id, { agent: "explorer", task: "Continue.", resume: "del-1" })));
        expect(results.filter((result) => !result.details.error)).toHaveLength(1);
        expect(results.find((result) => result.details.error)?.details.error).toContain("still running");
        expect(subagentRuns.calls).toHaveLength(1);
      } finally { subagentRuns.deferred = false; await runtime.dispose(); }
    });

    it("keeps a resumed chain on its recorded model after the session model moved", async () => {
      const remote = {
        ...provider,
        id: "remote",
        name: "Remote",
        modelId: "remote-model",
        modelConfig: undefined,
      };
      const moved = { ...provider, modelId: "next-model", modelConfig: undefined };
      const history: UiMessage[] = [
        restartedTaskRow("task-1", "del-1", {
          status: "completed",
          modelId: "remote-model",
        }),
        delegateRow("child-1", "task-1"),
      ];
      const runtime = createRuntime({
        provider: moved,
        subagents: [explorer],
        history,
        subagentProviders: { "remote/remote-model": remote },
        subagentModelKeys: ["remote/remote-model"],
      });
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = true;

      const result = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Continue.",
        resume: "del-1",
      });

      // The session model is no reason to refuse: the chain keeps its own.
      expect((result.details as any).error).toBeUndefined();
      expect((result.details as any).resumedFrom).toBe("del-1");
      expect(subagentRuns.calls[0].provider).toBe(remote);

      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    it("continues a chain whose recorded binding is gone and reports the change", async () => {
      const onEvent = vi.fn();
      const history: UiMessage[] = [
        restartedTaskRow("task-1", "del-1", {
          status: "completed",
          modelId: "gone-model",
        }),
        delegateRow("child-1", "task-1"),
      ];
      const runtime = createRuntime({ subagents: [explorer], history, onEvent });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.instances.length = 0;
      subagentRuns.deferred = true;

      const args = { agent: "explorer", task: "Continue.", resume: "del-1" };
      const result = await startTask(runtime, "task-2", args);
      const delegationId = (result.details as any).delegationId as string;

      // Refusing would strand the chain forever, so it continues on the
      // definition's current binding and records what it left behind.
      expect((result.details as any).error).toBeUndefined();
      expect((result.details as any).resumedFrom).toBe("del-1");
      expect(subagentRuns.calls[0].provider).toBe(provider);
      expect(internals.delegations.get(delegationId).modelChangedFrom).toBe(
        "gone-model",
      );

      // …and the parent sees it on the settled Task row.
      const handle = internals.handleAgentEvent.bind(runtime);
      await handle({
        type: "tool_execution_start",
        toolName: "Task",
        toolCallId: "task-2",
        args,
      });
      await handle({
        type: "tool_execution_end",
        toolName: "Task",
        toolCallId: "task-2",
        result,
        isError: false,
      });
      subagentRuns.resolveRun?.({
        agentName: "explorer",
        status: "completed",
        report: "done",
        turns: 1,
        toolCalls: 0,
      });
      await vi.waitFor(() => {
        const snapshots = onEvent.mock.calls
          .map(([envelope]) => envelope as any)
          .filter(
            (envelope) =>
              envelope.event.type === "message_end" &&
              envelope.event.message.role === "tool",
          );
        expect(snapshots).toHaveLength(1);
      });
      const snapshot = onEvent.mock.calls
        .map(([envelope]) => envelope as any)
        .find(
          (envelope) =>
            envelope.event.type === "message_end" &&
            envelope.event.message.role === "tool",
        );
      expect(snapshot.event.message.toolResult.details).toMatchObject({
        delegationId,
        status: "completed",
        modelChangedFrom: "gone-model",
      });

      subagentRuns.deferred = false;
      await runtime.dispose();
    });

    it("drops a chain whose rows are gone and keeps its id out of the reusable list", async () => {
      const history: UiMessage[] = [
        restartedTaskRow("task-1", "del-1", { status: "completed" }),
        restartedTaskRow("task-9", "del-2", { status: "completed" }),
        delegateRow("child-2", "task-9"),
      ];
      const runtime = createRuntime({ subagents: [explorer], history });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.deferred = false;
      expect(internals.delegationChains.lookup("del-2")).toBeDefined();

      const result = await startTask(runtime, "task-2", {
        agent: "explorer",
        task: "Continue.",
        resume: "del-1",
      });
      const message = String((result.details as any).error);

      expect(message).toContain('Delegation "del-1" has no recorded history');
      // The chain is dropped before the message is composed, so the id it
      // names can never come back as its own suggestion (ADR 0279 §4).
      expect(message).not.toContain("Reusable: explorer / del-1");
      expect(message.split("Reusable: ")[1]).toBe("explorer / del-2.");
      expect(internals.delegationChains.lookup("del-1")).toBeUndefined();
      expect(
        internals.delegationChains
          .resumableList({ runningDelegationIds: new Set() })
          .map((chain: { latestDelegationId: string }) => chain.latestDelegationId),
      ).toEqual(["del-2"]);
      expect(subagentRuns.calls).toHaveLength(0);
      await runtime.dispose();
    });

    it("keeps a running chain in the registry when a sibling settles", async () => {
      const runtime = createRuntime({ subagents: [explorer] });
      const internals = runtime as any;
      subagentRuns.calls.length = 0;
      subagentRuns.instances.length = 0;
      subagentRuns.result = undefined;
      subagentRuns.deferred = true;

      const startedIds: string[] = [];
      const startOne = async (toolCallId: string) => {
        const result = await startTask(runtime, toolCallId, {
          agent: "explorer",
          task: "Find it.",
        });
        startedIds.push((result.details as any).delegationId as string);
      };
      const settleNewest = async () => {
        subagentRuns.instances[subagentRuns.instances.length - 1].resolve({
          agentName: "explorer",
          status: "completed",
          report: "done",
          turns: 1,
          toolCalls: 0,
        });
        await vi.waitFor(() => {
          expect(
            internals.delegations.get(startedIds[startedIds.length - 1]).status,
          ).toBe("completed");
        });
      };

      // The chain that stays running is the oldest of the four, so a plain LRU
      // would evict it and strand the delegate still writing into it.
      await startOne("task-run");
      for (const toolCallId of ["task-a", "task-b", "task-c"]) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await startOne(toolCallId);
        await settleNewest();
      }

      const runningId = startedIds[0];
      expect(internals.delegationChains.lookup(runningId)).toMatchObject({
        latestStatus: "running",
      });
      expect(internals.delegationChains.lookup(startedIds[1])).toBeUndefined();
      expect(internals.delegationChains.lookup(startedIds[2])).toBeDefined();
      expect(internals.delegationChains.lookup(startedIds[3])).toBeDefined();
      expect(
        internals.delegationChains
          .resumableList({ runningDelegationIds: new Set([runningId]) })
          .map((chain: { latestDelegationId: string }) => chain.latestDelegationId),
      ).toEqual([startedIds[3], startedIds[2]]);
      expect(
        [startedIds[1], startedIds[2], startedIds[3]].filter((id) =>
          internals.delegationChains.lookup(id),
        ),
      ).toHaveLength(MAX_RESUMABLE_CHAINS_PER_AGENT);

      subagentRuns.deferred = false;
      await runtime.dispose();
    });
  });
});
