import type { AssistantMessage, HostedSearchContent, Message } from "@earendil-works/pi-ai";

type AssistantBlock = AssistantMessage["content"][number];
type PairedPhase = "server_tool_use" | "web_search_tool_result";
type PairedSearchBlock = Extract<HostedSearchContent, { phase: PairedPhase }>;

/**
 * Anthropic rejects replayed history when a hosted search has only one half of
 * its server_tool_use / web_search_tool_result pair. A process can end after
 * the search opens but before its result arrives; strip only that incomplete
 * provider projection so the persisted transcript remains intact and usable.
 */
export function omitUnpairedHostedSearch(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== "assistant") return message;

    const uses = new Set<string>();
    const results = new Set<string>();
    for (const block of message.content) {
      if (!isPairedSearch(block)) continue;
      (block.phase === "server_tool_use" ? uses : results).add(block.blockId);
    }

    const isUnpaired = (block: AssistantBlock): boolean =>
      isPairedSearch(block) &&
      !(block.phase === "server_tool_use" ? results : uses).has(block.blockId);
    const dropped = message.content.filter(isUnpaired);
    if (dropped.length === 0) return message;

    // Do not include search query, result content, or credentials in logs.
    const phases = [...new Set(dropped.map((block) => (block as PairedSearchBlock).phase))];
    console.warn(
      `[hosted-search] dropping ${dropped.length} unpaired block(s) from provider request ` +
        `(phases: ${phases.join(", ")})`,
    );
    return { ...message, content: message.content.filter((block) => !isUnpaired(block)) };
  });
}

function isPairedSearch(block: AssistantBlock): block is PairedSearchBlock {
  return block.type === "hostedSearch" &&
    (block.phase === "server_tool_use" || block.phase === "web_search_tool_result");
}
