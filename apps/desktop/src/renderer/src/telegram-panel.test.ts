import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { telegramUnavailable, type TelegramStatus } from "../../shared/ui-contract.js";
import {
  TelegramPanel,
  normalizeTelegramAccounts,
  normalizeTelegramBindings,
  telegramBindingRunStateLabel,
  telegramBindingSourceLabel,
  telegramConnectionLabel,
} from "./personal/settings.js";

function withMockWindow(runloom: Record<string, unknown>, fn: () => void) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { runloom } });
  try {
    fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, "window", prev);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

describe("TelegramPanel multi-bot and Topic bindings UI", () => {
  it("renders multi-bot status, per-binding states, autonomy/unbind controls, and blocks unbinding non-idle Topics", () => {
    const mainUuid = "11111111-2222-4333-8444-555555555555";
    const topicAUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const topicBUuid = "22222222-3333-4444-8555-666666666666";
    const topicCUuid = "33333333-4444-4555-8666-777777777777";
    const topicDUuid = "44444444-5555-4666-8777-888888888888";
    const reviewRunUuid = "99999999-8888-4777-8666-555555555555";
    const prefixedId = "thread_abcdef987654";
    const rawHex = "0123456789abcdef0123456789abcdef";

    const status: TelegramStatus = {
      ...telegramUnavailable(),
      available: true,
      tokenConfigured: true,
      enabled: true,
      connection: "online",
      botUsername: "main_bot",
      owner: { userId: 42, chatId: 42, name: "Owner", threadId: mainUuid },
      activeThread: { threadId: mainUuid, title: "日常主对话" },
      awaitingReview: 1,
      accounts: [
        {
          accountId: "default",
          tokenEnvKey: "TELEGRAM_BOT_TOKEN",
          tokenConfigured: true,
          enabled: true,
          connection: "online",
          botId: 100,
          botUsername: "main_bot",
          hasTopicsEnabled: true,
          owner: { userId: 42, chatId: 42, name: "Owner" },
          pairing: null,
          lastError: null,
        },
        {
          accountId: "work",
          tokenEnvKey: "TELEGRAM_BOT_TOKEN_WORK",
          tokenConfigured: true,
          enabled: true,
          connection: "failed",
          botId: 200,
          botUsername: "work_bot",
          hasTopicsEnabled: false,
          owner: null,
          pairing: null,
          lastError: "轮询连接超时",
        },
      ],
      bindings: [
        {
          key: "100:42:main",
          accountId: "default",
          botId: 100,
          botUsername: "main_bot",
          userId: 42,
          chatId: 42,
          ownerName: "Owner",
          messageThreadId: null,
          topicTitle: null,
          threadId: mainUuid,
          threadTitle: "日常主对话",
          runState: "idle",
          autonomyEnabled: true,
          autonomyPaused: false,
          autonomyThreadBound: false,
          awaitingReviewCount: 0,
          canUnbind: false,
        },
        {
          key: "100:42:101",
          accountId: "default",
          botId: 100,
          botUsername: "main_bot",
          userId: 42,
          chatId: 42,
          ownerName: "Owner",
          messageThreadId: 101,
          topicTitle: `重构计划 ${prefixedId}`,
          threadId: topicAUuid,
          threadTitle: `后端改造 ${topicAUuid}`,
          runState: "awaiting_approval",
          autonomyEnabled: false,
          autonomyPaused: false,
          autonomyThreadBound: false,
          awaitingReviewCount: 0,
          canUnbind: false,
        },
        {
          key: "100:42:202",
          accountId: "default",
          botId: 100,
          botUsername: "main_bot",
          userId: 42,
          chatId: 42,
          ownerName: "Owner",
          messageThreadId: 202,
          topicTitle: "周报汇总",
          threadId: topicBUuid,
          threadTitle: "本周总结",
          runState: "running",
          autonomyEnabled: false,
          autonomyPaused: false,
          autonomyThreadBound: false,
          awaitingReviewCount: 0,
          canUnbind: false,
        },
        {
          key: "100:42:303",
          accountId: "default",
          botId: 100,
          botUsername: "main_bot",
          userId: 42,
          chatId: 42,
          ownerName: "Owner",
          messageThreadId: 303,
          topicTitle: rawHex,
          threadId: topicCUuid,
          threadTitle: "待核对会话",
          runState: "awaiting_review",
          autonomyEnabled: false,
          autonomyPaused: true,
          autonomyThreadBound: false,
          awaitingReviewCount: 1,
          canUnbind: false,
        },
        {
          key: "100:42:404",
          accountId: "default",
          botId: 100,
          botUsername: "main_bot",
          userId: 42,
          chatId: 42,
          ownerName: "Owner",
          messageThreadId: 404,
          topicTitle: "空闲话题",
          threadId: topicDUuid,
          threadTitle: "随时可解绑",
          runState: "idle",
          autonomyEnabled: false,
          autonomyPaused: false,
          autonomyThreadBound: false,
          awaitingReviewCount: 0,
          canUnbind: true,
        },
      ],
      reviews: [
        {
          key: "42:77",
          runId: reviewRunUuid,
          taskId: null,
          botId: 100,
          messageThreadId: 303,
          targetLabel: "@main_bot · 话题 #303",
          threadId: topicCUuid,
          threadTitle: "待核对会话",
          preview: `检查 ${reviewRunUuid}`,
        },
      ],
      routes: [
        { id: "route-1", kind: "once", fromRunAt: "2026-12-31T08:00:00.000Z", botId: 100, messageThreadId: 101, targetLabel: "@main_bot · 话题「重构计划」(#101)" },
      ],
      deliveries: [
        {
          key: "result:42:77",
          state: "unknown",
          preview: "结果投递待核对",
          messageId: null,
          retryAllowed: false,
          error: null,
          botId: 100,
          messageThreadId: 303,
          targetLabel: "@main_bot · 话题 #303",
        },
      ],
    };

    assert.equal(telegramConnectionLabel(null), "正在读取连接状态…");
    assert.equal(telegramConnectionLabel(status), "Telegram 部分在线（1/2）");
    assert.equal(telegramBindingRunStateLabel("idle"), "空闲");
    assert.equal(telegramBindingRunStateLabel("running"), "运行中");
    assert.equal(telegramBindingRunStateLabel("awaiting_approval"), "等待确认");
    assert.equal(telegramBindingRunStateLabel("awaiting_review"), "待核对未知效果");
    assert.equal(
      telegramBindingSourceLabel({ accountId: "default", botUsername: "main_bot", ownerName: "Owner", messageThreadId: 101, topicTitle: "重构计划" }, true),
      "@main_bot · 话题：重构计划 (#101)",
    );

    const normalized = normalizeTelegramBindings(status);
    assert.equal(normalized[3]!.topicTitle, "话题 #303");
    assert.equal(normalized[1]!.threadTitle, "后端改造");

    withMockWindow({
      telegramStatus: async () => status,
      setTelegramAutonomyEnabled: async () => status,
      setTelegramEnabled: async () => status,
      beginTelegramPairing: async () => status,
      confirmTelegramPairing: async () => status,
      unbindTelegramTopic: async () => status,
      selectThread: async () => {},
    }, () => {
      const html = renderToStaticMarkup(createElement(TelegramPanel, { busy: false, initialStatus: status }));
      // Multi-bot section
      assert.match(html, /@main_bot/);
      assert.match(html, /私聊话题已启用/);
      assert.match(html, /@work_bot/);
      assert.match(html, /连接失败/);
      assert.match(html, /重新连接/);
      // Bindings and run states
      assert.match(html, /空闲/);
      assert.match(html, /等待确认/);
      assert.match(html, /运行中/);
      assert.match(html, /待核对未知效果/);
      assert.match(html, /默认逐次确认/);
      assert.match(html, /已暂停/);
      assert.match(html, /打开所属对话/);
      // Main private chat must NOT have unbind button; total Topic unbind buttons === 4 (3 disabled + 1 enabled)
      const unbindMatches = html.match(/<button[^>]*>解绑话题…<\/button>/g) ?? [];
      assert.equal(unbindMatches.length, 4);
      const disabledUnbind = unbindMatches.filter((tag) => tag.includes('disabled=""'));
      assert.equal(disabledUnbind.length, 3);
      // Zero UUID / raw engineering ID leakage anywhere in markup
      for (const secret of [mainUuid, topicAUuid, topicBUuid, topicCUuid, topicDUuid, reviewRunUuid, prefixedId, rawHex]) {
        assert.equal(html.includes(secret), false, `HTML leaked raw identifier: ${secret}`);
      }
    });
  });

  it("synthesizes backward-compatible account and main-chat binding rows for legacy TelegramStatus", () => {
    const legacyUuid = "6f1c2a90-7b34-41d2-9abc-0d11e22f3344";
    const legacy: TelegramStatus = {
      ...telegramUnavailable(),
      available: true,
      tokenConfigured: true,
      enabled: true,
      connection: "online",
      botUsername: "legacy_bot",
      owner: { userId: 42, chatId: 42, name: "Owner", threadId: legacyUuid },
      activeThread: { threadId: legacyUuid, title: "   " },
      autonomyEnabled: true,
      autonomyThreadBound: true,
    };

    const accounts = normalizeTelegramAccounts(legacy);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]!.accountId, "default");
    assert.equal(accounts[0]!.botUsername, "legacy_bot");

    const bindings = normalizeTelegramBindings(legacy);
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.threadTitle, "当前对话");
    assert.equal(bindings[0]!.canUnbind, false);
    assert.equal(bindings[0]!.autonomyThreadBound, true);

    withMockWindow({
      telegramStatus: async () => legacy,
      setTelegramAutonomyEnabled: async () => legacy,
      selectThread: async () => {},
    }, () => {
      const html = renderToStaticMarkup(createElement(TelegramPanel, { busy: false, initialStatus: legacy }));
      assert.match(html, /当前旧授权仅限原单条对话/);
      assert.match(html, /升级为切换对话通用/);
      assert.doesNotMatch(html, /解绑话题/);
      assert.equal(html.includes(legacyUuid), false);
    });
  });
});
