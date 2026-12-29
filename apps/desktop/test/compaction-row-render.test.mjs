import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function withCompactionRow(run) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { CompactionRow } = await server.ssrLoadModule("/src/features/chat/transcript/CompactionRow.tsx");
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const render = (mark) => renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(CompactionRow, { mark }),
    ));
    await run(render);
  } finally {
    await server.close();
  }
}

const mark = (overrides = {}) => ({
  id: "compact-1",
  throughMessageId: "message-3",
  generation: 2,
  summaryTokens: 12,
  summarized: true,
  ...overrides,
});

test("a stored compaction summary is exposed in a native keyboard-accessible disclosure", async () => {
  await withCompactionRow((render) => {
    const html = render(mark({ summary: "Checkpoint **kept** for later." }));
    assert.match(html, /<details class="transcript-compaction-disclosure">/);
    assert.match(html, /<summary class="transcript-compaction-detail">summary ≈12 tokens/);
    assert.match(html, /role="region" aria-label="Context compacted · #2"/);
    assert.match(html, /Checkpoint <strong(?: [^>]*)?>kept<\/strong> for later\./);
  });
});

test("collapsed checkpoints stay on one line without truncating expanded summaries", async () => {
  const css = await readFile(new URL("../src/styles/messages.css", import.meta.url), "utf8");
  const rule = (selector) => css.split(selector + " {")[1]?.split("}")[0] ?? "";
  assert.match(rule(".transcript-compaction-row"), /flex-wrap: nowrap/);
  assert.match(rule(".transcript-compaction-detail"), /text-overflow: ellipsis/);
  assert.match(rule(".transcript-compaction-detail"), /white-space: nowrap/);
  assert.match(rule(".transcript-compaction-row:has(.transcript-compaction-disclosure[open])"), /flex-wrap: wrap/);
  assert.match(rule(".transcript-compaction-summary"), /overflow-wrap: anywhere/);
});

test("missing and fallback summaries stay non-expandable and do not expose fallback text", async () => {
  await withCompactionRow((render) => {
    const missing = render(mark({ summarized: false, summary: undefined }));
    assert.doesNotMatch(missing, /<details/);
    assert.match(missing, /no summary generated/);

    const fallback = render(mark({ fallback: "retained_tail", summary: "must remain hidden" }));
    assert.doesNotMatch(fallback, /<details/);
    assert.doesNotMatch(fallback, /must remain hidden/);
    assert.match(fallback, /summary generation failed/);
  });
});
