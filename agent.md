# 本仓库的扩展说明（给 AI 代理与人）

## 这是什么

这是 CrossNode 的 fork 工作副本。`origin` = 我们自己的 fork（LHC0128/CrossNode），`upstream` = 作者仓库（ATtacK030130/CrossNode）。所有修改都在本目录进行，只推 `origin`，不直接给上游提 PR。

## 目录与分支

- `D:\code\crossnode 扩展\upstream\` —— 作者仓库的只读对照副本，不在里面改任何东西。
- `D:\code\crossnode 扩展\work\` —— 本目录，唯一开发目录。
- `D:\code\crossnode 扩展\sync.sh` / `sync.cmd` —— 同步脚本（`--dry` 先预览）。
- `D:\crossnode-run\` —— 运行脚本与测试用配置，不属于仓库。
- `main` 只跟随 `upstream/main`；扩展改动长期留在 `feat/qoder-agent`，不要合进 `main`。

## 同步流程

1. `sync.sh`（或 `sync.cmd`）：fetch → 列出新增提交 → 合并 → 锁文件变化时 `npm ci` → `npm run check`。
2. 扩展分支用 rebase 落到新的 `main` 上（`git rebase upstream/main`），解冲突时两边都要保留：上游新功能 + 我们的扩展。
3. 解完冲突后必须重新生成契约并重跑验证（见下）。

## 开发与验证流程

- 改代码 → `npm run check` → 跑受影响的测试（`node --test tests/<file>.test.ts`）。
- 前端改动：`npm run build:workbench`；后端改动：还要重建桌面 Host（`scripts/desktop-host-build.ts` 的 `buildDesktopHost()`）；remote 相关改动：`npm run build:remote`。
- 契约 schema 由 `npm run contracts` 生成，不要手改 `packages/contracts/generated/`。
- 报告时说明"源码 / 构建产物 / 正在运行的应用"各自处于什么状态——运行中的应用不会自动吃到新产物。

## 提交纪律

- 不使用 `git stash`（并行工作时会把别人的在途改动一起卷走）。
- 不修改上游文件，尤其是仓库根目录的 `AGENTS.md`（上游的作业说明）。
- 不提交凭据、本地配置、会话、日志、构建产物、依赖目录。
- 权限与安全相关逻辑必须 fail-closed，并补测试。

## 已知环境陷阱

- 上游 v0.2.2 的 `packages/workbench/src/ui-avatar.tsx` 有一行是 CRLF，而 `.gitattributes` 强制 LF，检出后该文件永远显示"已修改"，会卡住 checkout / rebase。本地已用 `.git/info/attributes`（不进仓库）对该文件加 `-text` 覆盖；我们的分支里已把那一行改成 LF。
- 仓库路径含非 ASCII 字符；PowerShell 在 GBK 控制台下的输出编码问题已在两处命令前加 UTF-8 前缀修复。

## qoder 扩展导航

这些文件只存在于 `feat/qoder-agent` 分支：

| 作用 | 文件 |
|---|---|
| ACP 运行时（入口） | `packages/agent-host/src/qoder-runtime.ts` |
| 事件归一化 / 模型与思考强度目录 | `packages/agent-host/src/qoder-events.ts`、`packages/agent-host/src/qoder-model-catalog.ts` |
| provider 枚举与接线 | `packages/agent-host/src/profile.ts`、`persistent-runner.ts`、`native-controls.ts`、`model-catalog.ts`、`agent-test-runner.ts`、`swarm-controls.ts` |
| 发现与能力快照 | `packages/coordinator/src/agent-discovery-adapters.ts`、`provider-capabilities.ts`、`agent-discovery*.ts` |
| 契约 | `packages/contracts/src/*`、`packages/swarm/src/contracts.ts`、`packages/teams/src/animation-contracts.ts` |
| 前端 | `packages/workbench/src/lib-agent-providers.ts`、`lib-native-controls.ts`、`ui-native-controls.tsx`、`ui-profile-defaults.tsx`、`member-card-qoder.tsx`、`styles-member-card-qoder.css` |
| 测试 | `tests/qoder-runtime.test.ts`、`tests/qoder-projection.test.ts`、`tests/native-controls-api.test.ts`、`tests/workbench-native-controls.test.ts` |
| 原生接口档案（启动/会话/权限/工具/配置/恢复） | `docs/QODER_NATIVE_INTERFACES.md` |

## 启动

- 桌面版：`dist/native/crossnode-desktop.exe`（正在运行时不要重建 `dist/native` 下的 exe）。
- 浏览器版：`node scripts/workbench.ts`（默认配置）。
