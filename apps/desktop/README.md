# Serika Desktop

Electron 前端通过 `createRuntimeApp` + `createAssistantController` 接入 `@serika/assistant`，不创建第二条 `AgentLoop`。使用根目录 `pnpm-workspace.yaml` / `pnpm-lock.yaml`，所有常用命令均从仓库根目录执行。

## 开发与界面预览

```sh
pnpm desktop:dev                         # 启动 Electron 开发宿主（未配真实模型时明确显示 mock）
pnpm --filter @serika/desktop ui:preview # 浏览器隔离 fixture（http://127.0.0.1:5187/shell-preview.html）
pnpm desktop:check                       # 类型检查 + 桌面测试 + 构建
```

`ui:preview` 使用脚本示例数据，不调用模型、不读写磁盘文件，不能替代真实 Electron 或真实模型验收。真实桌面调试可通过外部可信环境文件启动：

```sh
RUNLOOM_ENV_FILE=/absolute/path/serika.env \
RUNLOOM_CONFIG=/absolute/outside-workspace/runloom.json \
pnpm desktop:daily
```

默认 userData 为 `~/Library/Application Support/@aisdk-agent/desktop`（macOS），bundle ID `app.serika.desktop.local`，`RUNLOOM_USER_DATA` 可显式覆盖；`RUNLOOM_DESKTOP_TEST=1` 会标记隔离测试窗口。

## 日用常驻服务与升级 / 回滚（macOS）

```sh
pnpm desktop:daily    # 构建并启动本机日用 Serika.app（默认读取根目录 .env，拒绝 mock）
pnpm desktop:install  # 仅校验构建并切换 ~/Applications/Serika.app 软链，不启停服务
pnpm desktop:upgrade  # 校验构建、保留上一版有效回退指针，并在空闲时平滑重载已注册 LaunchAgent
pnpm desktop:rollback # 确认完全退出且空闲后，切回上一版有效 bundle 并重载已注册服务
```

- **切版安全阀**：`pnpm desktop:upgrade`（即 `install:local --reload-services`）在停启已注册的 `resident` / `task-worker` LaunchAgent 前会检查实时套接字状态、番茄钟、锁持有及活跃任务/未结算项（`needs_review`、`unknown`、`pendingOutcome`）；忙时直接拒绝切版，不强杀进程，也不会启用原本未注册的服务。
- **迁移旧 checkout**：完全退出旧应用后显式执行 `pnpm desktop:upgrade -- --migrate-from /absolute/path/to/old-checkout`，仅替换匹配的受控软链。
- **回滚边界**：回滚只恢复 `~/Applications/.serika-launcher-state.json` 记录的上一版有效入口与已注册服务，不回滚用户数据；只需切回软链而不重载服务时使用 `pnpm desktop:install -- --rollback`。
- **数据兼容提醒**：历史消息写入采用 v3 增量格式，旧版本读取器会跳过 v3；程序回退前建议先在「模块能力 → 数据备份与恢复」导出备份。

## Telegram 私聊与代理配置

常驻助手连接后，可在「模块能力」显式预览并连接 Telegram（默认关闭，使用 Bot API `getUpdates` 长轮询，存在 webhook 时拒绝启动）。

- **凭据注入**：在常驻服务实际使用的外部环境文件中添加 `TELEGRAM_BOT_TOKEN=...`（默认沿用根目录 `.env`；指定 `RUNLOOM_HOST_ENV_FILE` 时以该文件为准）。切勿将 Token 写入聊天、Git、plist 或 renderer。修改后须在空闲且番茄钟结束时重启常驻服务。
- **代理环境变量**：常驻 Node 进程不自动读取 macOS 系统代理。本机需经代理访问 Telegram 时，在同一环境文件显式添加 `TELEGRAM_PROXY_URL=http://127.0.0.1:实际端口`；该变量仅作用于 Telegram，代理不可用不会静默回退直连，发送超时保留为 `unknown`、不自动重发。
- **信任与授权**：私聊需通过一次性绑定码 + 桌面人工核对完成绑定；`telegramAutonomy` 与桌面 `desktopAutonomy` 严格隔离，工具确认绑定账号/私聊/Run/`approvalId`/输入且单次有效，普通文本不构成授权。

## 冒烟测试与故障恢复

```sh
pnpm --filter @serika/desktop smoke
SERIKA_TEST_HOME="$(mktemp -d)" pnpm desktop:test
pnpm test:file apps/desktop/src/main/conversation-draft-store.test.ts
```

常用恢复机制与排查路径（所有恢复操作均为只读核对或显式确认，不自动重放副作用）：

- **草稿与待核对补充（Steer）**：普通对话草稿、任务创建表单、按 `taskId` 隔离的续做草稿与待核对补充 ID 保存在 userData 下的 `conversation-drafts.json`（权限 `0600`，`fsync` + 原子 `rename`）。响应丢失后刷新/重开会保留发送锁定并显示「核对接收状态」——点击仅查询原 Run 凭证，不再次提交。坏文件或超限明确报错，不自动清空。
- **模块能力切换失败回滚**：模块开关、经验、记忆与预算配置共用配置 `flock` 事务；发现外部修改时拒绝覆盖。保存失败会尝试重建原会话，重建仍失败时进入停止连接状态并禁用发送，修正配置后点「重新连接」恢复（不调用模型、不重放工具）。
- **加载版本核对**：「模块能力 → 当前版本」展示主进程、页面构建与后端启动产物标识；窗口未重启时重新构建，点「核对磁盘构建」会提示差异，刷新页面不会更新主进程。
- **数据备份与恢复**：「模块能力 → 数据备份与恢复」可持锁导出对话、记忆、checkpoint、任务与执行回执（不含项目文件、`.env` 与 Telegram 凭据），预览后恢复至独立新目录，并可显式切换/返回恢复工作区。
- **Targeted 恢复测试**：

```sh
pnpm --filter @serika/desktop exec tsx --test src/main/module-settings.test.ts src/main/desktop-config.test.ts src/main/desktop-runtime.test.ts src/main/conversation-draft-store.test.ts src/main/conversation-draft-session.test.ts src/main/build-identity.test.ts
```

> [!NOTE]
> `apps/desktop/src/renderer/src/ui-kit/upstream/` 适配的 ZCode 组件来源固定在 `29628c9acdb81b703bbd4080c207a0e7ce5e276e`，许可与修改记录见 [third-party/zcode/NOTICE.md](third-party/zcode/NOTICE.md)。
