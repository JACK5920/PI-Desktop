# Coverage baseline

Windows x64, Node 24.22.3, pnpm 12.8.1, 2026-12-31. This replaces the incomplete 2026-12-30 run, not a release threshold. The working tree tested corresponds to the product changes through `e0a2185569`. See [review acceptance](./10-review-acceptance.md) for fixture scope.

| Suite | Passed | Skipped / ignored | Failed / cancelled | Coverage |
| --- | ---: | ---: | ---: | --- |
| Agent runtime (135 files) | 1,856 | 2 | 0 / 0 | 86.00% statements, 78.70% branches, 87.46% functions, 88.74% lines |
| Shared (112 files) | 1,448 | 0 | 0 / 0 | Tests only |
| Desktop (722 files) | 5,274 | 98 | 0 / 0 | 79.68% lines, 78.25% branches, 64.11% functions |
| Host Core | 1,339 | 5 | 0 / 0 | 79.32% regions, 74.90% functions, 81.82% lines |

## Reproduce

```bash
pnpm --filter @pi-desktop/agent-runtime exec vitest run --coverage --maxWorkers=2
pnpm --filter @pi-desktop/shared exec vitest run --maxWorkers=2
pnpm --filter @pi-desktop/desktop exec node --test --test-concurrency=5 --test-timeout=90000 --experimental-test-coverage "test/*.test.mjs"
rustup component add llvm-tools-preview
cargo install cargo-llvm-cov --locked
cargo llvm-cov -p host-core --target x86_64-pc-windows-msvc --offline --locked --summary-only --no-fail-fast -- --quiet --test-threads=4
```

The last command requires an x64 MSVC developer environment and the installed Rust target. The default Windows GNU compiler here lacks `profiler_builtins`. Keep the default unchanged. Use cargo-llvm-cov 0.9.4 and Rust 1.97.1 for comparison; omit offline mode if the registry cache is incomplete.

## Interpretation

- Agent Runtime uses V8 on source only, excluding tests, helpers and fixtures. It covered 9,640/11,209 statements, 7,819/9,934 branches, 1,787/2,043 functions and 8,680/9,781 lines. The two skips require POSIX filename or signal semantics. The eight split runtime suites independently ran 417 cases; do not add them to the total again.
- The desktop figure includes Node tests and helpers; many checks inspect source. It is **not** renderer product coverage. The initial instrumented run failed the scanner timing and idle voice entry tests. The final run used bounded token scanning and an SSR fixture without watchers. No timing threshold was increased.
- Rust measured 52,587/64,270 lines and 4,762/6,358 functions. No branch coverage was reported. Do not interpret this as zero branches tested.
- The JS CI coverage job uploads `packages/agent-runtime/coverage` as `agent-runtime-coverage` and remains non-blocking. Compare like-for-like scopes across releases before proposing thresholds; test permission, cancellation and persistence behavior directly.
