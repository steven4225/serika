# Serika 架构 v2：现状、边界与演进路线

> 状态：架构重构主干已落地，当前进入**真机稳定日用与交办能力打磨**阶段（基线提交 `ed628db`，2026-12-27）。
> 协作与分支规则见根目录 [AGENTS.md](../AGENTS.md)（从最新 `origin/main` 开分支并提 PR 到 `main`；`legacy-main` 只读不碰；不强推，回退用 `git revert`）。

## 1. 当前架构（以代码为准）

| 层 | 目录 | 当前职责 |
|---|---|---|
| Core | `packages/core` | `Thread -> Run -> Turn -> Action -> Attempt` 类型与生命周期、JSONL transcript 存储、steering、事件、`hashCanonicalJson`（`jcs-sha256:v1`） |
| Loop & Adapter | `packages/ai-sdk-adapter` | `AgentLoop`（`loop.ts` 477 行）、AI SDK 模型执行循环与流式/工具协议转换、Thinking / `reasoning_content` 回放与隔离、wave-bound 只读幂等工具并发（`#223`）、派发后取消/超时统一收口 `TOOL_OUTCOME_UNKNOWN`（`#237`） |
| 助理领域与扩展 | `packages/assistant` | 五层稳定前缀上下文与后台压缩（含边界 `toolCallId` 修复 `#231`、纯自动整理块死循环修复 `#238` 与抽取偏移/重复读错误守卫 `#262`）、30 天模型调用日志与前缀缓存诊断（`#261`）、`backgroundPreset` 后台模型路由与视觉门控（`#270`）、`ExecutionRecordStore` 基于 `node:sqlite` WAL 与 v1 JSON 原子迁移/回滚（`#277`）、v7 `user`/`project` 隔离记忆与终端墓碑回收（`memory-v7-store.ts` 453 行，`#269`）、Dreaming v3 统一可抢占空闲管线（`#276`）、四态 `TaskStore` 与 `WorkTask` 交办/连续干净 `Run` 后缀产物与固定配方复核/前台短回复续做（`#202–#204/#218/#219/#258/#272`）、D10 命令配方与 Seatbelt `recipe_run` 前台自主执行、静态白名单 stdio MCP 与派发前惰性重连（`#229/#270`）、任务级授权复用（`#206`）、Markdown 写作引导（`#265`）、权限与 Seatbelt（含 Darwin `27.x` 兼容 `#260`）/Docker 沙箱、Herdr/Pi 及外部模块、结构化 Home 快照 |
| 终端入口 | `apps/cli` | CLI 与 TUI 入口，仅消费 `@serika/assistant` 公开 API |
| 桌面与常驻 | `apps/desktop` | Electron 主进程（常驻宿主 + 独立后台 worker + Telegram 网关）与 React 渲染层；IPC 转发表 + 手写 runtime store，桌面源码（`apps/desktop/src/`）对 `@serika/assistant` 内部文件零深度引用；统一导航/返回栈/视觉 token/精简 10 项设置、调用日志摘要、记忆页签切换、任务卡片跳转与全局快捷键（`#215/#221/#224/#226/#227/#252–#255/#263/#271`）、Markdown GFM callout 与 diff 高亮（`#266`）、静态白名单 MCP 只读状态页（`#234`）、本机升级/回滚（`#257`）；Telegram 多对话与自然语言对话切换（`#244/#250/#251`）、移动端交互/入站附件/按钮/`unknown` 显式核对解锁、Markdown 渲染与移动端 `WorkTask` 验收/退回/续做闭环（`#211/#213/#225/#264/#268/#273/#275`） |
| Eval | `examples/eval` | v7 记忆、压缩保真度与可靠性离线/真实模型评测套件（含 `core-v7` 混合评测套件 `#256`） |

## 2. 依赖方向与核心边界

```text
apps/desktop ─┐
apps/cli ─────┼─> packages/assistant ─> packages/ai-sdk-adapter ─> packages/core
```

- `packages/core` 不依赖 AI SDK、助理领域、Electron 或任何数据库引擎。
- `packages/ai-sdk-adapter` 封装 AI SDK 的模型执行循环、provider 请求边界与流式/工具协议转换；最小循环暂留在包内，不单独拆 `packages/agent-loop`。`packages/assistant` 仍直接导入 `ai` 的 `tool`、`LanguageModel`、`UIMessage` 等声明与消息类型。
- `packages/assistant` 通过显式公开入口（`.`、`./browser`、`./testing`、`./task-worker-entry`）对外提供能力；桌面源码（`apps/desktop/src/`）与 CLI 源码（`apps/cli/src/`）通过 `package-boundary.test.ts` 锁定零内部深度引用（`apps/desktop/scripts/` 冒烟脚本与 `examples/eval` 仍可使用 `./internal/*`）。
- 桌面渲染层通过结构化事件与快照订阅拿状态，不再解析终端文本流。
- 单一本地真值：用户级 home（`~/.serika` 或显式 `SERIKA_HOME`）与授权项目工作区下的 JSON/JSONL 文件是唯一本地真值；[ADR 0001](adr/0001-remove-durable-orchestrator-and-postgres.md) 已移除 PostgreSQL durable 编排器，不引入第二执行真值。

## 3. 长期不动的核心底线

- **工具副作用不变量（I1–I5）**：未知外部效果绝不伪装为普通失败、取消或超时；非幂等工具不自动重试，进入显式核对；审批先于执行持久化；只读工具并发严格限定在同时满足 `risk === "read"`、显式声明 `idempotent === true`、未标记 `serial === true`，且本次调用在 `onlyAutoApprove: true` 下自动获准的连续波次内（无挂起 steering、未被取代），并按原调用顺序提交回执、事件与 `afterToolCall`。
- **回执与 verifier 真相**：完成判定依据宿主落盘回执与结单前必需产物复核，不以模型自述或派发返回冒充成功。
- **v7 记忆语义**：仅用户原话（含严格校验的相邻确认式来源）可作事实来源；`uncertain` 原话保留；支持撤回与隐私排除；`user`/`project` 作用域隔离；记忆不授予任何工具权限。
- **权限边界**：外部能力、目录授权、自主执行、Telegram 信任与 Computer Use 改动须先对照 [安全、权限与副作用硬底线](security-invariants.md)。
- **持久化兼容**：`jcs-sha256:v1` 稳定内容 hash 输出格式不变；数据格式变更采用一次性副本迁移并保留旧备份。

## 4. 演进路线与当前状态

| 阶段 | 内容 | 状态 | 关键交付 / 依据 |
|---|---|---|---|
| 0–2 | 改名 Serika、移除 durable/postgres、清理冗余审核/开关、`loop.ts` 瘦身与 `afterToolCall` hook | **已完成** | `loop.ts` 963 → 477 行（当前） |
| 3 | 拆出 `packages/assistant` 与 `apps/cli`、权限扩展与记住选择、上下文组装器、模块声明化、IPC 转发表、结构化 Home/事件、拆 `App.tsx` 与 runtime store | **已完成** | 桌面源码内部深引 45 → 0 |
| 4 | 上下文与记忆 0–7 步：五层稳定前缀、30 天调用日志、后台抽取与确认式来源、精简摘要与不可模糊清单、后台分块压缩与隐私排除、迁移与旧结构清理 | **已完成** | `packages/assistant` Memory v7 实现与迁移脚本 |
| 4.5 | 用户级 home（`~/.serika`）、项目层、授权目录列表、v7 `user`/`project` 记忆隔离、macOS Seatbelt 默认断网沙箱与日用切换；Linux bubblewrap、S2 域名联网/包管理器兼容、S3 删除 Docker 暂缓 | **基础已交付，沙箱剩余项暂缓** | 见 [待处理事项](v2-pilot/pending.md) |
| 5 | SQLite（`node:sqlite`）存储迁移 | **执行记录已落地，其余触发式** | `ExecutionRecordStore` 已迁移至 `node:sqlite` WAL（含 v1 JSON 迁移/回滚/备份，`#277`）；其余 `data/*.json` 仅在 > 100 MiB、锁冲突或需跨文件事务时重估 |
| 6 | 任务重做：四态 `TaskStore`（6a）、保存式 `work_task_create`（6b）、任务面隔离验收（6c）、保存前必需/可选验收展示、结单前产物复核与 `./` 路径对齐、任务级授权复用与 `在等你` 提示 | **主干已完成** | `#202/#203/#204/#206/#218/#219` |
| 日用打磨与工程门禁 | 模型层解封、静态白名单 stdio MCP（5A/5B）与惰性重连、全量测试清零、压缩边界与非幂等收口、隔离测试与反糊弄/变异门禁、`AGENTS.md` 与轻量文档重写、仓库瘦身、TG 多对话/附件/Markdown/移动端 `WorkTask` 闭环、桌面视觉/设置/快捷操作收口、`core-v7` 评测、本机升级/回滚、`#195` 短回复续做、D10 命令配方与 Seatbelt `recipe_run` 前台自主执行、Seatbelt Darwin `27.x`、30 天调用日志诊断、`backgroundPreset` 与视觉门控、`WorkTask` 连续干净 `Run` 后缀复核 | **主干已落地** | `#211–#277`、`apps/desktop/scripts/install-local.mjs` |
| 7 | 统一后台沉淀管线 + Dreaming v3（自动记忆整理与方法提炼合为单条可抢占空闲管线） | **主干已完成** | `#276`（v3 存储、失败封口与可抢占空闲 runner） |

### 当前焦点与下一步（2026-12）

1. **已完成主干收口**：`#211–#277` 均已合并进 `main`，在 `#211–#264` 基础上进一步完成了 Markdown 与轻量文档重写（`#265–#268`）、v7 记忆墓碑回收（`#269`）、`backgroundPreset` 与视觉门控及 MCP 派发前惰性重连（`#270`）、桌面 UX 收口（`#271`）、`WorkTask` 连续干净 `Run` 后缀与固定配方复核（`#272`）、Telegram 移动端 `WorkTask` 验收/退回/续做与错误收口（`#273/#275`）、运行层/worker/门禁打磨（`#274`）、Dreaming v3 统一可抢占空闲管线（`#276`）、`ExecutionRecordStore` `node:sqlite` WAL 迁移（`#277`）以及 Seatbelt `recipe_run` 前台自主执行。
2. **真机切版与 Seatbelt 兼容跟进**：使用 `pnpm desktop:upgrade` / `pnpm desktop:rollback` 完成本机日用切版与回滚验证，并持续观察 macOS Darwin `27.x` 内核上的 Seatbelt 兼容性。
3. **持续打磨与后续路线**：用 `core-v7` 混合评测套件与真机日用回执持续验证记忆抽取、压缩、交办闭环和桌面体验；暂缓项统一追踪于 [v2-pilot/pending.md](v2-pilot/pending.md)。

## 4.2 未来：群聊 bot（独立线）

主线只服务本机个人助手。群聊 bot 未来另开独立应用（如 `apps/group-bot`）与独立进程/home/数据，不与私人助手共享记忆、文件或凭据。主线已交付并持续用测试守住以下三条隔离边界：

- **A1**：助理核心可多次组装、无进程级全局状态（数据目录、模型、扩展全由装配方传入）。
- **A2**：工具均为可选扩展，未装配不加载、不注册。
- **A3**：home 路径可配置（`--home` / `SERIKA_HOME`），默认 `~/.serika`。

## 4.3 Shell 沙箱现状与边界

- **macOS Seatbelt（`sandbox-exec`）**：已落地为桌面/TG 自主执行的默认命令沙箱——仅授权目录与私密临时目录可写，拒绝读取凭据与敏感路径，当前默认断网（已放行 Darwin `27.x` 内核小版本）。
- **Host Shell 与 Docker**：非自主模式下保留 host Shell 显式确认与当前任务同工作目录复用（`#206/#209`）；Docker 沙箱在两平台系统级后端验收前继续保留。
- **暂缓项**：Linux bubblewrap、S2 按域名联网与 `npm`/`pnpm` 兼容性、S3 删除 Docker 全部暂缓，见 [待处理事项](v2-pilot/pending.md)。
- **边界**：沙箱只管 Shell；Todoist、Telegram、记忆写入、`web_fetch` 与 Computer 工具继续由各自审批与白名单边界控制。

## 4.4 历史归档与试点溯源

2026-10-24 旧 `main` 存档为 `legacy-main`（标签 `legacy-main-final`），`experiment/architecture-v2` 改名为 `main`。早先分步试点报告与批次文档已从工作树清退，如需核查历史设计、旧路径/哈希基线或验证脚本演进，请通过 Git 历史及 `v2-release-1`–`v2-release-4` 标签查阅。

## 5. 度量对比（重构前 `c594574` → 当前 `ed628db`）

| 指标 | 重构前（`c594574`） | 当前（`ed628db`） |
|---|---|---|
| `packages/core/src` 源码 / 测试行数 | 约 5.6k（含 durable 3,926） | 1,536 / 703 |
| `packages/postgres` | 1,832（未使用） | 已移除 |
| `packages/ai-sdk-adapter/src` 源码 / 测试（`loop.ts`） | `loop.ts` 963 行 | 1,211 / 1,162（`loop.ts` **477 行**） |
| `packages/assistant/src`（原 `examples/cli`）源码 / 测试 | 33.5k / 41.4k | 29,468 / 11,155 |
| `apps/cli/src` 源码 / 测试 | 混在 `examples/cli` | 631 / 1,039 |
| `apps/desktop/src` 源码 / 测试 | 18.0k / 13.3k | 19,679 / 7,970 |
| `assistant-controller.ts` / `app.ts` / 记忆存储 | 1,849 / 1,657 / 2,003（`memory-store.ts`） | **892** / **1,047** / **453**（`memory-v7-store.ts`） |
| `App.tsx` | 1,324 行（65 个 `useState`） | **759 行** |
| 桌面源码（`apps/desktop/src/`）深度引用内部 `dist/*.js` 模块数 | 45 | **0** |
| `AGENTS.md` 体积 | 58 KB | **43 行**（`<= 80` 行 / `<= 8 KiB` 门禁受控） |
