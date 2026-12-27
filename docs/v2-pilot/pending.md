# 待处理与暂缓事项

本清单仅记录当前真正未决、触发式暂缓或待排期的事项；已交付历史与验证明细请查 Git 历史及 `v2-release-*` 标签。

## 暂缓的架构步骤

- **Step 4.5 剩余项（沙箱）**：Linux `bubblewrap` 后端、S2 按域名联网与 `npm`/`pnpm` 包管理器兼容（含凭据类 `.npmrc` 禁读影响）、S3 删除 Docker 沙箱暂缓；目前保留 macOS Seatbelt 默认断网沙箱与显式 Docker 沙箱。
- **Step 5 SQLite 存储迁移（剩余触发式扩展）**：`ExecutionRecordStore` 已迁移至 `node:sqlite` WAL 模式（含 v1 JSON 原子迁移、回滚与备份支持）；其余 `data/*.json` 仅当单库/日志超过 100 MiB、出现真实跨进程锁冲突或确实需要跨文件原子事务时再重新评估，不提前引入。

## 暂缓的外部通道与关联 Issue

- **`#178` 飞书通道**：暂缓，不与本机个人助手主线抢精力。
- **`#179` QQ 群通道**：暂缓，未来若做群聊 bot 须另开独立进程与独立 home，严守 A1–A3 隔离边界。
- **`#186` 多通道 / 多 Bot 通用框架**：暂缓，现阶段只打磨桌面与 Telegram 单主入口。
- **`#192` 关联事项**：暂缓，待主线日用稳定与优先级重排后单独评估。

## 已知遗留与真机跟进

- **日用本机切版与 Seatbelt 观察**：通过 `pnpm desktop:upgrade` / `pnpm desktop:rollback` 跟进本机日用切版，并持续观察 macOS Darwin `27.x` 内核上的 Seatbelt 兼容性。
- **历史全量测试偶发缺口**：跨平台夹具差异（如 Linux `/private/tmp`、依赖 `/proc/self/fd` 的故障注入、早期权限/提醒断言）遇具体模块改动时顺手核实修复，不在文档任务里放宽断言或绕过测试。
- **文档与仓库卫生**：`docs/v2-pilot/evidence/` 仍保持 `.gitignore` 忽略、不进 Git；无关新缺口继续记入本文，不顺手扩范围。
