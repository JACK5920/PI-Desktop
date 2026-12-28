import { foldSearchText } from "./session-search";

export type ChatFindableMessage = {
  id: string;
  role: string;
  content: string;
  parentToolCallId?: string;
  modelSystem?: unknown;
};

/** Return user-facing transcript rows containing a literal, case-insensitive query. */
export function findChatMatches<T extends ChatFindableMessage>(
  messages: readonly T[],
  query: string,
): T[] {
  const needle = foldSearchText(query.trim());
  if (!needle) return [];
  return messages.filter((message) =>
    !message.parentToolCallId &&
    !message.modelSystem &&
    (message.role === "user" || message.role === "assistant") &&
    foldSearchText(message.content).includes(needle),
  );
}
