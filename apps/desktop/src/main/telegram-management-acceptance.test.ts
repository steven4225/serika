import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { DesktopRuntime } from "./desktop-runtime.js";
import { ResidentClient, createResidentPaths, startResidentServer } from "./resident-transport.js";
import {
  TelegramGateway,
  type TelegramApi,
  type TelegramKeyboard,
  type TelegramUpdate,
} from "./telegram-gateway.js";
import { TelegramStore } from "./telegram-store.js";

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
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((done) => setTimeout(done, 10));
  }
}

interface SentMessage {
  chatId: number;
  text: string;
  keyboard?: TelegramKeyboard;
  messageThreadId?: number | null;
  messageId: number;
}

function createFakeBotApi(options: { id: number; username: string; hasTopicsEnabled?: boolean }) {
  const sent: SentMessage[] = [];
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
    send: async (chatId, text, _signal, _format, keyboard, messageThreadId) => {
      const messageId = ++nextMessageId;
      sent.push({
        chatId,
        text,
        ...(keyboard ? { keyboard } : {}),
        ...(messageThreadId !== undefined ? { messageThreadId } : {}),
        messageId,
      });
      return messageId;
    },
    sendAction: async () => {},
    answerCallback: async () => {},
    setCommands: async () => {},
  };
  return { api, sent };
}

function msgUpdate(params: {
  updateId: number;
  messageId?: number;
  text: string;
  messageThreadId?: number;
  forumTopicCreated?: { name: string };
}): TelegramUpdate {
  return {
    update_id: params.updateId,
    message: {
      message_id: params.messageId ?? params.updateId,
      date: 1,
      chat: { id: 42, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Owner" },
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
  botId?: number;
  messageThreadId?: number;
}): TelegramUpdate {
  return {
    update_id: params.updateId,
    callback_query: {
      id: params.callbackId,
      from: { id: 42, is_bot: false, first_name: "Owner" },
      data: params.data,
      message: {
        message_id: params.messageId,
        chat: { id: 42, type: "private" },
        from: { id: params.botId ?? 100, is_bot: true, first_name: "Bot" },
        ...(params.messageThreadId !== undefined ? { message_thread_id: params.messageThreadId, is_topic_message: true } : {}),
      },
    },
  };
}

function latestUserText(prompt: readonly { role: string; content: unknown }[]): string {
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const msg = prompt[i]!;
    if (msg.role === "user" && Array.isArray(msg.content)) {
      return msg.content.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
    }
  }
  return "";
}

function promptAllText(prompt: readonly { role: string; content: unknown }[]): string {
  return prompt.flatMap((msg) =>
    Array.isArray(msg.content)
      ? msg.content.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : []))
      : [],
  ).join("\n");
}

function hasToolResult(prompt: readonly { role: string; content: unknown }[]): boolean {
  let lastUser = prompt.length - 1;
  while (lastUser >= 0 && prompt[lastUser]?.role !== "user") lastUser -= 1;
  return prompt.slice(lastUser + 1).some((msg) => msg.role === "tool");
}

describe("Wave 5 M4 unified channel management and dual-conversation parallel acceptance (Issue #186)", () => {
  it("completes multi-bot pairing, isolated Topic contexts, parallel approval/steer, per-binding autonomy, Topic unbind guards, and restart safety", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-m4-accept-")));
    const workspace = join(root, "workspace");
    const appHome = join(root, "profile");
    const configPath = join(root, "config.json");
    await mkdir(workspace, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true }, shell: { enabled: false }, task: { enabled: true } },
    }));

    const topicBStarted = deferred<void>();
    const topicBRelease = deferred<void>();
    let topicACallSeq = 0;

    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const text = latestUserText(prompt);
        const history = promptAllText(prompt);
        if (text.includes("暗号是什么")) {
          const seen: string[] = [];
          if (history.includes("红杉")) seen.push("红杉");
          if (history.includes("蓝鲸")) seen.push("蓝鲸");
          return toolOrText(undefined, `暗号回忆：${seen.join(",") || "无"}`);
        }
        if (text.includes("话题A写入")) {
          if (!hasToolResult(prompt)) {
            topicACallSeq += 1;
            const fileName = topicACallSeq === 1 ? "topic-a-1.txt" : topicACallSeq === 2 ? "topic-a-auto.txt" : "topic-a-after-unbind.txt";
            return toolOrText({ name: "write_file", input: { path: fileName, content: `seq:${topicACallSeq}` } }, undefined, `call-wa-${topicACallSeq}`);
          }
          return toolOrText(undefined, `话题A写入完成#${topicACallSeq}`);
        }
        if (text.includes("话题B慢任务")) {
          topicBStarted.resolve();
          await topicBRelease.promise;
          return toolOrText(undefined, "话题B慢任务完成");
        }
        if (text.includes("顺便简洁点")) {
          return toolOrText(undefined, "话题B慢任务完成（简洁版）");
        }
        if (text.includes("话题B写入")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({ name: "write_file", input: { path: "topic-b.txt", content: "from B" } }, undefined, "call-wb");
          }
          return toolOrText(undefined, "话题B写入完成");
        }
        if (text.includes("工作Bot写入")) {
          if (!hasToolResult(prompt)) {
            return toolOrText({ name: "write_file", input: { path: "work-bot.txt", content: "from work" } }, undefined, "call-work");
          }
          return toolOrText(undefined, "工作Bot写入完成");
        }
        return toolOrText(undefined, `OK:${text}`);
      },
    });

    const botA = createFakeBotApi({ id: 100, username: "main_bot", hasTopicsEnabled: true });
    const botB = createFakeBotApi({ id: 200, username: "work_bot", hasTopicsEnabled: false });
    const storePath = join(appHome, "resident", "telegram.json");
    const store = new TelegramStore(storePath, appHome);
    await store.load();

    let gateway!: TelegramGateway;
    const paths = createResidentPaths(appHome, join(root, "sock", "r.sock"));
    const scope = { applicationHome: appHome, configPath };
    const server = await startResidentServer({
      paths,
      scope,
      createRuntime: async (send) => {
        const host = await DesktopRuntime.create({
          applicationHome: appHome,
          cwd: root,
          env: { RUNLOOM_CONFIG: configPath },
          modelAlias: "mock",
          model,
          send,
        });
        gateway = new TelegramGateway(host, store, [
          { accountId: "default", tokenEnvKey: "TELEGRAM_BOT_TOKEN", api: botA.api },
          { accountId: "work", tokenEnvKey: "TELEGRAM_BOT_TOKEN_WORK", api: botB.api },
        ]);
        host.attachTelegram(gateway);
        await gateway.initialize();
        return host;
      },
    });
    const client = await ResidentClient.connect({ paths, scope, send: () => {} });

    try {
      // Step 1: Enable and pair both Bots via ResidentClient; secondary Bot gets its own Thread
      await client.setTelegramEnabled({ accountId: "default", enabled: true });
      await client.setTelegramEnabled({ accountId: "work", enabled: true });
      await until(() => {
        const st = gateway.status();
        return st.accounts?.every((a) => a.connection === "online") === true;
      });
      const pairA = await client.beginTelegramPairing({ accountId: "default" });
      const codeA = pairA.accounts!.find((a) => a.accountId === "default")!.pairing!.code;
      await gateway.receive(msgUpdate({ updateId: 1, text: `/start ${codeA}` }), "default");
      await client.confirmTelegramPairing({ accountId: "default", code: codeA });

      const pairB = await client.beginTelegramPairing({ accountId: "work" });
      const codeB = pairB.accounts!.find((a) => a.accountId === "work")!.pairing!.code;
      await gateway.receive(msgUpdate({ updateId: 1, text: `/start ${codeB}` }), "work");
      await client.confirmTelegramPairing({ accountId: "work", code: codeB });

      const afterPair = await client.telegramStatus();
      assert.equal(afterPair.accounts?.length, 2);
      assert.equal(afterPair.bindings?.length, 2);
      const defaultMain = afterPair.bindings!.find((b) => b.accountId === "default" && b.messageThreadId === null)!;
      const workMain = afterPair.bindings!.find((b) => b.accountId === "work" && b.messageThreadId === null)!;
      assert.notEqual(defaultMain.threadId, workMain.threadId);
      assert.equal(defaultMain.canUnbind, false);
      assert.equal(workMain.canUnbind, false);
      assert.equal(gateway.autonomyBinding()?.botId, 100);
      assert.equal(gateway.autonomyBinding()?.messageThreadId, null);

      // Step 2: Topic A ("红杉") and Topic B ("蓝鲸") auto-create isolated Threads
      await gateway.receive(msgUpdate({ updateId: 2, messageThreadId: 101, text: "", forumTopicCreated: { name: "红杉项目" } }), "default");
      await gateway.receive(msgUpdate({ updateId: 3, messageThreadId: 101, text: "记住暗号：红杉" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && m.text.includes("OK:记住暗号：红杉")));
      await gateway.receive(msgUpdate({ updateId: 4, messageThreadId: 202, text: "", forumTopicCreated: { name: "蓝鲸项目" } }), "default");
      await gateway.receive(msgUpdate({ updateId: 5, messageThreadId: 202, text: "记住暗号：蓝鲸" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 202 && m.text.includes("OK:记住暗号：蓝鲸")));

      await gateway.receive(msgUpdate({ updateId: 6, messageThreadId: 101, text: "暗号是什么" }), "default");
      await gateway.receive(msgUpdate({ updateId: 7, messageThreadId: 202, text: "暗号是什么" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && m.text.includes("暗号回忆：红杉")));
      await until(() => botA.sent.some((m) => m.messageThreadId === 202 && m.text.includes("暗号回忆：蓝鲸")));
      assert.equal(botA.sent.some((m) => m.messageThreadId === 101 && m.text.includes("蓝鲸")), false);
      assert.equal(botA.sent.some((m) => m.messageThreadId === 202 && m.text.includes("红杉")), false);

      const bindingA = store.getBinding(100, 42, 101)!;
      const bindingB = store.getBinding(100, 42, 202)!;
      assert.notEqual(bindingA.threadId, bindingB.threadId);
      assert.equal(bindingA.title, "红杉项目");
      assert.equal(bindingB.title, "蓝鲸项目");

      // Step 3: Parallel execution — Topic A awaiting approval, Topic B running + Desktop opens Topic A + Steer + /confirm + cross-Topic code reject
      await gateway.receive(msgUpdate({ updateId: 8, messageThreadId: 101, text: "话题A写入" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)));
      const cardA1 = [...botA.sent].reverse().find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
      const oldCodeA = /允许\s+([A-F0-9]{10})/.exec(cardA1.text)![1]!;

      await gateway.receive(msgUpdate({ updateId: 9, messageThreadId: 202, text: "话题B慢任务" }), "default");
      await topicBStarted.promise;

      // Live status reflects both parallel Topics accurately
      const liveStatus = await client.telegramStatus();
      const statusA = liveStatus.bindings!.find((b) => b.key === "100:42:101")!;
      const statusB = liveStatus.bindings!.find((b) => b.key === "100:42:202")!;
      assert.equal(statusA.runState, "awaiting_approval");
      assert.equal(statusA.canUnbind, false);
      assert.equal(statusB.runState, "running");
      assert.equal(statusB.canUnbind, false);

      // Opening Topic A on Desktop shows pending approval without interrupting Topic B
      await client.selectThread(bindingA.threadId);
      assert.equal(client.current.snapshot().pendingApproval?.toolName, "write_file");
      assert.equal(server.runtime.channelSnapshot(bindingB.threadId).snapshot.state.kind, "running");

      // Negative guards: cannot unbind main chat or busy/awaiting Topics
      await assert.rejects(client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: null as never }), /主私聊绑定不能解绑/);
      await assert.rejects(client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: 0 }), /主私聊绑定不能解绑/);
      await assert.rejects(client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: 101 }), /正在执行或等待确认/);
      await assert.rejects(client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: 202 }), /正在执行或等待确认/);

      // Silent Steer on Topic B + release
      await gateway.receive(msgUpdate({ updateId: 10, messageThreadId: 202, text: "顺便简洁点" }), "default");
      await until(() => store.snapshot().inputs.find((x) => x.key === "42:10")?.state === "finished");
      topicBRelease.resolve();
      await until(() => botA.sent.some((m) => m.messageThreadId === 202 && m.text.includes("话题B慢任务完成")));

      // /confirm renews Topic A code; old code rejected; cross-Topic code rejected
      await gateway.receive(msgUpdate({ updateId: 11, messageThreadId: 101, text: "/confirm" }), "default");
      await until(() => botA.sent.filter((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)).length >= 2);
      const cardA2 = [...botA.sent].reverse().find((m) => m.messageThreadId === 101 && /允许\s+([A-F0-9]{10})/.test(m.text))!;
      const newCodeA = /允许\s+([A-F0-9]{10})/.exec(cardA2.text)![1]!;
      assert.notEqual(newCodeA, oldCodeA);

      await gateway.receive(msgUpdate({ updateId: 12, messageThreadId: 101, text: `允许 ${oldCodeA}` }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && /失效|过期/.test(m.text)));
      await gateway.receive(msgUpdate({ updateId: 13, messageThreadId: 202, text: `允许 ${newCodeA}` }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 202 && /失效|过期|不匹配/.test(m.text)));
      await gateway.receive(callbackUpdate({ updateId: 14, callbackId: "cb-a1", data: `allow:${newCodeA}`, messageId: cardA2.messageId, messageThreadId: 101 }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && m.text.includes("话题A写入完成#1")));
      assert.equal(await readFile(join(workspace, "topic-a-1.txt"), "utf8"), "seq:1");

      // Step 4: Per-binding autonomy toggle — ONLY Topic A gets autonomy; main chat, Topic B, and work Bot remain per-action
      await until(() => gateway.status().bindings!.every((b) => b.runState === "idle"));
      await assert.rejects(
        client.setTelegramAutonomyEnabled(null as never),
        /绑定已变化|授权参数无效/,
      );
      await assert.rejects(
        client.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42 }, botId: 100, messageThreadId: 101, extraField: true } as never),
        /绑定已变化|授权参数无效/,
      );
      await assert.rejects(
        client.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42 }, botId: 999, messageThreadId: 101 }),
        /请先连接并核对|绑定已变化/,
      );
      await assert.rejects(
        client.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: true, expectedOwner: { userId: 42, chatId: 42 }, botId: 100, messageThreadId: 101 }),
        /配置已变化/,
      );
      const afterAutonomy = await client.setTelegramAutonomyEnabled({
        enabled: true,
        expectedEnabled: false,
        expectedOwner: { userId: 42, chatId: 42 },
        botId: 100,
        messageThreadId: 101,
      });
      assert.equal(afterAutonomy.bindings!.find((b) => b.key === "100:42:101")?.autonomyEnabled, true);
      assert.equal(afterAutonomy.bindings!.find((b) => b.key === "100:42:202")?.autonomyEnabled, false);
      assert.equal(afterAutonomy.bindings!.find((b) => b.key === "100:42:main")?.autonomyEnabled, false);
      assert.equal(afterAutonomy.bindings!.find((b) => b.key === "200:42:main")?.autonomyEnabled, false);

      const diskCfg = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(diskCfg.telegramAutonomy, undefined);
      assert.deepEqual(diskCfg.telegramAutonomyBindings, [
        { authorizedDirectory: workspace, botId: 100, userId: 42, chatId: 42, messageThreadId: 101 },
      ]);

      // Topic A executes write_file without confirmation
      await gateway.receive(msgUpdate({ updateId: 15, messageThreadId: 101, text: "话题A写入" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 101 && m.text.includes("话题A写入完成#2")));
      assert.equal(await readFile(join(workspace, "topic-a-auto.txt"), "utf8"), "seq:2");

      // Topic B and work Bot still prompt for approval
      await gateway.receive(msgUpdate({ updateId: 16, messageThreadId: 202, text: "话题B写入" }), "default");
      await until(() => botA.sent.some((m) => m.messageThreadId === 202 && /允许\s+[A-F0-9]{10}/.test(m.text)));
      await gateway.receive(msgUpdate({ updateId: 17, messageThreadId: 202, text: "停止" }), "default");
      await until(() => server.runtime.channelSnapshot(bindingB.threadId).snapshot.state.kind === "idle");

      await gateway.receive(msgUpdate({ updateId: 2, text: "工作Bot写入" }), "work");
      await until(() => botB.sent.some((m) => /允许\s+[A-F0-9]{10}/.test(m.text)));
      await gateway.receive(msgUpdate({ updateId: 3, text: "停止" }), "work");
      await until(() => server.runtime.channelSnapshot(workMain.threadId).snapshot.state.kind === "idle");

      // Step 5: Unbind Topic A — blocked while unknown input exists, succeeds after review, cleans route/pending/autonomy, keeps history
      await store.update((data) => {
        data.inputs.push({
          key: "42:999",
          updateId: 999,
          text: "中断中的操作",
          botId: 100,
          messageThreadId: 101,
          threadId: bindingA.threadId,
          state: "unknown",
          runId: null,
          taskId: null,
        });
        data.routes.push({
          key: "once:route-a",
          id: "route-a",
          kind: "once",
          chatId: 42,
          userId: 42,
          botId: 100,
          messageThreadId: 101,
          fromRunAt: new Date().toISOString(),
        });
        data.deliveries.push(
          { key: "scheduled:pending-a", chatId: 42, botId: 100, messageThreadId: 101, text: "待发提醒", state: "pending", messageId: null },
          { key: "scheduled:unknown-a", chatId: 42, botId: 100, messageThreadId: 101, text: "未知投递", state: "unknown", messageId: null },
        );
      });
      const reviewStatus = await client.telegramStatus();
      assert.equal(reviewStatus.bindings!.find((b) => b.key === "100:42:101")?.runState, "awaiting_review");
      assert.equal(reviewStatus.bindings!.find((b) => b.key === "100:42:101")?.canUnbind, false);
      await assert.rejects(client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: 101 }), /未知执行结果待核对/);

      // Review unknown input after opening Topic A's Thread on Desktop
      await client.selectThread(bindingA.threadId);
      await client.reviewTelegramInput({ key: "42:999", note: "已核对磁盘，无副作用" });
      await until(() => gateway.status().bindings!.find((b) => b.key === "100:42:101")?.canUnbind === true);

      // Clean unbind removes binding, route, autonomy grant, cancels pending delivery, keeps unknown delivery & Thread history
      const afterUnbind = await client.unbindTelegramTopic({ botId: 100, chatId: 42, messageThreadId: 101 });
      assert.equal(afterUnbind.bindings!.some((b) => b.key === "100:42:101"), false);
      const diskAfterUnbind = JSON.parse(await readFile(configPath, "utf8"));
      assert.equal(diskAfterUnbind.telegramAutonomyBindings, undefined);
      const storeSnap = store.snapshot();
      assert.equal(storeSnap.routes.some((r) => r.key === "once:route-a"), false);
      assert.equal(storeSnap.deliveries.find((d) => d.key === "scheduled:pending-a")?.state, "cancelled");
      assert.equal(storeSnap.deliveries.find((d) => d.key === "scheduled:unknown-a")?.state, "unknown");
      assert.ok((await client.current.history()).length > 0);

      // Sending in Topic 101 again creates a brand-new Thread and defaults to per-action confirmation
      await gateway.receive(msgUpdate({ updateId: 1000, messageThreadId: 101, text: "话题A写入" }), "default");
      await until(() => botA.sent.filter((m) => m.messageThreadId === 101 && /允许\s+[A-F0-9]{10}/.test(m.text)).length >= 3);
      const reboundA = store.getBinding(100, 42, 101)!;
      assert.notEqual(reboundA.threadId, bindingA.threadId);
      await gateway.receive(msgUpdate({ updateId: 1001, messageThreadId: 101, text: "停止" }), "default");
      await until(() => server.runtime.channelSnapshot(reboundA.threadId).snapshot.state.kind === "idle");

      // Restart preserves remaining bindings and never replays unknown delivery
      await gateway.close();
      const reloadedStore = new TelegramStore(storePath, appHome);
      await reloadedStore.load();
      const sentBeforeRestart = botA.sent.length;
      const restartedGateway = new TelegramGateway(server.runtime, reloadedStore, [
        { accountId: "default", tokenEnvKey: "TELEGRAM_BOT_TOKEN", api: botA.api },
        { accountId: "work", tokenEnvKey: "TELEGRAM_BOT_TOKEN_WORK", api: botB.api },
      ]);
      await restartedGateway.initialize();
      await until(() => restartedGateway.status().accounts!.every((a) => a.connection === "online"));
      assert.equal(reloadedStore.getBinding(100, 42, 202)?.threadId, bindingB.threadId);
      assert.equal(reloadedStore.getBinding(100, 42, 101)?.threadId, reboundA.threadId);
      assert.equal(reloadedStore.snapshot().deliveries.find((d) => d.key === "scheduled:unknown-a")?.state, "unknown");
      assert.equal(botA.sent.length, sentBeforeRestart);
      await restartedGateway.close();
    } finally {
      client.detach();
      await server.runtime.shutdown();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
