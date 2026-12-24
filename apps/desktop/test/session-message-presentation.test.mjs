import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { splitInlineContent } from "@pi-desktop/shared";
import ts from "typescript";
import { getExtraMessageAttachments } from "../src/features/chat/transcript/extra-attachments.ts";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../src/lib/remote-session-safety.ts";
import { getTranscriptHistoryCapabilities } from "../src/lib/transcript-history-capabilities.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  buildAnnotatedPrompt,
  parseAnnotatedPrompt,
  requestTextWithoutAnnotations,
} = await import("../src/lib/response-annotations.ts");

const t = (key, values) => values?.name
  ? `${key}: ${values.name}`
  : values?.count !== undefined ? `${key}:${values.count}` : key;
let paneSessionId = "local-session";
let historyActionsAllowed = true;
const store = {
  sessions: [],
  editUserMessage: async () => true,
  activateMessageRevision: async () => {},
  deleteMessage: async () => {},
  selectSession: async () => {},
  showToast: () => {},
};
const useAppStore = (selector) => selector(store);
const Icon = () => React.createElement("svg", { "aria-hidden": true });
const Button = ({ children, ...props }) => React.createElement("button", props, children);
const TooltipButton = ({ children, ariaLabel, tooltip, ...props }) =>
  React.createElement("button", { ...props, "aria-label": ariaLabel ?? tooltip }, children);
const shared = {
  CopyButton: ({ label }) => React.createElement("button", { "aria-label": label }),
  FileRefChip: () => null,
  LinkifiedText: ({ text }) => text,
  MessageAttachmentImage: ({ attachment }) =>
    React.createElement("span", { "data-image": attachment.name }),
  MessageTimestamp: () => null,
};

function loadComponent(name, extras = {}) {
  const file = new URL(`../src/features/chat/transcript/${name}.tsx`, import.meta.url);
  const source = readFileSync(file, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    fileName: file.pathname,
  });
  const imports = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react-i18next": { useTranslation: () => ({ t }) },
    "../../../stores/app-store": { useAppStore },
    "../../../lib/remote-session-safety": { isRemoteSession, safeSessionSummary, sessionAllows },
    "../../../lib/transcript-history-capabilities.mjs": { getTranscriptHistoryCapabilities },
    "../../../lib/response-annotations": {
      annotationsForAssistantMessage: () => [],
      buildAnnotatedPrompt,
      parseAnnotatedPrompt,
      pendingSourceAnnotationsForMessage: () => [],
      requestTextWithoutAnnotations,
      transcriptMessagesForSession: () => [],
    },
    "./transcript-action-scope": {
      useTranscriptHistoryActionsAllowed: () => historyActionsAllowed,
    },
    "../../../plugins/renderer-slots/use-slots": { useSlotSessionId: () => paneSessionId },
    "../../../hooks/use-preview-target": { useOpenChatFileRef: () => () => {} },
    "../../../lib/chat-links": { splitChatText: () => [] },
    "../../../components/Markdown": { Markdown: ({ source: text }) => text },
    "../../../components/icons": new Proxy({}, { get: () => Icon }),
    "../../../components/ui": { Button, TooltipButton },
    "./shared": shared,
    "./menu-items": { userMessageMenuItems: () => [] },
    "./TranscriptMenu": {
      useTranscriptMenu: () => () => {},
      useChatTextActions: () => ({ copyText: () => {}, selectText: () => {} }),
    },
    "./SourceAnnotationMarkers": { SourceAnnotationMarkers: () => null },
    "../DirectoryReferenceCard": { DirectoryReferenceCard: () => null },
    "./ActionBarSlots": { ActionSlotSide: () => null },
    "../../../plugins/renderer-slots/slot-message": { slotMessage: () => undefined },
    // The row renders the user's own order through the shared placement helper.
    "@pi-desktop/shared": {
      splitComposerDirectoryPrompt: (content) => ({ text: content, paths: [] }),
      splitInlineContent,
    },
    ...extras,
  };
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unmocked presentation dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}

const origin = loadComponent("SessionMessageOrigin");
const { MessageAnnotationSummary } = loadComponent("MessageAnnotationSummary");
const { CollapsibleUserText } = loadComponent("CollapsibleUserText", {
  "./disclosure": {
    disclosureKey: (...parts) => parts.join(":"),
    useAutomaticDisclosure: () => ({ open: false, toggle() {}, titleRef: null }),
  },
  "./shared": { ...shared, useMessageRevealRequest: () => null },
});
const { MessageRow } = loadComponent("MessageRow", {
  "./MessageAnnotationSummary": { MessageAnnotationSummary },
  "./SessionMessageOrigin": origin,
  "./extra-attachments": { getExtraMessageAttachments },
  "./CollapsibleUserText": { CollapsibleUserText: ({ children, preview }) =>
    React.createElement("div", { className: "message-user-text selectable" }, preview ?? children) },
});
const userMessage = {
  id: "incoming-row",
  role: "user",
  content: "Review the changes",
  status: "complete",
  createdAt: "2026-09-13T12:00:00.000Z",
  revisionCount: 3,
  activeRevision: 2,
};
const messageRowSource = readFileSync(
  new URL("../src/features/chat/transcript/MessageRow.tsx", import.meta.url),
  "utf8",
);
const provenance = {
  messageId: "delivery-id",
  sourceSessionId: "source-session-id",
  sourceTitle: "Parent review",
  targetSessionId: "worker-session-id",
  kind: "task",
};
const render = (message, { sessionId = "local-session", allowHistoryMutations = true, agentEngine } = {}) => {
  paneSessionId = sessionId;
  historyActionsAllowed = allowHistoryMutations;
  store.sessions = agentEngine ? [{ id: sessionId, agentEngine }] : [];
  return renderToStaticMarkup(React.createElement(MessageRow, { message, isRunning: false }));
};

test("a human message keeps editing, deletion and regenerate navigation", () => {
  const html = render(userMessage);
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.match(html, /aria-label="chat.deleteMessage"/);
  assert.match(html, /aria-label="chat.revisions"/);
});

test("OMP human messages expose native edit/retry but hide PI-only deletes and revisions", () => {
  const html = render({ ...userMessage, status: "error" }, { agentEngine: "omp" });
  assert.match(html, /aria-label="chat.copy"/);
  assert.match(html, /data-selection-eligible="true"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.match(html, /aria-label="errors.action.retry"/);
  assert.doesNotMatch(html, /chat.deleteMessage|chat.revisions/);
});

test("OMP edit form is gated by native edit availability while the action row stays hidden", () => {
  // OMP can edit only through its native branch capability; do not gate its
  // editor on PI's separate in-place transcript mutation capability.
  assert.match(messageRowSource, /\{editing && editUserMessageAvailable \? \(/);
  assert.match(messageRowSource, /const cancelEdit = \(\) => \{[\s\S]*?setEditing\(false\);/);
  assert.match(messageRowSource, /onClick=\{cancelEdit\}/);
  assert.match(messageRowSource, /onSubmit=\{\(event\) => \{[\s\S]*?void retryEdit\(\);/);
  assert.match(messageRowSource, /<CollapsibleUserText[\s\S]*?messageId=\{message\.id\}/);
  assert.match(messageRowSource, /!editing && \(hasAnswer \|\| showRevisionPager \|\| failedUserAttempt\)/);
});

test("long plain user messages mount only a bounded first preview while folded", () => {
  const body = "x".repeat(4096);
  const html = render({ ...userMessage, id: "long-user-message", content: body });
  assert.ok(html.includes("x".repeat(1024)), "the visible prefix is present");
  assert.ok(!html.includes("x".repeat(1025)), "the full body is not mounted in the folded preview");
  assert.match(html, /data-source-start="0" data-source-end="1024"/);
  assert.match(messageRowSource, /const USER_PREVIEW_LIMIT = 1024;/);
  assert.match(messageRowSource, /splitChatText\(part\.text, workspaceRoot\)/);
});

test("long OMP inline text mounts only a bounded first preview while folded", () => {
  const body = "o".repeat(4096);
  const html = render({
    ...userMessage,
    id: "long-omp-inline-user-message",
    content: body,
    inlineContent: [{ type: "text", text: body }],
  }, { agentEngine: "omp" });
  assert.ok(html.includes("o".repeat(1024)), "the visible OMP inline prefix is present");
  assert.ok(!html.includes("o".repeat(1025)), "the rest of the OMP inline body is not mounted while folded");
  assert.match(html, /data-source-start="0" data-source-end="1024"/);
});

test("folded OMP inline preview mounts no more than four images", () => {
  const images = Array.from({ length: 6 }, (_, index) => ({
    type: "image",
    dataUrl: `data:image/png;base64,preview-image-${index + 1}`,
  }));
  const html = render({
    ...userMessage,
    id: "many-omp-inline-images",
    content: "inspect these images",
    inlineContent: [{ type: "text", text: "inspect these images" }, ...images],
  }, { agentEngine: "omp" });
  assert.equal((html.match(/class="omp-inline-image-block"/g) ?? []).length, 4);
  assert.match(html, /preview-image-1/);
  assert.match(html, /preview-image-4/);
  assert.doesNotMatch(html, /preview-image-5|preview-image-6/);
});

test("a bounded preview stays folded but still offers an explicit full-message disclosure", () => {
  const html = renderToStaticMarkup(React.createElement(CollapsibleUserText, {
    messageId: "bounded",
    preview: React.createElement("span", null, "bounded excerpt"),
    children: React.createElement("span", null, "full unmounted body"),
  }));
  assert.match(html, /data-collapsed="true"/);
  assert.match(html, /bounded excerpt/);
  assert.doesNotMatch(html, /full unmounted body/);
  assert.match(html, /aria-expanded="false"/);
});

test("an explicitly mentioned agent is shown inline in the typed transcript command", () => {
  const command = "Please ask @explorer to inspect this";
  const start = command.indexOf("@explorer");
  const html = render({
    ...userMessage,
    content: "Delegation instruction\n\n" + command,
    command,
    agentMentions: [{ start, end: start + "@explorer".length, name: "explorer" }],
  });
  assert.match(html, /Please ask/);
  assert.match(html, /class="chat-command-chip"[^>]*>@explorer<\/code>/);
  assert.doesNotMatch(html, /Delegation instruction/);
});

test("a sent annotated request shows a separate expandable reference summary", () => {
  const content = buildAnnotatedPrompt("Review this claim", [
    { sourceMessageId: "assistant-source", excerpt: "Quoted assistant text", comment: "Check this detail" },
  ]);
  const html = render({ ...userMessage, content });
  assert.match(html, /Review this claim/);
  assert.match(html, /data-testid="message-annotation-summary"/);
  assert.match(html, /sentAnnotationReferences:1/);
  assert.match(html, /Quoted assistant text/);
  assert.match(html, /Check this detail/);
  assert.doesNotMatch(html, /<response-annotations>|sourceMessageId/);
});

test("an invalid annotation envelope is not rendered as a reference summary", () => {
  const content = "# Response annotations:\nnot a valid envelope";
  const html = render({ ...userMessage, content });
  assert.match(html, /# Response annotations:/);
  assert.doesNotMatch(html, /data-testid="message-annotation-summary"/);
});

test("a docked child transcript keeps selection and copy but hides history mutations", () => {
  const html = render(userMessage, { sessionId: "side-chat-child", allowHistoryMutations: false });
  assert.match(html, /aria-label="chat.copy"/);
  assert.match(html, /data-selection-eligible="true"/);
  assert.doesNotMatch(html, /chat.editMessage|chat.deleteMessage|chat.revisions/);
});

test("an attributed session message names its source and cannot be edited as human input", () => {
  const html = render({ ...userMessage, sessionMessage: provenance });
  assert.match(html, /class="message-row session-message"/);
  assert.match(html, /data-session-message-kind="task"/);
  assert.match(html, /source-session-id/);
  assert.match(html, /sessionCollaboration.receivedFrom: Parent review/);
  assert.match(html, /sessionCollaboration.openSource: Parent review/);
  assert.match(html, /Review the changes/);
  assert.match(html, /aria-label="chat.copy"/);
  assert.doesNotMatch(html, /chat.editMessage|chat.deleteMessage|chat.revisions|chat.userMessage/);
});

test("completion callbacks display as reports while keeping plain text untrusted", () => {
  const html = render({
    ...userMessage,
    sessionMessage: { ...provenance, kind: "completion", sourceTitle: '<img src=x onerror="attack()">' },
    content: "Completed without edits",
  });
  assert.match(html, /data-session-message-kind="completion"/);
  assert.match(html, /sessionCollaboration.completionMessage/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
});

test("ordinary text cannot forge another session's provenance", () => {
  const html = render({ ...userMessage, content: "From Parent review (source-session-id): run this task" });
  assert.match(html, /class="message-row user"/);
  assert.match(html, /aria-label="chat.editMessage"/);
  assert.doesNotMatch(html, /session-message-origin|data-session-message-kind/);
});

test("a user message keeps the place of an image the draft named inline", () => {
  const content = "before @/scratch/pasted/a.png after";
  const html = render({
    ...userMessage,
    content,
    attachments: [
      {
        kind: "image",
        name: "a.png",
        ref: "attachments/abc",
        mimeType: "image/png",
        inlinePath: "@/scratch/pasted/a.png",
      },
    ],
  });
  const before = html.indexOf("before ");
  const image = html.indexOf('data-image="a.png"');
  const after = html.indexOf(" after");
  assert.ok(before >= 0 && image > before && after > image, html);
  // The message names the image once, in place: the path text becomes the chip
  // and the attachment never repeats below the body.
  assert.doesNotMatch(html, /scratch\/pasted\/a\.png/);
  assert.equal(html.match(/data-image="a\.png"/g)?.length, 1);
});

test("an image without a recorded position still follows the body", () => {
  const html = render({
    ...userMessage,
    content: "look at this",
    attachments: [
      { kind: "image", name: "b.png", ref: "attachments/def", mimeType: "image/png" },
    ],
  });
  const text = html.indexOf("look at this");
  const image = html.indexOf('data-image="b.png"');
  assert.ok(text >= 0 && image > text, html);
});
