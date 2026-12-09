# Vendored File Manager 0.14.0: selective view adaptation

This is the File Manager plugin loaded by PI-Desktop. The shipped view is based
on the upstream 0.13.0 view and selectively incorporates the Markdown fixes from
upstream 0.14.0. Desktop's hardened runtime, credential filtering, read-only Git
display, and SSH remote-read adapter remain in place. This is a local integration,
not an upstream marketplace release.

## Source and distribution provenance

| Field | Value |
| --- | --- |
| Original Desktop repository | https://github.com/vastsa/PI-Desktop |
| Upstream File Manager base | PR #2557; view commit `6466e52bfd329ba961e81d2537753522ce664fb7` |
| Selected 0.14.0 change | PR #2817; Markdown fix commit `7b09eaafa6ca93fbe6c1dd35a9466432b5192f9c` |
| Upstream view version | `0.14.0` (selective adaptation; not a full PR #2817 import) |
| Runtime base plugin | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager; tag `v0.9.0`, commit `92ccff9b7c1102d1664915c44ae1e5f3bb5c56a6` |
| Desktop runtime integration | https://github.com/Seraph-x/pi-desktop-plugin-file-manager/tree/f47ce21fab3c59f3f4b94d30f3e3a0c8124447e1; commit `f47ce21fab3c59f3f4b94d30f3e3a0c8124447e1` |
| Bundled version | `0.14.0-pi.1` — Desktop integration with selected upstream Markdown fixes |
| License | MIT; preserve the bundled `LICENSE` and PDF.js notices |
| Marketplace publication | Not published; no marketplace artifact or accepted upstream tag is claimed for this integration |

## What was absorbed

- Multiple open documents in a tab strip, with independent editor/view state and
  unsaved drafts per file; save or close one document without replacing its
  neighbors.
- Lightweight, content-shaped loading skeletons; keep existing content visible
  during background refresh and honor reduced-motion preferences.
- Existing Desktop theme-token search styling remains in the built view.
- CommonMark Markdown parsing: ATX headings and fenced blocks allow 0–3 leading
  spaces; a fence info string uses its first token as the language; closing
  fences must use the same marker and be at least as long as the opener.
- Explicit Markdown `http`, `https`, and `mailto` links may be opened via a
  Host-mediated `shell.openExternal` action after URL validation and permission
  checks. Invalid URLs and other schemes are refused.

This is not a wholesale import of PR #2817. The following upstream features are
deliberately excluded: `.env`/credential-file access, Git writes or sync, context
cards, and drag-to-Composer integration. The existing local Git status/diff
display remains read-only. Only the `fm.link.open` host action is added; context
cards and Composer drag APIs are not declared or implemented.

## Desktop behavior retained

- `main.js` and `remote-workspace.js` retain the local path-validation,
  credential-path filtering, atomic save, and audit behavior. They were not
  replaced by upstream runtime code during this view update.
- SSH workspaces use the scoped Host SDK for directory listing and text/image
  previews only. Opaque remote paths are never passed to local Node `fs` or a
  child process. Remote writes, search, watch, and Git remain unavailable.
- Remote file/folder context menus retain a safe Refresh action; refreshing a
  file reloads its parent directory through the Host list API.
- `remote-workspace.js` validates the workspace identity before returning a
  result and filters credential-like entries before they appear in the tree.
- The view retains its `fs.read` manifest permission for host-mediated open,
  reveal, and browser actions; the plugin's own local file operations remain
  governed by the existing runtime checks.
- `.env*`, `.ssh/`, keys, certificates, and `.git/**` remain denied by the
  existing credential-path filter. The new external-link action accepts only
  valid `http(s)` and `mailto` URLs; the Host revalidates permissions and audits
  successful opens. It does not add general network access.
- `package.json` remains a CommonJS scope marker for the plugin; the bundled
  MIT `LICENSE` and PDF.js notices are preserved.

The local version is `0.14.0-pi.1`, clearly distinguishable from an upstream or
marketplace release. The view is rebuilt from source with Vite; the generated
bundle is not hand-edited.

## Build and verification

The audited source tree was built with Node 24.13.0, Vite 5.4.21,
TypeScript 5.9.3, React 18.3.1, and PDF.js 6.4.299, reusing the source's
existing dependencies. The view bundle was produced by Vite, not hand-edited.
The source tree excludes unapproved Git mutation/sync, context-card, and
Composer-drag capabilities. Source typecheck, `verify:markdown`, and production
build passed before copying the bundle into the Desktop plugin. Desktop tests
also exercise the actual plugin bridge for accepted/rejected links, permission
revocation, credential-file denial, and SSH read-only behavior.

Desktop regression commands:

```powershell
node --test test/bundled-plugins.test.mjs test/bundled-remote-file-manager.test.mjs
```

For credential-path and mutation guards, also run:

```powershell
node --test test/bundled-file-manager-mutations.test.mjs
```

The remote test uses the actual bundled view and plugin runtime against a
temporary Host fixture to verify remote listing and read-only preview. It does
not use a live SSH host or user workspace.

## Shipped checksums (SHA-256)

Every runtime file, including the remote helper and PDF license notices, is
recorded here. `UPSTREAM.md` is the provenance record, not a runtime input.

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 37835 | `6e962c6c34565b0ce04a64ccf63f4d3156f16580e6b320094d80651beaefa40d` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 43400 | `3acbb84755e4ee646216ff60a2266f5c40c219284c199a241495ddb801fa75b7` |
| `main.js` | 126719 | `1176d9e98461158ed6460d04b30eb95efa9c7ccc79a1f5cf4145c6834d1f8c42` |
| `manifest.json` | 41921 | `4a12bea97e2d13bac487bc445c9cad6006c3cf835596a94e2aae59ec0a84731b` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6644204 | `7c2f476139f7f5fd204e2757cfa064cff86a17d35bea36139346ab0fdb25d6a2` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
