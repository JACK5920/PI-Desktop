# 测试覆盖率基线

[英文源规格](/spec/06-delivery/08-coverage-baseline)

2026-12-31，Windows x64、Node 24.22.3、pnpm 12.8.1。替代 12 月 30 日未完整跑通的记录，不作为发版阈值。受测产品代码对应截至 `e0a2185569` 的改动。场景与夹具见[复核验收记录](./10-review-acceptance.md)。

| 套件 | 通过 | 跳过或忽略 | 失败 / 取消 | 覆盖率 |
| --- | ---: | ---: | ---: | --- |
| Agent Runtime（135 文件） | 1,856 | 2 | 0 / 0 | 语句 86.00%，分支 78.70%，函数 87.46%，行 88.74% |
| Shared（112 文件） | 1,448 | 0 | 0 / 0 | 仅运行测试 |
| 桌面端（722 文件） | 5,274 | 98 | 0 / 0 | 行 79.68%，分支 78.25%，函数 64.11% |
| Host Core | 1,339 | 5 | 0 / 0 | 区域 79.32%，函数 74.90%，行 81.82% |

## 复测命令

```bash
pnpm --filter @pi-desktop/agent-runtime exec vitest run --coverage --maxWorkers=2
pnpm --filter @pi-desktop/shared exec vitest run --maxWorkers=2
pnpm --filter @pi-desktop/desktop exec node --test --test-concurrency=5 --test-timeout=90000 --experimental-test-coverage "test/*.test.mjs"
rustup component add llvm-tools-preview
cargo install cargo-llvm-cov --locked
cargo llvm-cov -p host-core --target x86_64-pc-windows-msvc --offline --locked --summary-only --no-fail-fast -- --quiet --test-threads=4
```

最后一条命令要求 x64 MSVC 开发环境和已安装的 Rust 目标。本机默认 Windows GNU 编译器缺少 `profiler_builtins`，只为覆盖率选择 MSVC 目标，没有更改默认工具链。对比版本为 cargo-llvm-cov 0.9.4 和 Rust 1.97.1；本地依赖缓存不全时去掉离线参数。

## 数据口径

- Agent Runtime 采用 V8，只统计源码，排除测试、辅助代码和夹具。语句 9,640/11,209，分支 7,819/9,934，函数 1,787/2,043，行 8,680/9,781。跳过的两项依赖 POSIX 文件名和信号语义。拆分后的 8 个运行时测试文件单独执行了 417 项，不重复计入总数。
- 桌面统计包含 Node 测试和辅助文件，部分用例读源码做契约检查，**不是渲染器产品代码覆盖率**。首次带覆盖率运行时，扫描耗时和空闲语音入口断言失败。改为有界分段扫描、关闭服务端渲染夹具的文件监听后，全量复测通过，未提高性能阈值。
- Rust 命中 52,587/64,270 行、4,762/6,358 个函数。工具没有报告分支覆盖率，不能解读为零。
- JS CI 将 `packages/agent-runtime/coverage` 上传为 `agent-runtime-coverage`，目前仅提供参考。应先积累同口径的跨版本样本，权限、取消、持久化等关键行为仍须逐项测试。
