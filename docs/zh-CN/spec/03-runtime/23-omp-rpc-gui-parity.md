# OMP RPC 图形界面能力对齐

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-omp-rpc-gui-parity) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

## 范围与权威来源

本规格覆盖桌面端对受管 Oh My Pi（OMP）引擎的 `rpc-ui` 集成，记录已测试的 RPC 契约及其图形界面等价能力；不宣称与 OMP 终端 TUI 在像素或工作流上完全一致。

当前能力基线为 OMP **19.4.1**，由 `omp-rpc-native-integration.test.mjs` 使用的隔离可执行文件验证。

- 若引擎提供，运行时会协商公开 RPC v2 协议。桌面测试中的命令和出站帧清单是可执行兼容性门槛；只有核对发布源码和隔离原生二进制后才能更新。
- 兼容性测试不会激活或替换用户当前受管引擎。本次验证中，开发 profile 的活动引擎与隔离的 19.4.1 测试二进制彼此独立。
- 验收测试不使用真实账号、凭据、服务商请求、模型生成或用户会话。

## 19.4.1 新增能力的图形界面等价项

| 原生能力 | 桌面端入口 | 契约与回归覆盖 |
| --- | --- | --- |
| `get_model_picker` | Composer 模型选择器；输入 `@role` 查询时，调用 OMP 原生角色排序并显示角色和对应的推理强度。选择条目后传递原生服务商/模型、角色和思考等级字段。 | `omp-thinking-level-refresh.test.mjs`；基于隔离 profile 的 quick-role RPC 冒烟测试。 |
| `abort_and_deliver_queue` | OMP 会话控件；仅在任务运行且已有 steering/follow-up 文本排队时显示。中止和交付结果仍由 OMP 决定。 | `omp-session-controls.test.mjs`；隔离环境下的空队列响应检查。 |
| `resume` | OMP 会话存在原生消息且未运行时显示会话控件。操作发送给 OMP；空会话或不可恢复等错误仍显示引擎响应。 | `omp-session-controls.test.mjs`；隔离环境下的空会话拒绝检查。 |
| 重试回退事件 | 主对话状态展示源模型、回退模型以及引擎为 `retry_fallback_applied` 和 `retry_fallback_succeeded` 提供的原因。 | `omp-rpc-frame-parity.test.mjs`；`omp-rpc-native-integration.test.mjs`。 |
| Agent Loop 失败元数据 | OMP `errorFromAgentLoop` 完成状态在对话记录中标为不可重试的 Agent Loop 错误，与服务商传输/请求错误区分。 | `omp-rpc-native-integration.test.mjs`。 |
| 子代理等待/重试/模型元数据 | OMP 提供相应进度字段时，主对话卡片和详情面板区分等待、重试延迟/失败、解析后的模型以及回退模型使用情况。 | `omp-subagent-progress.test.mjs`、`omp-subagent-turn-group.test.mjs`、`omp-subagent-roster.test.mjs`。 |
| 配置/顾问状态事件 | 会话级状态区域提示配置警告发生变化，并显示顾问成本/让出提示。当前 RPC 事件没有警告详情载荷，因此不声称可显示单条警告内容。该投影不会持久化原始服务商或工作区数据。 | `omp-rpc-native-integration.test.mjs`；`omp-extension-state.test.mjs`。 |
| 思考块耗时 | 按 assistant 消息和整轮累计 OMP 推理块耗时，并在对话元信息中显示本地化的“Thought for …”。回复总耗时单独保留；OMP 未提供耗时则不推测。 | `omp-rpc-native-integration.test.mjs`；`omp-transcript-sync` 覆盖；`transcript-summary.test.mjs`。 |
| `toolInterceptor` profile 设置 | OMP profile 设置页提供原生启用/引擎默认选项和有序规则 JSON 编辑器。主进程在写入受管 profile overlay 前校验匹配器、正则标记、阈值、规则数量以及 19.4.1 路径作用域规则结构。拦截顺序和审批语义仍由 OMP 管理。 | `omp-profile-settings.test.mjs`；隔离 OMP 19.4.1 RPC 使用路径作用域规则启动。 |
| xAI prompt-cache 会话头 | 仅当自定义 OMP 模型使用受支持的 OpenAI API 类型且目标主机精确为 `api.x.ai` 时，写入 `compat.promptCacheSessionHeader: x-grok-conv-id`。既有的应用托管 xAI 自定义模型会在 OMP 进程读取模型目录前以幂等方式升级。其他服务商和 API 类型不变。 | `omp-custom-model.test.mjs`；模型 profile 序列化与迁移回归。 |
| `clear_context` | 作为 OMP 专属会话操作开放，并在执行前明确确认；原生会话忙碌时禁用。主进程通过受限通道发送原生命令，核实新追加的重置边界位于活动分支，再用清空后的 OMP `get_messages` 快照替换 PI transcript。持久化意图日志可在中断后重放 Host 镜像替换；原生会话 ID、标题、模型、设置及旧原生会话树均保留。排队输入会显示丢弃数量。该命令仍不进入 Renderer 通用 RPC 白名单。 | `omp-session-controls.test.mjs`、RPC 差异测试及隔离 OMP 19.4.1 原生清空/恢复测试。 |

`omp-rpc-command-parity.test.mjs` 清单包含为 19.4.1 核实的 78 个公开命令，并检查每项都由显式 IPC 白名单、内部路由或已记录的不支持边界处理；同时确认 `clear_context` 只能通过事务化的专用会话操作调用。该清单不代表可以向 Renderer 暴露任意 RPC 或文件访问。没有专用可见控件的命令，只能通过现有专用界面、内部流程或明确的不支持状态处理；不得静默回退到 PI Agent Runtime 或 PI Host 工具。

## 不变量

- OMP 拥有自己的模型目录、会话历史、扩展执行、工具、认证和权限语义。PI 只负责呈现交互并镜像可见事件，不会把 OMP 请求转交给其他引擎执行。
- `@role` 选择必须保留原生角色身份和 `auto` effort。`set_model` 成功后，即使后续能力/状态刷新失败，也仍应视为模型切换成功；清除陈旧推理选项，并报告刷新失败，不能误报模型切换被拒绝。
- 会话队列与恢复操作必须由用户明确发起。GUI 不得仅凭命令已发送就推断成功，而应采用 OMP 响应，并保持原生会话记录和队列语义。
- OMP Agent Loop 错误不得标为服务商错误。重试回退和子代理状态只能根据 OMP 事件/进度投影；缺失字段不得自行补造。
- 展示前需限制事件状态和模型字符串长度。切换会话或 RPC 进程退出时，清除临时状态。

## TUI 专属且不宣称图形界面对齐的能力

桌面端不嵌入终端，也不模拟任意终端输出。原始 TUI 按键处理、依赖终端尺寸的布局、仅有终端形态的控件，以及没有公开 RPC 表示的流程，都不在本契约的图形界面对齐范围内。必须把它们标为限制，不能因为转发了同名命令就声称已完成。若后续 OMP 发布新增公开 RPC 方法，应更新命令/帧清单、分类语义、增加合适的图形界面入口或显式不支持提示，并用隔离二进制验收后再宣称支持。

## 验收

OMP 发布版更新时：

1. 将上游 RPC 类型/命令/帧契约与固定测试清单对比，并记录新增、删除及语义变化。
2. 运行命令、帧、事件适配器、会话控制、模型选择器、扩展、子代理和对话记录回归测试。
3. 有匹配的可执行文件时，使用临时 profile 和数据目录验证协议协商、状态/模型读取、新增或变化的 RPC 命令、扩展事件与错误形态。不得使用活动受管 profile 或发起真实模型请求。
4. 运行 i18n 校验、Desktop 类型检查、Desktop 构建和 `git diff --check`；分别记录测试二进制的版本/哈希与活动受管引擎版本。
