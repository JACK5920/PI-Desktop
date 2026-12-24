import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { flattenOmpSessionTree, normalizeOmpBashResult, normalizeOmpDictationLevel, normalizeOmpDictationState, normalizeOmpForkableMessages, normalizeOmpLoopState, normalizeOmpSessionControlState, ompBashArtifactReference, ompQueuePromotionPayload, ompQueueRemovalPayload } from "../src/components/omp-session-controls.mjs";

test("OMP session control state preserves native queue and known session values without inventing fields", () => {
  assert.deepEqual(normalizeOmpSessionControlState({
    isStreaming: true,
    hasPendingAsyncWork: false,
    fastModeEnabled: false,
    fastModeActive: true,
    fastModeSupported: false,
    planModeEnabled: true,
    extendedContextEnabled: true,
    computerActive: false,
    dictationAvailable: true,
    advisorEnabled: true,
    advisors: [
      { name: "review", status: "running", model: { provider: "openai", id: "gpt-5.2" }, yielded: false, backlog: 2, isPaused: true },
      { name: "invalid", status: 7 },
    ],
    steeringMode: "all",
    followUpMode: "one-at-a-time",
    interruptMode: "wait",
    autoCompactionEnabled: false,
    desktopRpcCapabilities: { supportsBashExcludeFromContext: true },
    sessionName: "Review",
    messageCount: 4,
    queuedMessages: { steering: ["fix test", 3], followUp: ["then rerun"] },
    autoRetryEnabled: true,
  }), {
    isStreaming: true,
    hasPendingAsyncWork: false,
    fastModeEnabled: false,
    fastModeActive: true,
    fastModeSupported: false,
    planModeEnabled: true,
    extendedContextEnabled: true,
    computerActive: false,
    dictationAvailable: true,
    advisorEnabled: true,
    advisors: [{ name: "review", status: "running", model: { provider: "openai", id: "gpt-5.2" }, yielded: false, backlog: 2, isPaused: true }],
    steeringMode: "all",
    followUpMode: "one-at-a-time",
    interruptMode: "wait",
    autoCompactionEnabled: false,
    supportsBashExcludeFromContext: true,
    sessionName: "Review",
    messageCount: 4,
    queuedMessages: { steering: ["fix test"], followUp: ["then rerun"] },
  });
});

test("OMP queue actions use native exact-text request shapes and reject invalid input", () => {
  assert.deepEqual(ompQueueRemovalPayload("followUp", "continue"), { queue: "followUp", message: "continue" });
  assert.deepEqual(ompQueuePromotionPayload("continue"), { message: "continue" });
  assert.throws(() => ompQueueRemovalPayload("invalid", "continue"));
  assert.throws(() => ompQueuePromotionPayload(""));
});

test("OMP loop state accepts only the public state and bounded limit metadata", () => {
  assert.deepEqual(normalizeOmpLoopState(null), null);
  assert.deepEqual(normalizeOmpLoopState({
    state: "running",
    limit: { kind: "iterations", initial: 4, remaining: 2 },
    condition: { command: "do-not-render", until: true },
  }), { state: "running", limit: { kind: "iterations", initial: 4, remaining: 2 } });
  assert.deepEqual(normalizeOmpLoopState({ state: "paused", limit: { kind: "duration", durationMs: 60_000, deadlineMs: 123 } }), {
    state: "paused", limit: { kind: "duration", durationMs: 60_000, deadlineMs: 123 },
  });
  assert.equal(normalizeOmpLoopState({ state: "running", limit: { kind: "iterations", initial: -1, remaining: 3 } }).limit, undefined);
  assert.equal(normalizeOmpLoopState({ state: "unknown" }), undefined);
  assert.deepEqual(normalizeOmpSessionControlState({ loop: null }).loop, null);
});

test("OMP bash artifact references remain numeric, session-local spill links", () => {
  assert.equal(ompBashArtifactReference(41), "local://41.log");
  assert.equal(ompBashArtifactReference("0042"), "local://42.log");
  for (const unsafe of ["../42", "-1", "42.log", "local://42.log", "", "9007199254740992", null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(ompBashArtifactReference(unsafe), null);
  }
  assert.deepEqual(normalizeOmpBashResult({
    output: "short view",
    truncated: true,
    artifactId: "17",
    artifactElidedBytes: 4096,
  }), {
    output: "short view", truncated: true, artifactRef: "local://17.log", artifactElidedBytes: 4096, artifactUnavailable: false,
  });
  assert.deepEqual(normalizeOmpBashResult({ output: "cut", truncated: true, artifactId: "../escape" }), {
    output: "cut", truncated: true, artifactRef: null, artifactElidedBytes: null, artifactUnavailable: true,
  });
  assert.deepEqual(normalizeOmpBashResult({ output: "line cut", columnDroppedBytes: 1024 }), {
    output: "line cut", truncated: false, artifactRef: null, artifactElidedBytes: null, artifactUnavailable: true,
  });
});

test("OMP dictation levels are clamped and cannot cross capture boundaries", () => {
  assert.equal(normalizeOmpDictationLevel({ type: "dictation_levels", captureId: "active", level: 0.42 }, "active"), 0.42);
  assert.equal(normalizeOmpDictationLevel({ type: "dictation_levels", captureId: "active", level: 3 }, "active"), 1);
  assert.equal(normalizeOmpDictationLevel({ type: "dictation_levels", captureId: "active", level: -2 }, "active"), 0);
  assert.equal(normalizeOmpDictationLevel({ type: "dictation_levels", captureId: "old", level: 0.8 }, "active"), null);
  assert.equal(normalizeOmpDictationLevel({ type: "dictation_levels", captureId: "active", level: Infinity }, "active"), null);
  assert.equal(normalizeOmpDictationState({ type: "dictation_state", captureId: "active", state: "recording" }, "active"), "recording");
  assert.equal(normalizeOmpDictationState({ type: "dictation_state", captureId: "old", state: "recording" }, "active"), null);
  assert.equal(normalizeOmpDictationState({ type: "dictation_state", captureId: "active", state: "idle" }, "active"), null);
  assert.equal(normalizeOmpDictationState({ type: "dictation_state", captureId: "old", state: "recording" }, null), null);
});

test("OMP native session tree flattens safely with active leaf and bounded text", () => {
  const tree = flattenOmpSessionTree({
    leafId: "b",
    tree: [{
      entry: { id: "a", type: "message", message: { role: "user", content: [{ type: "text", text: "  first\n prompt " }] } },
      children: [{ entry: { id: "b", parentId: "a", type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } }, label: "Final" }],
    }],
  });
  assert.equal(tree.leafId, "b");
  assert.deepEqual(tree.rows.map(({ id, depth, active, summary, label }) => ({ id, depth, active, summary, label })), [
    { id: "a", depth: 0, active: false, summary: "first prompt", label: null },
    { id: "b", depth: 1, active: true, summary: "answer", label: "Final" },
  ]);
  const bounded = flattenOmpSessionTree({ tree: Array.from({ length: 4 }, (_, i) => ({ entry: { id: String(i), type: "custom" } })) }, 2);
  assert.equal(bounded.rows.length, 2);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(flattenOmpSessionTree({ tree: [{ children: [{}] }] }).rows, []);
});

test("OMP forkable-message list preserves native entry IDs and bounds displayed text", () => {
  assert.deepEqual(normalizeOmpForkableMessages({ messages: [
    { entryId: "user-1", text: "  question\nwith details " },
    { entryId: "user-2", text: "follow-up" },
    { role: "assistant", text: "not forkable" },
    { entryId: 42, text: "invalid id" },
  ] }), [
    { entryId: "user-1", text: "question with details" },
    { entryId: "user-2", text: "follow-up" },
  ]);
  assert.equal(normalizeOmpForkableMessages({ messages: Array.from({ length: 5 }, (_, i) => ({ entryId: String(i), text: String(i) })) }, 2).length, 2);
  assert.equal(normalizeOmpForkableMessages({ messages: [{ entryId: "x", text: "x".repeat(500) }] })[0].text.length, 400);
});

test("OMP extension title, status, and string-array widgets render as distinct structured sections and reset per session", async () => {
  const source = await readFile(new URL("../src/components/OmpRpcInteraction.tsx", import.meta.url), "utf8");
  assert.match(source, /method === "setStatus"[\s\S]*?updateOmpStatusMap\(/);
  assert.match(source, /method === "setWidget"[\s\S]*?updateOmpWidgetMap\(/);
  assert.match(source, /method === "setTitle"[\s\S]*?setNativeTitle\(/);
  assert.match(source, /omp-rpc-status-title/);
  assert.match(source, /omp-rpc-status-text/);
  assert.match(source, /omp-rpc-widget-lines/);
  assert.match(source, /setNativeTitle\(""\);[\s\S]*?setWidgets\(\{\}\)/);
  const runtime = await readFile(new URL("../electron/main/omp/rpc-runtime.ts", import.meta.url), "utf8");
  assert.match(runtime, /PI_RPC_EMIT_TITLE: "1"/);
});


test("OMP session panel routes mutations through native RPC and clearly separates its shell from PI approvals", async () => {
  const component = await readFile(new URL("../src/components/OmpSessionControls.tsx", import.meta.url), "utf8");
  const allowlist = await readFile(new URL("../electron/main/ipc/register.ts", import.meta.url), "utf8");
  for (const command of ["remove_queued_message", "promote_queued_message", "set_label", "set_steering_mode", "set_follow_up_mode", "set_interrupt_mode", "set_auto_compaction", "set_auto_retry", "set_cache_warming", "compact", "abort_retry", "export_html", "handoff", "bash", "abort_bash"]) {
    assert.ok(component.includes(`"${command}"`), `panel should expose ${command}`);
    assert.ok(allowlist.includes(`"${command}"`), `IPC should allow ${command}`);
  }
  assert.doesNotMatch(component, /command: "clear_queue"/);
  assert.match(component, /ompRpcCommand\(\{ sessionId, command: "bash"/);
  assert.match(component, /normalizeOmpBashResult\(data, response\)/);
  assert.match(component, /openPreviewTarget\(\{ kind: "file", path: bashArtifactRef \}\)/);
  assert.match(component, /bashArtifactElidedBytes/);
  assert.match(component, /bashArtifactUnavailable/);
  assert.match(component, /native RPC shell|PI's queue or permission state/);
  assert.match(component, /generation !== refreshGenerationRef\.current \|\| sessionRef\.current !== id/);
  assert.match(component, /command: "get_tree"/);
  assert.match(component, /command: "get_branch_messages"/);
  assert.match(component, /normalizeOmpForkableMessages/);
  assert.doesNotMatch(component, /branchPreviewGenerationRef|setBranchPreviewLoading/);
  assert.match(component, /command: "get_session_stats"/);
  assert.match(component, /command: "get_session_lease"/);
  assert.match(component, /sessionLeaseState/);
  assert.match(component, /command: "get_last_assistant_text"/);
  assert.match(component, /clearOmpContext\(\{ sessionId \}\)/);
  assert.match(component, /window\.confirm\(t\("settings\.omp\.clearContextConfirm"/);
  assert.match(component, /syncNativeSessionTranscript\(sessionId, result\.messages\)/);
  const picker = await readFile(new URL("../src/features/chat/composer/ComposerOmpModelPicker.tsx", import.meta.url), "utf8");
  assert.match(picker, /command: "set_slow_mode"/);
  assert.match(picker, /slowModeSupported/);
  assert.match(component, /flattenOmpSessionTree/);
  assert.match(component, /sessionTreeReadOnly/);
  assert.match(component, /forkSelectedEntry/);
  assert.match(component, /api\.forkOmpSession\(\{ sessionId, entryId: selectedTreeEntry \}\)/);
  assert.match(component, /syncNativeSessionTranscript\(sessionId, result\.parentMessages\)/);
  assert.match(component, /selectSession\(result\.session\.id\)/);
  // Temporary native navigation is a dedicated transaction that keeps the PI
  // transcript mirror aligned; it is not exposed through the generic RPC pipe.
  assert.match(component, /api\.navigateOmpTree\(\{ sessionId, entryId: selectedTreeEntry \}\)/);
  assert.match(component, /syncNativeSessionTranscript\(sessionId, result\.messages\)/);
  assert.match(component, /settings\.omp\.navigateToEntry/);
  assert.match(component, /stageOmpTreeImages/);
  assert.match(component, /settings\.omp\.forkFromEntry/);
  assert.match(component, /cacheWarmingMode/);
  assert.match(component, /cache_warming_start/);
  assert.match(component, /cache_warming_end/);
  assert.match(component, /excludeFromContext: true/);
  assert.match(component, /supportsBashExcludeFromContext/);
  assert.match(component, /run\("handoff", \{ local: true \}\)/, "OMP should use the native local, no-model handoff variant");
  assert.match(component, /message: state\.planModeEnabled \? "\/plan off" : "\/plan on"/);
  assert.match(component, /extendedContextEnabled/);
  assert.match(component, /computerActive/);
  assert.match(component, /dictationAvailable/);
  assert.match(component, /advisorEnabled/);
});

test("OMP 19.2 session actions expose native resume and abort-then-deliver queue controls", async () => {
  const component = await readFile(new URL("../src/components/OmpSessionControls.tsx", import.meta.url), "utf8");
  const allowlist = await readFile(new URL("../electron/main/ipc/register.ts", import.meta.url), "utf8");

  for (const command of ["abort_and_deliver_queue", "resume"]) {
    assert.ok(component.includes(`run("${command}")`), `the session panel should expose ${command}`);
    assert.ok(allowlist.includes(`"${command}"`), `IPC should allow ${command}`);
  }
  assert.match(component, /isBusy && \(queue\.steering\.length > 0 \|\| queue\.followUp\.length > 0\)/);
  assert.match(component, /!isBusy && \(Number\(state\.messageCount\) \|\| 0\) > 0/);
  assert.match(component, /result\?\.aborted === false/);
});

test("OMP session controls use a single right-side drawer with collapsible sections and one refresh action", async () => {
  const component = await readFile(new URL("../src/components/OmpSessionControls.tsx", import.meta.url), "utf8");
  const styles = await readFile(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
  assert.match(component, /omp-session-backdrop/);
  assert.match(component, /omp-session-panel-body/);
  assert.match(component, /omp-session-overview/);
  assert.match(component, /omp-session-mode-tabs/);
  assert.match(component, /panelMode === "overview"/);
  assert.match(component, /omp-session-default-view/);
  assert.match(component, /omp-session-common-actions/);
  assert.match(component, /omp-session-task-card/);
  assert.match(component, /settings\.omp\.openAdvanced/);
  assert.match(component, /showRawTreeEvents/);
  assert.match(component, /readableTreeRows/);
  assert.match(component, /formatTreeRowTitle/);
  assert.match(component, /function OmpChoice/);
  assert.doesNotMatch(component, /<select /);
  assert.match(component, /role="listbox"/);
  assert.match(component, /omp-session-stats-grid/);
  assert.match(component, /omp-session-main-layout/);
  assert.match(component, /omp-session-section-nav/);
  assert.match(component, /activeSection/);
  assert.match(component, /selectSection/);
  assert.match(component, /sectionContentRef\.current\?\.scrollTo/);
  assert.match(component, /refreshAll\(\)/);
  assert.match(component, /event\.key !== "Escape"/);
  assert.match(component, /<details hidden=\{activeSection !== "queue"\} className="omp-session-section"/);
  assert.match(component, /<details hidden=\{activeSection !== "queue"\} className="omp-session-section" open>/);
  assert.doesNotMatch(component, /onToggle=\{\(\) => toggleSection/);
  assert.match(styles, /\.omp-session-panel \{ position: fixed;/);
  assert.match(styles, /\.omp-session-panel \{[\s\S]*top: clamp\(64px, 10vh, 112px\)/);
  assert.match(styles, /\.omp-session-panel \{[\s\S]*height: fit-content/);
  assert.match(styles, /\.omp-session-main-layout \{[\s\S]*align-items: start/);
  assert.match(styles, /\.omp-session-section-nav \{[\s\S]*align-self: start/);
  assert.match(styles, /\.omp-session-main-layout \{[\s\S]*grid-template-columns: 150px/);
  assert.match(styles, /\.omp-session-section-nav button\.is-active/);
  assert.match(styles, /\.omp-session-panel-body \{[\s\S]*overflow: hidden/);
  assert.match(styles, /\.omp-session-section-content \{[\s\S]*overflow: auto/);
  assert.doesNotMatch(styles, /\.omp-session-tree ol \{[^}]*max-height:/);
  assert.doesNotMatch(styles, /\.omp-session-forkable-messages \{[^}]*max-height:/);
});
