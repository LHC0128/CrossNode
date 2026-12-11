# Qoder CLI CN 原生接口与 Crossnode 接入档案

核对日期：2026-12-11（Asia/Shanghai）。本档案覆盖 Qoder 的启动、会话、权限、工具、配置与恢复；每条结论按来源标注，不得互相代替：

- **【实测】** 本机 `qoderclicn` 1.1.110 的实际协议返回，测量日期 2026-12-11（Windows）。只覆盖本机、该版本、该次运行。
- **【源码】** `packages/…` 的静态核对，行号按 2026-12-11 工作区状态（含未提交改动），后续修复可能移动。源码存在、类型通过、测试存在都不等于运行验收。
- **【未验证】** 既未实测也无源码依据，集中在第 9 节；不得据此实现或对外声明。

本档案不含任何 Qoder 官方文档快照；除上述实测与源码外没有第三方来源。本次编写未运行构建、测试或 CLI，未读取或写出凭据。

## 1. 身份、版本闸门与拒绝面

- 【源码】唯一 agent 身份与最低版本：`packages/agent-host/src/qoder-runtime.ts:60` `QODER_AGENT_NAME = 'qoder-cli-cn'`；`:61` `MINIMUM_QODER_VERSION = '1.1.107'`；`:68-80` `isSupportedQoderVersion()`。
- 【源码】闸门规则（`:70-79`）：版本必须匹配 `major.minor.patch`（可带 `-prerelease` / `+build`），逐段与最低版本比较，高于通过、低于拒绝；恰好等于最低版本的预发布版排在正式版之下（`:79`）；非字符串或不可解析一律拒绝（`:69-71`）。注释说明这是宽松最低版本闸门而非白名单（`:63-67`）。
- 【源码】启动核对（`:633-636`）：`initialize` 结果必须 `protocolVersion === 1` 且带 `agentCapabilities`，否则 `ACP_PROTOCOL_UNSUPPORTED`；`agentInfo.name` 必须是 `qoder-cli-cn` 且版本过闸，否则 `QODER_VERSION_UNVERIFIED`，并且不改写、不升级所选可执行文件。
- 【实测】1.1.110 的 `initialize` 返回 `protocolVersion: 1`、`agentInfo { name: 'qoder-cli-cn', title: 'Qoder CLI CN', version: '1.1.110' }`；1.1.110 高于 1.1.107，按 `:72-79` 的逐段比较通过闸门。
- 【源码】1.1.107 的行为验证只有源码注释声明（`:63-67`、`:85-90`「Verified live on 1.1.107」），本档案不把它计作本轮实测。
- 【实测】安装位置：`~/.qoder-cn/bin/qoderclicn/qoderclicn.exe`；同目录另有带版本号的重复文件与 `version.txt` = 1.1.110；CLI **不在** `~/.qoder-cn/bin/qoderclicn.exe`。【源码】发现适配器把 `~/.qoder-cn/bin/qoderclicn` 与 `~/.qoder-cn/bin` 都列为已知种子（`packages/coordinator/src/agent-discovery-adapters.ts:311-324`），并排除版本化重复文件、Qoder Electron IDE 安装树与通用 Electron GUI 包（`:327-344`）。

运行时拒绝面（全部 fail-closed，【源码】）：

| 条件 | 位置（`qoder-runtime.ts`） | 错误码 |
|---|---|---|
| resume 与 fork 同时给出 | `:217-218` | `INVALID_CONFIG` |
| `fork.boundary !== 'after'` 或源会话 ID 不合法 | `:219-222` | `NATIVE_FORK_UNAVAILABLE` |
| resume ID 不合法 / cwd 非绝对路径 | `:223-224` | `INVALID_CONFIG` |
| `executableArgs` 命中 `BLOCKED_EXECUTABLE_ARGUMENT` | `:226-227` | `INVALID_CONFIG` |
| MCP 配置不是显式 stdio 启动配置 | `:178-183` | `INVALID_CONFIG` |
| 未协商 ACP v1 | `:633-634` | `ACP_PROTOCOL_UNSUPPORTED` |
| agent 名称或版本不过闸 | `:635-636` | `QODER_VERSION_UNVERIFIED` |
| resume 但 `agentCapabilities.loadSession !== true` | `:642-643` | `NATIVE_RESUME_UNAVAILABLE` |
| fork 但 `sessionCapabilities.fork` 不是对象 | `:644-645` | `NATIVE_FORK_UNAVAILABLE` |
| fork RPC `-32601` / `-32002` | `:665-670` | `NATIVE_FORK_UNAVAILABLE` |
| 恢复或分叉未确认请求的原生上下文 | `:675-680` | `NATIVE_SESSION_MISMATCH` |
| 未通告 `default` 模式 | `:691-693` | `SESSION_CONTROL_UNSUPPORTED` |
| 所选模型 / 所选强度未通告 | `:696-699` | `SESSION_CONTROL_UNSUPPORTED` |
| 一轮内第二次模式漂移 | `:331-338` | `QODER_MODE_DRIFT` |
| 非 `default` 权限模式 / plan 模式 / 原生 goal | `:854-856` / `:853` / `:848` | `SESSION_CONTROL_UNSUPPORTED` |
| prompt 开头是斜杠命令 | `:851-852` | `QODER_SLASH_COMMAND_UNSUPPORTED` |
| 带图片但未通告 `promptCapabilities.image` | `:860-863` | `IMAGE_INPUT_UNSUPPORTED` |
| `control`（compact） | `:962-965` | `SESSION_CONTROL_UNSUPPORTED` |
| `stopSubagent` | `:821-825` | `SUBAGENT_UNAVAILABLE` |
| 已有活动 prompt 或正在应用配置 | `:842-843` | `CONVERSATION_BUSY` |
| RPC `-32000`/`-32001` 且消息含 auth/login/sign in | `:468-475` | `AUTHENTICATION_REQUIRED`（其余为 `ACP_RPC_ERROR`） |
| 传输与进程 | `:277-282`、`:291-295`、`:491`、`:499`、`:507`、`:512`、`:894` | `RUNTIME_TRANSPORT_LOST` / `AGENT_START_FAILED` / `ACP_REQUEST_TIMEOUT` / `ACP_FRAME_LIMIT` / `ACP_PROTOCOL_ERROR` / `RUNTIME_CLOSED` / `RUNTIME_TERMINATION_UNCONFIRMED` / `NATIVE_CANCEL_UNCONFIRMED` |

## 2. 启动策略（fail-closed）

- 【源码】`QODER_POLICY_ARGV = ['--acp', '--tools', '']`（`qoder-runtime.ts:91`），spawn 时追加在 profile 的 `executableArgs` 之后（`:231`）。
- 【源码】`--acp` 不出现在 `--help`，且 profile 只能带一个 `.js/.mjs/.cjs` 可执行参数，因此必须由运行时追加（注释 `:3-6`；`packages/agent-host/src/agent-version-runner.ts:95-99` 限制 `executable_args.length > 1` 且必须为绝对路径脚本）。
- 【源码】`BLOCKED_EXECUTABLE_ARGUMENT`（`:82-83`）拦截 `--acp`、`--dangerously-skip-permissions`、`--dangerously-skip-permission`、`--yolo`、`--auto-approve`、`--skip-permissions`、`--permission`、`--mode`、`--tools`、`--allowed-tools`、`--disallowed-tools`、`--allowed-mcp-server-names`（含 `=` 形式）；命中即 `INVALID_CONFIG`（`:226-227`），策略不能被 profile 覆盖。
- 【源码】`--tools ""` 在启动时关闭全部 Qoder 内置工具（注释 `:8-12`）；残留可调用面只有 owned stdio bridge MCP 服务器，加上 Qoder 自己的 MCP 元工具 `mcp_list`/`mcp_get`/`mcp_call`（注释 `:10-12`）。注释 `:85-90` 说明原因：Qoder 会在会话 `cwd` 内自动放行自己的只读内置工具而不发 `session/request_permission`，所以在 CLI 侧移除而不是事后过滤。
- 【源码】只允许 `mode = default`：启动后 `setDefaultMode()` 发 `session/set_mode`（`:324-329`），每次 prompt 前再强制一次（`:857`）；`current_mode_update` 偏离 `default` 时先重置，一轮内第二次偏离即毒化本轮、发 `session/cancel` 并拒绝所有待办（`:330-345`、`:426-430`）。
- 【源码】owned-bridge allow-list（`:301-310`）：bridge 服务器名按 `[^A-Za-z0-9_] → _` 归一化，接受 `mcp_<server>_` 与 `mcp__<server>__` 两种前缀，前缀之后的名称必须匹配 `^[A-Za-z0-9_-]{1,128}$`。
- 【源码】权限判定（`:370-397`）：只有同时满足「名称是 bridge 工具」「同一 `toolCallId` 首次通告的名称与本次一致」「`kind` 为 `other` 或缺省」「选项里存在 `allow_once`」才回 `selected/allow_once`；否则 `reject_once` 或 `cancelled`，并把被拦工具记入 `turn.blockedTools`，随 `turn_finished` 发出（`:947`）。缺少活动轮次、轮次正在取消、sessionId 不匹配或请求结构不合法时直接 `cancelled`（`:362-368`）。
- 【源码】工具身份解析：ACP `tool_call` 帧没有 `name` 时，bridge 目标取 `rawInput.toolName`（`toolTarget()` `:190-195`）；Qoder 自己的工具名在 `_meta.qoder.toolName`（`toolLabel()` `:197-202`、`nativeToolLabel()` `:204-213`）。
- 【实测】1.1.110 的 `tool_call` 帧不带 `name`；bridge 目标在 `rawInput.toolName`，Qoder 自身工具名在 `_meta.qoder.toolName`；延迟 MCP 调用把真实参数保留在 `rawInput.arguments`。
- 【源码】`native_tool_without_permission` 上报：工具帧到达 `in_progress`/`completed` 却从未产生 `session/request_permission` 时，记入 `unattested` 并发 `crossnode/qoder` 生命周期事件（`:449-459`），使残留元工具面在会话事件中可见。连接测试把任何 `tool_call`/`tool_call_update` 帧直接判为失败（`packages/agent-host/src/agent-test-runner.ts:594-596`）。
- 【源码】客户端方法面：除 `session/request_permission` 外的任何 client 请求一律回 `-32601`（`:346-353`）。运行时实际发出的方法只有 `initialize`、`session/new`、`session/load`、`session/fork`、`session/prompt`、`session/set_mode`、`session/set_config_option`、`session/cancel`（`:320`、`:326`、`:336`、`:349`、`:406`、`:605`、`:620`、`:630`、`:653`、`:712`、`:918`）。
- 【源码】MCP 只接受显式 stdio 启动配置（`servers()` `:174-187`），随会话创建一起传入（`:652-663`）；不推断 HTTP/SSE 传输或鉴权。

## 3. ACP 实际通告的能力面（【实测】，qoderclicn 1.1.110，2026-12-11）

- `initialize` → `protocolVersion: 1`；`agentInfo { name: 'qoder-cli-cn', title: 'Qoder CLI CN', version: '1.1.110' }`；`agentCapabilities { loadSession: true, sessionCapabilities: { additionalDirectories, close, delete, fork, list, resume }, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true }, _meta: { qoder: { promptQueueing: true } } }`。本次只记录 `sessionCapabilities` 的键名，未记录各键取值。
- `session/new` → `sessionId`（uuid）、`modes.availableModes` = default / acceptEdits / auto / dontAsk / yolo 且 `currentModeId: 'default'`、`models.availableModels`（16 个模型，含 `modelId`、`name`、`description`，描述形如 "Reasoning · Vision · 0.30x Credit"）、`configOptions` = 一个 `mode` select 与一个 `model` select；选中通告思考强度的模型后才出现 `thought_level` select。

【源码】Crossnode 如何使用这些通告：

| 通告项 | 代码行为 |
|---|---|
| `agentCapabilities.loadSession` | 必须 `=== true` 才允许 `session/load`（`:642-643`）；不读 `sessionCapabilities.resume` |
| `sessionCapabilities.fork` | 只要是对象即视为支持（`:644-645`），不要求 `=== true` |
| `sessionCapabilities` 其余键 | 运行时无任何调用 |
| `promptCapabilities.image` | 决定是否允许图片块（`:860-875`）；限额取默认 provider 限额（`packages/agent-host/src/image-input.ts:61,84`） |
| `promptCapabilities.embeddedContext` | 未使用；输入只有 text 与 image 块（`:859`、`:874`） |
| `mcpCapabilities.http` / `sse` | 未使用；只传 stdio bridge（`:174-187`） |
| `_meta.qoder.promptQueueing` | 必须 `=== true` 才声明插话能力（`:638-641`、`:734-739`） |
| `modes.availableModes` | 必须包含 `default`，否则 `SESSION_CONTROL_UNSUPPORTED`（`:691-693`） |

【实测】一次冷目录读取（16 个模型、逐模型强度探测、偏好恢复）在本机耗时约 7.6 s。这是单次测量，不是性能保证。

## 4. 模型与思考强度维度

- 【源码】可选模型只存在于活动 ACP 会话内：`configOptions`（category `model`）是权威来源；`models.availableModels` 只用于补名称与描述，并在降级会话没有 model 选项时兜底（`packages/agent-host/src/qoder-model-catalog.ts:10-23`、`:71-109`）。
- 【实测】强度维度按模型出现：`auto` 与 `fast` 不通告任何强度；`qmodel_latest` → xhigh/high/low/none；`qmodel_38max` → xhigh/low/medium/none；`mmodel_latest` → xhigh/high/low/max/medium。默认的 `auto` 模型通告为空。
- 【源码】强度选项是 category `thought_level` 的 select；catalog 注释称其 `configId` 为 `reasoning_effort`（`:18-19`）。运行时不硬编码该 id，一律读取通告项的 `option.id`（`qoder-runtime.ts:616-620`），因此注释与实际 id 不一致不会造成硬编码失败。
- 【源码】通告顺序任意，代码按 `EFFORT_RANK = ['none','minimal','low','medium','high','xhigh','max']` 从低到高排序，未知档位排在已知之后（`:44-52`、`:60-69`）；每个模型行携带会话当前通告的强度列表，未通告的模型保持 `reasoning_efforts: []`（`:18-22`、`:98`）。
- 【源码】`session/new` 只描述当前模型，所以其余行的强度必须切到该模型后重读（`probeModelEfforts()` `:144-169`，预算 `EFFORT_PROBE_BUDGET_MS = 8000` `:118`）；切换是真实原生请求，探测有界且必须撤销（`:117`）。
- 【实测】`session/set_config_option`（`configId: 'model'`）会持久化选择：之后另一个独立会话报告先前选中的模型为其当前模型；用同一调用恢复也再次持久化。
- 【源码】因此冷读取必须把 CLI 自己的偏好放回去：`restoreModelPreference()`（`:171-211`），探测会话已消失时另起一个临时会话恢复（`:189-210`）；恢复失败整次读取返回 `MODEL_CATALOG_STATE_CHANGED`（`:310-323`）；读取串行化以免两次探测互抢被持久化的偏好（`:213-245`）。
- 【源码】运行时侧模型与强度应用：`configure()`（`qoder-runtime.ts:592-626`），值必须出现在通告列表里，否则返回 false 并在启动路径上变成 `SESSION_CONTROL_UNSUPPORTED`（`:696-699`）；模型生效后重新读取强度维度，缺失时最多等待 `configOptionWaitMs`（默认 2000 ms）以接收迟到的 `config_option_update`（`:573-590`、`:416-423`）。

## 5. 斜杠命令

- 【实测】`available_commands_update` 通告 25 个命令：`goal`、`rewind`、`rename`、`simplify`、`debug`、`quest`、`batch`（描述为生成并行 worker agents）、`mcp-config`、`run`、`verify`、`run-skill-generator`、`agent-creator`、`hook-config`、`skill-creator`、`imagegen`、`sites:sites-build-agent-app`、`sites:sites-building`、`sites:sites-hosting`、`sites:sites-management`、`sdk`、`Presentations:pptx`、`office-excel:excel`、`office-docx:docx`、`forge-team:frontend-design-direction`、`forge-team:frontend-design-implementation`。
- 【源码】Crossnode 一个都不启用。运行时保存通告列表（`qoder-runtime.ts:424-425`，并在创建结果落地后保留 `:681-685`），但没有任何路径读取或转发它；prompt 开头匹配 `^\s*\/([A-Za-z0-9][A-Za-z0-9_:-]{0,63})(?:\s|$)` 即拒发并返回 `QODER_SLASH_COMMAND_UNSUPPORTED`（`:92`、`:849-852`、`:971-975`）。注释给出的理由是这些命令会在 owned turn 之外运行原生 CLI 行为。

## 6. ACP 不提供的能力与替代来源

| 能力 | ACP 面 | Crossnode 的处理 | 依据 |
|---|---|---|---|
| token 计数 | prompt 结果报告为 0 | 不发布任何 token 用量或速度 | 【源码】`qoder-runtime.ts:24-26`；`packages/agent-host/src/dashboard-qoder.ts:8-12` |
| 上下文用量、额度、会话标题 | 不报告 | 改读 CLI 自己写的转录 | 【源码】`qoder-runtime.ts:529-531`；`packages/agent-host/src/qoder-events.ts:18-22`；`packages/agent-host/src/qoder-session-store.ts:1-12` |
| 账号 / 额度探测 | 无账号面 | 额度读取直接返回 `unsupported_provider`，不探测 CLI | 【源码】`packages/agent-host/src/quota-reader.ts:48-49`；`packages/coordinator/src/provider-capabilities.ts:260-263` |
| compact | 无 | `control()` 直接 `SESSION_CONTROL_UNSUPPORTED`，`capabilities.compact=false` | 【源码】`qoder-runtime.ts:732-733`、`:962-965`；`provider-capabilities.ts:254` |
| plan 模式 | 无 | `mode:'plan'` 拒发，`capabilities.plan=false` | 【源码】`qoder-runtime.ts:733`、`:853`；`packages/agent-host/src/native-controls.ts:325-333` |
| 原生 goal | 无 | `nativeGoal` 拒发 | 【源码】`qoder-runtime.ts:848`；`provider-capabilities.ts:255` |
| 子任务 observer / per-child stop | 无 | `stopSubagent` 抛 `SUBAGENT_UNAVAILABLE`；外来 sessionId 的更新不合并、不转发 | 【源码】`qoder-runtime.ts:120-121`、`:409-413`、`:821-825`；`provider-capabilities.ts:264-270` 仍标 `pending_runtime_verification` |
| `native_config` 分支 | 无 | 字段必须缺省，出现即拒绝 | 【源码】`qoder-runtime.ts:113-114`；`packages/agent-host/src/qoder-model-catalog.ts:256-257`；`packages/agent-host/src/persistent-runner.ts:738-743`；`packages/workbench/src/form-profile.tsx:289-290`、`:665-675` |
| MCP 状态 / 重载 / OAuth | 无 | 运行时没有 `readMcpStatus` 等方法；虽为 qoder 登记 mcpIdentity，读取路径因缺方法返回不可用 | 【源码】`qoder-runtime.ts:23-24`；`persistent-runner.ts:279-284`、`:290-295`、`:1581` |
| 其他 client 方法 | 不适用 | 非 `session/request_permission` 一律 `-32601` | 【源码】`qoder-runtime.ts:346-353` |

转录读取（`packages/agent-host/src/qoder-session-store.ts`，全部【源码】）：

- 位置：`<config root>/projects/<project>/<sessionId>.jsonl`（`:5-8`）；实际查找时遍历 `projects` 下每个目录找 `<sessionId>.jsonl`（`:81-100`），sessionId 必须匹配 `^[A-Za-z0-9_-]{8,64}$`（`:51`）。
- 配置根：依次读 `QODER_CONFIG_DIR`、`QODERCN_CONFIG_DIR`、`QODERCLI_CONFIG_DIR`（必须是非空绝对路径），否则 `<home>/.qoder-cn`（`:71-79`）。
- 标题：最新一条人类消息，跳过 `isMeta`/`isSidechain` 条目与 `[SYSTEM NOTIFICATION` 开头的自动消息（`:55-56`、`:110-114`）。
- 上下文：`message.usage.context_usage_ratio`（0..1）取最新一条有效值（`:119-120`）。
- 额度：`message.usage.credits` 按 `usage.request_id`（缺省用条目 `uuid`）去重后累加（`:121-129`）；没有任何 usage 条目时返回 `null`（`:204-210`）。
- 边界：只投影数字与 provider 自己的标题，prompt 正文、工具输入与附件不外传（`:10-11`）；单行 8 MiB、整文件 256 MiB 上限（`:51-54`）；增量游标在文件被替换或截断时重置（`:132-158`），未写完的尾行只在能解析时消费（`:185-190`）。
- 发布：运行时空闲后与每轮结束时各读一次，必要时 1.5 s 后重读（`qoder-runtime.ts:555-572`、`:933-938`）；`QoderDashboardCollector` 把比率映射为 `context.used_percent`、把 credits 映射为 `quota.windows[session_credits]`（`dashboard-qoder.ts:4-5`、`:29-56`）；标题经 `readMetadata()` 输出 `source: 'qoder_session_store'`（`qoder-runtime.ts:741-748`；schema `packages/agent-host/src/native-metadata.ts:28-32`、`:34-41`、`:47`）。

## 7. 恢复、分叉与插话

- 【源码】恢复是精确绑定：`session/load` 传 `{ sessionId: options.resume, cwd, mcpServers }`（`:646-663`），会话 ID 先取 resume 值（`:646`），返回的 `sessionId` 若存在必须等于请求值，否则 `NATIVE_SESSION_MISMATCH`（`:677-680`）。恢复期间 `replaying=true`，事件带 `crossnode.replay` 且不归属下一轮（`:312`、`:461`、`:647`；`packages/agent-host/src/qoder-events.ts:13-14`）。前置条件是 `agentCapabilities.loadSession === true`（`:642-643`）。
- 【源码】分叉只有整会话：`fork.boundary` 必须是 `'after'`（`:219-222`），`session/fork` 传源会话 ID（`:652-663`），返回必须是与源不同的新 `sessionId`（`:675-676`）；RPC `-32601` 映射为「未实现」、`-32002` 映射为「源会话不存在」（`:664-672`）。会话层拒绝任何非 `after` 边界并要求源会话位于原生头部（`packages/coordinator/src/sessions.ts:2091-2105`、`:2031-2049`）；能力快照为 `native_fork: true`、`native_fork_scope: 'head_only'`（`packages/coordinator/src/provider-capabilities.ts:252-253`）。
- 【源码】插话是排队而非改写：只有 `_meta.qoder.promptQueueing === true` 且未观察到 steering 不支持时才声明支持（`:638-641`、`:734-739`）；实现是在活动轮次上再发一次 `session/prompt`，由 Qoder 排在当前轮之后（注释 `:806`）；受理判据是前一轮或新一轮的 promise 以 `stopReason: 'end_turn'` 结束（`:801-808`）。`-32601` 视为不支持并永久关闭该能力（`:794-798`），其他 RPC 拒绝或超时返回 `unknown`（`:799-814`）；同一 turn 最多 63 条、interjection 表最多 256 条（`:760`、`:769`）；斜杠命令不可插话（`:754`）。
- 【源码】取消：发 `session/cancel` 通知并等待 `turn.done`（`:315-323`、`:826-838`），超时记 `NATIVE_CANCEL_UNCONFIRMED` 并毒化运行时（`:889-896`）。

## 8. Crossnode 在其上接线的内容

- 连接测试：`packages/agent-host/src/agent-test-runner.ts:571-603`，经同一 runtime 启动，任何工具帧即判失败（`:594-596`）；`QODER_VERSION_UNVERIFIED` / `QODER_MODE_DRIFT` 归入配置类失败（`:663-665`）。
- 冷模型目录：`packages/agent-host/src/model-catalog.ts:290`、`:313-318` → `packages/agent-host/src/qoder-model-catalog.ts:234-325`（prompt-free 临时会话，读完即关；无 executable 或出现 `native_config` 时先失败，`:256-257`）。
- 常驻目录：`packages/agent-host/src/persistent-runner.ts:1268-1278`、`:1554-1556` + `qoder-model-catalog.ts:111-115`；协调层在有常驻会话时优先读它（`packages/coordinator/src/agent-models.ts:546-570`）。
- 逐模型强度探测与排序：`qoder-model-catalog.ts:44-52`、`:60-69`、`:144-169`，读后恢复 CLI 偏好（`:171-211`、`:310-323`）。
- 转录派生的标题、上下文与额度：`packages/agent-host/src/qoder-session-store.ts`（全文）、`packages/agent-host/src/dashboard-qoder.ts:29-56`、`qoder-runtime.ts:529-572`、`:741-748`、`:933-938`。
- 会话恢复证据：`packages/coordinator/src/session-recovery.ts:115-148`、`:223-268`（只读投影工具生命周期，不读参数与正文；Qoder 的桥接身份解析与运行时 `toolTarget` 一致，`:131-148`）。
- Swarm：`packages/coordinator/src/swarm-service.ts:278-292`；`packages/agent-host/src/swarm-controls.ts:93-96`（只接受 Crossnode 管理的 `default` 模式）。
- 空闲回收：`packages/coordinator/src/provider-capabilities.ts:246-250`（`idle_retirement: true`，`fresh_prewarm`/`resume_prewarm` 为 false）；`packages/agent-host/src/persistent-runner.ts:479-509`、`:1757`。
- 旁路提问：`packages/coordinator/src/conversation-side-questions.ts:22-36`、`:172-209`（Qoder 无原生只读模式，只读范围来自 Crossnode 授权，native_controls 固定为 `default`）。
- 步骤卡片：`packages/workbench/src/lib-steps.ts:199-220`、`:927-931`（工具帧无 `name` 时身份取 `rawInput.toolName`，延迟 MCP 调用的参数取 `rawInput.arguments`）。
- 扩展与技能绑定：`packages/extensions/src/contracts.ts:7`、`packages/extensions/src/skill-download.ts:712`；运行时只接受显式 stdio bridge MCP 配置（`qoder-runtime.ts:174-187`、`:652-663`；`persistent-runner.ts:748`）。
- 失败诊断：`packages/agent-host/src/runtime-failure.ts:21`、`:118-134`、`:184`（每个错误码对应固定说明，不外泄原始正文）。
- 事件归一化与输出投影：`packages/agent-host/src/qoder-events.ts:11-42`、`packages/coordinator/src/assistant-output.ts:1480-1529`、`packages/coordinator/src/conversation-output.ts:390-396`、`packages/coordinator/src/session-activity.ts:235-252`、`packages/coordinator/src/conversation-runtimes.ts:3275-3298`。
- 原生控制面：`packages/agent-host/src/native-controls.ts:73-78`、`:129-133`、`:160-162`、`:325-337`；`packages/workbench/src/lib-native-controls.ts:66-74`、`:105-130`、`:164-168`、`:207-212`。
- 测试入口（本次未运行）：`tests/qoder-runtime.test.ts`、`tests/qoder-model-catalog.test.ts`、`tests/qoder-session-store.test.ts`、`tests/qoder-projection.test.ts`、`tests/fixtures/agent-call-test-qoder.mjs`。文件存在只代表入口可用。

## 9. 未验证与开放问题

1. macOS / Linux 未验证：能力快照只记录 win32（`provider-capabilities.ts:240-242`），非 Windows 的发现种子目录（`agent-discovery-adapters.ts:319-323`）未经实测。
2. 1.1.107 的行为验证只来自源码注释（`qoder-runtime.ts:63-67`、`:85-90`）；本轮未在 1.1.110 复测 `--tools ""` 是否仍关闭全部内置工具，也未复测内置只读工具是否仍会在 `cwd` 内自动放行。
3. `session/load` 与 `session/fork` 在 1.1.110 上的实际往返不在本轮实测清单中；源码只要求能力通告与 ID 确认，实际恢复后的上下文内容未验证。
4. 思考强度（`thought_level`）是否像 `model` 一样被持久化未验证；本轮只实测了 `configId: 'model'` 的持久化与恢复。
5. `thought_level` 的 `configId` 取值来自 catalog 注释（`qoder-model-catalog.ts:18-19`），未实测；运行时按通告项 `option.id` 发送，所以注释与实际不一致只会影响文档，不会造成硬编码失败。
6. 模型切换后是否必然收到 `config_option_update`、以及迟到时间，未实测；代码只做有界等待（`qoder-runtime.ts:573-590`）。
7. 第二次 `session/prompt` 是否真的被 Qoder 排在当前轮之后未验证（本轮只实测了 `_meta.qoder.promptQueueing: true` 的通告）；插话被拒（`NATIVE_INPUT_REJECTED`）与回执未确认（`unknown`）分支同样未实测。
8. 25 条斜杠命令的集合是否随版本或安装变化未验证；`/batch` 的「并行 worker agents」来自通告描述，其行为未验证，Crossnode 也不启用。
9. 转录的实际路径与字段（`projects/<project>/<sessionId>.jsonl`、`context_usage_ratio`、`credits`、`request_id`）未出现在本轮实测清单中，本档案按源码实现记录；`credits` 按 request 去重是否与 Qoder 的计费口径一致未验证。
10. `sessionCapabilities` 各键的取值未记录；`additionalDirectories`、`close`、`delete`、`list`、`resume` 的语义未验证，Crossnode 也未使用。
11. `mcpCapabilities.http` / `sse` 与 `promptCapabilities.embeddedContext` 的实际行为未验证（Crossnode 未使用）。
12. Qoder 自己的 MCP 元工具（`mcp_list`/`mcp_get`/`mcp_call`）在 1.1.110 上是否仍会不经 `session/request_permission` 执行，只有源码注释与 `native_tool_without_permission` 兜底，未实测。
13. 登录与鉴权：`AUTHENTICATION_REQUIRED` 的映射规则（`qoder-runtime.ts:468-475`）未实测；是否存在 `authenticate` 方法未验证（运行时未调用）。
14. 冷目录读取约 7.6 s 是本机单次测量，不代表其他机器、版本或负载。
15. 本档案未引用任何 Qoder 官方文档快照；需要官方来源时必须另行核对，不得用本档案的实测或源码结论代替。
