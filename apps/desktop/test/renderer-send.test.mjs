import assert from "node:assert/strict";
import test from "node:test";
import { sendToLiveRenderer } from "../electron/main/renderer-send.ts";

function windowState({ destroyed = false, crashed = false, frame = true } = {}) {
  const calls = [];
  const mainWindow = {
    isDestroyed: () => destroyed,
    webContents: {
      isDestroyed: () => destroyed,
      isCrashed: () => crashed,
      mainFrame: frame ? { isDestroyed: () => false } : null,
      send: (...args) => calls.push(args),
    },
  };
  return { mainWindow, calls };
}

test("sends to a live frame and preserves the existing IPC arguments", () => {
  const { mainWindow, calls } = windowState();
  assert.equal(sendToLiveRenderer(mainWindow, "event", { value: 3 }), true);
  assert.deepEqual(calls, [["event", { value: 3 }]]);
});

test("skips destroyed, crashed, and missing renderer frames", () => {
  for (const state of [
    windowState({ destroyed: true }),
    windowState({ crashed: true }),
    windowState({ frame: false }),
  ]) {
    assert.equal(sendToLiveRenderer(state.mainWindow, "event", {}), false);
    assert.equal(state.calls.length, 0);
  }
  assert.equal(sendToLiveRenderer(null, "event", {}), false);
});

test("handles a disposed frame getter and send teardown race without throwing", () => {
  const throwingGetter = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      get mainFrame() { throw new Error("disposed"); },
      send() { assert.fail("must not send after a frame getter failure"); },
    },
  };
  assert.equal(sendToLiveRenderer(throwingGetter, "event", {}), false);

  const { mainWindow } = windowState();
  mainWindow.webContents.send = () => { throw new Error("teardown race"); };
  assert.equal(sendToLiveRenderer(mainWindow, "event", {}), false);
});
