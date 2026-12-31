# 干净安装冒烟测试

[英文源规格](/spec/06-delivery/09-clean-install-smoke)

2026-12-30 的历史记录，适用于开发分支 `chore/review-landing-2026-12-30`。这是从锁文件恢复依赖、构建和运行测试的检查，不能代替安装包验收。后续在干净的 CI 运行器复测，不在本机另建项目副本，也不替换正在使用的开发依赖。

## 当时的步骤和结果

1. 使用不含依赖、构建输出、Git 元数据及本地报告的临时源码副本，约 9,078 个文件、208 MB。
2. 执行 `pnpm install --frozen-lockfile --ignore-scripts --offline`。复用缓存中 841 个包，下载 0 个，耗时 13.2 秒。联网尝试在 16 分钟内未完成，因此本次结果只证明离线安装。全新 CI 环境应去掉 `--offline`。
3. `pnpm --filter "@pi-desktop/desktop^..." build` 构建依赖包；`pnpm --filter @pi-desktop/desktop typecheck` 检查桌面类型。两项均通过。
4. 在 `packages/agent-runtime` 执行 `node node_modules/vitest/vitest.mjs run src/runtime`，当时 418 项通过。

   对应的历史命令（从仓库根目录开始）：

   ```bash
   pnpm install --frozen-lockfile --ignore-scripts --offline
   ```

   ```bash
   pnpm --filter "@pi-desktop/desktop^..." build
   pnpm --filter @pi-desktop/desktop typecheck
   ```

   ```bash
   cd packages/agent-runtime
   node node_modules/vitest/vitest.mjs run src/runtime
   ```

## 限制与后续核验

- `--ignore-scripts` 跳过 Electron 下载及原生依赖安装等生命周期脚本，不能用来证明首次启动成功。
- 2026-12-31 核实指定临时副本没有普通文件，只剩空目录和目录链接。已移除链接本身和空目录，未跟随链接；未再次复制项目或重装依赖。
- Windows 和 Linux 上传发行产物前，工作流检查已安装的 Pi 补丁、发行说明、生产 HTML、实际 ASAR 内的渲染页 CSP 与版本。合成归档正反例、开发目录的生产渲染构建均通过；真实安装、首次启动及更新仍需独立发行环境。
