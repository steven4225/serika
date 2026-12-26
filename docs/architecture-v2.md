# Serika 架构 v2：现状、边界与演进路线

> 状态：架构重构主干已落地，当前进入**真机稳定日用与交办能力打磨**阶段（基线提交 `bc14db0`，2026-12-03）。本文取代 `docs/architecture-v0.md`。
> 协作与分支规则见根目录 `AGENTS.md`（从最新 `origin/main` 开分支并提 PR 到 `main`；`legacy-main` 只读不碰；不强推，回退用 `git revert`）。

## 1. 当前架构（以代码为准）

| 层 | 目录 | 当前职责 |
|---|---|---|
| Core | `packages/core` | `Thread -> Run -> Turn -> Action -> Attempt` 类型与生命周期、JSONL transcript 存储、steering、事件、`hashCanonicalJson`（`jcs-sha256:v1`） |
| Loop & Adapter | `packages/ai-sdk-adapter` | `AgentLoop`（`loop.ts` 439 行）、AI SDK 模型执行循环与流式/工具协议转换、Thinking / `reasoning_content` 回放与隔离、wave-bound 只读幂等工具并发（`#223`） |
| 助理领域与扩展 | `packages/assistant` | 五层稳定前缀上下文与后台压缩、v7 `user`/`project` 隔离记忆（`memory-v7-store.ts` 423 行）与失败落盘、四态 `TaskStore` 与 `WorkTask` 交办/产物复核（`#202–#204/#218/#219`）、任务级授权复用（`task-trust`，`#206`）、模型预设、权限与 Seatbelt/Docker 沙箱、Herdr/Pi 及外部模块、结构化 Home 快照 |
| 终端入口 | `apps/cli` | CLI 与 TUI 入口，仅消费 `@serika/assistant` 公开 API |
| 桌面与常驻 | `apps/desktop` | Electron 主进程（常驻宿主 + 独立后台 worker + Telegram 网关）与 React 渲染层；IPC 转发表 + 手写 runtime store，桌面源码（`apps/desktop/src/`）对 `@serika/assistant` 内部文件零深度引用；统一导航/设置/柔暖控件、原生目录选择、空闲模型切换、忙时只读浏览与番茄钟（`#215/#221/#224/#226/#227`）；Telegram 转发纯文本/非文本提示/目录授权卡/任务按钮与 `unknown` 显式核对解锁（`#211/#213/#225`） |
| Eval | `examples/eval` | v7 记忆、压缩保真度与可靠性离线/真实模型评测套件 |

## 2. 依赖方向与核心边界

```text
apps/desktop ─┐
apps/cli ─────┼─> packages/assistant ─> packages/ai-sdk-adapter ─> packages/core
```

- `packages/core` 不依赖 AI SDK、助理领域、Electron 或任何数据库引擎。
- `packages/ai-sdk-adapter` 封装 AI SDK 的模型执行循环、provider 请求边界与流式/工具协议转换；最小循环暂留在包内，不单独拆 `packages/agent-loop`。`packages/assistant` 仍直接导入 `ai` 的 `tool`、`LanguageModel`、`UIMessage` 等声明与消息类型。
- `packages/assistant` 通过显式公开入口（`.`、`./browser`、`./testing`、`./task-worker-entry`）对外提供能力；桌面源码（`apps/desktop/src/`）与 CLI 源码（`apps/cli/src/`）通过 `package-boundary.test.ts` 锁定零内部深度引用（`apps/desktop/scripts/` 冒烟脚本与 `examples/eval` 仍可使用 `./internal/*`）。
- 桌面渲染层通过结构化事件与快照订阅拿状态，不再解析终端文本流。
- 单一本地真值：用户级 home（`~/.serika` 或显式 `SERIKA_HOME`）与授权项目工作区下的 JSON/JSONL 文件是唯一本地真值；ADR 0001 已移除 PostgreSQL durable 编排器，不引入第二执行真值。

## 3. 长期不动的核心底线

- **工具副作用不变量（I1–I5）**：未知外部效果绝不伪装为普通失败、取消或超时；非幂等工具不自动重试，进入显式核对；审批先于执行持久化；只读工具并发严格限定在同时满足 `risk === "read"`、显式声明 `idempotent === true`、未标记 `serial === true`，且本次调用在 `onlyAutoApprove: true` 下自动获准的连续波次内（无挂起 steering、未被取代），并按原调用顺序提交回执、事件与 `afterToolCall`。
- **回执与 verifier 真相**：完成判定依据宿主落盘回执与结单前必需产物复核，不以模型自述或派发返回冒充成功。
- **v7 记忆语义**：仅用户原话（含严格校验的相邻确认式来源）可作事实来源；`uncertain` 原话保留；支持撤回与隐私排除；`user`/`project` 作用域隔离；记忆不授予任何工具权限。详见 `docs/context-memory-refactor-plan.md`。
- **权限边界**：外部能力、目录授权、自主执行、Telegram 信任与 Computer Use 改动须先对照 [安全、权限与副作用硬底线](security-invariants.md)。
- **持久化兼容**：`jcs-sha256:v1` 稳定内容 hash 输出格式不变；数据格式变更采用一次性副本迁移并保留旧备份。

## 4. 演进路线与当前状态

| 阶段 | 内容 | 状态 | 关键交付 / 依据 |
|---|---|---|---|
| 0–2 | 改名 Serika、移除 durable/postgres、清理冗余审核/开关、`loop.ts` 瘦身与 `afterToolCall` hook | **已完成** | `loop.ts` 963 → 439 行 |
| 3 | 拆出 `packages/assistant` 与 `apps/cli`、权限扩展与记住选择、上下文组装器、模块声明化、IPC 转发表、结构化 Home/事件、拆 `App.tsx` 与 runtime store | **已完成** | 桌面源码内部深引 45 → 0；`docs/v2-pilot/review.md` |
| 4 | 上下文与记忆 0–7 步：五层稳定前缀、30 天调用日志、后台抽取与确认式来源、精简摘要与不可模糊清单、后台分块压缩与隐私排除、迁移与旧结构清理 | **已完成** | `docs/context-memory-refactor-plan.md`、`docs/v2-pilot/cm-step0..7.md` |
| 4.5 | 用户级 home（`~/.serika`）、项目层、授权目录列表、v7 `user`/`project` 记忆隔离、macOS Seatbelt 默认断网沙箱与日用切换；Linux bubblewrap、S2 域名联网/包管理器兼容、S3 删除 Docker 暂缓 | **基础已交付，沙箱剩余项暂缓** | `docs/architecture-v2-step4.5-plan.md`、`docs/v2-pilot/release-3.md` |
| 5 | SQLite（`node:sqlite`）存储迁移 | **触发式暂缓** | 仅当日志 > 100 MiB、出现锁冲突或需跨文件事务时重估 |
| 6 | 任务重做：四态 `TaskStore`（6a）、保存式 `work_task_create`（6b）、任务面隔离验收（6c）、保存前必需/可选验收展示、结单前产物复核与 `./` 路径对齐、任务级授权复用与 `在等你` 提示 | **主干已完成** | `#202/#203/#204/#206/#218/#219`、`docs/architecture-v2-step6-task-draft.md` |
| 日用打磨 | 模型层解封（Thinking/`reasoning_content` 回放、多模型预设与桌面切换、只读工具并发）；桌面交互与设置视觉文案收口（导航、原生目录选择、快切对话、粘贴截图、代码高亮、统一控件与忙时只读）；Telegram 实战化（超时续期、目录授权引导、转发纯文本、非文本提示、任务按钮与 `unknown` 解锁）；本机日用一键升级/回滚与常驻服务忙时拒停平滑重载脚本固化（`pnpm desktop:upgrade` / `pnpm desktop:rollback`） | **主干已落地** | `#211/#213/#214/#215/#217/#221/#223/#224/#225/#226/#227`、`apps/desktop/scripts/install-local.mjs` |
| 7 | 统一后台沉淀管线 + Dreaming（自动记忆整理与方法提炼合为单条可抢占空闲管线） | **待排期** | 待新版真机稳跑并攒够真实任务回执后启动 |

### 当前焦点与下一步（2026-12）

1. **收尾全量测试与本机日用切版**：本机一键升级与回滚脚本已固化（`pnpm desktop:upgrade` / `pnpm desktop:rollback`，覆盖构建与签名完整性校验、上一版有效 bundle 回退指针保留及常驻 `resident` / `task-worker` 忙时拒停与平滑停启核对）；继续处理挂起中的全量测试清零收口（如 PR `#220` 里的四态 RSS 恢复修复与基线断言对齐），并由用户在终端把 Mac 实际日用进程切到最新 `main`。
2. **排查长对话隐形雷**：核实并修复 `examples/eval/README.md` 实测暴露的「压缩遮蔽边界重复 `toolCallId` 触发供应商 400」问题。
3. **打通完整交办与首个固定安排（`#195`）**：真机跑通“中途需要用户拍板 → 短回复无缝续做到结单”，并落地第一个有变化才提醒的真实定时汇总（结构化基线 diff）。
4. **后续按价值依次推进**：能力脚本登记与复用（`#163 D10`）→ 第 7 步统一后台沉淀与 Dreaming。多通道/多 Bot（`#186`）、飞书（`#178`）、QQ 群（`#179`）、4.5 沙箱剩余项与 SQLite 继续暂缓，避免分散主线精力。

## 4.2 未来：群聊 bot（独立线）

主线只服务本机个人助手。群聊 bot 未来另开独立应用（如 `apps/group-bot`）与独立进程/home/数据，不与私人助手共享记忆、文件或凭据。主线已交付并持续用测试守住以下三条隔离边界：

- **A1**：助理核心可多次组装、无进程级全局状态（数据目录、模型、扩展全由装配方传入）。
- **A2**：工具均为可选扩展，未装配不加载、不注册。
- **A3**：home 路径可配置（`--home` / `SERIKA_HOME`），默认 `~/.serika`。

## 4.3 Shell 沙箱现状与边界

- **macOS Seatbelt（`sandbox-exec`）**：已落地为桌面/TG 自主执行的默认命令沙箱——仅授权目录与私密临时目录可写，拒绝读取凭据与敏感路径，当前默认断网。
- **Host Shell 与 Docker**：非自主模式下保留 host Shell 显式确认与当前任务同工作目录复用（`#206/#209`）；Docker 沙箱在两平台系统级后端验收前继续保留。
- **暂缓项**：Linux bubblewrap、S2 按域名联网与 `npm`/`pnpm` 兼容性、S3 删除 Docker 全部暂缓，详细设计保留在 `docs/architecture-v2-step4.5-plan.md`。
- **边界**：沙箱只管 Shell；Todoist、Telegram、记忆写入、`web_fetch` 与 Computer 工具继续由各自审批与白名单边界控制。

## 4.4 本轮：装配集中化试点（基线 `9fa8678`）

该试点（第 0–4 步、D1、D2、跨模块接口、状态事件、拆 `App.tsx`、RunContext 第一阶段）已全部收口，各分步验收细节保留在 `docs/v2-pilot/`（`paths.md`、`hashes.md`、`receipt-invariants.md`、`todoist.md`、`review.md`、`cross-module.md`、`state-events.md`、`app-split.md`、`run-context.md`、`desktop-store.md`）。

2026-10-24 旧 `main` 存档为 `legacy-main`（标签 `legacy-main-final`），`experiment/architecture-v2` 改名为 `main`。以下旧冻结验证脚本改名后不再运行，仅作历史存档：

- `examples/eval/cm-step6-live.mjs`
- `packages/assistant/scripts/cm-step6-verify.mjs`
- `packages/assistant/scripts/v2-round1-verify.mjs`
- `packages/assistant/scripts/v2-round2-verify.mjs`
- `packages/assistant/scripts/v2-round3-verify.mjs`

## 5. 度量对比（重构前 `c594574` → 当前 `bc14db0`）

| 指标 | 重构前（`c594574`） | 当前（`bc14db0`） |
|---|---|---|
| `packages/core` 源码 / 测试行数 | 约 5.6k（含 durable 3,926） | 1,806 / 1,687 |
| `packages/postgres` | 1,832（未使用） | 已移除 |
| `packages/ai-sdk-adapter` 源码 / 测试（`loop.ts`） | `loop.ts` 963 行 | 1,334 / 3,524（`loop.ts` **439 行**） |
| `packages/assistant`（原 `examples/cli`）源码 / 测试 | 33.5k / 41.4k | 32,177 / 28,427 |
| `apps/cli` 源码 / 测试 | 混在 `examples/cli` | 954 / 4,523 |
| `apps/desktop` 源码 / 测试 | 18.0k / 13.3k | 17,790 / 14,580 |
| `assistant-controller.ts` / `app.ts` / 记忆存储 | 1,849 / 1,657 / 2,003（`memory-store.ts`） | **921** / **1,134** / **423**（`memory-v7-store.ts`） |
| `App.tsx` | 1,324 行（65 个 `useState`） | **763 行** |
| 桌面源码（`apps/desktop/src/`）深度引用内部 `dist/*.js` 模块数 | 45 | **0** |
| `AGENTS.md` 体积 | 58 KB | **9.0 KB** |
