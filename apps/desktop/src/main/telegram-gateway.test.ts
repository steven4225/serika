import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createTaskStore, formatLocalTaskTime,
  type ExecutionRunRecord, type ExecutionToolRecord, type PendingHerdrSelection, type SelectHerdrTargetInput,
} from "@serika/assistant";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { ProxyAgent, getGlobalDispatcher } from "undici";
import type { DirectorySettingsInput } from "../shared/ui-contract.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { ResidentClient, createResidentPaths, startResidentServer } from "./resident-transport.js";
import {
  TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE,
  TelegramApiError,
  TelegramDirectoryAuthorization,
  TelegramGateway,
  TelegramHerdrSelection,
  createTelegramApi,
  telegramApprovalText,
  telegramBoundedText,
  telegramParts,
  telegramRunResult,
  type TelegramApi,
  type TelegramUpdate,
} from "./telegram-gateway.js";
import { TelegramStore, telegramCapacity, type TelegramData, type TelegramInbound } from "./telegram-store.js";

function response(tool?: { name: string; input: unknown }, text = "已完成请求。", callId = "call-1") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(tool
          ? [{ type: "tool-call" as const, toolCallId: callId, toolName: tool.name, input: JSON.stringify(tool.input) }]
          : [
              { type: "text-start" as const, id: "text" },
              { type: "text-delta" as const, id: "text", delta: text },
              { type: "text-end" as const, id: "text" },
            ]),
        {
          type: "finish" as const,
          finishReason: { unified: tool ? ("tool-calls" as const) : ("stop" as const), raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
        },
      ],
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Telegram state did not settle");
    await new Promise((done) => setTimeout(done, 5));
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
  options: { backgroundReady?: boolean; shellEnabled?: boolean; memoryEnabled?: boolean } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-telegram-suite-")));
  const workspace = join(root, "workspace");
  const applicationHome = join(root, "profile");
  const configPath = join(root, "config.json");
  await mkdir(workspace);
  const backgroundReady = options.backgroundReady ?? true;
  await writeFile(configPath, JSON.stringify({
    version: 2,
    authorizedDirectories: [{ path: workspace, access: "readwrite" }],
    modules: {
      "read-file": { enabled: true },
      memory: { enabled: options.memoryEnabled === true },
      shell: { enabled: options.shellEnabled === true },
      task: { enabled: true },
    },
  }));
  let calls = 0;
  let time = Date.now();
  const host = await DesktopRuntime.create({
    applicationHome,
    cwd: root,
    env: { RUNLOOM_CONFIG: configPath },
    modelAlias: "mock",
    model: new MockLanguageModelV3({
      doStream: async ({ prompt, tools }) => stream(++calls, JSON.stringify(prompt), (tools ?? []).map((t) => t.name)),
    }),
    send: () => {},
    taskAutomation: {
      status: async () => ({ available: true, registered: true, running: backgroundReady, ready: backgroundReady, todoistPlanningAvailable: false }),
      enable: async () => ({ enabled: backgroundReady, ready: backgroundReady }),
    },
  });
  const store = new TelegramStore(join(applicationHome, "resident", "telegram.json"), applicationHome);
  await store.load();
  const sent: string[] = [];
  const keyboards: { messageId: number; markup: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
  let sends = 0;
  let sendError: TelegramApiError | undefined;
  const api: TelegramApi = {
    identity: async () => ({ id: 100, username: "serika_test" }),
    webhook: async () => ({ url: "" }),
    updates: async (_offset, signal) => new Promise((r) => {
      if (signal.aborted) r([]);
      else signal.addEventListener("abort", () => r([]), { once: true });
    }),
    send: async (_chat, text, _signal, _format, markup) => {
      sends += 1;
      if (sendError) throw sendError;
      sent.push(text);
      if (markup) keyboards.push({ messageId: sends, markup });
      return sends;
    },
    answerCallback: async () => {},
  };
  const gateway = new TelegramGateway(host, store, api, () => time);
  host.attachTelegram(gateway);
  await gateway.initialize();
  const bind = async () => {
    await gateway.setEnabled(true);
    const code = gateway.beginPairing().pairing!.code;
    await gateway.receive(update(1, `/start ${code}`));
    assert.equal(store.snapshot().owner, null);
    await gateway.confirmPairing(code);
  };
  return {
    root, workspace, applicationHome, configPath, host, store, gateway, api, sent, keyboards, bind,
    calls: () => calls,
    sends: () => sends,
    failSend: (err: TelegramApiError | undefined) => { sendError = err; },
    advanceTime: (ms: number) => { time += ms; },
    now: () => time,
    cleanup: async () => {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("Telegram channel: API, formatting, store, and helpers", () => {
  it("scopes proxy dispatchers, refuses token leaks or malformed proxies, and escapes HTML/Markdown", async () => {
    const token = "123456:PRIVATE_TEST_TOKEN_ABCDEF";
    const global = getGlobalDispatcher();
    const seen: unknown[] = [];
    let sendAttempts = 0;
    const api = createTelegramApi(token, async (url, init) => {
      seen.push((init as RequestInit & { dispatcher?: unknown }).dispatcher);
      if (String(url).endsWith("sendMessage")) {
        sendAttempts += 1;
        throw new Error(`proxy failed ${url}`);
      }
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    }, { proxyUrl: "http://127.0.0.1:7897" });
    try {
      await api.updates(0, new AbortController().signal);
      await assert.rejects(api.send(42, "hello", new AbortController().signal), (err) =>
        err instanceof TelegramApiError && err.outcome === "unknown" && !err.message.includes(token));
      assert.equal(seen[0] instanceof ProxyAgent, true);
      assert.equal(getGlobalDispatcher(), global);
      assert.equal(sendAttempts, 1);
    } finally {
      await api.close?.();
    }
    for (const badProxy of ["socks5://secret@localhost:7897", "http://localhost:7897/path", "http://localhost:7897/?k=v", "bad"]) {
      assert.throws(() => createTelegramApi(token, fetch, { proxyUrl: badProxy }), (err) =>
        err instanceof Error && err.message.includes("TELEGRAM_PROXY_URL") && !err.message.includes(badProxy));
    }

    const [html] = telegramParts("# 结论\n\n**可以** `a < b` [链](https://example.com/?a=1&b=2) <script>x</script> [坏](javascript:alert(1))");
    assert.match(html!, /<b>结论<\/b>.*<code>a &lt; b<\/code>.*&lt;script&gt;/s);
    assert.equal(html!.includes("javascript:"), false);
    const split = telegramParts(`\`\`\`\n${"水😀<&".repeat(2100)}\n\`\`\``);
    assert.equal(split.length > 1 && split.every((p) => p.length <= 4096), true);
    assert.match(telegramApprovalText("task_create", "内部参数", "ABCDEF1234", { prompt: "喝水", runAt: "2027-01-02T01:00:00Z", arrangement: { kind: "reminder" } }, new Date("2027-01-02T00:00:00Z")), /今天 9:00（北京时间）/);
    const bounded = telegramBoundedText("😀".repeat(20_000));
    assert.equal(bounded.length <= 32_000 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(bounded), true);

    const tool: ExecutionToolRecord = {
      toolCallId: "t", toolName: "read_file", status: "failed", requestedAt: "2026-11-05T00:00:00.000Z",
      startedAt: null, finishedAt: null, inputPreview: "secret-in", inputTruncated: false,
      resultPreview: "secret-out", resultTruncated: false, errorPreview: "secret-err", shell: null,
    };
    const run: ExecutionRunRecord = {
      runId: "r", threadId: "th", phase: "primary", status: "failed", startedAt: "2026-11-05T00:00:00.000Z",
      finishedAt: "2026-11-05T00:00:01.000Z", resultTextPreview: null, resultTextTruncated: false, errorPreview: "secret-run", tools: [],
    };
    const outside = telegramRunResult({ run: { ...run, errorCode: "MODEL_TIMEOUT", tools: [{ ...tool, errorCode: "PATH_OUTSIDE_WORKSPACE" }] }, task: false });
    assert.equal(outside.body.includes(TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE) && !/secret/.test(outside.body), true);
    const uncertain = telegramRunResult({ run: { ...run, status: "completed", tools: [{ ...tool, status: "unknown" }] }, text: "已成功", task: false });
    assert.equal(uncertain.uncertain && !uncertain.body.includes("已成功"), true);
  });

  it("enforces store archival without leaking bodies, blocks unresolved capacity, freezes on write failure, and guards Herdr/directory helpers", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-store-")));
    try {
      const path = join(root, "private", "telegram.json");
      await mkdir(join(root, "private"), { mode: 0o700 });
      const data: TelegramData = {
        version: 1, workspace: root, enabled: true, botId: 100, offset: 1024,
        owner: { userId: 42, chatId: 42, name: "owner", threadId: "tg" }, routes: [],
        inputs: Array.from({ length: 1024 }, (_, n) => ({
          key: `42:${n}`, updateId: n, text: "private-input", state: n === 0 ? "unknown" : "finished", runId: `r-${n}`, taskId: null,
        })),
        deliveries: Array.from({ length: 2048 }, (_, n) => ({
          key: `result:${n}`, chatId: 42, text: "private-delivery", state: n === 0 ? "unknown" : "submitted", messageId: n + 1,
        })),
      };
      await writeFile(path, JSON.stringify(data), { mode: 0o600 });
      const store = new TelegramStore(path, root);
      await store.load();
      assert.equal(telegramCapacity(store.snapshot()).blocked, false);
      const originalRename = fs.promises.rename;
      const fault = t.mock.method(fs.promises, "rename", async (...args: Parameters<typeof originalRename>) => {
        if (args[1] === path) throw new Error("journal rename failed");
        return originalRename(...args);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(store.update((next) => { next.offset = 1025; }));
      } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
      }
      await assert.rejects(store.update((next) => { next.offset = 1025; }), /停止接收/);

      const reopened = new TelegramStore(path, root);
      await reopened.load();
      await reopened.update((next) => {
        next.inputs.push({ key: "42:new", updateId: 1024, text: "new", state: "received", runId: null, taskId: null });
        next.offset = 1025;
      });
      assert.equal(await reopened.hasInput("42:1"), true);
      assert.equal(reopened.snapshot().inputs.find((x) => x.key === "42:0")?.state, "unknown");
      const archived = await readFile(join(root, "private", "telegram-archive", "deliveries", `${createHash("sha256").update("result:1").digest("hex")}.json`), "utf8");
      assert.equal(archived.includes("private-delivery"), false);

      await assert.rejects(reopened.update((next) => next.deliveries.push({
        key: "directory:ABCDEF1234", chatId: 42, text: "b", state: "pending", messageId: null,
        keyboard: { inline_keyboard: [[{ text: "错", callback_data: "allow:ABCDEF1234" }, { text: "错", callback_data: "deny:ABCDEF1234" }]] },
      })), /无效/);
      await assert.rejects(reopened.update((next) => next.inputs.push({
        key: "42:bad", updateId: 1, text: "x", forwarded: true, taskId: "t1", state: "bound", runId: "r1",
      })), /无效/);

      const blockedStore = new TelegramStore(join(root, "blocked", "telegram.json"), root);
      await blockedStore.load();
      await blockedStore.update((next) => {
        next.inputs = Array.from({ length: 1024 }, (_, n) => ({ key: `${n}`, updateId: n, text: "u", state: "unknown", runId: "r", taskId: null }));
      });
      assert.equal(telegramCapacity(blockedStore.snapshot()).blocked, true);
      await assert.rejects(blockedStore.update((next) => next.inputs.push({ key: "x", updateId: 1025, text: "x", state: "received", runId: null, taskId: null })), /已满/);

      const selection: PendingHerdrSelection = {
        selectionId: "sel", toolCallId: "c1",
        candidates: [{ candidateId: "cand", title: "Pi", status: "idle", target: { authorizedDirectory: "/w", session: "s", paneId: "p1", terminalId: "t1" } }],
      };
      let selCtx = { runId: "r", owner: { threadId: "th", userId: 42, chatId: 42 }, selection };
      const chosen: SelectHerdrTargetInput[] = [];
      let lastKey = "";
      const herdr = new TelegramHerdrSelection({
        current: () => selCtx, now: () => 0,
        choose: (input) => { chosen.push(input); return { accepted: true }; },
        send: async (k) => { lastKey = k; return "submitted"; },
      });
      await herdr.publish("sel", true);
      const selCode = lastKey.split(":").at(-1)!;
      selCtx = { ...selCtx, runId: "changed" };
      assert.match(herdr.resolve(`选择 ${selCode} 1`)!, /已过期|已处理/);
      assert.equal(chosen.length, 0);

      const parent = join(root, "orig");
      const foreign = join(root, "foreign");
      await mkdir(join(parent, "grant"), { recursive: true });
      await mkdir(join(foreign, "grant"), { recursive: true });
      const saves: DirectorySettingsInput[] = [];
      const deliveries: { key: string; chatId: number; text: string; state: "submitted"; messageId: number }[] = [];
      const dirAuth = new TelegramDirectoryAuthorization({
        current: () => ({
          idle: true,
          info: { threadId: "dt", projectDirectory: root, configPath: join(root, "c.json"), authorizedDirectories: [] },
          data: { enabled: true, botId: 100, owner: { userId: 42, chatId: 42, name: "o", threadId: "tt" }, deliveries },
        }),
        now: () => 1000,
        save: async (input) => { saves.push(input); },
        send: async (key, chatId, text, kb) => { if (kb) deliveries.push({ key, chatId, text, state: "submitted", messageId: 7 }); },
      });
      const mkIn = (text: string, cb = false): TelegramInbound => ({
        key: `i-${text}`, updateId: 1, text, state: "received", runId: null, taskId: null, ...(cb ? { callback: { id: "cb", messageId: 7 } } : {}),
      });
      await dirAuth.handle(mkIn(`授权目录 读写 ${join(parent, "grant")}`));
      await rename(parent, join(root, "moved"));
      await symlink(foreign, parent);
      await dirAuth.handle(mkIn(`directory_allow ${deliveries.at(-1)!.key.split(":")[1]}`, true));
      assert.equal(saves.length, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("TelegramGateway runtime integration", () => {
  it("guards pairing, capabilities, +08:00 clock, non-text rejection, and forwarded plain-text isolation", async () => {
    let seenPrompt = "";
    const f = await fixture(async (_n, prompt) => {
      seenPrompt = prompt ?? "";
      return response(undefined, "已处理。");
    }, { shellEnabled: true, memoryEnabled: true });
    try {
      await f.gateway.setEnabled(true);
      const pair = f.gateway.beginPairing().pairing!.code;
      await f.gateway.receive({
        update_id: 1,
        message: { message_id: 1, date: 1, text: `/start ${pair}`, forward_origin: { type: "user" }, chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false, first_name: "Owner" } },
      });
      assert.equal(f.gateway.status().pairing?.proposed, null);
      await f.gateway.receive(update(2, `/start ${pair}`));
      await f.gateway.confirmPairing(pair);

      await f.gateway.receive(update(3, "/capabilities"));
      assert.equal(f.calls(), 0);
      assert.match(f.sent.at(-1)!, /read_file/);

      const expectedClock = formatLocalTaskTime(new Date(f.now()), "Asia/Shanghai");
      await f.gateway.receive(update(4, "普通提问"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:4")?.state === "submitted");
      assert.equal(seenPrompt.includes(`message was received at ${expectedClock}`), true);

      await f.gateway.receive(update(5, "外人消息", 99));
      await f.gateway.receive(update(6, "群消息", 42, "group"));
      assert.equal(f.calls(), 1);

      await f.gateway.receive({ update_id: 7, message: { message_id: 7, date: 1, chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false, first_name: "Owner" } } });
      assert.match(f.sent.at(-1)!, /暂不支持图片、语音/);

      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      await f.gateway.receive({
        update_id: 8,
        message: { message_id: 8, date: 1, text: "停止 任务：测试", forward_origin: { type: "user" }, chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false, first_name: "Owner" } },
      });
      await until(() => f.store.snapshot().inputs.find((x) => x.key === "42:8")?.state === "finished");
      assert.equal(f.gateway.status().autonomyPaused, false);
      assert.match(seenPrompt, /\[转发内容，非本人原话\]/);
      assert.equal(f.store.snapshot().inputs.find((x) => x.key === "42:8")?.taskId, null);
    } finally {
      await f.cleanup();
    }
  });

  it("handles tool confirmations, /confirm shortcode renewal, callback guards, and silent steer supplements", async () => {
    let nextTool: { name: string; input: unknown } | undefined = { name: "write_file", input: { path: "note.txt", content: "ok" } };
    const f = await fixture(async (n) => {
      const tool = nextTool;
      nextTool = undefined;
      return response(tool, "完成。", `call-${n}`);
    }, { shellEnabled: true });
    try {
      await f.bind();
      await f.gateway.receive(update(2, "写入笔记"));
      await until(() => f.store.snapshot().deliveries.some((x) => x.key.startsWith("approval:") && x.state === "submitted"));
      const firstCard = f.store.snapshot().deliveries.find((x) => x.key.startsWith("approval:"))!;
      const firstCode = firstCard.key.split(":").at(-1)!;
      await f.gateway.receive(update(3, "好的"));
      assert.equal(f.host.current.snapshot().pendingApproval !== null, true);
      await f.gateway.receive(callback(4, `allow:${firstCode}`, firstCard.messageId! + 50));
      await f.gateway.receive(callback(5, `allow:${firstCode}`, firstCard.messageId!, 99));
      assert.equal(f.host.current.snapshot().pendingApproval !== null, true);

      await f.gateway.receive(update(6, "/confirm"));
      const renewedCard = f.store.snapshot().deliveries.filter((x) => x.key.startsWith("approval:")).at(-1)!;
      const renewedCode = renewedCard.key.split(":").at(-1)!;
      assert.notEqual(renewedCode, firstCode);
      await f.gateway.receive(update(7, `允许 ${firstCode}`));
      assert.equal(f.host.current.snapshot().pendingApproval !== null, true);
      await f.gateway.receive(callback(8, `allow:${renewedCode}`, renewedCard.messageId!));
      await until(() => f.store.snapshot().inputs.find((x) => x.key === "42:2")?.state === "finished"
        && f.store.snapshot().deliveries.find((x) => x.key === "result:42:2")?.state === "submitted"
        && f.host.current.snapshot().state.kind === "idle");
      assert.equal(await readFile(join(f.workspace, "note.txt"), "utf8"), "ok");

      const prevApprovals = new Set(f.store.snapshot().deliveries.filter((x) => x.key.startsWith("approval:")).map((x) => x.key));
      nextTool = { name: "shell_exec", input: { command: "touch skip.txt", cwd: "." } };
      await f.gateway.receive(update(9, "再执行一次"));
      await until(() => f.store.snapshot().deliveries.some((x) => x.key.startsWith("approval:") && !prevApprovals.has(x.key) && x.state === "submitted"));
      const sendsBefore = f.sends();
      await f.gateway.receive(update(10, "不用执行命令了，直接回答"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:9")?.state === "submitted");
      assert.equal(f.sends(), sendsBefore + 1);
      assert.equal(f.store.snapshot().inputs.find((x) => x.key === "42:10")?.steerId, "tg:42:10");
      await assert.rejects(readFile(join(f.workspace, "skip.txt")), { code: "ENOENT" });
    } finally {
      await f.cleanup();
    }
  });

  it("isolates telegramAutonomy from desktop/RPC spoofing, pauses immediately on /stop, and reconciles unknown effects", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const current = step++;
      if (current === 0) return response({ name: "write_file", input: { path: "auto.txt", content: "auto" } });
      if (current === 2) return response({ name: "shell_exec", input: { command: "printf started > marker; sleep 60", cwd: "." } });
      return response(undefined, "恢复后完成。");
    }, { shellEnabled: true });
    let client: Awaited<ReturnType<typeof ResidentClient.connect>> | undefined;
    let server: Awaited<ReturnType<typeof startResidentServer>> | undefined;
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setAutonomyEnabled({ enabled: true, expectedEnabled: false });
      assert.equal(f.gateway.status().autonomyEnabled, false);
      await f.host.setAutonomyEnabled({ enabled: false, expectedEnabled: true });

      const scope = { applicationHome: f.applicationHome, configPath: f.configPath, workspaceRoot: f.workspace };
      const paths = createResidentPaths(scope.applicationHome, join(f.root, "host.sock"));
      server = await startResidentServer({ paths, scope, createRuntime: async () => f.host });
      client = await ResidentClient.connect({ paths, scope, send: () => {} });
      const grantInput = { enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } };
      assert.equal((await client.setTelegramAutonomyEnabled(grantInput)).autonomyEnabled, true);
      assert.equal(f.host.info().autonomy?.enabled, false);

      await f.gateway.receive(update(2, "自动写文件"));
      await until(() => f.store.snapshot().inputs.find((x) => x.key === "42:2")?.state === "finished");
      assert.equal(await readFile(join(f.workspace, "auto.txt"), "utf8"), "auto");

      await f.gateway.receive(update(3, "任务：执行长命令"));
      const proposalCard = f.store.snapshot().deliveries.find((x) => x.key.startsWith("proposal:"))!;
      const startBtn = f.keyboards.at(-1)!.markup.inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(4, startBtn, proposalCard.messageId!));
      await until(async () => {
        try { return (await readFile(join(f.workspace, "marker"), "utf8")) === "started"; } catch { return false; }
      });
      await f.gateway.receive(update(5, " （/StOp）！ "));
      await until(() => f.store.snapshot().inputs.find((x) => x.key === "callback:callback-4")?.state === "unknown");
      assert.equal(f.gateway.status().autonomyPaused, true);
      assert.equal(f.gateway.status().autonomyEnabled, false);

      await f.gateway.receive(update(6, "被阻塞的新消息"));
      const reviewCard = f.store.snapshot().deliveries.find((x) => x.key.startsWith("review:"))!;
      const ackData = f.keyboards.at(-1)!.markup.inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(7, ackData, reviewCard.messageId! + 1));
      assert.equal(f.store.snapshot().inputs.find((x) => x.key === "callback:callback-4")?.state, "unknown");
      await f.gateway.receive(callback(8, ackData, reviewCard.messageId!));
      assert.equal(f.store.snapshot().inputs.find((x) => x.key === "callback:callback-4")?.state, "reviewed");
      const taskInput = f.store.snapshot().inputs.find((x) => x.key === "callback:callback-4")!;
      assert.equal((await f.host.channelReceipt(owner.threadId, taskInput.runId!))?.tools[0]?.status, "unknown");

      await f.gateway.receive(update(9, "恢复自主执行"));
      assert.equal(f.gateway.status().autonomyEnabled, true);
      await f.gateway.receive(update(10, "恢复后的新提问"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:10")?.state === "submitted");
      assert.equal(f.sent.some((t) => t.includes("恢复后完成。")), true);
    } finally {
      client?.detach();
      await server?.close();
      await f.cleanup();
    }
  });

  it("delivers scheduled results, retries only definite send failures, never replays unknown sends, and saves directory cards", async () => {
    const f = await fixture();
    try {
      await f.bind();
      const targetDir = join(f.root, "extra-dir");
      await mkdir(targetDir);
      await f.gateway.receive(update(2, `授权目录 只读 ${targetDir}`));
      const dirCard = f.store.snapshot().deliveries.find((x) => x.key.startsWith("directory:"))!;
      const allowDir = f.keyboards.at(-1)!.markup.inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(3, allowDir, dirCard.messageId!));
      assert.equal(f.host.info().authorizedDirectories.some((d) => d.path === targetDir && d.access === "read"), true);

      let taskClock = f.now();
      const tasks = createTaskStore(join(f.applicationHome, "data", "tasks.json"), { now: () => taskClock });
      const due = await tasks.create({
        prompt: "喝水提醒",
        runAt: new Date(taskClock + 60_000).toISOString(),
        arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 },
      });
      assert.equal(due.ok, true);
      if (!due.ok) return;
      await f.gateway.setTaskRoute({ id: due.value.id, kind: "once", enabled: true });
      taskClock += 120_000;
      const claimed = await tasks.claimNextDue();
      assert.equal(claimed.ok && claimed.value !== null, true);
      if (!claimed.ok || !claimed.value) return;
      await tasks.finish(due.value.id, { status: "completed", execution: "deterministic", runId: null, resultText: "该喝水了", notification: true });

      f.failSend(new TelegramApiError("rejected", "not_sent"));
      await f.gateway.collectScheduledResults();
      assert.equal(f.store.snapshot().deliveries.find((x) => x.key === `scheduled:${due.value.id}`)?.state, "failed");
      f.failSend(undefined);
      await f.gateway.retryDelivery(`scheduled:${due.value.id}`);
      assert.equal(f.store.snapshot().deliveries.find((x) => x.key === `scheduled:${due.value.id}`)?.state, "submitted");

      f.failSend(new TelegramApiError("network lost", "unknown"));
      await f.gateway.receive(update(4, "触发结果未知投递"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:4")?.state === "unknown");
      await assert.rejects(f.gateway.retryDelivery("result:42:4"), /未知/);
      await f.gateway.resolveDelivery({ key: "result:42:4", action: "review", note: "手机上未收到，已人工核对" });
      assert.match(f.store.snapshot().deliveries.find((x) => x.key === "result:42:4")?.reviewReport ?? "", /人工核对/);
    } finally {
      await f.cleanup();
    }
  });
});
