# 文档索引

仓库只保留现行入口与硬底线文档，避免过时批次记录干扰日常开发。

## 现行入口

- [仓库总览与快速开始](../README.md)
- [常驻开发约束与验证门禁](../AGENTS.md)
- [架构 v2：现状、边界与路线](architecture-v2.md)
- [安全、权限与副作用硬底线](security-invariants.md)
- [ADR 0001：移除 durable orchestrator 与 PostgreSQL](adr/0001-remove-durable-orchestrator-and-postgres.md)
- [未决与暂缓事项清单](v2-pilot/pending.md)

## 子系统与验收

- [桌面端说明与故障恢复](../apps/desktop/README.md)（含日用常驻、升级回滚、Telegram 与草稿/配置恢复）
- [桌面端维护约束](../apps/desktop/AGENTS.md)
- [桌面截图验证](../apps/desktop/scripts/ui-snapshots/README.md)
- [评测套件说明](../examples/eval/README.md)
- [CM6 手动验收清单](v2-pilot/cm6-manual-test.md)（供 `pnpm manual:cm6:selftest` 校验）
- [日用无密钥配置示例](daily.example.json)

---

历史批次设计、试点验收与旧归档文档已从工作树清退，如需追溯请通过 Git 历史及 `v2-release-1`–`v2-release-4`、`legacy-main-final` 标签查阅。
