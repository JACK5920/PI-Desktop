# Coverage Baseline

Status: baseline recorded 2026-12-30 on the development checkout
(`E:\PI-Desktop-dev`, branch `chore/review-landing-2026-12-30`).

This document records how coverage is produced for the three test layers and
the first stable baseline numbers. It is a reference point for later gates; it
is not a CI pass/fail threshold yet.

## Commands

### Vitest packages (`packages/agent-runtime`)

```bash
pnpm --filter @pi-desktop/agent-runtime test:coverage
```

- Provider: `@vitest/coverage-v8` (configured in
  `packages/agent-runtime/vitest.config.ts`).
- Reporters: `text-summary`, `json-summary`, `lcov`; output goes to
  `packages/agent-runtime/coverage/` (git-ignored).
- Scope: `src/**/*.ts`; test files, `test-helpers/` and `fixtures/` are
  excluded.
- `reportOnFailure: true` keeps the report when a known environment-only test
  fails, so the baseline is still produced.

### Node desktop tests (`apps/desktop`)

```bash
pnpm --filter @pi-desktop/desktop test:coverage
```

- Uses Node's built-in `--experimental-test-coverage` (no extra dependency).
- Runs `test/*.test.mjs`; most desktop tests are source-contract tests, so the
  reported files include the tests and their helpers. Treat the desktop number
  as a suite-level baseline, not a product-code coverage figure.

### Rust (`crates/host-core`)

Target command once the LLVM tools are available:

```bash
rustup component add llvm-tools-preview
cargo install cargo-llvm-cov --locked
cargo llvm-cov -p host-core --locked --summary-only
```

Blocked on this machine (2026-12-30): neither `llvm-cov` / `llvm-profdata`
nor `cargo-llvm-cov` is installed, and the only network path is a local proxy
(`127.0.0.1:10809`) that delivers the 100 MB `llvm-tools` component at roughly
15 KB/s, so `rustup component add llvm-tools-preview` did not complete within
the time budget. Re-run the three commands above when a faster mirror or
network is available; no source change is required.

### CI (`.github/workflows/ci.yml`)

The `js` job runs `pnpm --filter @pi-desktop/agent-runtime test:coverage` with
`continue-on-error: true` and uploads `packages/agent-runtime/coverage` as the
`agent-runtime-coverage` artifact. This is a non-blocking baseline report; no
coverage threshold is enforced yet. The same job also gates
`node scripts/check-agent-policy-sync.mjs` next to the existing architecture
and text-hygiene checks.

## Baseline (2026-12-30)

### Vitest: `@pi-desktop/agent-runtime` (`src/**`)

| Metric | Covered / Total | Percent |
|---|---|---|
| Statements | 9,638 / 11,206 | 86.00% |
| Branches | 7,819 / 9,934 | 78.70% |
| Functions | 1,785 / 2,040 | 87.50% |
| Lines | 8,677 / 9,778 | 88.74% |

- Test files: 134 (133 passed, 1 failed), tests: 1,854 passed / 1 failed /
  2 skipped.
- Known failure: `src/system-ca.test.ts > applyAdditiveDefaultCaCertificates
  never adds an already expired system anchor` depends on the Windows system
  certificate store and the current date; it is an environment-only failure
  and was present before the 2026-12-30 refactors.
- The runtime-only suite (`vitest run --coverage src/runtime`) is 418 passed /
  0 failed and reports 50.91% statements / 46.22% branches / 52.89% functions /
  53.42% lines over the whole `src` scope (it exercises only the runtime
  module, so it is not comparable with the full-suite numbers above).

### Node desktop (`apps/desktop/test/*.test.mjs`, 719 files)

- Tests: 5,366 total, 5,245 passed, 14 failed, 9 cancelled, 98 skipped.
- All files (tests + helpers): 85.94% lines, 84.48% branches, 80.88% functions.
- Known failures and classification:
  - `session-collaboration-ipc.test.mjs` (4) and
    `bounded-history-mutations.test.mjs` (1): caused by the `api.ts` domain
    split; both files were updated to load the split `src/lib/api/*` modules
    and pass on re-run (11/11 and 40/40).
  - `chat-error-message.test.mjs` (1, network failures): verified failing on
    the pre-split commit; environment-only.
  - `plugin-websocket.test.mjs` (6): verified failing on the pre-split commit;
    loopback/socket environment.
  - `agent-extensions.test.mjs` (1): the test itself builds a 2,000-level
    nested object and calls `JSON.stringify`, which overflows the stack on
    Node 22.
  - `remote-host-bootstrap-script.test.mjs` (6): GNU `tar` on Windows treats
    `C:\...` as a remote host (`tar (child): Cannot connect to C: resolve
    failed`); same cause as the existing `managed-engine.test.ts` failure.
  - `jev-api-key-check.test.mjs` (2) and `chat-links-performance.test.mjs`
    (1): fail only under full-suite parallel load; pass when run standalone.

### Rust (`crates/host-core`)

- Pending LLVM tooling (see above). Functional baseline remains
  `cargo test -p host-core --locked`: 1,339 passed / 0 failed / 5 ignored.

## Next steps

1. Re-run the Rust coverage commands once the LLVM component can be fetched;
   record line/function coverage for `crates/host-core/src`.
2. Keep this baseline for one or two release cycles before turning any number
   into a CI threshold; gate new high-risk logic (state transitions, async
   cancellation, persistence, permission boundaries) rather than the global
   average.
