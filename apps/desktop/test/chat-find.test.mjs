import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { findChatMatches } = await import("../src/lib/chat-find.ts");

test("find-in-chat matches user and assistant text case-insensitively and literally", () => {
  const matches = findChatMatches([
    { id: "u", role: "user", content: "Check the Needle" },
    { id: "a", role: "assistant", content: "needle: a literal term" },
    { id: "tool", role: "toolResult", content: "needle" },
    { id: "nested", role: "assistant", content: "needle", parentToolCallId: "tool-call" },
    { id: "system", role: "assistant", content: "needle", modelSystem: true },
    { id: "near", role: "assistant", content: "needles are not the same query" },
  ], "  NEEDLE  ");

  assert.deepEqual(matches.map(({ id }) => id), ["u", "a", "near"]);
});

test("find-in-chat returns no matches for an empty query", () => {
  assert.deepEqual(findChatMatches([{ id: "u", role: "user", content: "text" }], "  "), []);
});

test("find-in-chat uses Unicode case folding like global session search", () => {
  const matches = findChatMatches([
    { id: "accented", role: "assistant", content: "Révision complète" },
    { id: "plain", role: "user", content: "revision complete" },
    { id: "tool", role: "toolResult", content: "revision complete" },
  ], "RÉVISION");

  assert.deepEqual(matches.map(({ id }) => id), ["accented"]);
});
