import {
  readStoreModuleSync,
  readTranscriptSourceSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readApiSource } from "./helpers/api-source.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("session fork is wired through protocol, main, API, store, and sidebar", () => {
  const protocol = read("../../../packages/shared/src/protocol.ts");
  const main = readMainSourceSync();
  const api = readApiSource();
  const store = [
    readStoreModuleSync("slices/session-slice.ts"),
    readStoreModuleSync("runtime/session-coordination.ts"),
  ].join("\n");
  const sidebar = read("../src/components/Sidebar.tsx");
  const panelSource = read("../src/components/SidebarMenuPanel.tsx");

  assert.match(
    protocol,
    /sessionFork:\s*"pi-desktop\/session\/fork"/,
  );
  assert.match(protocol, /PROTOCOL_VERSION = 11/);
  assert.match(main, /handle\(\s*IPC\.invoke\.sessionFork,/);
  assert.match(main, /activeTurns\.has\(sessionId\)/);
  assert.match(main, /"session\.fork"/);
  assert.match(
    api,
    /forkSession:\s*\([\s\S]*?sideChatExcerpt\?: string/,
  );
  assert.match(store, /forkSession:\s*async \(id\)/);
  assert.match(store, /commitForkedSession\(result\.session/);
  assert.match(sidebar, /id: "fork-session"/);
  assert.match(sidebar, /disabled: Boolean\(runningSessions\[session\.id\]\)/);
  assert.match(sidebar, /icon: <IconBranch size=\{14\} \/>/);
  assert.match(panelSource, /\[role="menuitem"\]:not\(:disabled\)/);
});

test("assistant response fork reuses isolated session snapshots", () => {
  const main = readMainSourceSync();
  const store = [
    readStoreModuleSync("slices/session-slice.ts"),
    readStoreModuleSync("runtime/session-coordination.ts"),
  ].join("\n");
  const transcript = readTranscriptSourceSync();

  assert.match(main, /throughMessageId/);
  assert.match(store, /forkAssistantMessage:\s*async \(messageId,\s*selectedText\)/);
  assert.match(store, /api\.forkSession\([\s\S]*?messageId/);
  assert.match(transcript, /forkAssistantMessage\(actionMessage\.id\)/);
  assert.match(transcript, /chat\.forkResponse/);
  assert.match(readStoreModuleSync("slices/side-chat-slice.ts"), /forkAssistantMessageInSession\([\s\S]*?current\.excerpt/);
});

test("the work panel exposes a capability-gated side-chat entry without requiring a selection", () => {
  const workPanel = read("../src/components/workpanel/WorkPanel.tsx");
  const sideChat = readStoreModuleSync("slices/side-chat-slice.ts");
  const sideChatTab = read("../src/components/workpanel/SideChatTab.tsx");

  assert.match(workPanel, /data-testid="work-panel-new-side-chat"/);
  assert.match(workPanel, /getTranscriptHistoryCapabilities\(activeSession\.agentEngine\)\.canCreateGenericFork/);
  assert.match(workPanel, /openSideChat\(activeSessionId\)/);
  assert.match(sideChat, /openSideChat: \(parentSessionId, sourceMessageId, excerpt, sourceMessageIds, sourceAnchor\)/);
  assert.match(sideChat, /const hasSourceAnchor = Boolean\(sourceMessageId\?\.trim\(\) && normalizedExcerpt\)/);
  assert.match(sideChatTab, /sideChatGeneralPlaceholder/);
  assert.match(sideChatTab, /needsStableParentSnapshot/);
});

test("unanchored side-chat copy and busy state are localized everywhere", async () => {
  for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"]) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(source, /"?sideChatGeneralPlaceholder"?:/, `${locale} general placeholder`);
    assert.match(source, /"?sideChatMainBusy"?:/, `${locale} parent-busy state`);
  }
});

test("session fork labels are localized", () => {
  const english = read("../../../packages/i18n/src/locales/en/index.ts");
  const chinese = read("../../../packages/i18n/src/locales/zh-CN/index.ts");

  assert.match(english, /createBranch:\s*"Branch from here"/);
  assert.match(english, /branchTitle:\s*"\{\{title\}\} \(branch\)"/);
  assert.match(chinese, /createBranch:\s*"从此处分支"/);
  assert.match(chinese, /branchTitle:\s*"\{\{title\}\}（分支）"/);
});

test("OMP message edits stay in the same chat and create a native sibling branch", async () => {
  const { getTranscriptHistoryCapabilities } = await import("../src/lib/transcript-history-capabilities.mjs");
  const pi = getTranscriptHistoryCapabilities("pi");
  const omp = getTranscriptHistoryCapabilities("omp");
  assert.equal(pi.canEditUserMessage && pi.canDeleteMessage && pi.canUseRevisions && pi.canCreateGenericFork, true);
  assert.equal(omp.canEditUserMessage || omp.canDeleteMessage || omp.canRetryPrompt || omp.canRegenerateAssistant || omp.canUseRevisions || omp.canCreateGenericFork, false);
  assert.equal(omp.canEditUserMessageInNativeBranch && omp.canRetryPromptInNativeBranch && omp.canRegenerateAssistantInNativeBranch, true);
  assert.equal(omp.canUseNativeSessionTree, true);

  const transcriptSlice = readStoreModuleSync("slices/transcript-slice.ts");
  const main = readMainSourceSync();
  const transcript = readTranscriptSourceSync();
  const messageRow = read("../src/features/chat/transcript/MessageRow.tsx");
  const assistantTurn = read("../src/features/chat/transcript/AssistantTurn.tsx");
  const sessionSlice = readStoreModuleSync("slices/session-slice.ts");
  const sessionIpc = read("../electron/main/ipc/session-ipc.ts");
  assert.match(messageRow, /canEditUserMessageInNativeBranch/);
  assert.match(messageRow, /prepareUserMessageEdit/);
  assert.match(transcriptSlice, /capabilities\.canEditUserMessageInNativeBranch/);
  assert.match(transcriptSlice, /ompNativeEdit:\s*\{\s*messageId,\s*\}/);
  assert.match(main, /messageAround:\s*ompNativeEditMessageId[\s\S]*?errorCode:\s*"OMP_HISTORY_STALE"/);
  assert.match(transcriptSlice, /retryAssistantMessage:[\s\S]*?editUserMessage\(root\.id, root\.content, root\.attachments\)/);
  assert.match(transcriptSlice, /canRetryPromptInNativeBranch/);
  assert.match(assistantTurn, /retryAssistantMessage\(actionMessage\.id\)/);
  assert.match(main, /promptFromMessage\(/);
  assert.match(main, /resolveOmpNativeMessageEntryId/);
  assert.match(main, /OMP_HISTORY_STALE/);
  assert.match(main, /nativeHistoryConflict \? "aborted" : "error"/);
  assert.match(transcriptSlice, /nativeHistoryConflict = nativeEdit && errorCode === "OMP_HISTORY_STALE"/);
  assert.match(main, /navigationMayHaveStarted/);
  assert.match(main, /persistUserMessage\(\)/);
  assert.match(main, /OMP 编辑失败，且无法完整恢复原分支\/对话镜像/);
  assert.doesNotMatch(main, /branchPromptFromMessage/);
  assert.doesNotMatch(sessionSlice, /branchOmpPrompt|branchOmpAssistantMessage|api\.branchOmpPrompt/);
  assert.match(sessionIpc, /rejectOmpHistoryMutation\(host, sessionId, "通用分叉"\)/);
  assert.match(sessionIpc, /OMP 原生历史不支持 PI Host/);
});

test("a fork is recorded even when a newer navigation took over (D-fork-msg-loss)", async () => {
  const { commitForkedSessionState, FORKED_SESSION_WINDOW, forkedSessionMessages } =
    await import("../src/lib/session-fork.ts");

  const current = {
    sessions: [{ id: "source" }],
    navStack: [{ page: "chat", sessionId: "source" }],
    navIndex: 0,
  };

  // The host already committed the child, so it must reach the sidebar whether
  // or not this fork still owns the view.
  const stale = commitForkedSessionState(current, { id: "child" }, { activate: false });
  assert.deepEqual(
    stale.sessions.map((session) => session.id),
    ["child", "source"],
    "a superseded fork must still list the child session",
  );
  assert.equal(stale.activated, false);
  assert.equal(stale.navStack, current.navStack, "a superseded fork records no history entry");
  assert.equal(stale.navIndex, current.navIndex);

  const active = commitForkedSessionState(current, { id: "child" }, { activate: true });
  assert.deepEqual(active.sessions.map((session) => session.id), ["child", "source"]);
  assert.equal(active.activated, true);
  assert.deepEqual(active.navStack.at(-1), { page: "chat", sessionId: "child" });
  assert.equal(active.navIndex, active.navStack.length - 1);

  // Re-forking the same id replaces the row instead of duplicating it.
  const again = commitForkedSessionState(
    { ...current, sessions: [{ id: "child" }, { id: "source" }] },
    { id: "child", title: "renamed" },
    { activate: true },
  );
  assert.equal(again.sessions.filter((session) => session.id === "child").length, 1);
  assert.equal(again.sessions[0].title, "renamed");

  // A fork response carries the child's whole transcript: the window is closed.
  assert.deepEqual(FORKED_SESSION_WINDOW, { messageStart: 0, hasMoreBefore: false });
  assert.deepEqual(forkedSessionMessages({ id: "child" }), []);
  assert.deepEqual(
    forkedSessionMessages({ id: "child", messages: [{ id: "m1" }] }).map((m) => m.id),
    ["m1"],
  );
});

test("fork actions commit the child through one durable helper", () => {
  const sessionSlice = readStoreModuleSync("slices/session-slice.ts");
  const coordination = readStoreModuleSync("runtime/session-coordination.ts");

  // Both entry points must route through the helper that records the child
  // unconditionally and only makes activation depend on the navigation intent.
  const forkSessionBlock = sessionSlice.slice(
    sessionSlice.indexOf("forkSession: async (id)"),
    sessionSlice.indexOf("forkAssistantMessage: async"),
  );
  assert.match(
    forkSessionBlock,
    /commitForkedSession\(result\.session,\s*\{\s*activate: runtime\.navigationIntentIsCurrent\(intent\)/,
    "forkSession must record the child and gate only activation",
  );
  const forkAssistantBlock = sessionSlice.slice(
    sessionSlice.indexOf("forkAssistantMessage: async"),
    sessionSlice.indexOf("configureActiveSession", sessionSlice.indexOf("forkAssistantMessage: async")),
  );
  assert.match(
    forkAssistantBlock,
    /const activate = runtime\.navigationIntentIsCurrent\(intent\);\s*commitForkedSession\(result\.session,\s*\{\s*activate,\s*clearError: true,\s*\}\)/,
    "forkAssistantMessage must record the child and gate activation before applying its draft",
  );
  assert.match(
    forkAssistantBlock,
    /if \(activate && selectedText\?\.trim\(\)\)/,
    "selected text must only prefill the child that owns navigation",
  );
  // A bare early return on a stale intent is what dropped the branch before.
  assert.doesNotMatch(
    forkSessionBlock,
    /if \(!navigationIntentIsCurrent\(intent\)\) return;\s*const \{ messages/,
  );

  // The helper caches the transcript so re-selection paints from memory.
  const helper = coordination.slice(
    coordination.indexOf("function commitForkedSession"),
    coordination.indexOf("function revealEmptyCreatingSession"),
  );
  assert.match(helper, /cacheSessionTranscript\(summary\.id,\s*messages,\s*historyWindow\)/);
  assert.match(helper, /rememberSessionCompactions\(summary\.id,\s*session\)/);
});
