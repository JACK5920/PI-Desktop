# PI Memory plugin

Three-tier durable memory for PI-Desktop agents, implemented as a standalone
plugin with no host changes.

## Layout

- `main.js` - lifecycle, four agent tools, panel channels, event subscriptions.
- `lib/text.js` - normalization, CJK bigram tokens, Jaccard, data escaping.
- `lib/store.js` - single-writer JSONL store, dedupe by key, tier-1 builder,
  controlled-block injection into `.pi/APPEND_SYSTEM.md`.
- `lib/recall.js` - scope filtering, multi-signal ranking, result dedupe.
- `skills/memory.md` - tells the agent when to use the memory tools.
- `panel/index.html` - memory console.

## Data

- Machine source of truth: `<workspace>/.pi/memory/store.jsonl`.
- Human-readable projections: `TIER1.md`, `MEMORY.md`, `journal/`.
- User-level layers: plugin `settings.json` (`profile`, `userMemory`).
- Injection: a `<!-- pi-memory:tier1:begin -->` / `end` block appended to
  `.pi/APPEND_SYSTEM.md`; user-authored content outside the block is preserved.

## Loading

Plugins -> Load development plugin -> select this directory -> review and
grant the declared permissions. Tier-1 changes take effect on the next
session launch, because the host reads `APPEND_SYSTEM.md` at launch time.

## Validate

From the plugin directory, with the repository toolchain installed:

```bash
pnpm pi-plugin check .
pnpm pi-plugin pack .
node --check main.js
```

When the pnpm shim is unavailable, the built CLI works directly from the
repository root, where `node_modules` is provisioned:

```bash
./node_modules/.bin/pi-plugin check <plugin-directory>
node packages/plugin-devkit/dist/cli.js pack <plugin-directory>
```

The plugin package itself is written to `dist/`, which is ignored by git.

## P0 limits

No automatic transcript extraction: `session:turnEnded` carries no message
body, so it only appends a marker to `pending.jsonl`. Writes go through
`memory_remember` or the panel. `pi.fs.writeText` is not atomic; the store
skips malformed JSONL lines and keeps a pre-write backup of the controlled
block.
