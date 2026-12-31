# OMP RPC 图形界面能力对齐

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/23-omp-rpc-gui-parity) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

## 版本与权威来源

- 当前对齐基线为 OMP **19.8.16**，由 `omp-rpc-native-integration.test.mjs` 使用临时配置验证。
- 若引擎提供，运行时会协商公开 RPC v2 协议。桌面测试中的固定命令和出站帧清单是可执行兼容性门槛；只有核对发布源码和隔离原生二进制后才能更新。
- 兼容性测试不会激活或替换用户当前受管引擎。测试可以用独立的临时数据目录运行校验过的已安装程序，不连接用户现有会话。
- 验收测试不使用真实账号、凭据、服务商请求、模型生成或用户会话。

## 19.8.3–19.8.4 新增能力的图形界面等价项

| 原生能力 | 桌面端入口 | 契约与回归覆盖 |
| --- | --- | --- |
| Fast 状态（`fastModeEnabled`、`fastModeActive`、`fastModeSupported`） | Composer 模式选择器区分已保存的开关、实际生效状态，以及当前模型是否支持修改。强制 Fast 的模型只有在引擎报告开关可用时才能关闭；不支持的开关会禁用并说明原因。 | `omp-thinking-level-refresh.test.mjs`；隔离 OMP 19.8.4 `get_state` 冒烟测试。 |
| Plan 模式（`planModeEnabled`） | OMP 会话控件展示原生状态，并通过 `/plan on` 或 `/plan off` 切换。原生会话忙碌或仍有待处理异步工作时禁用操作。 | `omp-session-controls.test.mjs`；隔离 19.8.4 状态变更测试验证两个方向且不发起模型请求。 |
| 扩展上下文、电脑操作、听写、顾问状态（`extendedContextEnabled`、`computerActive`、`dictationAvailable`、`advisorEnabled`、`advisors`） | 会话控件展示引擎报告的可用/活动状态；OMP 明确报告听写不可用时，Composer 听写控件会禁用。未知字段保持未知，不猜测补造。 | `omp-session-controls.test.mjs`；隔离 19.8.4 `get_state` 字段与类型检查。 |
| 顾问追赶事件 | OMP RPC 状态区域在 `advisor_catchup_start` 时显示经过长度限制的审阅者名称，在 `advisor_catchup_end` 时清除追赶状态。 | `omp-extension-state.test.mjs`；19.8.4 帧对齐清单。 |
| 工具审批关联信息和计划路径（`toolCallId`、`parentToolCallId`、`planFilePath`） | 审批提示展示原生工具调用 ID（包括存在时的父级 Eval/Bash 调用）；计划审批路径会受限显示，并可复制以供审阅。 | `omp-rpc-native-integration.test.mjs`；审批对话框源码回归测试。 |
| 本地 handoff（`handoff { local: true }`） | 会话控件请求 OMP 执行无需模型的本地 handoff，并显示引擎返回的保存路径；空会话会明确提示没有创建产物。 | 隔离 19.8.4 handoff RPC 检查；验证没有模型 POST 或 `agent_start`。 |
| 长文本粘贴 | OMP 终端粘贴设置默认阈值为 2,000 行（0 表示关闭自动转文件），并写入 `local://` 文件。桌面端保留既有的用户可配置大文本阈值（默认 600 个 Unicode 码点）：Composer 将文本存入所属会话的粘贴文件暂存区，并把文件引用/路径提交给当前引擎。这是图形界面的文件交接等价方案，不是相同阈值或 `local://` 表示；不会覆盖用户全局粘贴设置。 | Composer 粘贴/附件测试及 OMP prompt 附件路由。 |

## 从 19.4.1 保留的历史新增能力

| 原生能力 | 桌面端入口 | 契约与回归覆盖 |
| --- | --- | --- |
| `get_model_picker` | Composer 模型选择器；输入 `@role` 查询时，调用 OMP 原生角色排序并显示角色及专属 effort。选择条目后发送原生 provider/model、role 和 thinking-level 字段。 | `omp-thinking-level-refresh.test.mjs`；基于隔离 profile 的 quick-role RPC 冒烟测试。 |
| `abort_and_deliver_queue` | OMP 会话控件；仅在任务运行且 steering/follow-up 文本已排队时显示。中止和交付结果仍由 OMP 决定。 | `omp-session-controls.test.mjs`；隔离空队列响应检查。 |
| `resume` | OMP 会话存在原生消息且未运行时显示会话控件。操作发送给 OMP；空会话或不可恢复等错误仍显示引擎响应。 | `omp-session-controls.test.mjs`；隔离空会话拒绝检查。 |
| 重试回退事件 | 切换中展示源模型、目标模型及原因。成功后移除运行状态，改为 3 秒无声通知。相同的成功或普通通知可见期间不重复计时。 | `omp-notifications-user-path.test.mjs`；`omp-rpc-frame-parity.test.mjs`。 |
| Agent Loop 失败元数据 | OMP `errorFromAgentLoop` 完成状态在对话记录中标为不可重试的 Agent Loop 错误，与服务商传输/请求失败区分。 | `omp-rpc-native-integration.test.mjs`。 |
| 子代理等待/重试/模型元数据 | OMP 提供相应进度字段时，主对话卡片和详情面板区分等待、重试延迟/失败、解析后的模型及回退模型使用情况。 | `omp-subagent-progress.test.mjs`、`omp-subagent-turn-group.test.mjs`、`omp-subagent-roster.test.mjs`。 |
| OMP 新对话 | 已有会话 ID 的本地对话复用工具栏首次 `get_state`，不打开菜单也同步模型、思考强度及模式。忽略过期响应和失效选择。完整模型目录按需获取，查看会话不改变下次新建对话的模型选择。 | `omp-notifications-user-path.test.mjs`。 |
| 自定义模型失效恢复 | 服务更新后，记忆的模型 ID 若已失效，必须重新选择，不自动切换服务商。启动前核对托管目录。聊天进程失效后，可用设置会话查询目录，不发送聊天内容；用户明确选择后才替换启动和恢复使用的模型。每个失败会话最多抑制重复启动一分钟，目录变更后解除。相同的自动生成 YAML 内容只保留一份新备份；列出服务不再移动 YAML。 | `omp-custom-model.test.mjs`、`omp-rpc-native-integration.test.mjs`、`omp-notifications-user-path.test.mjs`。 |
| 配置/顾问事件 | 顾问成本和让出事件静默处理。仅有配置变更信号不代表发生错误；只有存在具体警告内容时才展示可关闭、长度受限的会话警告。不持久化原始事件。 | `omp-notifications-user-path.test.mjs`；`omp-extension-state.test.mjs`。 |
| 状态生命周期 | 顾问追赶、压缩、重试和回退在各自结束、本地停止或轮次真正结束时清除，暂停时保留。授权和插件状态独立管理。子代理卡片和听写预览分别展示进度，实时语音结束时清除阶段和转录。切换会话或进程失效时清除旧状态，迟到的听写响应不得恢复旧预览。 | `omp-notifications-user-path.test.mjs`。 |
| 思考块耗时 | 按 assistant 消息和整轮累计 OMP 推理块耗时，并在对话元信息中显示本地化的“Thought for …”标记。回复耗时单独保留；OMP 未提供耗时时不推测。 | `omp-rpc-native-integration.test.mjs`；`omp-transcript-sync` 覆盖；`transcript-summary.test.mjs`。 |
| `toolInterceptor` profile 设置 | OMP profile 设置页提供原生启用/引擎默认选项和有序规则 JSON 编辑器。主进程在写入受管 profile overlay 前校验匹配器、正则标记、阈值、规则数量及 19.4.1 路径作用域规则容器。拦截顺序和审批语义仍由 OMP 管理。 | `omp-profile-settings.test.mjs`；隔离 OMP 19.4.1 使用路径作用域规则启动 RPC。 |
| xAI prompt-cache 会话头 | 仅当自定义 OMP 模型使用受支持的 OpenAI API 类型且目标主机精确为 `api.x.ai` 时，添加 `compat.promptCacheSessionHeader: x-grok-conv-id`。既有应用托管 xAI 自定义模型会在 OMP 读取模型目录前幂等升级。其他服务商和 API 类型不变。 | `omp-custom-model.test.mjs`；模型 profile 序列化与迁移回归。 |
| `clear_context` | OMP 专属会话操作，执行前明确确认；原生会话忙碌时禁用。主进程经受限通道发送原生命令，核实新追加的重置边界位于活动分支，再用清空后的 OMP `get_messages` 快照替换 PI transcript。持久化意图日志可在中断后重放 Host 镜像替换；原生会话 ID、标题、模型、设置和旧原生会话树均保留。排队输入会报告丢弃数量。此命令不进入 Renderer 通用 RPC 白名单。 | `omp-session-controls.test.mjs`、命令对齐检查及隔离 OMP 19.4.1 原生清空/恢复测试。 |

## OMP 19.8.14 RPC 图形界面能力在 19.8.16 基线中继续保留

| 原生能力 | 桌面端入口 | 契约与回归覆盖 |
| --- | --- | --- |
| 循环状态（`get_state.loop`、`loop_updated`） | Composer 显示会话级的等待/运行/暂停紧凑状态；会话检查器刷新同一状态，并在引擎提供时显示迭代或时长限制。不展示提示词或 Shell 条件内容。 | `omp-session-controls.test.mjs`、`omp-rpc-frame-parity.test.mjs` 及隔离版 19.8.14 `get_state` 测试。 |
| 听写麦克风电平（`dictation_levels`） | Composer 仅接受当前 `captureId` 对应的有限 0–1 电平；旧录音帧会丢弃，并在录音结束或进程退出时清零。音频采集和转写仍由 OMP 管理。 | 电平归一化回归与 19.8.14 帧清单；实体设备验收另行处理。 |
| RPC Bash `artifactId` | OMP 返回数字保存输出 ID 时，会话检查器通过现有会话专属解析器打开 `local://<id>.log`。若存在 `artifactElidedBytes`，界面会标明文件是有界样本，不会声称内容无损。无效 ID、跨会话文件与不安全路径仍会被拒绝。 | `omp-session-controls.test.mjs`、`omp-local-spill-ref.test.mjs` 及隔离大输出 Bash 测试。 |

`todo_updated` 不属于 OMP 19.8.14 至 19.8.16 的公开 RPC 契约。原生待办变化通过 `set_todos` 命令返回的 `data.todoPhases`、既有 todo 工具结果及后续 `get_state.todoPhases` 快照体现；桌面端不宣称存在主动推送的待办更新事件。

`omp-rpc-command-parity.test.mjs` 清单包含经 19.8.16 核实的 78 个公开命令。上游 `rpc-types.ts` 在 19.8.14 至 19.8.16 之间字节完全一致，命令和出站帧的**种类**没有变化。清单检查每项均由显式 IPC 白名单、内部路由或明确记录的不支持边界处理；同时确认 `clear_context` 只能通过专用事务会话操作调用。该清单不是向 Renderer 暴露任意 RPC 或文件访问的许可。没有专用可见控件的命令仅限现有专用界面、内部运行流程或明确的不支持响应；不得静默回退到 PI Agent Runtime 或 PI Host 工具。

## OMP 19.8.15 RPC 图形界面变化

| 原生能力 | 桌面端入口 | 契约与回归覆盖 |
| --- | --- | --- |
| `/reload` 扩展热重载 | 原生命令选择器展示 OMP 命令，并沿用现有 RPC prompt 路径提交。OMP 在当前 RPC 进程内重载扩展来源，并通过 `available_commands_update` 发布刷新后的命令目录；不需要 PI 侧重写加载逻辑，也不需要重启会话。 | `omp-rpc-native-integration.test.mjs` 在 RPC 启动后向临时 profile 加入测试扩展、调用 `/reload`，核实新命令进入实时目录、原生 session ID 与子进程 PID 不变，并确认没有启动模型轮次。 |
| BTW Tern 动作（`btw.ternActions`） | PI-Desktop 不开放该能力。OMP 只有在 `sideTernExe()` 检测到 Tern 宿主且设置已启用时才执行这些动作；PI-Desktop 不是 Tern 宿主，也没有可映射的目标。 | 对照 `rpc-btw.ts` 上游实现；记录为 Tern 宿主专属能力，不添加无效桌面设置。 |

19.8.15 没有新增公开 RPC 命令、帧或桌面适配器。

## OMP 19.8.16 缓存统计

新增的可选字段 `usage.cacheReadMissing` 改变了缓存读取数的含义，不改变命令集。该字段为 true 时，即使值为零也忽略 `cacheRead` 和 `cacheReadTokens`。实时助手消息和恢复的历史快照使用同一套转换规则。最近一次请求未上报缓存读取量时，上下文检查器不显示读取量和命中率；输入量大于零且明确上报读取量为零时，仍显示 0%。整轮读取量不完整时显示 `—`，已知小计为正时显示 `≥ N`。保留上报的总量、写入量和有效费用。旧记录中没有缺失标记的零值不做反推。

命令、出站帧与隔离原生集成测试的基线均为 19.8.16。缓存用例使用可控的 RPC 样本，不请求真实服务商。

## 不变量

- OMP 拥有自己的模型目录、会话历史、扩展执行、工具、认证和权限语义。PI 只负责呈现交互并镜像可见事件，不会将 OMP 请求交由其他引擎执行。
- `@role` 选择必须保留原生角色身份和 `auto` effort。`set_model` 成功后，即使后续能力/状态刷新失败，仍应视为模型切换成功；应清除过期推理选项并报告刷新失败，不能误报模型切换被拒绝。
- 会话队列和恢复操作必须由用户明确发起。GUI 不得仅凭已发送命令推断成功，而应采用 OMP 响应，并保持原生会话记录和队列语义。
- OMP Agent Loop 错误不得标为服务商错误。重试回退和子代理状态只能依据 OMP 事件/进度投影；不得自行补造缺失字段。
- 展示前必须限制事件状态和模型字符串长度。切换会话或 RPC 进程退出时清除临时状态。

## TUI 专属且不宣称已图形界面对齐的能力

桌面端不嵌入终端，也不模拟任意终端输出。原始 TUI 按键处理、依赖终端尺寸的布局、仅有终端形态的控件，以及没有公开 RPC 表示的流程，都不在本图形界面对齐契约范围内。必须将其标记为限制，不能因为转发了同名命令就声称已完成。若后续 OMP 发布新增公开 RPC 方法，应更新命令/帧清单、分类语义，增加合适的图形界面入口或明确的不支持提示，并使用隔离二进制验收后再宣称支持。

## 验收

OMP 发布版更新时：

1. 将上游 RPC 类型/命令/帧契约与固定测试清单对比，并记录新增、删除及语义变化。
2. 运行命令、帧、事件适配器、会话控制、模型选择器、扩展、子代理和对话记录回归测试。
3. 有匹配可执行文件时，使用临时 profile 和数据目录验证协议协商、状态/模型读取、新增或变化的 RPC 命令、扩展事件与错误形态。不得使用活动受管 profile 或发起真实模型请求。
4. 运行 i18n 校验、桌面类型检查、桌面构建和 `git diff --check`；分别记录测试二进制版本/哈希与活动受管引擎版本。

## 19.8.14 RPC 明确限制

- 19.8.14 公开 RPC 的 `prompt` 接受文本和 `images`，没有音频附件字段。OMP 对受支持模型的 WAV/MP3 prompt 附件无法通过此 RPC 命令表达。桌面端 Live Voice 和听写属于不同的 RPC 能力，不能据此宣称支持音频文件附件。
- Antigravity CLI 登录会在风险提示后给出授权 URL，但 OMP 19.8.14 随后会因 RPC 模式不支持该服务商流程所需的 secret input 而拒绝请求。GUI 保留 URL/错误事件，不声称可以通过 RPC 完成该服务商登录。这是引擎协议限制，不是 Renderer 缺少输入控件。
- OMP 终端渲染器、键盘处理、独立 `<omp-tool-view>`，以及公开 RPC 不支持的音频或粘贴流程仍不在图形界面对齐范围内。桌面等价工作流必须如实描述，不能说成与 TUI 完全相同。
