import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC, OMP_SETTINGS_RPC_SESSION_ID } from "@pi-desktop/shared";
import { OmpNativeControls } from "../../apps/desktop/src/components/OmpNativeControls";
import { ComposerOmpModelPicker } from "../../apps/desktop/src/features/chat/composer/ComposerOmpModelPicker";
import { OmpRpcInteraction } from "../../apps/desktop/src/components/OmpRpcInteraction";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { ToastHost } from "../../apps/desktop/src/components/Toast";
import "../../apps/desktop/src/styles/overlays.css";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });
const listeners = new Set();
let captureId, finishStart;
window.piDesktop = {
  platform: "win32",
  on(channel, listener) {
    if (channel === IPC.event.ompRpcEvent) listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async invoke(channel, input) {
    if (channel !== IPC.invoke.ompRpcCommand) throw new Error("Unexpected IPC in OMP notification test");
    if (input.command === "dictation_start") {
      captureId = input.fields.captureId;
      await new Promise(resolve => { finishStart = resolve; });
    }
    return { ok: true, data: { data: {} } };
  },
};
const rootNode = createRoot(document.getElementById("root"));
const mount = (id) => flushSync(() => rootNode.render(<><OmpRpcInteraction sessionId={id} /><ToastHost /></>));
const emit = (type, data = {}, sessionId = "chat") => flushSync(() => {
  for (const listener of listeners) listener({ sessionId, runId: "test", frame: { type, ...data } });
});
const check = (ok, msg) => { if (!ok) throw new Error(msg + ": " + document.body.innerText); };
const card = () => document.querySelector(".omp-rpc-status-card");
const text = () => card()?.textContent ?? "";
const toasts = () => useAppStore.getState().toasts;
const running = (value) => flushSync(() => useAppStore.setState({ runningSessions: { chat: value } }));
window.notificationProbe = async () => {
  mount("chat");
  check(listeners.size === 1, "missing RPC subscription");
  emit("advisor_cost_changed");
  emit("advisor_yielded");
  emit("config_warnings_changed");
  emit("subagent_progress", { payload: { description: "child" } });
  emit("subagent_lifecycle", { payload: { description: "child", status: "completed" } });
  emit("dictation_state", { state: "recording", captureId: "old" });
  emit("dictation_transcript", { text: "duplicate", captureId: "old" });
  check(!card() && !toasts().length, "internal events and other surfaces must stay silent");

  emit("config_warnings_changed", { warnings: [{ message: "bad settings" }] });
  check(text().includes("bad settings"), "warning missing");
  emit("advisor_catchup_start", { advisors: ["reviewer"] });
  flushSync(() => card().querySelector('button[aria-label="Close"]').click());
  check(!text().includes("bad settings") && text().includes("reviewer"), "close only the warning");
  emit("advisor_catchup_end");
  check(!card(), "catchup ended");
  emit("config_warnings_changed", { configWarnings: ["old warning"] });
  emit("config_warnings_changed", { warnings: [] });
  check(!card(), "resolved warning stuck");

  emit("auto_retry_start", { attempt: 1, maxAttempts: 2 });
  emit("auto_retry_end", { success: true });
  emit("manual_compaction_start");
  emit("manual_compaction_end");
  check(!card(), "ended operations stuck");
  emit("retry_fallback_applied", { from: "first", to: "backup", reason: "busy" });
  check(text().includes("first") && text().includes("busy"), "fallback details missing");
  emit("retry_fallback_succeeded", { model: "backup" });
  const toast = toasts()[0];
  check(!card() && toast?.message.includes("backup") && toast.message.includes("busy") &&
    toast.variant === "success" && toast.duration === 3000 && !toast.sound, "success should be transient");
  emit("retry_fallback_succeeded", { model: "backup" });
  check(toasts().length === 1 && toasts()[0].id === toast.id, "duplicate success reset timer");
  emit("extension_ui_request", { method: "notify", message: "Done" });
  const info = toasts().at(-1);
  emit("extension_ui_request", { method: "notify", message: "Done" });
  check(info.message === "Done" && info.duration === 3000 && toasts().at(-1).id === info.id, "duplicate info");
  await new Promise((resolve) => {
    const unsubscribe = useAppStore.subscribe(state => {
      if (!state.toasts.length) { unsubscribe(); resolve(); }
    });
  });
  await new Promise(requestAnimationFrame);
  check(!document.querySelector(".toast"), "toast still visible");

  emit("extension_ui_request", { method: "setStatus", statusKey: "retry", statusText: "plugin" });
  emit("live_phase", { phase: "listening" });
  emit("live_transcript", { text: "speech" });
  emit("auto_retry_start");
  emit("auto_compaction_start");
  emit("advisor_catchup_start", { advisors: ["pending"] });
  emit("agent_end");
  emit("prompt_result", { status: "completed", sessionSettled: false });
  check(text().includes("pending") && text().includes("speech"), "premature cleanup on pause");
  emit("session_settled");
  check(!text().includes("pending") && text().includes("speech"), "live speech must outlive a turn");
  emit("live_end");
  check(text() === "plugin", "stale live or turn rows, or plugin key collision");
  for (const status of ["aborted", "failed", "completed"]) {
    emit("auto_retry_start");
    emit("prompt_result", { status });
    check(text() === "plugin", "prompt cleanup: " + status);
  }
  running(true);
  emit("auto_retry_start");
  running(false);
  check(text() === "plugin", "local stop without RPC result");
  emit("extension_ui_request", { id: "ask", method: "confirm", title: "Review" });
  emit("session_settled");
  check(document.querySelector('[role="dialog"]')?.textContent.includes("Review"), "lost pending approval");
  emit("extension_ui_request", { method: "cancel", targetId: "ask" });
  check(text() === "plugin", "approval cancellation lost plugin state");
  emit("process_exit");
  check(!card(), "dead process left a status");
  emit("config_warnings_changed", { warnings: ["warning"] });
  mount("other");
  emit("auto_retry_start");
  check(!card() && listeners.size === 1, "leaked across sessions");
  // Simulate a capture through the real toolbar, with the IPC response
  // deliberately held until after a process failure or capture end.
  flushSync(() => rootNode.render(<><OmpRpcInteraction sessionId="chat" />
    <OmpNativeControls sessionId="chat" t={i18n.t.bind(i18n)} /></>));
  for (const end of ["process_exit", "runtime_error", "dictation_end"]) {
    const label = i18n.t("settings.omp.startDictation");
    const start = [...document.querySelectorAll("button")].find(el => el.getAttribute("aria-label") === label);
    check(start && !start.disabled, "dictation unavailable");
    flushSync(() => start.click());
    check(captureId && finishStart, "capture did not start");
    emit("dictation_state", { state: "recording", captureId });
    emit("dictation_transcript", { text: "partial", captureId });
    check(!card() && document.querySelector(".omp-dictation-preview")?.textContent === "partial", "expected a single preview");
    emit(end, { captureId, message: "failure" });
    finishStart();
    await new Promise(requestAnimationFrame);
    emit("dictation_transcript", { text: "stale", captureId });
    check(!card() && !document.querySelector(".omp-dictation-preview, .omp-dictation-level"), "stale preview after " + end);
    if (end === "runtime_error") check(toasts().some(t => t.variant === "error" && t.message === "failure"), "runtime error swallowed");
    captureId = finishStart = null;
  }
  flushSync(() => rootNode.unmount());
  check(!listeners.size, "RPC listener leaked");
  return true;
};

window.modelProbe = async () => {
  const provider = "pi_custom_gateway";
  const stale = { provider, id: "workbuddy/hy4flash-free" };
  const fresh = { provider, id: "workbuddy/hy4.1-flash" };
  const hidden = { provider, id: "not-visible" };
  const choices = [];
  let catalogSession;
  localStorage.setItem("pi.omp.model.chat", JSON.stringify(stale));
  localStorage.setItem("pi.omp.model.last", JSON.stringify(stale));
  localStorage.setItem("pi.omp.recentModels", JSON.stringify([stale]));
  localStorage.setItem("pi.omp.modelCatalog", JSON.stringify({ models: [stale] }));
  useAppStore.setState({ activeSessionId: "chat" });
  const ok = data => ({ ok: true, data });
  window.piDesktop.invoke = async (channel, input) => {
    if (channel === IPC.invoke.ompCustomModelGet)
      return ok({ providers: [{ providerId: provider, providerName: "Gateway", models: [fresh, hidden] }] });
    if (channel === IPC.invoke.ompRpcAttach || (channel === IPC.invoke.ompRpcCommand && input.command === "get_state")) {
      if (choices.length) return ok({ state: { model: fresh } });
      return { ok: false, error: { code: "MODEL_UNAVAILABLE", message: "raw stderr",
        details: { provider, modelId: stale.id, candidates: [fresh] } } };
    }
    if (channel === IPC.invoke.ompModelVisibilityGet) return ok({ hiddenModels: [provider + "::not-visible"] });
    if (channel === IPC.invoke.ompModelOverrideGet) return ok({ overrides: {} });
    if (channel === IPC.invoke.ompRpcCommand && input.command === "get_available_models") {
      catalogSession = input.sessionId;
      return ok({ data: { models: [fresh, hidden] } });
    }
    if (channel === IPC.invoke.ompRpcCommand && input.command === "get_available_thinking_levels")
      return ok({ data: { levels: ["high"] } });
    if (channel === IPC.invoke.ompRpcReopenWithModel) {
      choices.push(input);
      return ok({ ok: true });
    }
    throw new Error("Unexpected IPC: " + channel);
  };
  const until = async (predicate, label) => {
    for (let i = 0; i < 90; i++) {
      if (predicate()) return;
      await new Promise(requestAnimationFrame);
    }
    check(false, label);
  };
  const picker = createRoot(document.getElementById("root"));
  const t = i18n.t.bind(i18n);
  flushSync(() => picker.render(<ComposerOmpModelPicker controlsBlocked={false} t={t} onCloseOtherMenus={() => {}} />));
  const chip = () => document.querySelector(".composer-model-chip");
  await until(() => !localStorage.getItem("pi.omp.model.chat") && !chip().textContent.includes(stale.id), "stale chip");
  check(localStorage.getItem("pi.omp.recentModels") === "[]", "stale recent model");
  flushSync(() => chip().click());
  const row = () => document.querySelector('.composer-model-list [role="menuitemradio"]');
  await until(() => row()?.textContent.includes(fresh.id) && !row().disabled, "catalog not recovered");
  check(catalogSession === OMP_SETTINGS_RPC_SESSION_ID && choices.length === 0, "silent switch or dead catalog");
  check(!document.body.innerText.includes("raw stderr") && !document.body.innerText.includes(hidden.id), "bad recovery details");
  flushSync(() => row().click());
  await until(() => chip().textContent.includes(fresh.id) && catalogSession === "chat", "explicit replacement failed");
  check(choices.length === 1 && choices[0].sessionId === "chat" && choices[0].provider === provider &&
    choices[0].modelId === fresh.id, "wrong replacement");
  check(JSON.parse(localStorage.getItem("pi.omp.recentModels"))[0]?.id === fresh.id, "recovery did not record user choice");
  flushSync(() => picker.unmount());

  // New chats already have an ID but no per-session picker cache. The
  // toolbar and the chip must share their initial state read, without a click.
  const calls = [];
  const pending = new Map();
  const live = { provider: "native", id: "project-model" };
  const current = { model: live, thinkingLevel: "high", fastModeEnabled: true, slowModeSupported: true };
  const select = activeSessionId => flushSync(() => useAppStore.setState({ activeSessionId }));
  window.piDesktop.invoke = async (channel, input) => {
    if (channel === IPC.invoke.ompCustomModelGet) return ok({ providers: [{ providerId: provider, models: [fresh] }] });
    if (channel === IPC.invoke.ompRpcAttach) return new Promise(resolve => pending.set("attach", resolve));
    if (channel === IPC.invoke.ompRpcReopenWithModel) choices.push(input);
    if (channel !== IPC.invoke.ompRpcCommand) return ok({});
    calls.push([input.sessionId, input.command]);
    if (input.command === "get_state") {
      if (["old", "pruned"].includes(input.sessionId)) return new Promise(resolve => pending.set(input.sessionId, resolve));
      if (input.sessionId === "missing") return { ok: false, error: { code: "MODEL_UNAVAILABLE",
        message: "stale model", details: { provider, modelId: stale.id, candidates: [fresh] } } };
      return ok({ data: current });
    }
    if (input.command === "get_available_thinking_levels") return ok({ data: { levels: ["high", "low"] } });
    return ok({ data: {} });
  };
  const auto = createRoot(document.getElementById("root"));
  function ComposerFixture() {
    const id = useAppStore(state => state.activeSessionId);
    return <><OmpNativeControls sessionId={id} t={t} />
      <ComposerOmpModelPicker controlsBlocked={false} t={t} onCloseOtherMenus={() => {}} /></>;
  }
  select("old");
  flushSync(() => auto.render(<ComposerFixture />));
  await until(() => pending.has("old"), "old state request missing");
  select("new");
  await until(() => chip().textContent.includes(live.id), "new conversation required a click");
  check(calls.filter(([id, command]) => id === "new" && command === "get_state").length === 1, "duplicate toolbar read");
  check(!pending.has("attach") && !calls.some(([, command]) => ["get_available_models", "set_model", "prompt"].includes(command)), "eager discovery or mutation");
  pending.get("old")(ok({ data: { model: { provider: "native", id: "old-model" } } }));
  await new Promise(requestAnimationFrame);
  check(chip().textContent.includes(live.id) && !localStorage.getItem("pi.omp.model.old"), "late response changed the chip");
  check(JSON.parse(localStorage.getItem("pi.omp.model.last")).id === fresh.id, "background read overwrote last choice");
  localStorage.setItem("pi.omp.model.missing", JSON.stringify(live));
  select("missing");
  await until(() => !chip().textContent.includes(live.id), "unavailable selection still shown");
  localStorage.setItem("pi.omp.model.pruned", JSON.stringify(stale));
  select("pruned");
  await until(() => pending.has("pruned") && !localStorage.getItem("pi.omp.model.pruned"), "removed custom model not pruned");
  pending.get("pruned")(ok({ data: { model: stale } }));
  await new Promise(requestAnimationFrame);
  check(!chip().textContent.includes(stale.id) && !localStorage.getItem("pi.omp.model.pruned"), "late snapshot revived removed model");
  check(choices.length === 1 && !calls.some(([, command]) => command === "set_model"), "automatic replacement");

  // Only now open the menu. Hold attach so it cannot supply the mode or effort.
  select("modes");
  await until(() => chip().textContent.includes(live.id) &&
    calls.some(([id, command]) => id === "modes" && command === "get_available_thinking_levels"), "missing automatic effort lookup");
  flushSync(() => chip().click());
  const modeButton = label => Array.from(document.querySelectorAll(".composer-omp-thinking-options button"))
    .find(button => button.textContent === label);
  await until(() => pending.has("attach") && modeButton("high")?.getAttribute("aria-pressed") === "true", "effort not synchronized");
  check(modeButton(t("settings.omp.fastMode"))?.getAttribute("aria-pressed") === "true" &&
    modeButton(t("settings.omp.slowMode"))?.getAttribute("aria-pressed") === "false", "mode state not synchronized");
  flushSync(() => auto.unmount());
  pending.get("attach")(ok({ state: null }));
  return true;
};
`;

test("OMP status, model recovery and automatic new-session model display respect session lifetimes", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.omp-notifications-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="renderer.css"><style>:root { --motion-duration-fast: 1ms; --motion-ease-in: ease; }</style><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  require("electron").session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_details, callback) => callback({ cancel: true }));
  const win = new BrowserWindow({ show: false, width: 1000, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (_event, details) => console.error(details.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("NOTIFICATION_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.notificationProbe().then(() => window.modelProbe())")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("NOTIFICATION_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.equal(JSON.parse(line.slice("NOTIFICATION_PROBE ".length)), true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
