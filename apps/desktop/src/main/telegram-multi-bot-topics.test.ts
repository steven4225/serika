import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createTaskStore } from "@serika/assistant";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { safeStartupError } from "./desktop-config.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import {
  TelegramGateway,
  createTelegramApi,
  resolveTelegramAccountConfigs,
  type TelegramApi,
  type TelegramKeyboard,
  type TelegramUpdate,
} from "./telegram-gateway.js";
import {
  TELEGRAM_INPUT_LIMIT,
  TelegramStore,
  telegramBindingKey,
  telegramCapacity,
  type TelegramData,
} from "./telegram-store.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function toolOrText(tool?: { name: string; input: unknown }, text = "已完成。", callId = "call-1") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(tool
          ? [{ type: "tool-call" as const, toolCallId: callId, toolName: tool.name, input: JSON.stringify(tool.input) }]
          : [{ type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" }]),
        { type: "finish" as const, finishReason: { unified: tool ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage },
      ],
    }),
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((done) => setTimeout(done, 5));
  }
}

interface SentMessage {
  chatId: number;
  text: string;
  format?: "HTML";
  keyboard?: TelegramKeyboard;
  messageThreadId?: number | null;
  messageId: number;
}

function createFakeBotApi(options: {
  id: number;
  username: string;
  hasTopicsEnabled?: boolean;
}) {
  const sent: SentMessage[] = [];
  const actions: { chatId: number; action: string; messageThreadId?: number | null }[] = [];
  let nextMessageId = 10;
  const api: TelegramApi = {
    identity: async () => ({
      id: options.id,
      username: options.username,
      ...(options.hasTopicsEnabled !== undefined ? { has_topics_enabled: options.hasTopicsEnabled } : {}),
    }),
    webhook: async () => ({ url: "" }),
    updates: async (_offset, signal) => new Promise((resolve) => {
      if (signal.aborted) resolve([]);
      else signal.addEventListener("abort", () => resolve([]), { once: true });
    }),
    send: async (chatId, text, _signal, format, keyboard, messageThreadId) => {
      const messageId = ++nextMessageId;
      sent.push({
        chatId,
        text,
        ...(format ? { format } : {}),
        ...(keyboard ? { keyboard } : {}),
        ...(messageThreadId !== undefined ? { messageThreadId } : {}),
        messageId,
      });
      return messageId;
    },
    sendAction: async (chatId, action, _signal, messageThreadId) => {
      actions.push({ chatId, action, ...(messageThreadId !== undefined ? { messageThreadId } : {}) });
    },
    answerCallback: async () => {},
    setCommands: async () => {},
  };
  return { api, sent, actions };
}

function msgUpdate(params: {
  updateId: number;
  messageId?: number;
  chatId?: number;
  userId?: number;
  text: string;
  messageThreadId?: number;
  forumTopicCreated?: { name: string };
}): TelegramUpdate {
  return {
    update_id: params.updateId,
    message: {
      message_id: params.messageId ?? params.updateId,
      date: 1,
      chat: { id: params.chatId ?? 42, type: "private" },
      from: { id: params.userId ?? 42, is_bot: false, first_name: "Owner" },
      text: params.text,
      ...(params.messageThreadId !== undefined ? { message_thread_id: params.messageThreadId, is_topic_message: true } : {}),
      ...(params.forumTopicCreated ? { forum_topic_created: params.forumTopicCreated } : {}),
    },
  };
}

function callbackUpdate(params: {
  updateId: number;
  callbackId: string;
  data: string;
  messageId: number;
  botId: number;
  chatId?: number;
  userId?: number;
  messageThreadId?: number;
}): TelegramUpdate {
  return {
    update_id: params.updateId,
    callback_query: {
      id: params.callbackId,
      from: { id: params.userId ?? 42, is_bot: false, first_name: "Owner" },
      data: params.data,
      message: {
        message_id: params.messageId,
        chat: { id: params.chatId ?? 42, type: "private" },
        from: { id: params.botId, is_bot: true, first_name: "Bot" },
        ...(params.messageThreadId !== undefined ? { message_thread_id: params.messageThreadId, is_topic_message: true } : {}),
      },
    },
  };
}

function latestUserText(prompt: Parameters<MockLanguageModelV3["doStream"]>[0]["prompt"]): string {
  const user = [...prompt].reverse().find((m) => m.role === "user");
  if (!user || !Array.isArray(user.content)) return "";
  return user.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function hasToolResult(prompt: Parameters<MockLanguageModelV3["doStream"]>[0]["prompt"]): boolean {
  let lastUser = prompt.length - 1;
  while (lastUser >= 0 && prompt[lastUser]?.role !== "user") lastUser -= 1;
  return prompt.slice(lastUser + 1).some((m) => m.role === "tool");
}

describe("Telegram multi-bot env config, API message_thread_id, and Topic lifecycle", () => {
  it("parses single-bot and multi-bot env references, blocks duplicate tokens/bot prefixes, redacts secrets, and validates message_thread_id", async () => {
    const validTokenA = "100111:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const validTokenADup = "100111:zzzzzzzzzzzzzzzzzzzzzzzzzz999999";
    const validTokenB = "200222:ABCDEFGHIJKLMNOPQRSTUVWXYZ678901";
    const badToken = "bad-secret-token-value-123456";

    // Empty env => empty array (seamless disabled single-bot path)
    assert.deepEqual(resolveTelegramAccountConfigs({}, (t) => createTelegramApi(t)), []);

    // Single TELEGRAM_BOT_TOKEN => default account
    const single = resolveTelegramAccountConfigs(
      { TELEGRAM_BOT_TOKEN: validTokenA },
      (t) => createTelegramApi(t),
    );
    assert.equal(single.length, 1);
    assert.equal(single[0]!.accountId, "default");
    assert.equal(single[0]!.tokenEnvKey, "TELEGRAM_BOT_TOKEN");
    assert.ok(single[0]!.api);

    // Multi-account with explicit TELEGRAM_BOT_ACCOUNTS + named TELEGRAM_BOT_TOKEN_* + duplicate prefix + malformed token
    const multi = resolveTelegramAccountConfigs(
      {
        TELEGRAM_BOT_TOKEN: validTokenA,
        TELEGRAM_BOT_ACCOUNTS: "work:WORK_BOT_TOKEN,dup_pref:DUP_BOT_TOKEN,missing_ref:NO_SUCH_TOKEN,bad:BAD_BOT_TOKEN,invalid$id:NO_TOKEN",
        WORK_BOT_TOKEN: validTokenB,
        DUP_BOT_TOKEN: validTokenADup,
        BAD_BOT_TOKEN: badToken,
        TELEGRAM_BOT_TOKEN_EXTRA: "300333:ABCDEFGHIJKLMNOPQRSTUVWXYZ222333",
      },
      (t) => createTelegramApi(t),
    );
    const byId = new Map(multi.map((a) => [a.accountId, a]));
    assert.ok(byId.get("default")?.api);
    assert.ok(byId.get("work")?.api);
    assert.ok(byId.get("extra")?.api);
    assert.equal(byId.get("dup_pref")?.api, undefined);
    assert.match(byId.get("dup_pref")?.configError ?? "", /重复/);
    assert.equal(byId.get("missing_ref")?.api, undefined);
    assert.match(byId.get("missing_ref")?.configError ?? "", /NO_SUCH_TOKEN/);
    assert.equal(byId.get("bad")?.api, undefined);
    assert.equal((byId.get("bad")?.configError ?? "").includes(badToken), false);

    // safeStartupError redacts suffixed token env vars too
    const redacted = safeStartupError(new Error(`boom ${validTokenB}`), { TELEGRAM_BOT_TOKEN_WORK: validTokenB });
    assert.equal(redacted.includes(validTokenB), false);
    assert.match(redacted, /\[已隐藏\]/);

    // createTelegramApi sends message_thread_id and rejects invalid message_thread_id before network
    const capturedBodies: unknown[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const api = createTelegramApi(validTokenA, fakeFetch);
    await api.send(42, "hello topic", new AbortController().signal, "HTML", undefined, 101);
    assert.equal((capturedBodies[0] as { message_thread_id?: number }).message_thread_id, 101);
    await api.send(42, "hello main", new AbortController().signal, undefined, undefined, null);
    assert.equal("message_thread_id" in (capturedBodies[1] as object), false);
    await api.sendAction?.(42, "typing", new AbortController().signal, 101);
    assert.equal((capturedBodies[2] as { message_thread_id?: number }).message_thread_id, 101);
    await assert.rejects(
      () => api.send(42, "bad", new AbortController().signal, undefined, undefined, -1),
      (err: unknown) => (err as { code?: string; outcome?: string }).code === "INVALID_THREAD_ID" && (err as { outcome?: string }).outcome === "not_sent",
    );
    assert.equal(capturedBodies.length, 3);
  });

  it("rejects duplicate getMe bot.id across accounts, isolates two bots with identical chatId/message_id, and archives by per-account offset", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-m3-multibot-")));
    const workspace = join(root, "workspace");
    const appHome = join(root, "profile");
    const configPath = join(root, "config.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true }, shell: { enabled: false }, task: { enabled: true } },
    }));
    const host = await DesktopRuntime.create({
      applicationHome: appHome,
      cwd: root,
      env: { RUNLOOM_CONFIG: configPath },
      modelAlias: "mock",
      model: new MockLanguageModelV3({
        doStream: async ({ prompt }) => toolOrText(undefined, `REPLY:${latestUserText(prompt)}`),
      }),
      send: () => {},
    });
    const storePath = join(appHome, "resident", "telegram.json");
    const store = new TelegramStore(storePath, appHome);
    await store.load();
    try {
      // 1. Duplicate getMe bot.id must be rejected on second account startup
      const dupBotA = createFakeBotApi({ id: 500, username: "same_bot", hasTopicsEnabled: true });
      const dupBotB = createFakeBotApi({ id: 500, username: "same_bot", hasTopicsEnabled: true });
      const dupGateway = new TelegramGateway(host, store, [
        { accountId: "default", tokenEnvKey: "TELEGRAM_BOT_TOKEN", api: dupBotA.api },
        { accountId: "work", tokenEnvKey: "TELEGRAM_BOT_TOKEN_WORK", api: dupBotB.api },
      ]);
      await store.update((d) => { d.enabled = true; });
      await store.upsertAccount({ accountId: "work", botId: null, enabled: true, offset: 0, owner: null });
      await dupGateway.initialize();
      await until(() => dupGateway.status().connection === "online");
      await dupGateway.start();
      assert.equal(store.listAccounts().find((a) => a.accountId === "work")?.botId, null);
      assert.match(dupGateway.status().lastError ?? "", /重复轮询/);
      await dupGateway.close();

      // 2. Two distinct bots sharing identical user/chatId=42 and message_id=1 must not collide
      const store2Path = join(appHome, "resident", "telegram-distinct.json");
      const store2 = new TelegramStore(store2Path, appHome);
      await store2.load();
      const botA = createFakeBotApi({ id: 100, username: "main_bot", hasTopicsEnabled: true });
      const botB = createFakeBotApi({ id: 200, username: "work_bot", hasTopicsEnabled: true });
      const gateway = new TelegramGateway(host, store2, [
        { accountId: "default", tokenEnvKey: "TELEGRAM_BOT_TOKEN", api: botA.api },
        { accountId: "work", tokenEnvKey: "TELEGRAM_BOT_TOKEN_WORK", api: botB.api },
      ]);
      host.attachTelegram(gateway);
      await store2.update((d) => { d.enabled = true; });
      await store2.upsertAccount({ accountId: "work", botId: null, enabled: true, offset: 0, owner: null });
      await gateway.initialize();
      await until(() => gateway.status().connection === "online" && store2.listAccounts().find((a) => a.accountId === "work")?.botId === 200);

      // Pair both bots to owner chatId=42
      const codeA = gateway.beginPairing("default").pairing!.code;
      await gateway.receive(msgUpdate({ updateId: 1, messageId: 1, text: `/start ${codeA}` }), "default");
      await gateway.confirmPairing(codeA, "default");
      const codeB = gateway.beginPairing("work").pairing!.code;
      await gateway.receive(msgUpdate({ updateId: 1, messageId: 1, text: `/start ${codeB}` }), "work");
      await gateway.confirmPairing(codeB, "work");

      // Both bots receive message_id=10 in chatId=42
      await gateway.receive(msgUpdate({ updateId: 2, messageId: 10, text: "来自主Bot" }), "default");
      await until(() => botA.sent.some((m) => m.text.includes("REPLY:来自主Bot")));
      await gateway.receive(msgUpdate({ updateId: 2, messageId: 10, text: "来自工作Bot" }), "work");
      await until(() => botB.sent.some((m) => m.text.includes("REPLY:来自工作Bot")));
      assert.ok(store2.snapshot().inputs.some((x) => x.key === "42:10" && x.botId === 100));
      assert.ok(store2.snapshot().inputs.some((x) => x.key === "work:42:10" && x.botId === 200));

      // Verify per-account offset drives telegramCapacity archival independently
      const capData: TelegramData = {
        version: 5,
        workspace: appHome,
        enabled: true,
        botId: 100,
        offset: 0,
        owner: { userId: 42, chatId: 42, name: "Owner", threadId: "t-a" },
        accounts: [
          { accountId: "default", botId: 100, enabled: true, offset: 0, owner: { userId: 42, chatId: 42, name: "Owner" } },
          { accountId: "work", botId: 200, enabled: true, offset: 5000, owner: { userId: 42, chatId: 42, name: "Owner" } },
        ],
        bindings: [],
        inputs: Array.from({ length: TELEGRAM_INPUT_LIMIT }, (_, i) => ({
          key: `work:42:${i + 1}`,
          updateId: i + 1,
          text: "x",
          botId: 200,
          messageThreadId: null,
          state: "finished" as const,
          runId: `r-${i}`,
          taskId: null,
        })),
        deliveries: [],
        routes: [],
      };
      assert.equal(telegramCapacity(capData).blocked, false);
      capData.accounts![1]!.offset = 0;
      assert.equal(telegramCapacity(capData).blocked, true);

      await gateway.close();
    } finally {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces has_topics_enabled, absorbs forum_topic_created hints, auto-binds new Topics without inheriting main-chat autonomy, and supports full parallel Topics + WorkTask + reminder + restart", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-m3-topics-")));
    const workspace = join(root, "workspace");
    const appHome = join(root, "profile");
    const configPath = join(root, "config.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true }, shell: { enabled: false }, task: { enabled: true } },
      // Main private chat (messageThreadId === null) HAS autonomy enabled!
      telegramAutonomy: { authorizedDirectory: workspace, botId: 100, userId: 42, chatId: 42 },
    }));

    const topicBReply = deferred<void>();
    const topicAWrote = deferred<void>();
    const longText = Array.from({ length: 120 }, (_, i) => `段落${i + 1}：Topic A 分片正文内容，用于验证每片 HTML 消息均携带 message_thread_id。`).join("\n\n");
    const promptsSeen: string[] = [];

    const makeModel = () => new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const text = latestUserText(prompt);
        promptsSeen.push(text);
        if (text.includes("写话题文件A")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({ name: "write_file", input: { path: "topic-a.txt", content: "from topic A" } }, undefined, "call-write-a");
          }
          topicAWrote.resolve();
          return toolOrText(undefined, longText);
        }
        if (text.includes("并发问题B")) {
          await topicBReply.promise;
          return toolOrText(undefined, "TOPIC_B_PARALLEL_ANSWER");
        }
        if (text.includes("任务A交付-补充说明")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({ name: "edit_file", input: { path: "deliver-a.txt", oldText: "初次交付", newText: "修订交付" } }, undefined, `call-wt-edit-${promptsSeen.length}`);
          }
          return toolOrText(undefined, "已完成话题A任务交付修订版，等待验收。");
        }
        if (text.includes("任务A交付")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({ name: "write_file", input: { path: "deliver-a.txt", content: "初次交付" } }, undefined, `call-wt-${promptsSeen.length}`);
          }
          return toolOrText(undefined, "已完成话题A任务交付，等待验收。");
        }
        if (text.includes("提醒A")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({
              name: "task_write",
              input: {
                action: "create",
                prompt: "话题A到点提醒",
                runAt: new Date(Date.now() + 60_000).toISOString(),
                arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 },
              },
            }, undefined, "call-remind-a");
          }
          return toolOrText(undefined, "提醒已创建。");
        }
        return toolOrText(undefined, `ECHO:${text}`);
      },
    });

    const host = await DesktopRuntime.create({
      applicationHome: appHome,
      cwd: root,
      env: { RUNLOOM_CONFIG: configPath },
      modelAlias: "mock",
      model: makeModel(),
      send: () => {},
      taskAutomation: {
        status: async () => ({ available: true, registered: true, running: true, ready: true, todoistPlanningAvailable: false }),
        enable: async () => ({ enabled: true, ready: true }),
      },
    });
    const storePath = join(appHome, "resident", "telegram.json");
    const store = new TelegramStore(storePath, appHome);
    await store.load();
    // Seed v3 state before upgrade to verify 0o600 .bak creation when first Topic triggers v5 write
    await mkdir(join(appHome, "resident"), { recursive: true, mode: 0o700 });
    await store.update((d) => {
      d.version = 3;
      d.enabled = true;
      d.botId = 100;
      d.owner = { userId: 42, chatId: 42, name: "Owner", threadId: host.info().threadId };
    });

    let activeHost = host;
    let activeGw: TelegramGateway | undefined;
    try {
    // Part 1: has_topics_enabled=false must reject Topic messages without falling into main private chat
    const noTopicsApi = createFakeBotApi({ id: 100, username: "topics_off_bot", hasTopicsEnabled: false });
    const noTopicsGw = new TelegramGateway(host, store, noTopicsApi.api);
    activeGw = noTopicsGw;
    await noTopicsGw.initialize();
    await until(() => noTopicsGw.status().connection === "online");
    await noTopicsGw.receive(msgUpdate({ updateId: 1, text: "未开话题测试", messageThreadId: 101 }));
    await until(() => noTopicsApi.sent.some((m) => m.messageThreadId === 101 && /BotFather/.test(m.text)));
    assert.equal(store.listBindings().some((b) => b.messageThreadId === 101), false);
    assert.equal(promptsSeen.length, 0);
    await noTopicsGw.close();
    activeGw = undefined;

    // Part 2: has_topics_enabled=true full Topic flow
    const mainThreadId = host.info().threadId;
    const bot = createFakeBotApi({ id: 100, username: "topics_on_bot", hasTopicsEnabled: true });
    const gw = new TelegramGateway(host, store, bot.api);
    activeGw = gw;
    host.attachTelegram(gw);
    await gw.initialize();
    await until(() => gw.status().connection === "online");

    // Forum topic created service message is absorbed silently with title hint, NO empty Thread created
    await gw.receive({
      update_id: 2,
      message: {
        message_id: 2,
        message_thread_id: 101,
        is_topic_message: true,
        date: 1,
        chat: { id: 42, type: "private" },
        from: { id: 42, is_bot: false, first_name: "Owner" },
        forum_topic_created: { name: "前端排障" },
      },
    });
    assert.equal(store.listBindings().some((b) => b.messageThreadId === 101), false);
    assert.equal(bot.sent.length, 0);

    // First valid message in Topic A (101) auto-creates dedicated Thread, writes v5 + 0o600 .bak, sends NO routine binding bubble
    await gw.receive(msgUpdate({ updateId: 3, text: "写话题文件A", messageThreadId: 101 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)));
    const bakStat = await stat(`${storePath}.bak`);
    assert.equal(bakStat.mode & 0o077, 0);
    const bindingA = store.getBinding(100, 42, 101);
    assert.ok(bindingA);
    assert.equal(bindingA.title, "前端排障");
    assert.notEqual(bindingA.threadId, mainThreadId);
    // Main private chat autonomy MUST NOT leak into new Topic A!
    const approvalCard1 = bot.sent.find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
    const code1 = /允许\s+([A-F0-9]{10})/.exec(approvalCard1.text)![1]!;
    assert.equal(bot.sent.some((m) => m.text.includes("已绑定")), false);

    // While Topic A is parked waiting for approval, Topic B (202) starts concurrently (NOT turned into A's Steer)
    await gw.receive(msgUpdate({ updateId: 4, text: "并发问题B", messageThreadId: 202 }));
    await until(() => store.getBinding(100, 42, 202) !== null && promptsSeen.some((p) => p.includes("并发问题B")));
    const bindingB = store.getBinding(100, 42, 202)!;
    assert.notEqual(bindingB.threadId, bindingA.threadId);
    assert.notEqual(bindingB.threadId, mainThreadId);

    // 3rd Topic C (303) is rejected immediately when both workspace foreground slots are occupied
    await gw.receive(msgUpdate({ updateId: 5, text: "超额话题C", messageThreadId: 303 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 303 && /同时执行的对话数量已满/.test(m.text)));

    // Plain message in Topic A steers Topic A silently (interrupts pending tool approval, zero extra "received" bubble)
    const sentBeforeSteer = bot.sent.length;
    await gw.receive(msgUpdate({ updateId: 6, text: "先别写文件，只回答", messageThreadId: 101 }));
    assert.equal(store.snapshot().inputs.find((x) => x.key === "42:6")?.steerId, "tg:42:6");
    assert.equal(bot.sent.length, sentBeforeSteer);
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && m.text.includes("ECHO:先别写文件，只回答")));
    await assert.rejects(stat(join(workspace, "topic-a.txt")), { code: "ENOENT" });

    // Start a fresh approval in Topic A while Topic B is STILL running concurrently, then refresh via /confirm
    await gw.receive(msgUpdate({ updateId: 7, text: "写话题文件A", messageThreadId: 101 }));
    await until(() => bot.sent.filter((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)).length >= 2);
    const cardBeforeConfirm = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
    const prevCode = /允许\s+([A-F0-9]{10})/.exec(cardBeforeConfirm.text)![1]!;
    assert.notEqual(prevCode, code1);

    await gw.receive(msgUpdate({ updateId: 8, text: "/confirm", messageThreadId: 101 }));
    await until(() => bot.sent.filter((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)).length >= 3);
    const approvalCard2 = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
    const code2 = /允许\s+([A-F0-9]{10})/.exec(approvalCard2.text)![1]!;
    assert.notEqual(code2, prevCode);

    // Topic B trying Topic A's valid code2 MUST be denied and must NOT clear Topic A's approval
    await gw.receive(msgUpdate({ updateId: 9, text: `允许 ${code2}`, messageThreadId: 202 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 202 && /没有批准任何操作/.test(m.text)));

    // Old prevCode in Topic A MUST fail
    await gw.receive(msgUpdate({ updateId: 10, text: `允许 ${prevCode}`, messageThreadId: 101 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /没有批准任何操作/.test(m.text)));

    // Topic B completes independently and returns reply to messageThreadId=202
    topicBReply.resolve();
    await until(() => bot.sent.some((m) => m.messageThreadId === 202 && m.text.includes("TOPIC_B_PARALLEL_ANSWER")));

    // Approve Topic A via real callback_query carrying messageThreadId=101 -> multi-part HTML reply ALL carry messageThreadId=101
    await gw.receive(callbackUpdate({
      updateId: 11,
      callbackId: "cb-allow-a",
      data: `allow:${code2}`,
      messageId: approvalCard2.messageId,
      botId: 100,
      messageThreadId: 101,
    }));
    await topicAWrote.promise;
    await until(() => bot.sent.filter((m) => m.messageThreadId === 101 && m.format === "HTML").length >= 2);
    const htmlParts = bot.sent.filter((m) => m.messageThreadId === 101 && m.format === "HTML");
    assert.ok(htmlParts.length >= 2);
    assert.ok(htmlParts.every((p) => p.messageThreadId === 101));
    assert.equal(await readFile(join(workspace, "topic-a.txt"), "utf8"), "from topic A");

    // Reminder created inside Topic A stores route with botId=100 & messageThreadId=101 and delivers to Topic A
    await gw.receive(msgUpdate({ updateId: 12, text: "提醒A", messageThreadId: 101 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /提醒|确认保存/.test(m.text) && /允许\s+[A-F0-9]{10}/.test(m.text)));
    const remCard = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
    const remCode = /允许\s+([A-F0-9]{10})/.exec(remCard.text)![1]!;
    await gw.receive(callbackUpdate({
      updateId: 13,
      callbackId: "cb-rem-a",
      data: `allow:${remCode}`,
      messageId: remCard.messageId,
      botId: 100,
      messageThreadId: 101,
    }));
    await until(() => store.snapshot().routes.length === 1);
    // Wait for the reminder Run to fully settle before checking Topic A idle / starting next command
    await until(() => store.snapshot().inputs.find((x) => x.key === "42:12")?.state === "finished" && host.channelSnapshot(bindingA.threadId).snapshot.state.kind === "idle");
    const savedRoute = store.snapshot().routes[0]!;
    assert.equal(savedRoute.botId, 100);
    assert.equal(savedRoute.messageThreadId, 101);
    const futureStore = createTaskStore(join(appHome, "data", "tasks.json"), { now: () => Date.now() + 120_000 });
    const claimed = await futureStore.claimNextDue();
    assert.equal(claimed.ok && claimed.value !== null, true);
    if (claimed.ok && claimed.value) {
      await futureStore.finish(savedRoute.id, {
        status: "completed",
        execution: "deterministic",
        runId: null,
        resultText: "话题A提醒结果已就绪",
        notification: true,
      });
      await gw.collectScheduledResults();
      await until(() => bot.sent.some((m) => m.messageThreadId === 101 && m.text.includes("话题A提醒结果已就绪")));
    }

    // Topic A /stop pauses ONLY Topic A's autonomy flag, NOT Topic B or main chat
    await gw.receive(msgUpdate({ updateId: 14, text: "停止", messageThreadId: 101 }));
    await until(() => store.getBinding(100, 42, 101)?.autonomyPaused === true);
    await until(() => host.channelSnapshot(bindingA.threadId).snapshot.state.kind === "idle");
    assert.notEqual(store.getBinding(100, 42, 202)?.autonomyPaused, true);
    assert.notEqual(store.snapshot().autonomyPaused, true);

    // WorkTask card flow inside Topic A (create -> confirm -> tool approve -> awaiting_acceptance -> cross-topic deny -> return -> resume -> accept)
    const origChannelRun = host.channelRun.bind(host);
    let wtId = "";
    host.channelRun = async (threadId, text, task, bind, options) => {
      if (!task) return origChannelRun(threadId, text, task, bind, options);
      await host.selectThread(threadId);
      const created = await host.current.createWorkTask({
        goal: text,
        acceptance: [
          { id: "file", description: "生成交付文件", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "deliver-a.txt" } },
          { id: "human", description: "用户确认内容质量", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created.ok, true);
      if (!created.ok) throw new Error("failed to create work task");
      wtId = created.value.id;
      return host.channelResumeWorkTask(threadId, { taskId: wtId, expectedRevision: created.value.revision }, bind);
    };
    let nextWtUpdate = 17;
    const approveTopicWrite = async (expectedCount: number) => {
      await until(() => bot.sent.filter((m) => m.messageThreadId === 101 && /需要你确认 · 写入文件/.test(m.text)).length >= expectedCount);
      const wCard = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /需要你确认 · 写入文件/.test(m.text))!;
      const wCode = /允许\s+([A-F0-9]{10})/.exec(wCard.text)![1]!;
      await gw.receive(callbackUpdate({
        updateId: nextWtUpdate++,
        callbackId: `cb-wt-write-${expectedCount}`,
        data: `allow:${wCode}`,
        messageId: wCard.messageId,
        botId: 100,
        messageThreadId: 101,
      }));
    };
    await gw.receive(msgUpdate({ updateId: 15, text: "任务：任务A交付", messageThreadId: 101 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && m.text.includes("任务目标：任务A交付")));
    const propCard = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /开始\s+([A-F0-9]{10})/.test(m.text))!;
    const propCode = /开始\s+([A-F0-9]{10})/.exec(propCard.text)![1]!;
    await gw.receive(callbackUpdate({
      updateId: 16,
      callbackId: "cb-task-start-a",
      data: `task_start:${propCode}`,
      messageId: propCard.messageId,
      botId: 100,
      messageThreadId: 101,
    }));
    await approveTopicWrite(4);
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /任务已交付，待你验收/.test(m.text)));
    const acceptCard = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /验收\s+([A-F0-9]{10})/.test(m.text))!;
    const acceptCode = /验收\s+([A-F0-9]{10})/.exec(acceptCard.text)![1]!;
    // Topic B cannot accept Topic A's WorkTask
    await gw.receive(msgUpdate({ updateId: nextWtUpdate++, text: `验收 ${acceptCode}`, messageThreadId: 202 }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 202 && /未修改任务/.test(m.text)));
    // Topic A returns -> resumes -> approves write -> accepts
    await gw.receive(callbackUpdate({
      updateId: nextWtUpdate++,
      callbackId: "cb-task-return-a",
      data: `task_return:${acceptCode}`,
      messageId: acceptCard.messageId,
      botId: 100,
      messageThreadId: 101,
    }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /已退回任务/.test(m.text)));
    await gw.receive(msgUpdate({ updateId: nextWtUpdate++, text: "任务A交付-补充说明", messageThreadId: 101 }));
    await until(() => bot.sent.filter((m) => m.messageThreadId === 101 && /任务已交付，待你验收/.test(m.text)).length >= 2);
    const acceptCard2 = [...bot.sent].reverse().find((m) => m.messageThreadId === 101 && /验收\s+([A-F0-9]{10})/.test(m.text))!;
    const acceptCode2 = /验收\s+([A-F0-9]{10})/.exec(acceptCard2.text)![1]!;
    await gw.receive(callbackUpdate({
      updateId: nextWtUpdate++,
      callbackId: "cb-task-accept-a",
      data: `task_accept:${acceptCode2}`,
      messageId: acceptCard2.messageId,
      botId: 100,
      messageThreadId: 101,
    }));
    await until(() => bot.sent.some((m) => m.messageThreadId === 101 && /已验收通过，任务已完成/.test(m.text)));
    host.channelRun = origChannelRun;

    // Restart: bindings preserved on disk, old approval codes dead, no replay
    await host.shutdown();
    activeGw = undefined;
    const reopenedStore = new TelegramStore(storePath, appHome);
    await reopenedStore.load();
    assert.equal(reopenedStore.snapshot().version, 5);
    assert.equal(reopenedStore.getBinding(100, 42, 101)?.threadId, bindingA.threadId);
    assert.equal(reopenedStore.getBinding(100, 42, 202)?.threadId, bindingB.threadId);
    assert.equal(reopenedStore.getBinding(100, 42, 101)?.autonomyPaused, true);
    assert.equal(telegramBindingKey(100, 42, 101), "100:42:101");

    const host2 = await DesktopRuntime.create({
      applicationHome: appHome,
      cwd: root,
      env: { RUNLOOM_CONFIG: configPath },
      modelAlias: "mock",
      model: makeModel(),
      send: () => {},
    });
    activeHost = host2;
    const bot2 = createFakeBotApi({ id: 100, username: "topics_on_bot", hasTopicsEnabled: true });
    const gw2 = new TelegramGateway(host2, reopenedStore, bot2.api);
    activeGw = gw2;
    host2.attachTelegram(gw2);
    await gw2.initialize();
    await until(() => gw2.status().connection === "online");
    await gw2.receive(msgUpdate({ updateId: nextWtUpdate++, text: `允许 ${code2}`, messageThreadId: 101 }));
    await until(() => bot2.sent.some((m) => m.messageThreadId === 101 && /没有批准任何操作/.test(m.text)));
    } finally {
      await activeGw?.close().catch(() => {});
      await activeHost.shutdown().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });
});
