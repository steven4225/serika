# Serika

面向本机真实日用的个人助理单仓应用，聚焦真实项目交办闭环、桌面端体验、模型层能力与 Telegram 实战化。

TypeScript + Node.js（pnpm workspace）构建，桌面、CLI/TUI、Telegram 网关与后台 worker 共用同一套 `AgentLoop`（`packages/ai-sdk-adapter`），不引入第二执行循环或数据库服务。

## 核心特性

| 领域 | 当前能力 |
|---|---|
| `WorkTask` 交办与证据复核 | 四态 `TaskStore`、对话创建 `work_task_create`、前台交办短回复续做、任务级授权复用，结单前按完整工具回执与磁盘字节/SHA-256 复核产物与测试结果 |
| 上下文与 Memory v7 | 五层稳定前缀上下文与后台分块压缩（`jcs-sha256:v1` 稳定前缀哈希）、30 天模型调用日志与前缀缓存诊断；`user`/`project` 隔离记忆，校验用户原话来源、支持撤回与隐私排除 |
| 桌面 / 常驻 / Telegram 双入口 | Electron 桌面端 + 本机常驻宿主与后台 worker；Telegram 私聊支持多对话切换、附件与交互按钮，桌面与 Telegram 自主授权严格隔离 |
| 沙箱、配方与 MCP | macOS Seatbelt 默认断网沙箱与显式 Docker 沙箱（不可用不静默回退宿主）；D10 命令配方与无变化静默提醒过滤；静态白名单 stdio MCP（默认关闭、逐次边界控制） |
| 副作用不变量（`I1–I5`） | 遵循 `Thread -> Run -> Turn -> Action -> Attempt`；外部调用在事务外运行，审批先于执行落盘，非幂等工具派发后结果不明统一收口 `TOOL_OUTCOME_UNKNOWN`，绝不自动重试 |

## 架构分层

```text
apps/desktop ─┐
apps/cli ─────┼─> packages/assistant ─> packages/ai-sdk-adapter ─> packages/core
```

- `packages/core`：领域类型、生命周期、JSONL transcript 存储、steering、事件与 `hashCanonicalJson`（`jcs-sha256:v1`），不依赖 AI SDK、助理领域、Electron 或数据库。
- `packages/ai-sdk-adapter`：`AgentLoop`（封装 `streamText`）、流式/工具协议转换、Thinking / `reasoning_content` 隔离与波次只读幂等工具并发。
- `packages/assistant`：助理控制器、五层前缀上下文、Memory v7、`WorkTask`、权限与沙箱、模型预设、命令配方、stdio MCP、Herdr/Pi 及外部模块。
- `apps/cli`：CLI / TUI 入口，仅消费 `@serika/assistant` 公开 API。
- `apps/desktop`：Electron 主进程（常驻宿主、后台 worker、Telegram 网关）与 React 渲染层，源码对 `@serika/assistant` 内部文件零深度引用。
- `examples/eval`：`core-v7` 混合评测、连续压缩保真度与离线/真实模型回归套件。

## 快速开始与验证

要求 Node >= 22.12.0（pnpm 工具链版本以 `packageManager` 为准，当前 `pnpm@11.9.0`）：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm verify
```

常用命令（均可在根目录运行）：

| 命令 | 用途 |
|---|---|
| `pnpm install --frozen-lockfile` | 按锁文件安装全部 workspace 依赖 |
| `pnpm build` | 按 Runtime → Electron 顺序全仓构建（仅后端用 `pnpm build:runtime`） |
| `pnpm verify` | 提交前必过门禁：静态检查、大文件行数水位、架构依赖与文档死链、全仓 `typecheck` |
| `pnpm test:file <path>` | 单测秒级快跑（自动创建并清理临时隔离 Home） |
| `pnpm test:prove` | 在临时隔离 worktree 执行回退与变异验真，拦截无效测试 |
| `SERIKA_TEST_HOME="$(mktemp -d)" pnpm test` | 隔离环境下运行 Runtime 与桌面端全量测试 |
| `pnpm desktop:dev` | 启动桌面端开发模式（未配真实模型时显示 mock 警告） |
| `pnpm desktop:daily` | 启动真实模型日用桌面入口（默认读取根目录未提交的 `.env`，拒绝 mock） |
| `pnpm desktop:upgrade` | 构建校验、保留上一版有效回退指针并在空闲时平滑停启已注册常驻服务 |
| `pnpm desktop:rollback` | 显式回滚到上一版有效本机入口并重载已注册服务（不回滚用户数据） |
| `pnpm --filter @serika/desktop smoke` | 发版或改动打包/IPC/worker 时按需运行单入口 Electron 接线冒烟（`task-surface-smoke.mjs`） |
| `pnpm eval` | 运行免费离线评测套件（结果写入 `examples/eval/results/`，不提交 Git） |
| `pnpm tui` | 启动终端精简 TUI（默认示例可先跑 `pnpm demo`） |

> [!IMPORTANT]
> **本地真值与安全底线**
>
> - 用户级 home（`~/.serika` 或显式 `SERIKA_HOME`）与授权项目工作区下的 JSON/JSONL 文件是唯一执行真值（ADR 0001 已移除 PostgreSQL durable 编排器）。
> - 开发与测试期间严禁修改真实 `~/.serika` 或重启用户日用进程；所有自动测试必须使用临时隔离 `SERIKA_TEST_HOME`。
> - 密钥仅通过根目录未提交的 `.env` 或绝对路径 `RUNLOOM_ENV_FILE` 注入，不写入 Git 或工作区。
> - 非幂等工具派发后遭遇取消、超时或断线一律收口 `TOOL_OUTCOME_UNKNOWN`，进入人工核对，绝不自动重试或伪装为普通失败。

## 模型与配置说明

支持 `mock`（默认开发/测试）、`command-code`、`deepseek` 与 `minimax-m3` 等模型模式；通过外部可信环境文件传入 `RUNLOOM_MODEL` 与对应 API Key（例如 `COMMAND_CODE_API_KEY`、`DEEPSEEK_API_KEY`、`MINIMAX_API_KEY`）。无密钥启动配置示例见 [docs/daily.example.json](docs/daily.example.json)。

## 文档导航

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 常驻开发导航、协作边界、写码规矩与验证门槛 |
| [docs/architecture-v2.md](docs/architecture-v2.md) | 架构现状、分层边界、演进路线与源码度量 |
| [docs/security-invariants.md](docs/security-invariants.md) | 权限来源、双通道自主隔离、沙箱、网页/RSS、Computer Use 与副作用硬底线 |
| [docs/INDEX.md](docs/INDEX.md) | 现行文档总索引 |
| [apps/desktop/README.md](apps/desktop/README.md) | 桌面端开发预览、日用常驻、平滑升级/回滚、Telegram 与故障恢复 |
| [examples/eval/README.md](examples/eval/README.md) | `core-v7`、连续压缩保真度与离线/真实模型评测说明 |
