import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  clearRendererRecoveryScope,
  recoverRendererAfterGone,
  _resetCooldownForTest,
} from "../electron/main/renderer-recovery.ts";

function recovery(overrides = {}) {
  const calls = { reload: 0, logs: [] };
  const dependencies = {
    scopeId: "main-window",
    isCurrentWindow: true,
    quitting: false,
    windowCloseAccepted: false,
    windowDestroyed: false,
    webContentsDestroyed: false,
    gpuFallbackMode: false,
    reload: () => calls.reload++,
    restartWithoutGpu: () => calls.gpuFallback = (calls.gpuFallback ?? 0) + 1,
    showRepeatedCrashNotice: () => calls.notice = (calls.notice ?? 0) + 1,
    log: (details, action) => calls.logs.push({ details, action }),
    ...overrides,
  };
  return { calls, dependencies };
}

describe("recoverRendererAfterGone", () => {
  afterEach(() => {
    _resetCooldownForTest();
    mock.timers.reset();
  });

  it("unexpected renderer exits reload the live main window and preserve diagnostics", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);

    const { calls, dependencies } = recovery();
    const details = { reason: "crashed", exitCode: 73 };

    assert.equal(recoverRendererAfterGone(details, dependencies), true);
    assert.equal(calls.reload, 1);
    assert.deepEqual(calls.logs, [{ details, action: "reload" }]);
  });

  it("clean exits and windows outside the live main lifecycle are not reloaded", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);

    const cases = [
      [{ reason: "clean-exit", exitCode: 0 }, {}],
      [{ reason: "crashed", exitCode: 1 }, { isCurrentWindow: false }],
      [{ reason: "crashed", exitCode: 1 }, { quitting: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowCloseAccepted: true }],
      [{ reason: "crashed", exitCode: 1 }, { windowDestroyed: true }],
      [{ reason: "crashed", exitCode: 1 }, { webContentsDestroyed: true }],
    ];

    for (const [details, overrides] of cases) {
      // Advance clock so cooldown does not interfere.
      mock.timers.tick(10_000);
      const { calls, dependencies } = recovery(overrides);
      assert.equal(recoverRendererAfterGone(details, dependencies), false);
      assert.equal(calls.reload, 0);
      assert.deepEqual(calls.logs, [{ details, action: "none" }]);
    }
  });

  it("new renderer exit reasons remain recoverable by default", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);

    const { calls, dependencies } = recovery();
    assert.equal(
      recoverRendererAfterGone({ reason: "future-electron-reason", exitCode: 2 }, dependencies),
      true,
    );
    assert.equal(calls.reload, 1);
  });

  it("rapid consecutive crashes delay the reload instead of looping", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);

    const first = recovery();
    const details = { reason: "crashed", exitCode: 1 };

    // First crash reloads immediately.
    assert.equal(recoverRendererAfterGone(details, first.dependencies), true);
    assert.equal(first.calls.reload, 1);

    // Second crash within cooldown window — reload is scheduled, not immediate.
    mock.timers.tick(500);
    const second = recovery();
    assert.equal(recoverRendererAfterGone(details, second.dependencies), true);
    assert.equal(second.calls.reload, 0, "should not reload synchronously during cooldown");

    // After the remaining cooldown elapses, the delayed reload fires.
    mock.timers.tick(1_500);
    assert.equal(second.calls.reload, 1, "delayed reload should have fired");
  });

  it("crashes after the cooldown window reload immediately", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);

    const first = recovery();
    const details = { reason: "crashed", exitCode: 1 };
    recoverRendererAfterGone(details, first.dependencies);

    // Wait longer than cooldown.
    mock.timers.tick(3_000);
    const second = recovery();
    assert.equal(recoverRendererAfterGone(details, second.dependencies), true);
    assert.equal(second.calls.reload, 1, "should reload immediately after cooldown");
  });

  it("restarts once with GPU disabled after the bounded reload budget", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);
    const details = { reason: "crashed", exitCode: 1 };
    const first = recovery();
    const second = recovery();
    const fallback = recovery();

    assert.equal(recoverRendererAfterGone(details, first.dependencies), true);
    assert.equal(recoverRendererAfterGone(details, second.dependencies), true);
    assert.equal(second.calls.reload, 0, "the second retry is cooldown-delayed");
    assert.equal(recoverRendererAfterGone(details, fallback.dependencies), true);
    assert.equal(fallback.calls.gpuFallback, 1);
    assert.equal(fallback.calls.reload, 0);
    assert.deepEqual(fallback.calls.logs, [{ details, action: "gpu-fallback" }]);

    mock.timers.tick(2_000);
    assert.equal(second.calls.reload, 0, "the stale cooldown retry is cancelled");
  });

  it("stops automatic reloads and shows a notice if GPU fallback also crashes", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);
    const details = { reason: "crashed", exitCode: 1 };
    recoverRendererAfterGone(details, recovery().dependencies);
    mock.timers.tick(2_500);
    recoverRendererAfterGone(details, recovery().dependencies);
    const final = recovery({ gpuFallbackMode: true });

    assert.equal(recoverRendererAfterGone(details, final.dependencies), false);
    assert.equal(final.calls.reload, 0);
    assert.equal(final.calls.notice, 1);
    assert.deepEqual(final.calls.logs, [{ details, action: "stopped" }]);
  });

  it("isolates crash budgets and pending reloads per window and clears closed-window timers", () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.tick(10_000);
    const details = { reason: "crashed", exitCode: 1 };
    const mainFirst = recovery({ scopeId: "main" });
    const miniFirst = recovery({ scopeId: "mini" });

    assert.equal(recoverRendererAfterGone(details, mainFirst.dependencies), true);
    assert.equal(recoverRendererAfterGone(details, miniFirst.dependencies), true);
    assert.equal(mainFirst.calls.reload, 1);
    assert.equal(miniFirst.calls.reload, 1, "another window's cooldown must not delay this one");

    mock.timers.tick(500);
    const mainPending = recovery({ scopeId: "main" });
    const miniPending = recovery({ scopeId: "mini" });
    recoverRendererAfterGone(details, mainPending.dependencies);
    recoverRendererAfterGone(details, miniPending.dependencies);
    clearRendererRecoveryScope("main");

    mock.timers.tick(1_500);
    assert.equal(mainPending.calls.reload, 0, "closing one window cancels only its pending reload");
    assert.equal(miniPending.calls.reload, 1, "the other window's scheduled reload remains active");

    const mainAfterClose = recovery({ scopeId: "main" });
    assert.equal(recoverRendererAfterGone(details, mainAfterClose.dependencies), true);
    assert.equal(mainAfterClose.calls.reload, 1, "a new window starts with a clean recovery budget");
  });
});
