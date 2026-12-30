import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useSidebarResize } = await import("../src/components/use-sidebar-resize.ts");

test("keyboard resize respects the live cap and reset; unrelated keys pass through", () => {
  const commits = [];
  let handlers;
  function Harness() {
    handlers = useSidebarResize({
      sidebarWidth: 260, widthMax: 270, onWidthCommit: n => commits.push(n),
      onWidthChange: assert.fail, onResizeCollapse: assert.fail,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  let handled = 0;
  for (const key of ["ArrowRight", "ArrowLeft", "End", "Tab"]) {
    handlers.handleSidebarResizeKeyDown({ key, preventDefault() { handled++; }, stopPropagation() {} });
  }
  assert.deepEqual(commits, [270, 244, 270]);
  assert.equal(handled, 3);
  handlers.resetSidebarWidth();
  assert.ok(commits[3] <= 270);
});
