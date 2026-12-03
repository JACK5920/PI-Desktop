# Vendored File Manager: upstream 0.13.0 view with Desktop adapters

This is the plugin loaded by PI-Desktop. The shipped view now incorporates the
compatible File Manager 0.13.0 UI from the original PI-Desktop repository, while
retaining Desktop's hardened runtime and SSH remote-read adapter. This local
integration is not represented as a marketplace release.

## Source and distribution provenance

| Field | Value |
| --- | --- |
| Original Desktop repository | https://github.com/vastsa/PI-Desktop |
| Upstream File Manager change | PR #2557; view source commit `6466e52bfd329ba961e81d2537753522ce664fb7` |
| Upstream view manifest version | `0.13.0` |
| Runtime base plugin | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager; tag `v0.9.0`, commit `92ccff9b7c1102d1664915c44ae1e5f3bb5c56a6` |
| Desktop runtime integration | https://github.com/Seraph-x/pi-desktop-plugin-file-manager/tree/f47ce21fab3c59f3f4b94d30f3e3a0c8124447e1; commit `f47ce21fab3c59f3f4b94d30f3e3a0c8124447e1` |
| Bundled version | `0.13.1-pi.1` — Desktop integration based on upstream view 0.13.0 |
| License | MIT; preserve the bundled `LICENSE` and PDF.js notices |
| Marketplace publication | Not published; no marketplace artifact or accepted upstream tag is claimed for this integration |

## What was absorbed

- Multiple open documents in a tab strip, with independent editor/view state and
  unsaved drafts per file; save or close one document without replacing its
  neighbors.
- Lightweight, content-shaped loading skeletons; keep existing content visible
  during background refresh and honor reduced-motion preferences.
- Existing Desktop theme-token search styling remains in the built view.

The upstream Git panel's mutating and network features were deliberately not
included: no staging, commit, branch mutation, fetch, pull, push, or force-push
actions ship in this view. The existing local Git status/diff display remains
read-only. The runtime still exposes only the existing `fm.*` channels; all 18
channels referenced by the new view have matching handlers in `main.js`.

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
- `package.json` remains a CommonJS scope marker for the plugin; the bundled
  MIT `LICENSE` and PDF.js notices are preserved.

The local version is `0.13.1-pi.1` so it sorts newer than upstream 0.13.0 while
remaining clearly distinguishable from an upstream/marketplace release.

## Build and verification

The audited source tree was built with Node 24.13.0, Vite 5.4.21,
TypeScript 5.9.3, React 18.3.1, and PDF.js 6.4.299, reusing the source's
existing dependencies. The view bundle was produced by Vite, not hand-edited.
The source patch removes the upstream Git workspace/sync UI before building;
the bundled-plugin regression test checks that the prohibited action surfaces
are absent. Source typecheck, source verification, and build passed before the
artifact was copied into the Desktop plugin.

Desktop regression commands:

```powershell
node --test test/bundled-plugins.test.mjs test/bundled-remote-file-manager.test.mjs
```

The remote test uses the actual bundled view and plugin runtime against a
temporary Host fixture to verify remote listing and read-only preview. It does
not use a live SSH host or user workspace.

## Shipped checksums (SHA-256)

Every runtime file, including the remote helper and PDF license notices, is
recorded here. `UPSTREAM.md` is the provenance record, not a runtime input.

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 37110 | `0c7fc384e34ff0428fd05c6722c02d13a7ebf09f03f9bf2cb44b853789e6b562` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 42609 | `2a853984ccde5d01cdd2254492d804a848acd96b2671cdf2522c9a1be23c14b0` |
| `main.js` | 125461 | `dd420b930f4739d502bf80638f26c152e483413653d8b15bed6c170f74d28c60` |
| `manifest.json` | 40865 | `88adbd44849c5708cf5a6e8b7163cba91d1e5a2ab2802acb8f7aa802f726d761` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6644653 | `0fbfdfe6a5ea54f45d200a4036c98b306616e08925c727ef19a5dcd786b0e003` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
