# Clean Install Smoke Check

Status: local smoke run recorded 2026-12-30 on the development checkout
(`E:\PI-Desktop-dev`, branch `chore/review-landing-2026-12-30`).

This is the local half of A1: prove that a clean checkout with no
`node_modules` and no build output can install from the lockfile, build the
workspace, typecheck the desktop app and run the runtime tests. It does not
replace installing a real release artifact on a clean machine; that still needs
a release build and an installer environment.

## Historical procedure (not a request to create another checkout)

The following steps describe a past smoke run. Use a clean CI runner for a new run; never duplicate the local development checkout or replace its active dependencies.

1. Copy the repository to a temporary directory, excluding
   `node_modules`, `target`, `.git`, `.artifacts`, `.workbuddy-ai`,
   `packages/*/dist`, `apps/*/out` and `coverage` (9,078 files, about 208 MB
   without build output).
2. Install from the lockfile without lifecycle scripts:

   ```bash
   pnpm install --frozen-lockfile --ignore-scripts --offline
   ```

   Use `--offline` when the pnpm store already has every package (this machine
   has `E:\.pnpm-store`). In CI or on a fresh machine drop `--offline`; the
   install then downloads missing packages from the registry.
3. Build every workspace package the desktop app depends on, then typecheck
   the desktop app:

   ```bash
   pnpm --filter "@pi-desktop/desktop^..." build
   pnpm --filter @pi-desktop/desktop typecheck
   ```
4. Run the runtime test suite from the clean checkout:

   ```bash
   cd packages/agent-runtime
   node node_modules/vitest/vitest.mjs run src/runtime
   ```

## Result (2026-12-30)

- `pnpm install --frozen-lockfile --ignore-scripts --offline`: **841 packages
  reused, 0 downloaded, 13.2 s**; the frozen lockfile matches `package.json`
  across the workspace.
- `pnpm --filter "@pi-desktop/desktop^..." build`: all dependency packages
  (`plugin-sdk`, `plugin-devkit`, `i18n`, `computer-use`, `agent-runtime`,
  `agent-host`, `racp`, `host-runtime`, …) built successfully.
- `pnpm --filter @pi-desktop/desktop typecheck`: passed.
- `vitest run src/runtime` from the clean checkout: **418 passed / 0 failed**.

## Notes and limits

- `--ignore-scripts` skips `postinstall` (Electron binary download,
  `electron-builder install-app-deps`, esbuild). Building and typechecking do
  not need those; launching the Electron app from a clean checkout would.
- A networked `pnpm install --frozen-lockfile --ignore-scripts` through the
  local proxy did not finish within 16 minutes on this machine (the store had
  every package, but pnpm kept waiting on network metadata), so the recorded
  run uses `--offline`. CI runs the networked install on GitHub-hosted runners.
- On 2026-12-31 the remaining temporary fixture contained no regular files.
  Only empty directories and directory links were removed, without following the links.
  This was not another clean install.
- Before uploading Windows or Linux artifacts, the release workflow checks
  installed Pi patches, release documentation, the production HTML and the
  actual ASAR's renderer CSP and package version. Synthetic archive tests and
  the local renderer build passed. A real installer, first launch and updater
  still require a release environment.
