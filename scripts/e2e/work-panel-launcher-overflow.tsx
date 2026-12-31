import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";
import { isBlockingOverlayActive } from "../../apps/desktop/src/lib/blocking-overlay";
import { composerDraftBridge } from "../../apps/desktop/src/features/chat/composer/plugins/draft-bridge";
import type { ComposerFileReference } from "../../apps/desktop/src/features/chat/composer/model";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

type Scenario = {
  count: number;
  width: number;
  height: number;
  explicitTab: boolean;
  theme: "light" | "dark";
  language: "en" | "zh-CN";
};

declare global {
  var launcherOverflowProbe: (scenario: Scenario) => Promise<{
    ok: true;
    rows: number;
    scrollHeight: number;
    clientHeight: number;
  }>;
  var branchReviewProbe: () => Promise<{
    ok: true;
    diffRequests: number;
    draft: string;
  }>;
  var githubPrReviewProbe: () => Promise<{
    ok: true;
    listRequests: number;
    detailRequests: number;
    commentWrites: number;
    reviewWrites: number;
    draft: string;
  }>;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Mock only the native bridge; the real component, store actions, and CSS run.
window.piDesktop = {
  channels: IPC,
  platform: "darwin",
  invoke: async () => ({ ok: true, data: undefined }),
  on: () => () => undefined,
};
const host = document.createElement("div");
host.style.cssText = "position:absolute;inset:0 auto auto 0;display:flex";
document.body.append(host);
const root = createRoot(host);
const i18n = createInstance();
const ready = i18n.init({
  lng: "en",
  resources: {
    en: { translation: catalogs.en },
    "zh-CN": { translation: catalogs["zh-CN"] },
  },
  interpolation: { escapeValue: false },
});

function element(selector: string): HTMLElement {
  const node = host.querySelector<HTMLElement>(selector);
  check(node, `Missing ${selector}`);
  return node;
}

async function rendered() {
  await Promise.all(document.getAnimations().map((animation) => animation.finished));
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

function visibleRow(row: HTMLElement, list: HTMLElement) {
  const box = row.getBoundingClientRect();
  const viewport = list.getBoundingClientRect();
  check(box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1,
    "Tool row is not fully visible inside its scroll viewport");
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  check(hit && row.contains(hit), "Visible tool does not receive pointer hits");
}

async function openTools() {
  const trigger = element('[data-testid="work-panel-tools"]');
  const before = useAppStore.getState().workPanelTabs;
  flushSync(() => trigger.click());
  await rendered();
  await rendered();
  const popup = document.querySelector<HTMLElement>(".work-panel-tool-popover.is-open");
  check(popup && isBlockingOverlayActive(), "Tool menu is missing or under a native view");
  check(useAppStore.getState().workPanelTabs === before, "Plus created a tab");
  const input = popup.querySelector("input");
  check(input && document.activeElement === input, "Tool search did not receive focus");
  return { input, popup, trigger };
}

function press(target: Element, key: string) {
  flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

async function checkTools(count: number) {
  const { input, popup, trigger } = await openTools();
  const rows = popup.querySelectorAll<HTMLElement>(".work-panel-launcher-row");
  check(rows.length === count + 4, "Tool menu dropped a host or plugin row");
  check(popup.querySelectorAll('[role="group"]').length === (count ? 2 : 1), "Incorrect grouping");
  const rect = popup.getBoundingClientRect();
  check(rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth && rect.left >= 0,
    "Tool menu is clipped by the window");
  check(rect.width <= 292 && rows[0].getBoundingClientRect().height === 32, "Tool menu lost compact sizing");
  const list = popup.querySelector<HTMLElement>(".work-panel-launcher-list")!;
  check(list.scrollWidth === list.clientWidth, "Long labels widened the popup");
  visibleRow(rows[0], list);
  press(input, "ArrowDown");
  check(document.activeElement === rows[0], "ArrowDown did not select first tool");
  press(rows[0], "ArrowUp");
  check(document.activeElement === input, "ArrowUp did not return to search");
  press(input, "Escape");
  await rendered();
  check(!popup.isConnected && !isBlockingOverlayActive() && document.activeElement === trigger,
    "Escape did not dismiss the menu and restore focus");
  const outside = await openTools();
  flushSync(() => host.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  check(!outside.popup.isConnected, "Outside click left menu open");
}

globalThis.launcherOverflowProbe = async (scenario) => {
  await ready;
  await i18n.changeLanguage(scenario.language);
  document.documentElement.dataset.theme = scenario.theme;
  host.style.width = `${scenario.width}px`;
  host.style.height = `${scenario.height}px`;
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: "launcher-overflow",
      workPanelWidth: scenario.width,
      workPanelOpen: true,
      workPanelTabs: [],
      activeWorkPanelTabId: null,
      workPanelContexts: {},
      pluginViews: Array.from({ length: scenario.count }, (_, order) => ({
        pluginId: `fixture.tool-${order}`,
        viewId: "main",
        ref: `fixture.tool-${order}/main`,
        title: `${scenario.language === "en" ? "Tool" : "工具"} ${order} ${"Long localized tool name ".repeat(8)}`,
        pluginName: `Fixture ${order}`,
        order,
      })),
    });
    root.render(
      <I18nextProvider i18n={i18n}>
        <WorkPanel containerWidth={scenario.width + 450} sidebarCollapsed />
      </I18nextProvider>,
    );
  });
  if (!scenario.explicitTab) {
    flushSync(() => useAppStore.getState().openOmpSubagentBatchTab("probe", "a1", "EnvCapability"));
    check(element(".work-panel-tab").textContent?.includes("EnvCapability"), "OMP tab did not open");
    flushSync(() => element(".work-panel-tab-close").click());
    const after = useAppStore.getState();
    check(!after.workPanelOpen && !after.workPanelContexts["launcher-overflow"].open &&
      !host.querySelector('[data-testid="work-panel-empty"]'), "Closing OMP details left an empty pane");
    flushSync(() => after.openWorkPanel());
    check(useAppStore.getState().workPanelWidth === scenario.width, "Closing OMP details changed the preferred width");
  }
  if (scenario.explicitTab) {
    flushSync(() => useAppStore.getState().openNewWorkPanelTab());
  }
  await rendered();
  await checkTools(scenario.count);

  const list = element(".work-panel-launcher-list");
  const title = element(".work-panel-launcher-title");
  const rows = [...host.querySelectorAll<HTMLElement>(".work-panel-launcher-row")];
  const first = rows[0];
  const last = rows.at(-1);
  check(first && last, "Review row is missing");
  check(rows.length === scenario.count + 4, "Launcher lost or duplicated a host or plugin tool");
  const body = element(".work-panel-body").getBoundingClientRect();
  const launcher = element(".work-panel-launcher").getBoundingClientRect();
  check(launcher.top >= body.top - 1 && launcher.bottom <= body.bottom + 1,
    "Launcher grows outside the panel body");
  check(list.scrollWidth === list.clientWidth, "Long labels create horizontal scrolling");
  for (const row of rows) {
    check(row.getBoundingClientRect().height === 40, "Tool hit targets were compressed");
  }
  const overflows = rows.length * 40 + (rows.length - 1) * 2 > list.clientHeight;
  check((list.scrollHeight > list.clientHeight) === overflows,
    "The tool list does not own vertical overflow");
  const thumb = getComputedStyle(list, "::-webkit-scrollbar-thumb").backgroundColor;
  check(!["rgba(0, 0, 0, 0)", "transparent"].includes(thumb) && !/\s0\)$/.test(thumb),
    "The tool list hides its scroll affordance at rest");
  const titleTop = title.getBoundingClientRect().top;
  list.scrollTop = list.scrollHeight;
  await rendered();
  visibleRow(last, list);
  check(title.getBoundingClientRect().top === titleTop, "Scrolling moves the launcher title");

  // Browser focus must reveal off-screen rows without moving the panel shell.
  first.focus();
  await rendered();
  visibleRow(first, list);
  last.focus();
  await rendered();
  visibleRow(last, list);
  check(title.getBoundingClientRect().top === titleTop, "Keyboard focus moves the launcher title");
  check(host.scrollHeight <= host.clientHeight, "Tool navigation scrolls the outer shell");

  const result = { ok: true as const, rows: rows.length,
    scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
  if (scenario.count > 0) {
    const sourceTabId = useAppStore.getState().activeWorkPanelTabId;
    flushSync(() => last.click());
    await rendered();
    const state = useAppStore.getState();
    const destination = state.workPanelTabs.find((tab) => tab.id === state.activeWorkPanelTabId);
    check(destination?.resource === `fixture.tool-${scenario.count - 1}/main`,
      "The last tool does not open its own view");
    check(state.workPanelTabs.length === 1 && destination.id !== sourceTabId,
      "Opening a tool failed to replace the New launcher");
    const { input, popup } = await openTools();
    const search = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    search("no-such-tool-xyz");
    check(popup.querySelector('[role="status"]') && !popup.querySelector(".work-panel-launcher-row"), "Bad empty search");
    search("FIXTURE " + (scenario.count - 1));
    check(popup.querySelectorAll(".work-panel-launcher-row").length === 1, "Cannot search by plugin name");
    press(input, "Enter");
    await rendered();
    check(!popup.isConnected && useAppStore.getState().activeWorkPanelTabId === destination.id &&
      useAppStore.getState().workPanelTabs.length === 1, "Enter did not reuse the selected tool");
    const another = await openTools();
    const artifacts = another.popup.querySelector<HTMLElement>('[data-work-panel-launcher-item="artifacts"]');
    check(artifacts, "Missing artifacts entry");
    flushSync(() => artifacts.click());
    check(useAppStore.getState().workPanelTabs.length === 2 && !another.popup.isConnected,
      "Selecting a different tool did not add exactly one tab");
    flushSync(() => element(".work-panel-tab:has([aria-selected=true]) .work-panel-tab-close").click());
    check(useAppStore.getState().workPanelOpen && useAppStore.getState().activeWorkPanelTabId === destination.id,
      "Closing one of two tabs did not restore the original tool");
    flushSync(() => element(".work-panel-tab-close").click());
    await rendered();
    check(!useAppStore.getState().workPanelOpen && !host.querySelector('[data-testid="work-panel-empty"]'),
      "Closing the last tab left an empty launcher");
    flushSync(() => useAppStore.getState().openWorkPanel());
    check(host.querySelectorAll(".work-panel-launcher-row").length === rows.length,
      "Explicit reveal did not restore all tools");
  }
  return result;
};

globalThis.branchReviewProbe = async () => {
  console.log("BRANCH_PROBE:start");
  await ready;
  await i18n.changeLanguage("en");
  const sessionId = "branch-review-session";
  const line = { type: "add", text: "return value;", newLine: 2 };
  const diff = {
    repo: true,
    clean: false,
    currentBranch: "feature",
    baseOptions: [{ ref: "refs/heads/main", name: "main", commit: "base-commit" }],
    branchReview: {
      baseRef: "refs/heads/main",
      baseCommit: "base-commit",
      mergeBaseCommit: "merge-commit",
      headCommit: "head-commit",
    },
    files: [{
      path: "src/example.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      anchorRevision: "anchor-1",
      hunks: [{ header: "@@ -1,1 +1,2 @@", lines: [
        { type: "context", text: "function run()", oldLine: 1, newLine: 1 },
        line,
      ] }],
    }],
  };
  const draft = {
    draftKey: `session:${sessionId}`,
    sessionId,
    text: "Keep this draft",
    references: [] as ComposerFileReference[],
  };
  let diffRequests = 0;
  const channels: string[] = [];
  window.piDesktop = {
    channels: IPC,
    platform: "darwin",
    invoke: async (channel) => {
      channels.push(channel);
      if (channel === IPC.invoke.workspaceDiff) {
        diffRequests += 1;
        return { ok: true, data: diff };
      }
      return { ok: true, data: undefined };
    },
    on: () => () => undefined,
  };
  const unregister = composerDraftBridge.register({
    read: () => draft,
    focused: () => false,
    selection: () => ({ start: 0, end: draft.text.length }),
    write(text, references) {
      draft.text = text;
      draft.references = references;
    },
    async stage() { throw new Error("not used"); },
  });
  try {
    host.style.width = "720px";
    host.style.height = "600px";
    flushSync(() => {
      useAppStore.setState({
        activeSessionId: sessionId,
        workspace: { path: "/repo", name: "repo" },
        workPanelWidth: 720,
        workPanelOpen: true,
        workPanelTabs: [],
        activeWorkPanelTabId: null,
        workPanelContexts: {},
        pluginViews: [],
      });
      root.render(
        <I18nextProvider i18n={i18n}>
          <WorkPanel containerWidth={1170} sidebarCollapsed />
        </I18nextProvider>,
      );
    });
    console.log("BRANCH_PROBE:mounted");
    await rendered();
    console.log("BRANCH_PROBE:rendered-launcher");
    element('[data-work-panel-launcher-item="branch-review"]').click();
    console.log("BRANCH_PROBE:clicked-launcher");
    for (let frame = 0; frame < 300 && !host.querySelector(".branch-review-file"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(host.querySelector(".branch-review-file"), "Branch Review did not render the selected base diff");
    console.log("BRANCH_PROBE:diff-loaded");
    check(element(".branch-review-current-branch").textContent?.includes("feature"), "The current branch was not shown");
    check((host.querySelector<HTMLSelectElement>("#branch-review-base")?.value) === "refs/heads/main",
      "The default locally available base was not selected");
    const feedback = host.querySelector<HTMLButtonElement>(".branch-review-line.add .branch-review-line-feedback");
    check(feedback, "The changed line has no feedback action");
    feedback.click();
    console.log("BRANCH_PROBE:clicked-feedback");
    const expected = JSON.stringify({
      path: "src/example.ts",
      type: "add",
      workingTreeLine: 2,
      text: line.text,
    });
    // The API and draft bridge are Promise-driven; yield one event-loop task
    // rather than depending on another animation frame in a hidden window.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    console.log("BRANCH_PROBE:draft", draft.text);
    check(draft.text.includes(expected), "The selected diff feedback did not reach the editable draft");
    check(draft.text.startsWith("Keep this draft\n\n"), "The existing draft was not preserved");
    check(diffRequests === 2, "The feedback action must re-read the diff before appending");
    check(!channels.includes(IPC.invoke.agentPrompt), "Branch Review must not submit a turn");
    console.log("BRANCH_PROBE:complete");
    return { ok: true, diffRequests, draft: draft.text };
  } finally {
    unregister();
  }
};

globalThis.githubPrReviewProbe = async () => {
  await ready;
  await i18n.changeLanguage("en");
  const sessionId = "github-pr-review-session";
  const repository = { owner: "vastsa", name: "PI-Desktop", fullName: "vastsa/PI-Desktop" };
  const pullRequest = {
    number: 41,
    title: "Review fixture",
    state: "open" as const,
    draft: false,
    author: "fixture-user",
    htmlUrl: "https://github.com/vastsa/PI-Desktop/pull/41",
    baseRef: "main",
    headRef: "feat/review-fixture",
    headSha: "head-revision-41",
    updatedAt: "2026-11-02T00:00:00Z",
  };
  const line = "+return value;";
  const draft = {
    draftKey: `session:${sessionId}`,
    sessionId,
    text: "Keep this draft",
    references: [] as ComposerFileReference[],
  };
  let listRequests = 0;
  let detailRequests = 0;
  const commentWrites: unknown[] = [];
  const reviewWrites: unknown[] = [];
  const channels: string[] = [];
  window.piDesktop = {
    channels: IPC,
    platform: "darwin",
    invoke: async (channel, input) => {
      channels.push(channel);
      if (channel === IPC.invoke.githubPrReviewAuthStatus) {
        return { ok: true, data: { configured: true, connected: false, pending: false } };
      }
      if (channel === IPC.invoke.githubPrReviewAuthStart) {
        return { ok: true, data: { configured: true, connected: false, pending: true } };
      }
      if (channel === IPC.invoke.githubPrReviewAuthWait) {
        return { ok: true, data: { configured: true, connected: true, pending: false, login: "fixture-reviewer" } };
      }
      if (channel === IPC.invoke.githubPullRequestList) {
        listRequests += 1;
        return { ok: true, data: { repository, pullRequests: [pullRequest] } };
      }
      if (channel === IPC.invoke.githubPullRequestDetail) {
        detailRequests += 1;
        return {
          ok: true,
          data: {
            repository,
            pullRequest,
            files: [{
              path: "src/e2e-example.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n const value = 1;\n+return value;",
            }],
            filesTruncated: false,
            checksState: "success",
            checks: [{ name: "test", state: "success" }],
          },
        };
      }
      if (channel === IPC.invoke.githubPrReviewComment) {
        commentWrites.push(input);
        return { ok: true, data: { htmlUrl: pullRequest.htmlUrl } };
      }
      if (channel === IPC.invoke.githubPrReviewSubmit) {
        reviewWrites.push(input);
        return { ok: true, data: { htmlUrl: pullRequest.htmlUrl } };
      }
      return { ok: true, data: undefined };
    },
    on: () => () => undefined,
  };
  const unregister = composerDraftBridge.register({
    read: () => draft,
    focused: () => false,
    selection: () => ({ start: 0, end: draft.text.length }),
    write(text, references) {
      draft.text = text;
      draft.references = references;
    },
    async stage() { throw new Error("not used"); },
  });
  try {
    host.style.width = "720px";
    host.style.height = "600px";
    flushSync(() => {
      useAppStore.setState({
        activeSessionId: sessionId,
        workspace: { path: "/repo", name: "repo" },
        workPanelWidth: 720,
        workPanelOpen: true,
        workPanelTabs: [],
        activeWorkPanelTabId: null,
        workPanelContexts: {},
        pluginViews: [],
      });
      root.render(
        <I18nextProvider i18n={i18n}>
          <WorkPanel containerWidth={1170} sidebarCollapsed />
        </I18nextProvider>,
      );
    });
    await rendered();
    element('[data-work-panel-launcher-item="github-pr-review"]').click();
    await rendered();
    for (let frame = 0; frame < 60 && !host.querySelector(".github-pr-auth-actions button"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(host.querySelector(".github-pr-auth-actions button"), "GitHub sign-in action was not rendered");
    check(listRequests === 0 && detailRequests === 0, "opening GitHub PR Review must not fetch automatically");
    element(".github-pr-review-toolbar button").click();
    for (let frame = 0; frame < 300 && !host.querySelector(".github-pr-review-content select"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    const selector = host.querySelector<HTMLSelectElement>(".github-pr-review-content select");
    check(selector, "GitHub PR Review did not load the PR list");
    selector.value = "41";
    selector.dispatchEvent(new Event("change", { bubbles: true }));
    for (let frame = 0; frame < 300 && !host.querySelector(".github-pr-review-file"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(host.querySelector(".github-pr-review-file"), "GitHub PR Review did not show the selected diff");
    check(host.querySelector(".github-pr-check-state")?.textContent?.includes("CI passing"), "CI state was not shown");
    const feedback = host.querySelector<HTMLButtonElement>(".github-pr-review-line.add .branch-review-line-feedback");
    check(feedback, "The changed GitHub PR line has no draft-feedback action");
    feedback.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    check(draft.text.includes("GitHub pull request: vastsa/PI-Desktop #41"), "PR identity was omitted from the draft");
    check(draft.text.includes("Head revision: head-revision-41"), "The feedback is not bound to the displayed revision");
    check(draft.text.includes("Diff location: src/e2e-example.ts:2"), "The line anchor was omitted from the draft");
    check(draft.text.includes(JSON.stringify("return value;")), "The selected diff line was omitted from the draft");
    check(draft.text.startsWith("Keep this draft\n\n"), "The existing composer draft was not preserved");
    check(listRequests === 1 && detailRequests === 1, "public PR read was not available while signed out");

    const signIn = host.querySelector<HTMLButtonElement>(".github-pr-auth-card .github-pr-auth-actions button");
    check(signIn, "GitHub sign-in action is missing");
    signIn.click();
    for (let frame = 0; frame < 300 && listRequests < 2; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(listRequests === 2, "successful sign-in did not refresh the pull-request list");
    for (let frame = 0; frame < 60 && !host.querySelector(".github-pr-auth-account"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(host.querySelector(".github-pr-auth-account"), "signed-in account status was not rendered");
    const refreshedSelector = host.querySelector<HTMLSelectElement>(".github-pr-review-content select");
    check(refreshedSelector, "signed-in PR list was not rendered");
    refreshedSelector.value = "41";
    refreshedSelector.dispatchEvent(new Event("change", { bubbles: true }));
    for (let frame = 0; frame < 300 && detailRequests < 2; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(detailRequests === 2, "signed-in PR details were not reloaded");
    for (let frame = 0; frame < 300 && !host.querySelector(".github-pr-review-line.add"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }

    const signedInLine = host.querySelector<HTMLElement>(".github-pr-review-line.add");
    check(signedInLine, "The changed PR line disappeared after sign-in");
    const lineActions = signedInLine.querySelectorAll<HTMLButtonElement>("button");
    check(lineActions.length === 2, "The changed PR line does not expose draft and comment actions");
    lineActions[1].click();
    await rendered();
    const commentDialog = document.querySelector<HTMLElement>(".github-pr-write-dialog");
    check(commentDialog, "Inline-comment preview dialog did not open");
    check(commentDialog.querySelector(".github-pr-write-preview"), "Inline-comment text preview was not shown");
    const commentBody = commentDialog.querySelector<HTMLTextAreaElement>("textarea");
    check(commentBody, "Inline-comment text editor is missing");
    const textSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    check(textSetter, "Cannot set the controlled comment editor in the fixture");
    textSetter.call(commentBody, "Please keep this behavior.");
    commentBody.dispatchEvent(new Event("input", { bubbles: true }));
    await rendered();
    check(commentWrites.length === 0, "Previewing an inline comment wrote to GitHub before confirmation");
    const commentButtons = commentDialog.querySelectorAll<HTMLButtonElement>("button");
    const commentConfirm = commentButtons.item(commentButtons.length - 1);
    check(commentConfirm, "Inline-comment confirmation action is missing");
    commentConfirm.click();
    for (let frame = 0; frame < 60 && commentWrites.length === 0; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(commentWrites.length === 1, "Confirmed inline comment was not sent");
    check((commentWrites[0] as { body?: string }).body === "Please keep this behavior.", "Confirmed inline-comment content changed");
    for (let frame = 0; frame < 60 && document.querySelector(".github-pr-write-dialog"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }

    let reviewAction = host.querySelector<HTMLButtonElement>(".github-pr-review-summary button");
    for (let frame = 0; frame < 300 && (!reviewAction || reviewAction.disabled); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      reviewAction = host.querySelector<HTMLButtonElement>(".github-pr-review-summary button");
    }
    check(reviewAction, "PR review submission action is missing");
    check(!reviewAction.disabled, "PR review submission action stayed disabled after sign-in");
    reviewAction.click();
    for (let frame = 0; frame < 60 && !document.querySelector(".github-pr-write-dialog select"); frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    const reviewDialog = document.querySelector<HTMLElement>(".github-pr-write-dialog");
    check(reviewDialog, "Review preview dialog did not open");
    const eventSelect = reviewDialog.querySelector<HTMLSelectElement>("select");
    check(eventSelect, "Review action selector is missing");
    eventSelect.value = "APPROVE";
    eventSelect.dispatchEvent(new Event("change", { bubbles: true }));
    const reviewBody = reviewDialog.querySelector<HTMLTextAreaElement>("textarea");
    check(reviewBody, "Review text editor is missing");
    textSetter.call(reviewBody, "Looks good to me.");
    reviewBody.dispatchEvent(new Event("input", { bubbles: true }));
    await rendered();
    const approvalConfirm = reviewDialog.querySelector<HTMLInputElement>('input[type="checkbox"]');
    check(approvalConfirm, "Approval confirmation checkbox is missing");
    const reviewButtons = reviewDialog.querySelectorAll<HTMLButtonElement>("button");
    const reviewConfirm = reviewButtons.item(reviewButtons.length - 1);
    check(reviewConfirm?.disabled, "Approval must remain disabled until explicit confirmation");
    check(reviewWrites.length === 0, "Review preview wrote to GitHub before confirmation");
    approvalConfirm.click();
    await rendered();
    const confirmedReviewButtons = reviewDialog.querySelectorAll<HTMLButtonElement>("button");
    const confirmedReviewButton = confirmedReviewButtons.item(confirmedReviewButtons.length - 1);
    check(confirmedReviewButton && !confirmedReviewButton.disabled, "Approval did not unlock after explicit confirmation");
    confirmedReviewButton.click();
    for (let frame = 0; frame < 60 && reviewWrites.length === 0; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    check(reviewWrites.length === 1, "Confirmed PR approval was not sent");
    check((reviewWrites[0] as { event?: string }).event === "APPROVE", "The confirmed review action changed");
    check(!channels.includes(IPC.invoke.agentPrompt), "GitHub PR feedback must not submit a turn");
    return { ok: true, listRequests, detailRequests, commentWrites: commentWrites.length, reviewWrites: reviewWrites.length, draft: draft.text };
  } finally {
    unregister();
  }
};
