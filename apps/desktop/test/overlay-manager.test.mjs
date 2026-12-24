import assert from "node:assert/strict";
import test from "node:test";
import { closeOverlay, getActiveOverlayId, openOverlay, resetOverlayManager, unregisterOverlay } from "../src/lib/overlay-manager.mjs";
import { readFile } from "node:fs/promises";

test.afterEach(() => resetOverlayManager());

test("transient overlays are mutually exclusive and replacement closes the previous one", () => {
  const closed = [];
  openOverlay({ id: "commands", close: (reason) => closed.push(["commands", reason]) });
  assert.equal(getActiveOverlayId(), "commands");
  openOverlay({ id: "tasks", close: (reason) => closed.push(["tasks", reason]) });
  assert.deepEqual(closed, [["commands", "replaced"]]);
  assert.equal(getActiveOverlayId(), "tasks");
  assert.equal(closeOverlay("commands"), false);
  assert.equal(closeOverlay("tasks"), true);
  assert.deepEqual(closed, [["commands", "replaced"], ["tasks", "programmatic"]]);
  assert.equal(getActiveOverlayId(), null);
});

test("unregistering a non-active overlay never closes the current overlay", () => {
  const closed = [];
  openOverlay({ id: "first", close: () => closed.push("first") });
  openOverlay({ id: "second", close: () => closed.push("second") });
  unregisterOverlay("first");
  assert.equal(getActiveOverlayId(), "second");
  assert.deepEqual(closed, ["first"]);
});

test("shared coordinator is wired into OMP controls and portaled anchored menus", async () => {
  const native = await readFile(new URL("../src/components/OmpNativeControls.tsx", import.meta.url), "utf8");
  const session = await readFile(new URL("../src/components/OmpSessionControls.tsx", import.meta.url), "utf8");
  const anchored = await readFile(new URL("../src/components/settings/AnchoredMenu.tsx", import.meta.url), "utf8");
  const context = await readFile(new URL("../src/components/ContextMenu.tsx", import.meta.url), "utf8");
  for (const id of ["omp-commands", "omp-tasks", "omp-side-questions", "omp-subagents", "omp-session"]) {
    assert.match(`${native}\n${session}`, new RegExp(`id: [\"']${id}[\"']`));
  }
  assert.match(anchored, /openOverlay\(/);
  assert.match(anchored, /contains: \(target\) => Boolean\(menuRef\.current\?\.contains\(target\)\)/);
  assert.match(context, /id: "context-menu"/);
  assert.match(context, /unregisterOverlay\("context-menu"\)/);
});
