import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "node:test";
import { TelegramPanel, telegramConnectionLabel, telegramOwnerSummary } from "./telegram-panel.js";
import { telegramUnavailable, type TelegramStatus } from "../../shared/telegram.js";

it("does not present missing host, corrupt status or pending connection as a ready Telegram account", () => {
  const base = { ...telegramUnavailable(), available: true, lastError: null };
  assert.match(telegramConnectionLabel(null), /正在读取/);
  assert.match(telegramConnectionLabel(telegramUnavailable()), /常驻助手/);
  assert.equal(telegramConnectionLabel(base), "Telegram 未开启");
  assert.match(telegramConnectionLabel({ ...base, lastError: "bad file", connection: "failed" }), /需核对/);
  assert.equal(telegramConnectionLabel({ ...base, enabled: true, connection: "connecting" }), "正在连接 Telegram");
  assert.equal(telegramConnectionLabel({ ...base, enabled: true, connection: "failed" }), "Telegram 连接失败");
  assert.equal(telegramConnectionLabel({ ...base, enabled: true, connection: "online" }), "Telegram 已连接");
});

it("renders active conversation title without exposing raw UUIDs and surfaces single-thread autonomy upgrade hint", () => {
  const uuid = "6f1c2a90-7b34-41d2-9abc-0d11e22f3344";
  const status: TelegramStatus = {
    ...telegramUnavailable(),
    available: true,
    tokenConfigured: true,
    enabled: true,
    connection: "online",
    botUsername: "serika_test_bot",
    owner: { userId: 42, chatId: 42, name: "Owner", threadId: uuid },
    activeThread: { threadId: uuid, title: "周末出行计划" },
    autonomyEnabled: true,
    autonomyThreadBound: true,
  };
  assert.equal(telegramOwnerSummary(status), "已绑定：Owner · 当前对话：周末出行计划");
  assert.equal(telegramOwnerSummary({ ...status, activeThread: { threadId: uuid, title: uuid } }), "已绑定：Owner · 当前对话：当前对话");

  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    runloom: {
      telegramStatus: async () => status,
      setTelegramAutonomyEnabled: async () => status,
      selectThread: async () => {},
    },
  };
  try {
    const html = renderToStaticMarkup(createElement(TelegramPanel, { busy: false, initialStatus: status }));
    assert.match(html, /已绑定：Owner · 当前对话：周末出行计划/);
    assert.equal(html.includes(uuid), false, "primary UI must not leak raw thread UUIDs");
    assert.match(html, /当前旧授权仅限原单条对话/);
    assert.match(html, /升级为切换对话通用/);
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
});
