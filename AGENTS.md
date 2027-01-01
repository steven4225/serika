# Serika 开发导航与核心约束

> 本文件每次会话常驻加载，保持在 **80 行以内**；机械可检规则已下沉至 `pnpm verify` 门禁，新增长期约束须先征得用户同意。
> 架构全局见 `docs/architecture-v2.md` 与 `docs/adr/`；涉及权限、沙箱、自主执行、网页抓取、Computer Use、Telegram 信任或回执时先核对 `docs/security-invariants.md`。

## 1. 验证命令路标

- **单测秒级快跑**：`pnpm test:file <测试文件路径>`（自动创建并清理临时隔离 Home，支持 `packages/*/src/*.test.ts`、`apps/desktop/src/**/*.test.ts(x)` 与 `**/*.test.mjs`）。
- **提交前必过门禁**：`pnpm verify`（静态反糊弄测试扫描 + 大文件行数水位锁 + 架构依赖与文档死链检查 + 全仓 TypeScript `typecheck`）。
- **改动业务代码验真**：`pnpm test:prove`（在临时隔离 worktree 中执行旧版回退与改动行代码变异，拦截测 Mock 或未锁住逻辑的假测试）。
- **全量与重档验证**：常规改动只跑 `pnpm verify`、受影响包 `pnpm build` 与定向单测，不跑 Electron 冒烟；触碰数据迁移、权限放宽或未知副作用语义时先停下确认，并在副本演练后跑全量 `pnpm test`。`pnpm --filter @serika/desktop smoke`（仅运行 `task-surface-smoke.mjs`）只在发版或改动打包、preload、IPC、`task-worker` 调度时按需运行；本机常驻日用进程运行时可显式加 `SERIKA_B2_RECORD_CONCURRENT_HOME=1` 记录并发心跳，仍须保证 `violations === 0`。

## 2. 协作流程与停下确认边界

- **分支与一张脸原则**：所有工作从最新 `origin/main` 开干净分支或隔离 worktree，提 PR 到 `main` 由用户合并；不直推 `main`、不强推（回退用 `git revert`），`legacy-main` 只读不碰。一个 PR 只改一个清晰切面，无关缺口记入 `docs/v2-pilot/pending.md`。
- **本机部署与仓库卫生**：单测与破坏负例始终走临时隔离 Home，不直接手改或删 `~/.serika` 数据文件；改动合入 `main` 后默认在空闲时构建发布到本机正式入口（`~/Applications/Serika-releases/` 切流或 `pnpm desktop:upgrade`，保留回滚入口，涉及存储格式升级先备份 `~/.serika`）并做真机实测。不提交日志、截图、`docs/v2-pilot/evidence/**`、密钥、`.env` 或 `evals/inbox/`；付费真实模型调用须先获用户授权，用完即删临时 env。
- **何时必须停下来问**：未经确认的权限放宽、数据格式/迁移、未知副作用与回执/verifier 语义、稳定落盘 hash 或大幅用户可见行为变更；测试或构建失败且查不清原因时直接报告阻塞。新增产品代码超 400 行时在 PR 说明写清职责拆法。

## 3. 架构分层与写码规矩

```text
apps/desktop | apps/cli -> packages/assistant -> packages/ai-sdk-adapter -> packages/core
```

1. **边界与单一真值**：`packages/core` 不依赖 AI SDK adapter、assistant、Electron 或数据库；用户 Home（`~/.serika` 或 `SERIKA_HOME`）与授权项目下的本地 JSON/JSONL 是唯一执行真值（ADR 0001）。
2. **先删后加、只做当前任务**：替换旧实现时同一步删净，不加新旧并存开关或 `legacy`/`compat`/`fallback`；无引用的死代码直接删；不顺手重构或无故升级依赖。
3. **简洁与严格类型**：保持 TypeScript `strict`；只在系统边界（用户输入、文件、模型输出、外部进程）校验一次；不自创常数上限；不建单实现空抽象或 `utils`/`helpers`/`manager` 杂物文件；函数参数超 3 个改用参数对象；不为单案例打关键词补丁；修 bug 先定位触发路径并复现。
4. **产品固定约定**：领域概念统一用 `Thread`（禁用 `Session`）；给模型的时间带本地偏移（如 `+08:00`）精确到分钟；主界面不暴露 UUID/revision 等工程 ID；测试数据由用户在界面撤回，不直接删数据文件。

## 4. 工具副作用与稳定哈希硬底线

- **层级与事务边界（I1–I5）**：`Thread -> Run -> Turn -> Action -> Attempt`（同 `Thread` 最多一个活跃 `Run`）；外部模型与工具调用在事务外运行，调用前落盘意图、结束后落盘结果；审批绑定 Action 且先于 Attempt 落盘，不在审批事务内执行工具。
- **非幂等与未知结果**：适配器默认不隐藏重试；未显式声明幂等的工具一律按非幂等（单次尝试）处理。终态 `Run` 永不回退；派发后结果不明（`TOOL_OUTCOME_UNKNOWN`）绝不伪装为普通失败、取消或超时，也绝不自动重试，必须转入人工核对。
- **稳定内容哈希**：压缩前缀等落盘哈希使用 `@serika/core` 的 `hashCanonicalJson`（RFC 8785 `jcs-sha256:v1`），既有版本输出格式永不改动。

## 5. 测试准则与黄金范本

- **测什么 / 不测什么**：只为副作用不变量、数据迁移、修 bug 复现及有分支的核心逻辑补测试；**必配真实破坏负例**（畸形/截断/越界输入、并发冲突、依赖抛错撞真代码），不写只测 Mock 自己、简单 getter 或纯文案布局的测试。确需调整旧断言或随删功能删测试时，须先确认并在 PR 说明逐条列出。
- **诚实口径**：PR 说明写简明摘要、实测命令与退出码，并标明验证口径（「单元测试 / 假模型脚本 / 浏览器预览 / 真实 Electron / 真实模型」）；远端 CI 为 `disabled_manually` 时须注明。
- **标准范本（写新测试直接对照）**：
  - 运行时与落盘契约：`packages/assistant/src/memory-store.test.ts`（临时目录 + 真模块 + 破坏负例 + 回读磁盘字节）
  - 桌面端纯状态与派发边界：`apps/desktop/src/renderer/src/navigation.test.ts`、`apps/desktop/src/renderer/src/creation-operation.test.ts`（纯 TS 函数直测，零 Electron、零源码正则）
  - 跨进程接线冒烟（仅发版/打包/IPC/worker 改动按需跑）：`apps/desktop/scripts/task-surface-smoke.mjs`
