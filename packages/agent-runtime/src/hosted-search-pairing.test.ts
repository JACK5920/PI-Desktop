import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { convertToLlm, convertToLlmForProvider } from "./pi-runtime-messages.js";

const usage = {
  input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"]): AgentMessage {
  return {
    role: "assistant", content, api: "anthropic-messages", provider: "anthropic",
    model: "claude-test", usage, stopReason: "toolUse", timestamp: 2,
  } as AgentMessage;
}

const searchUse = {
  type: "hostedSearch", phase: "server_tool_use", blockId: "srv_1",
  name: "web_search", input: { query: "private fixture text" },
} as const;
const searchResult = {
  type: "hostedSearch", phase: "web_search_tool_result", blockId: "srv_1",
  wire: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
} as const;

afterEach(() => vi.restoreAllMocks());

describe("hosted-search request projection", () => {
  it("omits an interrupted server call without changing the stored transcript", () => {
    const messages = [assistant([searchUse, { type: "text", text: "continuing" }])];
    const snapshot = structuredClone(messages);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const projected = convertToLlm(messages);

    expect((projected[0] as AssistantMessage).content).toEqual([{ type: "text", text: "continuing" }]);
    expect(messages).toEqual(snapshot);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("private fixture text");
  });

  it("omits a result whose server call is missing", () => {
    const projected = convertToLlm([assistant([searchResult, { type: "text", text: "answer" }])]);
    expect((projected[0] as AssistantMessage).content).toEqual([{ type: "text", text: "answer" }]);
  });

  it("keeps paired blocks and unrelated provider phases", () => {
    const openAiSearch = {
      type: "hostedSearch", phase: "web_search_call", blockId: "ws_1",
      wire: { type: "web_search_call", id: "ws_1", status: "completed" },
    } as const;
    const messages = [assistant([searchUse, searchResult, openAiSearch, { type: "text", text: "answer" }])];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(convertToLlm(messages)[0]).toBe(messages[0]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("applies the pairing guard on the final provider path", async () => {
    const messages = [assistant([searchUse, { type: "text", text: "answer" }])];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const projected = await convertToLlmForProvider(messages);

    expect((projected[0] as Message & AssistantMessage).content).toEqual([{ type: "text", text: "answer" }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
