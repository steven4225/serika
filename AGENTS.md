# Serika 开发约束

> 这份文件每次都会加载，只放长期有效、每条不超过 3 行的约束，不是变更日志，全文控制在 14 KB 以内；新增长期约束先征得用户同意。
> 旧版细则在 `docs/legacy/agents-constraints-2026-10-20.md`，改权限、沙箱、自主执行、网页抓取、Computer Use、回执或 TG 信任相关代码前先查对应条目。

## 1. 当前目标与协作流程

- 目标：把 Serika 打磨成真机稳定日用的个人助理，聚焦真实项目交办闭环、桌面端体验、模型层能力与 Telegram 实战化。整体结构见 `docs/architecture-v2.md`，决策见 `docs/adr/`。
- 分支与 PR：所有新工作从最新 `origin/main` 开干净分支或隔离 worktree，开 PR 到 `main` 由用户合并；不直接推送 `main`；不强推，回退用 `git revert`；`legacy-main` 是只读存档，不修改、不合并、不移植。
- 一张脸原则：一个 PR 只改一个清晰切面（如桌面前端、模型/运行层、Telegram 网关或文档），不交跨链大合订；未完成的在合并前收齐，避免合并后 48 小时内为同一主题连环开 fix PR。
- 日用保护：真实 `~/.serika` 只读，不重启用户正在运行的日用进程；任何数据迁移只在副本上验证。

## 2. 什么时候必须停下来问

- 未经用户确认的权限放宽、数据格式/迁移、未知副作用语义、回执/verifier、落盘 hash 或大幅用户可见行为改动。
- 测试或构建失败且自己查不清原因时，报告具体阻塞，不带病进入下一步。
- 其余情况按判断直接做完并在 PR 说明写清依据：无入口、界面和测试引用的死代码直接删；文档与代码不符按代码改文档（权限、审批、沙箱出现两套规则冲突时必须停）；无关缺口记入 `docs/v2-pilot/pending.md`，不顺手扩范围。
- 新增产品代码超过 400 行时在 PR 说明里写清拆法；不要提交“加演示代码、下一次再撤掉”的来回。

## 3. 写代码的规矩

1. **先删后加。** 新路径替换旧路径时，旧路径在同一步删掉。不加 `enabled` 开关让新旧并存，不留 `legacy` / `compat` / `fallback` / `V2` 并行实现，不写“以后再删”。
2. **只在边界校验一次。** 用户输入、文件读入、模型输出、外部进程是边界；内部函数之间不重复校验。不为不可能的状态写分支，遇到就直接抛错。
3. **不自创上限。** 新的大小、条数、时间上限必须来自计划或现有配置，不随手写 1 KiB、2 KiB、8 条这类常数。
4. **不加空抽象。** 只有一个实现的接口、工厂、注册表不建。不建 `utils` / `helpers` / `common` / `manager` 这类杂物文件。新文件要能用一句话说清职责。
5. **不往大文件里堆。** `AssistantController`、`app.ts`、`App.tsx` 不再增加新逻辑，新逻辑放进所属模块。函数参数超过 3 个改用参数对象。
6. **不打补丁规则。** 不为单个失败案例加话题、关键词或句式规则。失败了就改提示词或参数，并写进 PR 说明。
7. **一个概念一个名字。** 不造近义词，领域里用 `Thread`，不用 `Session`。
8. **注释只写“为什么”。** 不复述代码，不写“这不是 X、不意味着 Y、不保证 Z”这类免责声明。
9. **只做当前任务。** 不顺手重构，不无故升级依赖，不为未来假设提前建 schema、接口或配置项。
10. **保持 TypeScript strict。** 领域类型不依赖 AI SDK、数据库和传输层对象。
11. **修 bug 先复现。** 先找到实际触发路径（文件:行号）并复现，分清真 bug 还是界面残留再修；复现不了的不修。
12. **查旧约束有触发条件。** 改权限、审批、Shell / Docker 沙箱、网页抓取、Computer Use、自主执行、TG 信任时，先查 `docs/legacy/agents-constraints-2026-10-20.md` 对应条目并在 PR 说明注明。

## 4. 测试与验证（分轻重两档）

**只在这几种情况新增测试：**

- 回执、verifier、工具副作用不变量（I1–I5）；
- 数据迁移和格式版本；
- 修 bug：一条能复现的用例；
- 有分支的核心逻辑（如请求组装、阈值计算、来源校验）：一个正常用例，加一到两个关键边界。

**不写：** 逐个配置字段/文案/界面布局/简单 getter 的测试；只验证 mock 自己的测试；同一逻辑的排列组合；未改锁或持久化时的并发/崩溃恢复用例。

**通用红线：**

- **不许靠改断言、删测试、跳过测试凑绿**，也不改历史分数和快照。确需随产品行为调整的，在 PR 说明逐条列出：测试名、旧断言、为什么旧行为是错的；删功能时同步删测试并逐个列出。
- **必测“搞破坏输入”**：凡涉及边界校验、协议/文件解析、并发或状态机的改动，除正常路径外必须配真实破坏负例（畸形/截断/越界/恶意输入、乱序或重复触发、依赖抛错），拿真坏数据撞真代码，不用 mock 绕过校验层。
- **禁弱断言与源码正则凑数**：断言必须锁定可观测副作用与不变量（未写盘、未重放、状态未漂移、错误准确暴露），不再新增 `readAppSource()` 源码正则或只验 `assert.ok` 的虚弱断言。
- **隔离测试环境**：所有测试必须使用新建临时 `SERIKA_TEST_HOME`（测完清理），不碰 `~/.serika`；本机常驻进程运行时可用 `SERIKA_B2_RECORD_CONCURRENT_HOME=1` 记录心跳并发，仍须保证 `violations === 0`。
- **诚实口径**：每个验证结论标明「真实 Electron / 真实模型 / 假模型脚本 / 浏览器预览 / 单元测试」；假模型和浏览器预览不得写成“通过真机验收”；远端 CI 为 `disabled_manually` 时必须在 PR 说明写明。
- **不进 git**：不提交证据目录（`docs/v2-pilot/evidence/**`）、原始日志/截图、密钥、`.env`、日用配置副本、生成物与 `evals/inbox/`；截图不拍配置/设置页。
- **真实模型调用**：计费调用须先获用户授权，仅使用从 `~/.serika-test.env` 复制的临时 env 文件，用完即删。

**两档验证门槛：**

- **常规档（默认：修 bug / UI 迭代 / 模型与 TG 能力改进）**：跑 `pnpm typecheck`、受影响包构建及定向测试（改 UI 或装配文本时按需补桌面测试/快照）；PR 说明写简明改动摘要、实测命令与退出码，不再强制在 `docs/v2-pilot/` 写长报告。
- **重档（仅触碰数据迁移、权限放宽、未知副作用/回执语义时）**：先停下确认方案；在隔离副本演练迁移与回滚，跑全量 `pnpm test` 及 `pnpm --filter @serika/desktop smoke`（构建后真实 Electron + 原 preload/IPC，干净工作区），涉及上下文容量时覆盖 32K 与大窗口两档。

## 5. 固定的产品约定

- 给模型的时间用用户本地时间，带 `+08:00` 偏移，精确到分钟。
- 主界面不出现 UUID、revision 这类工程 ID；需要时放进诊断或详情。
- 测试数据由用户在界面上撤回，不能直接删数据文件。

## Terminology and architecture

- The project name is Serika.
- Core domain language uses `Thread`; do not introduce `Session` as an alias.
- Current architecture and refactor boundaries: `docs/architecture-v2.md`. Architecture decisions: `docs/adr/`.
- Preserve this dependency direction:

  ```text
  apps/desktop -> packages/assistant (assistant domain + controller) -> packages/ai-sdk-adapter -> packages/core
  ```

- `packages/core` must not import the AI SDK adapter, the assistant domain, Electron or any storage engine.
- Local JSON/JSONL files under user home (`~/.serika` or explicit `SERIKA_HOME`, plus authorized project workspaces) are the single local source of truth. The former PostgreSQL durable orchestrator was removed (ADR 0001); do not reintroduce a second source of execution truth.

## Tool side-effect invariants

- The identity hierarchy is `Thread -> Run -> Turn -> Action -> Attempt`; an Approval binds to a Tool Action.
- A Thread has at most one active Run in the MVP.
- Each external effect is represented by one Action; each real invocation is represented by a new persisted Attempt.
- External model and tool calls run outside database transactions. Persist intent before the call and persist its resolution in a new short transaction afterward.
- AI SDK and Tool adapters do not retry tools or hide retries by default. The interactive TUI may explicitly opt into bounded model-request retries for a still-empty step; The Runtime remains the owner of external-effect retry policy and every real invocation must remain auditable.
- A tool without an explicit replay-safety classification is treated as non-idempotent and defaults to one attempt.
- Never automatically retry a non-idempotent tool when dispatch or outcome is unknown; transition to reconciliation instead.
- Approval is persisted before any Tool Attempt is created. Approval authorizes execution but does not execute the tool inside the approval transaction.
- Terminal Run states never transition back to a non-terminal state.
- Do not hide an unknown external side effect as an ordinary failure, cancellation, or timeout.

## Stable hashes

- Stable content hashes (for example compaction prefix hashes) use the versioned `jcs-sha256:v1` protocol over RFC 8785 canonical JSON via `hashCanonicalJson` in `@serika/core`. Never change the output format of an existing version; persisted hashes depend on it.
