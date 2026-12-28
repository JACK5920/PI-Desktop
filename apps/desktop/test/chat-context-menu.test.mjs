import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { placeContextMenu } from "../src/lib/context-menu.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { conversationPlainText, copySelectionOrFallback } = await import(
  "../src/lib/chat-transcript-text.ts"
);

test("a menu that fits the viewport stays at the pointer", () => {
  assert.deepEqual(
    placeContextMenu({ x: 120, y: 80 }, { width: 184, height: 160 }, { width: 800, height: 600 }),
    { left: 120, top: 80 },
  );
});

test("a menu near the far edge clamps inside the viewport margin", () => {
  assert.deepEqual(
    placeContextMenu({ x: 790, y: 590 }, { width: 184, height: 160 }, { width: 800, height: 600 }),
    { left: 608, top: 432 },
  );
});

test("a surface larger than the viewport still stays reachable at the margin", () => {
  assert.deepEqual(
    placeContextMenu({ x: 400, y: 300 }, { width: 900, height: 700 }, { width: 800, height: 600 }),
    { left: 8, top: 8 },
  );
});

test("copy conversation keeps speaking turns and skips tool rows", () => {
  const text = conversationPlainText(
    [
      { role: "user", content: "Fix the crash" },
      { role: "tool", content: "{\"ok\":true}" },
      { role: "assistant", content: "Patched `main.ts`." },
      { role: "system", content: "session started" },
      { role: "user", content: "   " },
    ],
    { user: "You", assistant: "Assistant" },
  );
  assert.equal(text, "You:\nFix the crash\n\nAssistant:\nPatched `main.ts`.");
});

test("copy conversation omits explicitly marked Responses progress but keeps the final answer", () => {
  const signature = (phase, id) => JSON.stringify({ v: 1, id, phase });
  const progress = "Checking files. ";
  const answer = "The fix is ready.";
  const content = progress + answer;
  const replay = {
    version: 1,
    blocks: [
      { type: "text", length: progress.length, signature: signature("commentary", "msg_progress") },
      { type: "text", length: answer.length },
    ],
  };
  assert.equal(
    conversationPlainText(
      [{ role: "assistant", content, providerReplay: replay }],
      { user: "You", assistant: "Assistant" },
    ),
    "Assistant:\nThe fix is ready.",
  );
});

test("an empty conversation copies nothing so the action can stay disabled", () => {
  assert.equal(
    conversationPlainText(
      [{ role: "tool", content: "noise" }, { role: "assistant", content: "" }],
      { user: "You", assistant: "Assistant" },
    ),
    "",
  );
});

test("copy prefers a live selection over the whole turn", () => {
  assert.equal(copySelectionOrFallback("  this line  ", "whole message"), "  this line  ");
  assert.equal(copySelectionOrFallback("", "whole message"), "whole message");
  assert.equal(copySelectionOrFallback(undefined, "whole message"), "whole message");
});
