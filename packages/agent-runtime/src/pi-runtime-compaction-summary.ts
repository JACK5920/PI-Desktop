import { randomUUID } from "node:crypto";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  RetryCallbacks,
  RetryPolicy,
  SimpleStreamOptions,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { addSummaryUsage } from "./compaction-summary-input.js";
import { convertToLlm, serializeConversation, textFromContent } from "./pi-runtime-messages.js";
import type {
  CompactResult,
  CompactionPreparation,
  Result,
  RuntimeThinkingLevel,
} from "./pi-runtime-types.js";
import { CompactionError } from "./pi-runtime-types.js";

const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const NEW_SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next steps]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARY_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Rewrite the complete handoff from the current conversation and previous summary. This is not an append-only archive. Keep only context another LLM needs to continue correctly:
- Preserve the user's goal, constraints, still-relevant decisions, verified progress, blockers and next steps
- Update the Progress section and remove stale or superseded items
- Preserve exact file paths, function names, error messages and other details needed to resume work
- Merge repeated facts and remove duplicate wording
- Prefer a short, current handoff over carrying every historical detail forward

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const TURN_PREFIX_PROMPT = `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise. Focus on what's needed to understand the kept suffix.`;

const MAX_SUMMARY_TOKENS = 0.8;
const SUMMARY_OUTPUT_CAP_TOKENS = 8_192;
const SUMMARY_TARGET_CAP_TOKENS = 4_096;
const FILE_APPENDIX_CAP_TOKENS = 1_024;

/** Remove only host-authored text appended after a previous summary body. */
export function previousSummaryBody(summary: string | undefined, details?: unknown): string | undefined {
  if (!summary) return undefined;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const offset = Reflect.get(details, "summaryBodyLength");
    if (Number.isSafeInteger(offset) && offset >= 0 && offset <= summary.length) {
      const body = summary.slice(0, offset).trim();
      return body || undefined;
    }
    const readFiles = Reflect.get(details, "readFiles");
    const modifiedFiles = Reflect.get(details, "modifiedFiles");
    if (Array.isArray(readFiles) && Array.isArray(modifiedFiles)) {
      const appendix = formatFileOperations(
        readFiles.filter((value): value is string => typeof value === "string"),
        modifiedFiles.filter((value): value is string => typeof value === "string"),
      );
      if (appendix && summary.endsWith(appendix)) {
        const body = summary.slice(0, -appendix.length).trim();
        return body || undefined;
      }
    }
  }
  const body = summary.trim();
  return body || undefined;
}

async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  reserveTokens: number,
  options: {
    previousSummary?: string;
    customInstructions?: string;
    errorLabel?: string;
    thinkingLevel?: RuntimeThinkingLevel;
    signal?: AbortSignal;
    retry?: RetryPolicy;
    callbacks?: RetryCallbacks;
    prompt?: string;
    outputRatio?: number;
  },
  models: Models,
): Promise<Result<{ text: string; usage: Usage }>> {
  const maxTokens = Math.max(1, Math.min(
    Math.floor((options.outputRatio ?? MAX_SUMMARY_TOKENS) * reserveTokens),
    SUMMARY_OUTPUT_CAP_TOKENS,
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  ));
  const targetTokens = Math.max(1, Math.min(SUMMARY_TARGET_CAP_TOKENS, Math.floor(maxTokens * 0.6)));
  const basePrompt = options.prompt ?? (options.previousSummary
    ? UPDATE_SUMMARY_PROMPT
    : NEW_SUMMARY_PROMPT);
  const summaryPrompt = options.customInstructions
    ? `${basePrompt}\n\nAdditional focus: ${options.customInstructions}`
    : basePrompt;
  const conversation = serializeConversation(convertToLlm(messages));
  let promptText = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (options.previousSummary) {
    promptText += `<previous-summary>\n${options.previousSummary}\n</previous-summary>\n\n`;
  }
  promptText += `${summaryPrompt}\n\nLength budget: keep the complete model-written summary at or below ${maxTokens} tokens and aim for about ${targetTokens} tokens. Write a compact handoff, not a growing archive.`;
  const context: Context = {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: Date.now(),
    }],
  };
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(model.reasoning && options.thinkingLevel && options.thinkingLevel !== "off"
      ? { reasoning: options.thinkingLevel }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  const errorLabel = options.errorLabel ?? "Summarization";
  try {
    response = await retryAssistantCall(
      () => models.completeSimple(model, context, requestOptions),
      options.retry,
      options.signal,
      options.callbacks,
    );
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        error: new CompactionError(
          "aborted",
          error instanceof Error ? error.message : `${errorLabel} aborted`,
        ),
      };
    }
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : `${errorLabel} failed`,
      ),
    };
  }
  if (response.stopReason === "aborted") {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || `${errorLabel} aborted`),
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
      ),
    };
  }
  // Thinking-only / output-limited replies extract to "" via textFromContent
  // (thinking blocks are excluded). An empty checkpoint would look like a
  // successful compaction while silently discarding working context.
  const text = textFromContent(response.content);
  if (!text.trim()) {
    const limited =
      response.stopReason === "length"
        ? " (output limited before any summary text)"
        : "";
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: empty summary text${limited}`,
      ),
    };
  }
  return { ok: true, value: { text, usage: response.usage } };
}

export async function generateSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  reserveTokens: number,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage }>> {
  return requestSummary(currentMessages, model, reserveTokens, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

function compactFileOperations(fileOps: CompactionPreparation["fileOps"]): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const render = (reads: string[], modified: string[], omitted: number) => {
    const sections = [
      ...(reads.length ? [`<read-files>\n${reads.join("\n")}\n</read-files>`] : []),
      ...(modified.length ? [`<modified-files>\n${modified.join("\n")}\n</modified-files>`] : []),
      ...(omitted > 0 ? [`[file list truncated: ${omitted} more ${omitted === 1 ? "path" : "paths"} omitted]`] : []),
    ];
    return sections.length ? `\n\n${sections.join("\n\n")}` : "";
  };
  const reads = [...new Set(readFiles)].sort();
  const modified = [...new Set(modifiedFiles)].sort();
  const full = render(reads, modified, 0);
  const charCap = FILE_APPENDIX_CAP_TOKENS * 3.5;
  if (full.length <= charCap) return full;

  const keptReads: string[] = [];
  const keptModified: string[] = [];
  const paths = [
    ...modified.map((path) => ({ path, modified: true })),
    ...reads.map((path) => ({ path, modified: false })),
  ];
  for (const item of paths) {
    const nextReads = item.modified ? keptReads : [...keptReads, item.path];
    const nextModified = item.modified ? [...keptModified, item.path] : keptModified;
    const omitted = paths.length - keptReads.length - keptModified.length - 1;
    if (render(nextReads, nextModified, omitted).length > charCap) break;
    if (item.modified) keptModified.push(item.path);
    else keptReads.push(item.path);
  }
  return render(keptReads, keptModified, paths.length - keptReads.length - keptModified.length);
}

export async function compact(
  preparation: CompactionPreparation,
  models: Models,
  model: Model<Api>,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: RetryPolicy | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<CompactResult>> {
  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    let history = "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0) {
      const result = await requestSummary(
        preparation.messagesToSummarize,
        model,
        preparation.settings.reserveTokens,
        {
          ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
          ...(customInstructions ? { customInstructions } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(retry ? { retry } : {}),
          ...(callbacks ? { callbacks } : {}),
          ...(signal ? { signal } : {}),
        },
        models,
      );
      if (!result.ok) return result;
      history = result.value.text;
      historyUsage = result.value.usage;
    }
    const prefix = await requestSummary(
      preparation.turnPrefixMessages,
      model,
      preparation.settings.reserveTokens,
      {
        prompt: TURN_PREFIX_PROMPT,
        errorLabel: "Turn prefix summarization",
        outputRatio: 0.5,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(retry ? { retry } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(signal ? { signal } : {}),
      },
      models,
    );
    if (!prefix.ok) return prefix;
    summary = `${history}\n\n---\n\n**Turn Context (split turn):**\n\n${prefix.value.text}`;
    usage = addSummaryUsage(historyUsage, prefix.value.usage);
  } else {
    const result = await requestSummary(
      preparation.messagesToSummarize,
      model,
      preparation.settings.reserveTokens,
      {
        ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
        ...(customInstructions ? { customInstructions } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(retry ? { retry } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(signal ? { signal } : {}),
      },
      models,
    );
    if (!result.ok) return result;
    summary = result.value.text;
    usage = result.value.usage;
  }
  const { readFiles, modifiedFiles } = compactFileOperations(preparation.fileOps);
  const summaryBodyLength = summary.length;
  summary += formatFileOperations(readFiles, modifiedFiles);
  return {
    ok: true,
    value: {
      summary,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: { readFiles, modifiedFiles, summaryBodyLength },
    },
  };
}
