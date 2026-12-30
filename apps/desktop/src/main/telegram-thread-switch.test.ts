import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { MainToRenderer } from "../shared/ui-contract.js";
import { recentThreads, threadTitle } from "../shared/thread-list.js";
import { ConversationDraftStore } from "./conversation-draft-store.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { TelegramApiError, TelegramGateway, type TelegramApi, type TelegramUpdate } from "./telegram-gateway.js";
import { TelegramStore, type TelegramData } from "./telegram-store.js";

function response(tool?: { name: string; input: unknown }, text = "已完成请求。", callId = "call-1") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(tool
          ? [{ type: "tool-call" as const, toolCallId: callId, toolName: tool.name, input: JSON.stringify(tool.input) }]
          : [{ type: "text-start" as const, id: "text" }, { type: "text-delta" as const, id: "text", delta: text }, { type: "text-end" as const, id: "text" }]),
        {
          type: "finish" as const,
          finishReason: { unified: tool ? ("tool-calls" as const) : ("stop" as const), raw: undefined },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
        },
      ],
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Telegram state did not settle");
    await new Promise(done => setTimeout(done, 5));
  }
}

const update = (id: number, text: string, userId = 42, type = "private", messageId = id): TelegramUpdate => ({
  update_id: id,
  message: { message_id: messageId, date: 1, text, chat: { id: userId, type }, from: { id: userId, is_bot: false, first_name: "Owner" } },
});

const callback = (id: number, data: string, messageId: number, userId = 42): TelegramUpdate => ({
  update_id: id,
  callback_query: {
    id: `callback-${id}`,
    data,
    from: { id: userId, is_bot: false, first_name: "Owner" },
    message: { message_id: messageId, chat: { id: userId, type: "private" }, from: { id: 100, is_bot: true, first_name: "Serika" } },
  },
});

async function fixture(
  stream: (call: number, prompt?: string, tools?: string[]) => Promise<ReturnType<typeof response>> = async () => response(),
  shellEnabled = false,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-switch-")));
  const workspace = join(root, "workspace"), applicationHome = join(root, "profile"), configPath = join(root, "config.json");
  await mkdir(workspace);
  await writeFile(
    configPath,
    JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true }, shell: { enabled: shellEnabled }, task: { enabled: true } },
    }),
  );
  let calls = 0, time = Date.now(), sends = 0;
  let sendError: TelegramApiError | undefined, commandError: Error | undefined;
  const events: MainToRenderer[] = [], sent: string[] = [];
  const keyboards: { messageId: number; markup: unknown }[] = [];
  const commands: { command: string; description: string }[][] = [];
  const host = await DesktopRuntime.create({
    applicationHome, cwd: root, env: { RUNLOOM_CONFIG: configPath }, modelAlias: "mock",
    model: new MockLanguageModelV3({ doStream: async ({ prompt, tools }) => stream(++calls, JSON.stringify(prompt), (tools ?? []).map(t => t.name)) }),
    send: event => { events.push(event); },
  });
  const store = new TelegramStore(join(applicationHome, "resident", "telegram.json"), applicationHome);
  await store.load();
  const api: TelegramApi = {
    identity: async () => ({ id: 100, username: "serika_test" }),
    webhook: async () => ({ url: "" }),
    updates: async (_offset, signal) => new Promise(resolve => { if (signal.aborted) resolve([]); else signal.addEventListener("abort", () => resolve([]), { once: true }); }),
    send: async (_chat, text, _signal, _format, markup) => { sends++; if (sendError) throw sendError; sent.push(text); if (markup) keyboards.push({ messageId: sends, markup }); return sends; },
    answerCallback: async () => {},
    setCommands: async list => { if (commandError) throw commandError; commands.push([...list]); },
  };
  const gateway = new TelegramGateway(host, store, api, () => time);
  host.attachTelegram(gateway);
  await gateway.initialize();
  const bind = async () => {
    await gateway.setEnabled(true);
    const code = gateway.beginPairing().pairing!.code;
    await gateway.receive(update(1, `/start ${code}`));
    await gateway.confirmPairing(code);
  };
  return {
    root, workspace, configPath, host, store, gateway, api, sent, keyboards, commands, events, bind,
    calls: () => calls,
    failCommands: (error: Error | undefined) => { commandError = error; },
    advanceTime: (ms: number) => { time += ms; },
    now: () => time,
    cleanup: async () => { await host.shutdown(); await rm(root, { recursive: true, force: true }); },
  };
}

it("shared thread-list preserves recent 5 sorting and human-facing titles", () => {
  const rows = [
    { threadId: "t1", transcriptDirectory: "/w", title: "旧对话一", messageCount: 2, savedAt: "2026-10-01T00:00:00Z" },
    { threadId: "t2", transcriptDirectory: "/w", title: "6f1c2a90-7b34-41d2-9abc-0d11e22f3344", messageCount: 1, savedAt: "2026-10-05T00:00:00Z" },
    { threadId: "t3", transcriptDirectory: "/w", title: "新对话", messageCount: 0, emptyVerified: true },
  ];
  const recent = recentThreads(rows, "t1");
  assert.deepEqual(recent.map(r => r.threadId), ["t1", "t2"]);
  assert.equal(threadTitle(recent[1]!), "当前对话");
});

it("v4 upgrades seamlessly from v1-v3, retains v3 fields, validates threads keyboards and rejects corrupt v3/v4 records without altering disk", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-channel-v4-thread-")));
  try {
    const directory = join(root, "private"), path = join(directory, "telegram.json");
    await mkdir(directory, { mode: 0o700 });
    const v3Seed: TelegramData = {
      version: 3, workspace: root, enabled: true, botId: 100, offset: 5, autonomyPaused: true,
      owner: { userId: 42, chatId: 42, name: "owner", threadId: "thread-a" }, routes: [],
      inputs: [
        { key: "42:1", updateId: 1, text: "fwd", forwarded: true, state: "finished", runId: "r1", taskId: null },
        { key: "42:2", updateId: 2, text: "", nonText: true, state: "rejected", runId: null, taskId: null },
        { key: "42:3", updateId: 3, text: "steer", steerId: "tg:42:3", state: "finished", runId: "r1", taskId: null },
      ],
      deliveries: [
        { key: "proposal:ABCDEF1234", chatId: 42, text: "p", state: "submitted", messageId: 1,
          keyboard: { inline_keyboard: [[{ text: "开始任务", callback_data: "task_start:ABCDEF1234" }, { text: "取消", callback_data: "task_cancel:ABCDEF1234" }]] } },
        { key: "review:ABCDEF1234", chatId: 42, text: "r", state: "submitted", messageId: 2,
          keyboard: { inline_keyboard: [[{ text: "已知晓，不重做，继续新对话", callback_data: "ack_unknown:ABCDEF1234" }]] } },
      ],
    };
    await writeFile(path, JSON.stringify(v3Seed), { mode: 0o600 });
    const store = new TelegramStore(path, root); await store.load();
    assert.equal(store.snapshot().version, 3);

    const corruptPath = join(directory, "corrupt-v3.json");
    await writeFile(corruptPath, JSON.stringify({ ...v3Seed, inputs: [{ key: "42:9", updateId: 9, text: "x", threadId: "thread-b", state: "bound", runId: "r9", taskId: null }] }), { mode: 0o600 });
    await assert.rejects(new TelegramStore(corruptPath, root).load(), /Telegram 状态无效/);

    await store.update(data => {
      data.inputs.push({ key: "42:4", updateId: 4, text: "hello", threadId: "thread-b", state: "bound", runId: "r2", taskId: null });
      data.deliveries.push({
        key: "threads:ABCDEF1234", chatId: 42, text: "最近对话", state: "pending", messageId: null,
        keyboard: { inline_keyboard: [
          [{ text: "1. 当前对话（当前）", callback_data: "thread_select:ABCDEF1234:1" }],
          [{ text: "2. 另一条对话", callback_data: "thread_select:ABCDEF1234:2" }],
        ] },
      });
    });
    const beforeFault = await readFile(path);
    const reopened = new TelegramStore(path, root); await reopened.load();
    assert.equal(reopened.snapshot().version, 4);
    assert.equal(reopened.snapshot().inputs.find(x => x.key === "42:4")?.threadId, "thread-b");
    assert.equal(reopened.snapshot().autonomyPaused, true);

    for (const mutate of [
      (d: TelegramData) => { d.inputs.push({ key: "42:empty", updateId: 10, text: "x", threadId: "", state: "bound", runId: "r10", taskId: null }); },
      (d: TelegramData) => { d.inputs.push({ key: "42:long", updateId: 11, text: "x", threadId: "a".repeat(257), state: "bound", runId: "r11", taskId: null }); },
      (d: TelegramData) => { d.inputs.push({ key: "42:nt", updateId: 12, text: "", nonText: true, threadId: "thread-a", state: "rejected", runId: null, taskId: null }); },
      (d: TelegramData) => { d.deliveries.push({ key: "threads:DEAD000001", chatId: 42, text: "bad", state: "pending", messageId: null, keyboard: { inline_keyboard: [] } }); },
      (d: TelegramData) => { d.deliveries.push({ key: "threads:DEAD000002", chatId: 42, text: "bad", state: "pending", messageId: null,
        keyboard: { inline_keyboard: Array.from({ length: 6 }, (_, i) => [{ text: `${i + 1}`, callback_data: `thread_select:DEAD000002:${Math.min(i + 1, 5)}` }]) } }); },
      (d: TelegramData) => { d.deliveries.push({ key: "threads:DEAD000003", chatId: 42, text: "bad", state: "pending", messageId: null,
        keyboard: { inline_keyboard: [[{ text: "越界", callback_data: "thread_select:DEAD000003:6" }]] } }); },
      (d: TelegramData) => { d.deliveries.push({ key: "threads:DEAD000004", chatId: 42, text: "bad", state: "pending", messageId: null,
        keyboard: { inline_keyboard: [[{ text: "伪造", callback_data: "allow:DEAD000004" }]] } }); },
    ]) {
      await assert.rejects(reopened.update(mutate), /无效/);
      assert.deepEqual(await readFile(path), beforeFault);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("TG registers bot menu commands without blocking startup when setCommands fails", async () => {
  const f = await fixture();
  try {
    await f.bind();
    assert.deepEqual(f.commands[0]!.map(item => item.command), ["new", "threads", "where", "confirm", "capabilities", "help"]);
    await f.gateway.setEnabled(false);
    f.failCommands(new Error("menu unavailable"));
    await f.gateway.setEnabled(true);
    assert.equal(f.gateway.status().connection, "online");
    await f.gateway.receive(update(2, "菜单失败也不影响消息"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:2")?.state === "submitted");
    assert.equal(f.calls(), 1);
  } finally { await f.cleanup(); }
});

it("desktop thread switches stay decoupled from TG's bound thread and never expose raw UUIDs", async () => {
  const f = await fixture(async n => response(undefined, `回复-${n}`));
  try {
    await f.bind();
    await f.gateway.receive(update(2, "第一条桌面旧话题"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:2")?.state === "submitted");
    const threadA = f.host.info().threadId;

    await f.host.createThread();
    const threadB = f.host.info().threadId;
    assert.notEqual(threadB, threadA);
    await f.host.current.run("桌面上刚聊的行程安排", { desktopEntry: true } as never);
    await until(() => f.host.current.snapshot().state.kind === "idle");

    await f.gateway.receive(update(3, "/where"));
    assert.equal(f.calls(), 2);
    assert.equal(f.sent.at(-1), "当前对话：《第一条桌面旧话题》");
    assert.equal(f.sent.at(-1)!.includes(threadA), false, "must not expose raw thread UUID");
    assert.equal(f.sent.at(-1)!.includes(threadB), false, "must not expose raw thread UUID");

    await f.gateway.receive(update(4, "手机继续聊刚才那件事"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:4")?.state === "submitted");
    const firstAfterDeskSwitch = f.store.snapshot().inputs.find(x => x.key === "42:4")!;
    assert.equal(firstAfterDeskSwitch.threadId, threadA, "Desktop switch must not hijack TG's bound thread");
    assert.equal(f.host.info().threadId, threadB, "TG message must not switch Desktop view");
    assert.equal(f.sent.at(-1), "回复-3");
    assert.ok((await f.host.channelReceipt(threadA, firstAfterDeskSwitch.runId!))?.runId);

    await f.gateway.receive(update(5, "同对话第二条不重复提示"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:5")?.state === "submitted");
    assert.equal(f.sent.at(-1), "回复-4");
  } finally { await f.cleanup(); }
});

it("TG /threads button selection and /new [follow-up] switch TG's own thread independently without hijacking Desktop UI", async () => {
  const f = await fixture(async (n, prompt) => response(undefined, prompt?.includes("一步新建问题") ? "一步新建答复" : `模型回复-${n}`));
  try {
    await f.bind();
    await f.gateway.receive(update(2, "报销单明细确认"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:2")?.state === "submitted");
    const threadA = f.host.info().threadId;

    await f.gateway.receive(update(3, "/new"));
    const threadB = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadB, threadA);
    assert.equal(f.host.info().threadId, threadA, "TG /new must leave Desktop UI on threadA");
    assert.equal(f.sent.at(-1), "已切换到新对话，直接发送内容即可。");
    assert.equal(f.events.some(event => event.type === "identity-changed" && event.info.threadId === threadB), false);
    await f.gateway.receive(update(4, "新对话"));
    assert.equal(f.store.snapshot().owner!.threadId, threadB, "reuses already-empty new conversation without creating orphan threads");
    assert.equal(f.host.info().threadId, threadA);

    await f.gateway.receive(update(5, "旅行机票预订"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:5")?.state === "submitted");

    await f.gateway.receive(update(6, "/threads"));
    const threadsCard = f.store.snapshot().deliveries.find(x => x.key.startsWith("threads:"))!;
    assert.equal(threadsCard.state, "submitted");
    const markup = f.keyboards.at(-1)!.markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    assert.equal(markup.inline_keyboard.length, 2);
    const targetRow = markup.inline_keyboard.find(row => row[0]!.text.includes("报销单明细确认"))!;
    await f.gateway.receive(callback(7, targetRow[0]!.callback_data, threadsCard.messageId!));
    assert.equal(f.store.snapshot().owner!.threadId, threadA);
    assert.equal(f.host.info().threadId, threadA);
    assert.equal(f.sent.at(-1), "已切换到《报销单明细确认》。");
    assert.equal((await f.host.telegramStatus()).activeThread?.title, "报销单明细确认");

    await f.gateway.receive(update(8, "/new 一步新建问题"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:8")?.state === "submitted");
    const threadC = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadC, threadA);
    assert.notEqual(threadC, threadB);
    assert.equal(f.host.info().threadId, threadA, "TG /new follow-up must keep Desktop UI untouched");
    assert.equal(f.sent.at(-1), "一步新建答复");
    assert.equal(f.store.snapshot().inputs.find(x => x.key === "42:8")?.threadId, threadC);
  } finally { await f.cleanup(); }
});

it("per-inbound threadId isolates receipt recovery and desktop unknown review across thread switches", async () => {
  let step = 0;
  const f = await fixture(async () => step++ === 0
    ? response({ name: "shell_exec", input: { command: "printf started > marker; sleep 60", cwd: "." } })
    : response(undefined, "对话A正常回执"), true);
  let restarted: TelegramGateway | undefined;
  try {
    await f.bind();
    const threadA = f.host.info().threadId;
    await f.gateway.receive(update(2, "对话A中触发未知"));
    await until(() => f.sent.some(x => /允许 [A-F0-9]{10}/.test(x)));
    const approvalCode = /允许 ([A-F0-9]{10})/.exec(f.sent.at(-1)!)![1]!;
    await f.gateway.receive(update(3, `允许 ${approvalCode}`));
    await until(async () => { try { return await readFile(join(f.workspace, "marker"), "utf8") === "started"; } catch { return false; } });
    await f.gateway.receive(update(4, "停止"));
    await until(() => f.store.snapshot().inputs.find(x => x.key === "42:2")?.state === "unknown");
    assert.equal(f.store.snapshot().inputs.find(x => x.key === "42:2")!.threadId, threadA);

    await f.host.createThread();
    const threadB = f.host.info().threadId;
    assert.notEqual(threadB, threadA);
    await assert.rejects(f.host.reviewTelegramInput({ key: "42:2", note: "错误对话核对" }), /打开 Telegram 对话/);
    await f.host.selectThread(threadA);
    await f.host.reviewTelegramInput({ key: "42:2", note: "已在对话A核对实际文件状态" });
    assert.equal(f.store.snapshot().inputs.find(x => x.key === "42:2")?.state, "reviewed");

    await f.gateway.receive(update(5, "对话A待恢复回复"));
    await until(() => f.store.snapshot().inputs.find(x => x.key === "42:5")?.state === "finished");
    await f.gateway.close();
    await f.store.update(data => {
      data.inputs.find(x => x.key === "42:5")!.state = "bound";
      data.deliveries = data.deliveries.filter(x => x.key !== "result:42:5");
      data.owner!.threadId = threadB;
    });
    await f.host.selectThread(threadB);
    const store2 = new TelegramStore(f.store.path, f.store.workspace); await store2.load();
    restarted = new TelegramGateway(f.host, store2, f.api, f.now);
    await restarted.initialize(); await restarted.start();
    await until(() => store2.snapshot().deliveries.find(x => x.key === "result:42:5")?.state === "submitted");
    assert.equal(store2.snapshot().inputs.find(x => x.key === "42:5")?.state, "finished");
    assert.ok(f.sent.includes("对话A正常回执"));
  } finally { await restarted?.close(); await f.cleanup(); }
});

it("single-thread telegramAutonomy never expands silently across threads until re-confirmed on desktop, and forwarded text never gains autonomy", async () => {
  const f = await fixture();
  let restarted: DesktopRuntime | undefined;
  let restartedGateway: TelegramGateway | undefined;
  try {
    await f.bind();
    const threadA = f.host.info().threadId;
    await f.host.createThread({ preserveDraft: true });
    const threadB = f.host.info().threadId;
    assert.notEqual(threadB, threadA);
    await f.host.selectThread(threadA);
    await f.gateway.close();
    await f.host.shutdown();

    const cfg = JSON.parse(await readFile(f.configPath, "utf8"));
    cfg.telegramAutonomy = { authorizedDirectory: f.workspace, botId: 100, userId: 42, chatId: 42, threadId: threadA };
    await writeFile(f.configPath, JSON.stringify(cfg, null, 2));

    let modelCalls = 0;
    let nextWrite: { path: string; content: string } | undefined;
    restarted = await DesktopRuntime.create({
      applicationHome: join(f.root, "profile"), cwd: f.root, env: { RUNLOOM_CONFIG: f.configPath }, modelAlias: "mock",
      model: new MockLanguageModelV3({ doStream: async () => {
        modelCalls++;
        const call = nextWrite;
        nextWrite = undefined;
        return response(call ? { name: "write_file", input: call } : undefined, `done-${modelCalls}`);
      } }),
      send: () => {},
    });
    const store = new TelegramStore(f.store.path, f.store.workspace); await store.load();
    restartedGateway = new TelegramGateway(restarted, store, f.api, f.now);
    restarted.attachTelegram(restartedGateway);
    await restartedGateway.initialize(); await restartedGateway.start();

    assert.equal(restartedGateway.status().autonomyEnabled, true);
    assert.equal(restartedGateway.status().autonomyThreadBound, true);

    // Desktop switching to threadB must NOT change TG's bound threadA or its autonomy status.
    await restarted.selectThread(threadB);
    assert.equal(restartedGateway.status().autonomyEnabled, true);
    assert.equal(restartedGateway.status().autonomyThreadBound, true);

    // Switching TG itself to threadB must NOT silently expand single-thread autonomy.
    await restartedGateway.applyNaturalThreadSwitch(threadA, threadB);
    assert.equal(restartedGateway.status().autonomyEnabled, false);
    assert.equal(restartedGateway.status().autonomyThreadBound, true);
    nextWrite = { path: "blocked-b.txt", content: "must-not-write" };
    await restartedGateway.receive(update(20, "在对话B写文件必须确认"));
    await until(() => !!restarted!.channelSnapshot(threadB).snapshot.pendingApproval);
    assert.equal(restarted.channelSnapshot(threadB).snapshot.pendingApproval?.toolName, "write_file");
    await restartedGateway.receive(update(21, "停止"));
    await until(() => restarted!.channelSnapshot(threadB).snapshot.state.kind === "idle");
    await assert.rejects(readFile(join(f.workspace, "blocked-b.txt"), "utf8"), { code: "ENOENT" });

    // Rejects forged owner identity or stale expectedEnabled before upgrading.
    await assert.rejects(restarted.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 99, chatId: 42 } }), /绑定已变化/);
    await assert.rejects(restarted.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42, threadId: "foreign-thread" } }), /绑定已变化/);
    await assert.rejects(restarted.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: true, expectedOwner: { userId: 42, chatId: 42 } }), /配置已变化/);

    await restarted.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42 } });
    const upgradedCfg = JSON.parse(await readFile(f.configPath, "utf8"));
    assert.deepEqual(upgradedCfg.telegramAutonomy, { authorizedDirectory: f.workspace, botId: 100, userId: 42, chatId: 42 });
    assert.equal(restartedGateway.status().autonomyEnabled, true);
    assert.equal(restartedGateway.status().autonomyThreadBound, false);

    nextWrite = { path: "scoped-b.txt", content: "from-b" };
    await restartedGateway.receive(update(22, "升级后在对话B写入"));
    await until(() => store.snapshot().inputs.find(x => x.key === "42:22")?.state === "finished");
    assert.equal(await readFile(join(f.workspace, "scoped-b.txt"), "utf8"), "from-b");

    await restartedGateway.applyNaturalThreadSwitch(threadB, threadA);
    nextWrite = { path: "scoped-a.txt", content: "from-a" };
    await restartedGateway.receive(update(23, "切回对话A也免确认"));
    await until(() => store.snapshot().inputs.find(x => x.key === "42:23")?.state === "finished");
    assert.equal(await readFile(join(f.workspace, "scoped-a.txt"), "utf8"), "from-a");

    const fwd = update(24, "帮我把文件改掉");
    fwd.message!.forward_origin = { type: "user" };
    nextWrite = { path: "blocked-fwd.txt", content: "must-not-write" };
    await restartedGateway.receive(fwd);
    await until(() => !!restarted!.channelSnapshot(threadA).snapshot.pendingApproval);
    await restartedGateway.receive(update(25, "停止"));
    await until(() => restarted!.channelSnapshot(threadA).snapshot.state.kind === "idle");
    await assert.rejects(readFile(join(f.workspace, "blocked-fwd.txt"), "utf8"), { code: "ENOENT" });
  } finally { await restartedGateway?.close(); await restarted?.shutdown(); await f.cleanup(); }
});

it("rejects forged, expired, cross-message, corrupt-target, out-of-range and busy thread switches without state drift", async () => {
  const f = await fixture(async n => n === 2
    ? response({ name: "write_file", input: { path: "busy.txt", content: "hold" } })
    : response(undefined, "空闲回复"));
  try {
    await f.bind();
    const threadA = f.host.info().threadId;
    await f.gateway.receive(update(2, "先建立历史对话"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:2")?.state === "submitted");

    await f.gateway.receive(update(3, "触发等待审批以占住运行态"));
    await until(() => !!f.host.current.snapshot().pendingApproval);
    await f.gateway.receive(update(4, "/new"));
    assert.match(f.sent.at(-1)!, /请结束后再新建对话/);
    assert.equal(f.host.info().threadId, threadA);
    await f.gateway.receive(update(5, "/threads"));
    assert.match(f.sent.at(-1)!, /请结束后再切换对话/);
    await f.gateway.receive(update(6, "停止"));
    await until(() => f.host.current.snapshot().state.kind === "idle");
    await f.gateway.receive(update(7, "恢复自主执行"));

    await f.host.createThread();
    const threadB = f.host.info().threadId;
    await f.host.current.run("对话B内容", { desktopEntry: true } as never);
    await until(() => f.host.current.snapshot().state.kind === "idle");
    const listB = (await f.host.listThreads()).find(item => item.threadId === threadB)!;
    await writeFile(join(listB.transcriptDirectory, `${createHash("sha256").update(threadB).digest("hex")}.jsonl`), "{broken json line\n");
    await f.host.selectThread(threadA);

    await f.gateway.receive(update(8, "/threads"));
    const card = f.store.snapshot().deliveries.find(x => x.key.startsWith("threads:"))!;
    const rows = (f.keyboards.at(-1)!.markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    const validCode = /^thread_select:([A-F0-9]{10}):/.exec(rows[0]![0]!.callback_data)![1]!;
    const corruptBtn = rows.find(row => row[0]!.text.includes("当前对话") && row[0]!.callback_data.endsWith(":2")) ?? rows[1]!;

    await f.gateway.receive(callback(9, rows[0]![0]!.callback_data, card.messageId! + 1));
    assert.match(f.sent.at(-1)!, /来源卡片不匹配/);
    await f.gateway.receive(callback(10, "thread_select:DEAD000000:1", card.messageId!));
    assert.match(f.sent.at(-1)!, /已过期、已处理或来源卡片不匹配/);
    await f.gateway.receive(update(11, "选择对话 DEAD000000 1"));
    assert.match(f.sent.at(-1)!, /过期或失效/);
    await f.gateway.receive(update(12, `选择对话 ${validCode} 5`));
    assert.match(f.sent.at(-1)!, /超出当前列表范围/);
    await f.gateway.receive(callback(13, corruptBtn[0]!.callback_data, card.messageId!));
    assert.match(f.sent.at(-1)!, /不可用或记录损坏/);
    assert.equal(f.host.info().threadId, threadA);

    f.advanceTime(6 * 60_000);
    await f.gateway.receive(callback(14, rows[0]![0]!.callback_data, card.messageId!));
    assert.match(f.sent.at(-1)!, /已过期、已处理/);
    assert.equal(f.host.info().threadId, threadA);

    await assert.rejects(f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: null as never }), /授权参数无效/);
    await assert.rejects(f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: 42, chatId: 42, threadId: "" } }), /授权参数无效/);

    await f.store.update((data) => {
      data.deliveries.push({ key: "threads:ABCDEF1234", chatId: 42, text: "stale list", state: "pending", messageId: null });
    });
    await f.gateway.initialize();
    assert.equal(f.store.snapshot().deliveries.find((d) => d.key === "threads:ABCDEF1234")?.state, "cancelled");

    f.host.telegramFailed();
    const failedStatus = await f.host.telegramStatus();
    assert.equal(failedStatus.available, true);
    assert.equal(failedStatus.connection, "failed");
    assert.match(failedStatus.lastError ?? "", /无法读取/);
  } finally { await f.cleanup(); }
});

it("TG /new preserves unsent Mac desktop drafts on an empty conversation and refuses to reuse unverified corrupt draft files", async () => {
  const f = await fixture(async (_n, prompt) => response(undefined, prompt?.includes("手机端一步新建提问") ? "新对话回复" : "旧对话回复"));
  try {
    await f.bind();
    await f.gateway.receive(update(2, "第一条旧对话消息"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:2")?.state === "submitted");
    const threadA = f.host.info().threadId;

    await f.gateway.receive(update(3, "/new"));
    const threadEmptyWithDraft = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadEmptyWithDraft, threadA);
    assert.equal(f.host.info().threadId, threadA, "TG /new must leave Desktop on threadA");

    const drafts = new ConversationDraftStore(join(f.root, "profile", "desktop"));
    const threadEmptyMeta = (await f.host.listThreads()).find(x => x.threadId === threadEmptyWithDraft)!;
    const scopeWithDraft = {
      workspaceRoot: f.host.info().workspaceRoot,
      directory: threadEmptyMeta.transcriptDirectory,
      threadId: threadEmptyWithDraft,
    };
    await drafts.saveDraft(scopeWithDraft, { text: "Mac 上敲了一半还没发的周报草稿", excludeFromMemory: false });
    assert.equal(await drafts.hasSavedContent(scopeWithDraft), true);

    await f.gateway.receive(update(4, "/new 手机端一步新建提问"));
    await until(() => f.store.snapshot().deliveries.find(x => x.key === "result:42:4")?.state === "submitted");
    const threadFromTg = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadFromTg, threadEmptyWithDraft, "must allocate a fresh Thread rather than hijacking the Mac draft Thread");
    assert.equal((await drafts.load(scopeWithDraft)).draft.text, "Mac 上敲了一半还没发的周报草稿");
    assert.equal((await f.host.listThreads()).find(x => x.threadId === threadEmptyWithDraft)?.messageCount, 0);

    await f.gateway.receive(update(5, "/new"));
    const threadBeforeCorrupt = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadBeforeCorrupt, threadFromTg);
    await writeFile(drafts.path, "{corrupt", "utf8");

    await f.gateway.receive(update(6, "/new"));
    const threadAfterCorrupt = f.store.snapshot().owner!.threadId;
    assert.notEqual(threadAfterCorrupt, threadBeforeCorrupt, "unreadable draft file must conservatively avoid reusing unverified Thread");
    assert.equal(await readFile(drafts.path, "utf8"), "{corrupt", "must not overwrite or reset corrupt draft storage");
  } finally {
    await f.cleanup();
  }
});
