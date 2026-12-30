import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createTaskStore, formatLocalTaskTime, workTaskPhase,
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
    assert.match(telegramApprovalText("task_write", "内部参数", "ABCDEF1234", { action: "create", prompt: "喝水", runAt: "2027-01-02T01:00:00Z", arrangement: { kind: "reminder" } }, new Date("2027-01-02T00:00:00Z")), /今天 9:00（北京时间）/);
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

describe("Telegram mobile UX & inbound attachments", () => {
  const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const JPG_BYTES = Uint8Array.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);

  it("maps tool names, formats mcp_* identifiers, and strips terminal [y/n] prompts cleanly", () => {
    const mcpCard = telegramApprovalText(
      "mcp_github__search_issues",
      "Tool: mcp_github__search_issues\nInput: {\"q\":\"bug\"}\nAllow this call? [y/n] ",
      "ABCDEF1234",
    );
    assert.match(mcpCard, /需要你确认 · 调用 MCP 工具（github\/search_issues）/);
    assert.equal(mcpCard.includes("[y/n]"), false);

    const mcpFallback = telegramApprovalText("mcp_broken", "Tool: mcp_broken\nAllow this call? [y/n]", "ABCDEF1234");
    assert.match(mcpFallback, /需要你确认 · 调用 MCP 工具\n/);
    assert.equal(mcpFallback.includes("调用 MCP 工具（"), false);

    const mcpEmptyPart = telegramApprovalText("mcp___tool", "x\nAllow this call? [y/n]", "ABCDEF1234");
    assert.match(mcpEmptyPart, /需要你确认 · 调用 MCP 工具\n/);

    const recipeCard = telegramApprovalText(
      "recipe_run",
      "运行配方：deploy\n不会授权新权限。Allow this call? [y/n] ",
      "ABCDEF1234",
    );
    assert.match(recipeCard, /需要你确认 · 运行命令配方/);
    assert.match(recipeCard, /不会授权新权限。/);
    assert.equal(recipeCard.includes("[y/n]"), false);

    const workTaskCard = telegramApprovalText(
      "work_task_create",
      "目标：整理说明 [y/n]\n允许保存这条尚未开始的任务？ [y/n]",
      "ABCDEF1234",
    );
    assert.match(workTaskCard, /需要你确认 · 保存工作任务/);
    assert.match(workTaskCard, /目标：整理说明 \[y\/n\]/);
    assert.equal(workTaskCard.includes("允许保存这条尚未开始的任务"), false);

    const mappedTools: [string, string][] = [
      ["list_directory", "查看目录"],
      ["search_files", "搜索文件"],
      ["computer_observe", "观察应用窗口"],
      ["computer_action", "执行应用操作"],
      ["herdr_pi_discover", "查找 Pi 终端"],
      ["herdr_pi_read", "读取 Pi 输出"],
      ["herdr_pi_send", "向 Pi 发送请求"],
      ["feed_read", "读取订阅源"],
      ["todoist_list_tasks", "查看 Todoist 任务"],
      ["todoist_create_task", "创建 Todoist 任务"],
      ["todoist_complete_task", "完成 Todoist 任务"],
      ["todoist_update_task", "更新 Todoist 任务"],
    ];
    for (const [tool, label] of mappedTools) {
      assert.match(telegramApprovalText(tool, "预览\n允许这次操作？ [y/n]", "ABCDEF1234"), new RegExp(`需要你确认 · ${label}`));
    }
  });

  it("renders inline select_pi buttons (max 8, 1-2 per row) and rejects non-owner, expired, out-of-range, forged, and duplicate clicks", async () => {
    const candidates = Array.from({ length: 10 }, (_, i) => ({
      candidateId: `cand-${i + 1}`,
      title: `Pi-${i + 1}`,
      status: "idle" as const,
      target: { authorizedDirectory: "/w", session: `s-${i + 1}`, paneId: `p-${i + 1}`, terminalId: `t-${i + 1}` },
    }));
    const selection: PendingHerdrSelection = { selectionId: "sel-1", toolCallId: "c-1", candidates };
    let time = 1_000;
    let activeSel: PendingHerdrSelection | null = selection;
    const chosen: SelectHerdrTargetInput[] = [];
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-pi-")));
    try {
      const store2 = new TelegramStore(join(root, "telegram2.json"), root);
      await store2.load();
      let isRunning = false;
      const runState = { kind: "running" as const, phase: "primary" as const, runId: "run-pi" };
      const keyboards2: { messageId: number; markup: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
      const sent2: string[] = [];
      let count2 = 0;
      let emit: ((msg: unknown) => void) | undefined;
      const fakeHost2 = {
        channelTelegramAutonomyEnabled: () => false,
        channelTelegramAutonomyThreadBound: () => false,
        channelSubscribe: (listener: (msg: unknown) => void) => { emit = listener; return () => {}; },
        channelSnapshot: () => ({
          info: { threadId: "th-1", projectDirectory: root, authorizedDirectories: [], configPath: null },
          snapshot: {
            state: isRunning ? runState : { kind: "idle" as const },
            pendingApproval: null,
            pendingHerdrSelection: isRunning ? activeSel : null,
          },
        }),
        channelListThreads: async () => [],
        channelSelectThread: async () => {},
        channelCreateAndSelectThread: async () => "th-1",
        channelCreateThread: async () => { throw new Error("unused"); },
        channelRun: async (_threadId: string, _text: string, _task: boolean, bind: (r: { id: string; threadId: string }, t: string | null) => Promise<void>) => {
          await bind({ id: "run-pi", threadId: "th-1" }, null);
          isRunning = true;
          return { ok: true as const };
        },
        channelReceipt: async () => null,
        channelScheduledTask: async () => ({ ok: true as const, value: null }),
        channelRecurringTask: async () => ({ ok: true as const, value: null }),
        channelScheduledTasks: async () => ({ ok: true as const, value: { tasks: [], nextCursor: null, truncated: false } }),
        current: {
          selectHerdrTarget: (input: SelectHerdrTargetInput) => { chosen.push(input); return { accepted: true }; },
        },
        setAuthorizedDirectories: async () => {},
      };
      const api2: TelegramApi = {
        identity: async () => ({ id: 100, username: "serika_test" }),
        webhook: async () => ({ url: "" }),
        updates: async (_o, signal) => new Promise((r) => signal.addEventListener("abort", () => r([]), { once: true })),
        send: async (_chat, text, _signal, _format, markup) => {
          count2 += 1;
          sent2.push(text);
          if (markup) keyboards2.push({ messageId: count2, markup });
          return count2;
        },
        answerCallback: async () => {},
      };
      const gw2 = new TelegramGateway(fakeHost2 as unknown as DesktopRuntime, store2, api2, () => time);
      await store2.update((d) => {
        d.enabled = true;
        d.botId = 100;
        d.owner = { userId: 42, chatId: 42, name: "Owner", threadId: "th-1" };
      });
      await gw2.start();
      await gw2.receive(update(2, "帮我看 Pi"));
      emit?.({ type: "herdr-selection", selection });
      await until(() => keyboards2.length > 0);
      const card = keyboards2[0]!;
      const flat = card.markup.inline_keyboard.flat();
      assert.equal(flat.length, 8);
      assert.equal(card.markup.inline_keyboard.every((row) => row.length >= 1 && row.length <= 2), true);
      const codeMatch = /^select_pi:([A-F0-9]{10}):1$/.exec(flat[0]!.callback_data);
      assert.ok(codeMatch);
      const code = codeMatch![1]!;
      // Ensure ephemeral selection keyboard was NOT persisted to TelegramStore.
      assert.equal(store2.snapshot().deliveries.find((d) => d.key.startsWith("selection:"))?.keyboard, undefined);

      // Non-owner click -> ignored, no dispatch.
      await gw2.receive(callback(3, `select_pi:${code}:1`, card.messageId, 999));
      assert.equal(chosen.length, 0);

      // Spoofed card messageId -> rejected, no dispatch.
      await gw2.receive(callback(4, `select_pi:${code}:1`, card.messageId + 55));
      assert.equal(chosen.length, 0);

      // Forged code -> rejected, no dispatch.
      await gw2.receive(callback(5, "select_pi:0000000000:1", card.messageId));
      assert.equal(chosen.length, 0);

      // Out-of-range index -> rejected, no dispatch.
      await gw2.receive(callback(6, `select_pi:${code}:99`, card.messageId));
      assert.equal(chosen.length, 0);
      assert.match(sent2.at(-1)!, /不在当前候选中/);

      // Valid click -> dispatches once!
      await gw2.receive(callback(7, `select_pi:${code}:2`, card.messageId));
      assert.deepEqual(chosen, [{ selectionId: "sel-1", candidateId: "cand-2" }]);

      // Duplicate click with new callback id -> rejected, no second dispatch.
      await gw2.receive(callback(8, `select_pi:${code}:1`, card.messageId));
      assert.equal(chosen.length, 1);

      // Expired permit -> rejected, no dispatch.
      await gw2.receive(update(9, "/confirm"));
      await until(() => keyboards2.length >= 2);
      const renewedCard = keyboards2[1]!;
      const renewedCode = /^select_pi:([A-F0-9]{10}):1$/.exec(renewedCard.markup.inline_keyboard[0]![0]!.callback_data)![1]!;
      time += 6 * 60_000;
      await gw2.receive(callback(10, `select_pi:${renewedCode}:1`, renewedCard.messageId));
      assert.equal(chosen.length, 1);
      assert.match(sent2.at(-1)!, /已过期|已处理/);
      await gw2.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("throttles typing sendAction (>=4500ms) and swallows sendAction errors without failing runs or deliveries", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-tg-typing-")));
    try {
      const store = new TelegramStore(join(root, "telegram.json"), root);
      await store.load();
      let time = 10_000;
      const typingTimes: number[] = [];
      let emit: ((msg: unknown) => void) | undefined;
      let finishRun: (() => void) | undefined;
      const sent: string[] = [];
      const fakeHost = {
        channelTelegramAutonomyEnabled: () => false,
        channelTelegramAutonomyThreadBound: () => false,
        channelSubscribe: (listener: (msg: unknown) => void) => { emit = listener; return () => {}; },
        channelSnapshot: () => ({
          info: { threadId: "th-1", projectDirectory: root, authorizedDirectories: [], configPath: null },
          snapshot: { state: { kind: "idle" as const }, pendingApproval: null, pendingHerdrSelection: null },
        }),
        channelListThreads: async () => [],
        channelSelectThread: async () => {},
        channelCreateAndSelectThread: async () => "th-1",
        channelCreateThread: async () => { throw new Error("unused"); },
        channelRun: async (_t: string, _text: string, _task: boolean, bind: (r: { id: string; threadId: string }, t: string | null) => Promise<void>) => {
          await bind({ id: "run-t", threadId: "th-1" }, null);
          await new Promise<void>((resolve) => { finishRun = resolve; });
          return { ok: true as const };
        },
        channelReceipt: async () => ({
          runId: "run-t", threadId: "th-1", phase: "primary", status: "completed",
          startedAt: "2026-12-27T00:00:00.000Z", finishedAt: "2026-12-27T00:00:05.000Z",
          resultTextPreview: "好了", resultTextTruncated: false, errorPreview: null, tools: [],
        }),
        channelScheduledTask: async () => ({ ok: true as const, value: null }),
        channelRecurringTask: async () => ({ ok: true as const, value: null }),
        channelScheduledTasks: async () => ({ ok: true as const, value: { tasks: [], nextCursor: null, truncated: false } }),
        current: {},
        setAuthorizedDirectories: async () => {},
      };
      const api: TelegramApi = {
        identity: async () => ({ id: 100, username: "serika_test" }),
        webhook: async () => ({ url: "" }),
        updates: async (_o, signal) => new Promise((r) => signal.addEventListener("abort", () => r([]), { once: true })),
        send: async (_chat, text) => { sent.push(text); return sent.length; },
        sendAction: async (_chat, action) => {
          assert.equal(action, "typing");
          typingTimes.push(time);
          throw new Error("typing endpoint down");
        },
        answerCallback: async () => {},
      };
      const gw = new TelegramGateway(fakeHost as unknown as DesktopRuntime, store, api, () => time);
      await store.update((d) => {
        d.enabled = true;
        d.botId = 100;
        d.owner = { userId: 42, chatId: 42, name: "Owner", threadId: "th-1" };
      });
      await gw.start();
      const pending = gw.receive(update(2, "跑个长任务"));
      await until(() => finishRun !== undefined);
      assert.deepEqual(typingTimes, [10_000]);

      // Within 4500ms -> throttled
      time = 12_000;
      emit?.({ type: "shell-progress", phase: "primary", runId: "run-t", progress: {} });
      emit?.({ type: "event", phase: "primary", event: { type: "tool.call.started", runId: "run-t", data: { toolCallId: "tc1", toolName: "read_file" } } });
      assert.deepEqual(typingTimes, [10_000]);

      // At +4500ms -> allowed again
      time = 14_500;
      emit?.({ type: "event", phase: "primary", event: { type: "tool.call.started", runId: "run-t", data: { toolCallId: "tc2", toolName: "read_file" } } });
      assert.deepEqual(typingTimes, [10_000, 14_500]);

      // Complete run -> delivery succeeds and gateway.lastError stays null
      emit?.({ type: "result", phase: "primary", result: { runId: "run-t", text: "执行完毕" } });
      finishRun!();
      await pending;
      await until(() => store.snapshot().deliveries.find((d) => d.key === "result:42:2")?.state === "submitted");
      assert.equal(gw.status().lastError, null);
      assert.equal(store.snapshot().inputs.find((i) => i.key === "42:2")?.state, "finished");
      await gw.close();

      // createTelegramApi sendAction swallows HTTP 500 cleanly and returns undefined
      const realApi = createTelegramApi("123456:PRIVATE_TEST_TOKEN_ABCDEF", async () => new Response("boom", { status: 500 }));
      assert.equal(await realApi.sendAction!(42, "typing", new AbortController().signal), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces downloadFile path traversal, scheme, control-char, and streaming maxBytes limits", async () => {
    const token = "123456:PRIVATE_TEST_TOKEN_ABCDEF";
    for (const badId of ["", "bad\nid", "bad\x00id"]) {
      let called = 0;
      const api = createTelegramApi(token, async () => {
        called += 1;
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/a.png" } }), { status: 200 });
      });
      await assert.rejects(
        api.downloadFile!(badId, 1024, new AbortController().signal),
        (err) => err instanceof TelegramApiError && err.code === "INVALID_FILE_ID" && !err.message.includes(token),
      );
      assert.equal(called, 0);
    }
    for (const badPath of ["../secret", "photos/../secret", "/etc/passwd", "http://evil/file", "photos/a\n.jpg", "photos/a\x00.jpg", "photos\\win.jpg"]) {
      let fetchCalled = 0;
      const api = createTelegramApi(token, async (url) => {
        if (String(url).endsWith("/getFile")) {
          return new Response(JSON.stringify({ ok: true, result: { file_path: badPath } }), { status: 200 });
        }
        fetchCalled += 1;
        return new Response(PNG_BYTES, { status: 200 });
      });
      await assert.rejects(
        api.downloadFile!("file-1", 1024, new AbortController().signal),
        (err) => err instanceof TelegramApiError && err.code === "INVALID_FILE_PATH" && !err.message.includes(token),
      );
      assert.equal(fetchCalled, 0);
    }

    // Streaming overflow without Content-Length header
    const overflowApi = createTelegramApi(token, async (url) => {
      if (String(url).endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/big.png" } }), { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          controller.enqueue(new Uint8Array(64));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    await assert.rejects(
      overflowApi.downloadFile!("big-1", 100, new AbortController().signal),
      (err) => err instanceof TelegramApiError && err.code === "FILE_TOO_LARGE",
    );

    // Valid download returns exact bytes
    const okApi = createTelegramApi(token, async (url) => {
      if (String(url).endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/notes.md", file_size: 5 } }), { status: 200 });
      }
      return new Response(new Uint8Array([35, 32, 104, 105, 10]), { status: 200 });
    });
    const downloaded = await okApi.downloadFile!("ok-1", 1024, new AbortController().signal);
    assert.deepEqual(Array.from(downloaded), [35, 32, 104, 105, 10]);
  });

  it("forwards valid PNG/JPG/TXT/MD + caption, isolates forwarded media, and rejects bad magic, >5MiB, NUL text, path traversal, and 任务： with media", async () => {
    const f = await fixture(async (_n, prompt) => response(undefined, `收到：${prompt?.includes("image/png") ? "png" : prompt?.includes("image/jpeg") ? "jpg" : "doc"}`));
    try {
      const files = new Map<string, Uint8Array | TelegramApiError>([
        ["photo-png", PNG_BYTES],
        ["photo-jpg", JPG_BYTES],
        ["doc-txt", Buffer.from("hello txt\n", "utf8")],
        ["doc-md", Buffer.from("# heading\n", "utf8")],
        ["bad-png", Buffer.from("not a real png", "utf8")],
        ["bad-jpg", Buffer.from([1, 2, 3, 4])],
        ["nul-txt", Buffer.from([104, 105, 0, 33])],
        ["traversal", new TelegramApiError("INVALID_FILE_PATH", "not_sent")],
        ["too-big-stream", new TelegramApiError("FILE_TOO_LARGE", "not_sent")],
      ]);
      const downloadedIds: string[] = [];
      f.api.downloadFile = async (fileId) => {
        downloadedIds.push(fileId);
        const entry = files.get(fileId);
        if (!entry) throw new TelegramApiError("NOT_FOUND", "not_sent");
        if (entry instanceof TelegramApiError) throw entry;
        return entry;
      };
      const origChannelRun = f.host.channelRun.bind(f.host);
      const seenCalls: { text: string; options?: Parameters<DesktopRuntime["channelRun"]>[4] }[] = [];
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        seenCalls.push({ text, options });
        return origChannelRun(threadId, text, task, bind, options);
      };

      await f.bind();
      const base = { date: 1, chat: { id: 42, type: "private" as const }, from: { id: 42, is_bot: false, first_name: "Owner" } };

      // 1. Photo picks largest size <= 5 MiB (skips oversized entry) + caption
      await f.gateway.receive({
        update_id: 2,
        message: {
          ...base, message_id: 2, caption: "看看这张图",
          photo: [
            { file_id: "small-thumb", width: 100, height: 100, file_size: 100 },
            { file_id: "photo-png", width: 800, height: 600, file_size: PNG_BYTES.byteLength },
            { file_id: "huge-raw", width: 4000, height: 3000, file_size: 6 * 1024 * 1024 },
          ],
        },
      });
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:2")?.state === "submitted");
      assert.equal(downloadedIds.at(-1), "photo-png");
      assert.equal(seenCalls.at(-1)?.text, "看看这张图");
      assert.equal(seenCalls.at(-1)?.options?.attachments?.[0]?.mediaType, "image/png");
      // Ensure base64 bytes are NOT persisted in TelegramStore.
      assert.equal(JSON.stringify(f.store.snapshot()).includes(Buffer.from(PNG_BYTES).toString("base64")), false);

      // 2. JPG, TXT, MD documents
      await f.gateway.receive({ update_id: 3, message: { ...base, message_id: 3, document: { file_id: "photo-jpg", file_name: "pic.jpg", mime_type: "image/jpeg", file_size: JPG_BYTES.byteLength } } });
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:3")?.state === "submitted");
      assert.equal(seenCalls.at(-1)?.options?.attachments?.[0]?.mediaType, "image/jpeg");

      await f.gateway.receive({ update_id: 4, message: { ...base, message_id: 4, caption: "总结文本", document: { file_id: "doc-txt", file_name: "note.txt", mime_type: "text/plain" } } });
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:4")?.state === "submitted");
      assert.equal(seenCalls.at(-1)?.options?.attachments?.[0]?.mediaType, "text/plain");
      assert.equal(seenCalls.at(-1)?.text, "总结文本");

      await f.gateway.receive({ update_id: 5, message: { ...base, message_id: 5, document: { file_id: "doc-md", file_name: "readme.md", mime_type: "text/markdown" } } });
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:5")?.state === "submitted");
      assert.equal(seenCalls.at(-1)?.options?.attachments?.[0]?.mediaType, "text/markdown");

      // 3. Forwarded media keeps forwarded: true and memoryConsolidation: "exclude"
      await f.gateway.receive({
        update_id: 6,
        message: {
          ...base, message_id: 6, caption: "任务：转发的图", forward_origin: { type: "user" },
          photo: [{ file_id: "photo-png", width: 200, height: 200, file_size: PNG_BYTES.byteLength }],
        },
      });
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:6")?.state === "submitted");
      assert.equal(seenCalls.at(-1)?.options?.forwarded, true);
      assert.equal(seenCalls.at(-1)?.options?.memoryConsolidation, "exclude");
      assert.match(seenCalls.at(-1)?.text ?? "", /\[转发内容，非本人原话\]/);

      // 4. Negative cases: 任务： with image, PDF, >5MiB photo, bad PNG/JPEG magic, NUL txt, path traversal
      const callsBeforeNeg = seenCalls.length;
      const downloadsBeforeTask = downloadedIds.length;
      await f.gateway.receive({ update_id: 7, message: { ...base, message_id: 7, caption: "任务：看图做事", photo: [{ file_id: "photo-png", width: 100, height: 100 }] } });
      assert.match(f.sent.at(-1)!, /不支持附件/);
      assert.equal(downloadedIds.length, downloadsBeforeTask);

      await f.gateway.receive({ update_id: 8, message: { ...base, message_id: 8, document: { file_id: "doc-pdf", file_name: "x.pdf", mime_type: "application/pdf" } } });
      assert.match(f.sent.at(-1)!, /暂不支持该文件格式/);

      await f.gateway.receive({ update_id: 9, message: { ...base, message_id: 9, photo: [{ file_id: "huge", width: 5000, height: 5000, file_size: 5 * 1024 * 1024 + 1 }] } });
      assert.match(f.sent.at(-1)!, /5 MiB/);

      await f.gateway.receive({ update_id: 10, message: { ...base, message_id: 10, document: { file_id: "bad-png", file_name: "fake.png", mime_type: "image/png" } } });
      assert.match(f.sent.at(-1)!, /PNG 图片内容无效/);

      await f.gateway.receive({ update_id: 11, message: { ...base, message_id: 11, document: { file_id: "bad-jpg", file_name: "fake.jpg", mime_type: "image/jpeg" } } });
      assert.match(f.sent.at(-1)!, /JPG 图片内容无效/);

      await f.gateway.receive({ update_id: 12, message: { ...base, message_id: 12, document: { file_id: "nul-txt", file_name: "bad.txt", mime_type: "text/plain" } } });
      assert.match(f.sent.at(-1)!, /二进制内容/);

      await f.gateway.receive({ update_id: 13, message: { ...base, message_id: 13, document: { file_id: "traversal", file_name: "a.txt", mime_type: "text/plain" } } });
      assert.match(f.sent.at(-1)!, /路径校验失败/);

      await f.gateway.receive({ update_id: 14, message: { ...base, message_id: 14, photo: [{ file_id: "too-big-stream", width: 100, height: 100 }] } });
      assert.match(f.sent.at(-1)!, /5 MiB/);

      assert.equal(seenCalls.length, callsBeforeNeg);

      // Direct DesktopRuntime.channelRun guard: task mode rejects attachments even if called past gateway.
      await assert.rejects(
        origChannelRun(
          f.host.info().threadId,
          "任务目标",
          true,
          async () => {},
          { attachments: [{ name: "a.png", mediaType: "image/png", data: Buffer.from(PNG_BYTES).toString("base64") }] },
        ),
        /不支持附件/,
      );
    } finally {
      await f.cleanup();
    }
  });

  it("blocks downloadFile redirects, percent-encoded paths, error body leaks, and linear-time long approval prompts", async () => {
    const token = "123456:PRIVATE_TEST_TOKEN_ABCDEF";
    const seenInits: (RequestInit | undefined)[] = [];
    const redirectApi = createTelegramApi(token, async (url, init) => {
      if (String(url).endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/a.png" } }), { status: 200 });
      }
      seenInits.push(init);
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/internal" } });
    });
    await assert.rejects(
      redirectApi.downloadFile!("redir-1", 1024, new AbortController().signal),
      (err) => err instanceof TelegramApiError && err.code === "302" && !err.message.includes(token),
    );
    assert.equal(seenInits.length, 1);
    assert.equal(seenInits[0]?.redirect, "error");

    let redirectedBodyCancelled = false;
    const redirectedFlagApi = createTelegramApi(token, async (url) => {
      if (String(url).endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/a.png" } }), { status: 200 });
      }
      const fakeBody = new ReadableStream<Uint8Array>({
        cancel() { redirectedBodyCancelled = true; },
      });
      const resp = new Response(fakeBody, { status: 200 });
      Object.defineProperty(resp, "redirected", { value: true });
      return resp;
    });
    await assert.rejects(
      redirectedFlagApi.downloadFile!("redir-2", 1024, new AbortController().signal),
      (err) => err instanceof TelegramApiError && err.code === "REDIRECT",
    );
    assert.equal(redirectedBodyCancelled, true);

    let errBodyCancelled = false;
    const errBodyApi = createTelegramApi(token, async (url) => {
      if (String(url).endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/a.png" } }), { status: 200 });
      }
      const fakeBody = new ReadableStream<Uint8Array>({
        cancel() { errBodyCancelled = true; },
      });
      return new Response(fakeBody, { status: 404 });
    });
    await assert.rejects(
      errBodyApi.downloadFile!("missing-1", 1024, new AbortController().signal),
      (err) => err instanceof TelegramApiError && err.code === "404",
    );
    assert.equal(errBodyCancelled, true);

    for (const encodedPath of ["photos/%2e%2e/secret", "photos/a%2fb.png", "%2e%2e/etc/passwd"]) {
      let downloadCalls = 0;
      const pctApi = createTelegramApi(token, async (url) => {
        if (String(url).endsWith("/getFile")) {
          return new Response(JSON.stringify({ ok: true, result: { file_path: encodedPath } }), { status: 200 });
        }
        downloadCalls += 1;
        return new Response(PNG_BYTES, { status: 200 });
      });
      await assert.rejects(
        pctApi.downloadFile!("pct-1", 1024, new AbortController().signal),
        (err) => err instanceof TelegramApiError && err.code === "INVALID_FILE_PATH",
      );
      assert.equal(downloadCalls, 0);
    }

    // Long repeated "允许" line finishes fast without backtracking and stays bounded (never truncated to empty).
    const longLine = "允许".repeat(10_000) + "结束？ [y/n]";
    const started = performance.now();
    const longCard = telegramApprovalText("shell_exec", longLine, "ABCDEF1234");
    const elapsedMs = performance.now() - started;
    assert.equal(elapsedMs < 50, true, `stripApprovalPrompt took ${elapsedMs}ms`);
    assert.equal(longCard.includes("允许允许"), true);
    assert.equal(longCard.includes("仅显示部分确认内容"), true);

    const proseCard = telegramApprovalText("shell_exec", "命令说明：若包含 允许覆盖？ [y/n]", "ABCDEF1234");
    assert.equal(proseCard.includes("允许覆盖？ [y/n]"), true);
  });

  it("renders blockquotes, callouts, task lists, and safe code language tags with balanced chunks", () => {
    const assertBalancedTelegramHtml = (html: string) => {
      assert.equal(html.length <= 4096, true, `chunk exceeded 4096 chars: ${html.length}`);
      const stack: string[] = [];
      for (const match of html.matchAll(/<(\/?)([a-z]+)(?:\s[^>]*)?>/g)) {
        const closing = match[1] === "/";
        const tag = match[2]!;
        if (closing) {
          assert.equal(stack.pop(), tag, `mismatched closing tag </${tag}> in ${html}`);
        } else {
          if (tag === "blockquote") {
            assert.equal(stack.includes("blockquote"), false, `nested <blockquote> in ${html}`);
          }
          if (tag === "pre") {
            assert.equal(stack.includes("blockquote"), false, `<pre> inside <blockquote> in ${html}`);
          }
          stack.push(tag);
        }
      }
      assert.deepEqual(stack, [], `unclosed tags in ${html}`);
    };

    const [quote] = telegramParts("> 引用");
    assert.equal(quote, "<blockquote>引用</blockquote>");
    assertBalancedTelegramHtml(quote!);

    const [callout] = telegramParts("> [!TIP]\n> 记得备份");
    assert.equal(callout, "<blockquote><b>提示</b>\n记得备份</blockquote>");
    assert.equal(callout!.includes("[!TIP]"), false);
    assertBalancedTelegramHtml(callout!);

    const expectedCallouts: Array<[string, string]> = [
      ["NOTE", "说明"],
      ["TIP", "提示"],
      ["IMPORTANT", "重要"],
      ["WARNING", "注意"],
      ["CAUTION", "警示"],
    ];
    for (const [kind, label] of expectedCallouts) {
      const [html] = telegramParts(`> [!${kind}]\n>\n> 内容`);
      assert.equal(html, `<blockquote><b>${label}</b>\n内容</blockquote>`);
      assertBalancedTelegramHtml(html!);
    }

    const [calloutOnly] = telegramParts("> [!WARNING]");
    assert.equal(calloutOnly, "<blockquote><b>注意</b></blockquote>");
    assertBalancedTelegramHtml(calloutOnly!);

    const [inlineNonCallout] = telegramParts("> [!TIP] 同一行文字");
    assert.equal(inlineNonCallout, "<blockquote>[!TIP] 同一行文字</blockquote>");
    assertBalancedTelegramHtml(inlineNonCallout!);

    const [nested] = telegramParts("> 外层\n> > 内层");
    assert.equal(nested!.includes("<blockquote><blockquote>"), false);
    assert.equal(nested, "<blockquote>外层\n\n› 内层</blockquote>");
    assertBalancedTelegramHtml(nested!);

    const [escaped] = telegramParts("> [坏](javascript:alert(1)) <script>alert(1)</script>");
    assert.equal(escaped!.includes("<script>"), false);
    assert.equal(escaped!.includes("<a "), false);
    assert.equal(escaped!.includes("javascript:"), false);
    assert.equal(escaped!.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    assert.equal(escaped!.includes("坏"), true);
    assertBalancedTelegramHtml(escaped!);

    // Leading <script> forms a CommonMark HTML block; raw HTML and markdown text on that line must stay escaped.
    const [htmlBlockQuote] = telegramParts("> <script>alert(1)</script> [坏](javascript:alert(1))");
    assert.equal(htmlBlockQuote!.includes("<script>"), false);
    assert.equal(htmlBlockQuote!.includes("<a "), false);
    assert.equal(htmlBlockQuote!.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);
    assertBalancedTelegramHtml(htmlBlockQuote!);

    const [codeInQuote] = telegramParts("> ```js\n> const a = 1;\n> ```");
    assert.equal(codeInQuote!.includes("<pre>"), false);
    assert.equal(codeInQuote, "<blockquote><code>const a = 1;</code></blockquote>");
    assertBalancedTelegramHtml(codeInQuote!);

    const [richQuote] = telegramParts("> **粗体** *斜体* ~~删除~~ [链](https://example.com)");
    assert.equal(
      richQuote,
      '<blockquote><b>粗体</b> <i>斜体</i> <s>删除</s> <a href="https://example.com/">链</a></blockquote>',
    );
    assertBalancedTelegramHtml(richQuote!);

    const [tasks] = telegramParts("- [x] 已完成\n- [ ] 待办\n- 普通项");
    assert.equal(tasks!.includes("☑ 已完成"), true);
    assert.equal(tasks!.includes("☐ 待办"), true);
    assert.equal(tasks!.includes("• 普通项"), true);

    const [ordered] = telegramParts("3. 第三项\n4. 第四项");
    assert.equal(ordered!.includes("3. 第三项"), true);
    assert.equal(ordered!.includes("4. 第四项"), true);

    const [tsCode] = telegramParts("```ts\nconst x = 1 < 2;\n```");
    assert.equal(tsCode, '<pre><code class="language-ts">const x = 1 &lt; 2;</code></pre>');
    assertBalancedTelegramHtml(tsCode!);

    const [badLangCode] = telegramParts('```ts"><script>\nconst x = 1;\n```');
    assert.equal(badLangCode, "<pre>const x = 1;</pre>");
    assert.equal(badLangCode!.includes("<script>"), false);
    assert.equal(badLangCode!.includes("language-"), false);
    assertBalancedTelegramHtml(badLangCode!);

    const [plainCode] = telegramParts("```\nplain\n```");
    assert.equal(plainCode, "<pre>plain</pre>");

    const longPyChunks = telegramParts(`\`\`\`python\n${"print('hello')\n".repeat(450)}\`\`\``);
    assert.equal(longPyChunks.length > 1, true);
    for (const chunk of longPyChunks) {
      assertBalancedTelegramHtml(chunk);
      assert.equal(chunk.includes('<pre><code class="language-python">'), true);
      assert.equal(chunk.includes("</code></pre>"), true);
    }

    const longQuoteChunks = telegramParts(`> ${"引用内容".repeat(1500)}`);
    assert.equal(longQuoteChunks.length > 1, true);
    for (const chunk of longQuoteChunks) {
      assertBalancedTelegramHtml(chunk);
      assert.equal(chunk.includes("<blockquote>"), true);
      assert.equal(chunk.includes("</blockquote>"), true);
    }
  });
});

describe("Telegram WorkTask mobile closeout", () => {
  it("completes the real awaiting_acceptance accept flow and return -> plain-text resume -> normal chat flow without leaking IDs", async () => {
    let step = 0;
    const seenPrompts: string[] = [];
    const f = await fixture(async (_call, prompt) => {
      seenPrompts.push(prompt ?? "");
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "report.md", content: "# 第一版报告\n" } }, "已生成初稿。", "w1");
      if (cur === 1) return response(undefined, "第一版交付完成。", "done1");
      if (cur === 2) return response({ name: "write_file", input: { path: "report2.md", content: "# 初稿二\n" } }, "已生成初稿二。", "w2");
      if (cur === 3) return response(undefined, "第二版交付完成。", "done2");
      if (cur === 4) return response({ name: "edit_file", input: { path: "report2.md", oldText: "# 初稿二\n", newText: "# 修订版\n" } }, "已按意见修订。", "w3");
      if (cur === 5) return response(undefined, "修订完成。", "done3");
      return response(undefined, "普通对话回复。", "chat");
    }, { shellEnabled: false });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });

      // 1. Accept via inline button on awaiting_acceptance card.
      const run1 = await f.host.current.createWorkTask({
        goal: "撰写项目总结",
        acceptance: [
          { id: "file", description: "生成交付文件", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "report.md" } },
          { id: "human", description: "用户确认内容质量", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(run1.ok, true);
      if (!run1.ok) return;
      // Pause task via TG gateway flow by using a task-paused card, then resume via button -> awaiting_acceptance.
      // Better: drive the exact gateway listener path through channelResumeWorkTask with a real Telegram source.
      const origChannelRun = f.host.channelRun.bind(f.host);
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { id: undefined as never, taskId: run1.value.id, expectedRevision: run1.value.revision } as { taskId: string; expectedRevision: number }, bind);
      };
      await f.gateway.receive(update(2, "任务：撰写项目总结"));
      const propCard = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      const startBtn = f.keyboards.at(-1)!.markup.inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(3, startBtn, propCard.messageId!));
      const acceptCardKey = "result:callback:callback-3";
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === acceptCardKey)?.state === "submitted");
      const delivered1 = await f.host.channelWorkTask(owner.threadId, run1.value.id);
      assert.equal(delivered1.ok && workTaskPhase(delivered1.value), "awaiting_acceptance");
      assert.equal(delivered1.ok && delivered1.value.delivery !== null, true);
      const acceptDelivery = f.store.snapshot().deliveries.find((d) => d.key === acceptCardKey)!;
      assert.equal(acceptDelivery.keyboard, undefined); // never persisted to telegram-store
      assert.equal(acceptDelivery.text.includes(run1.value.id), false);
      assert.equal(acceptDelivery.text.includes(f.store.snapshot().inputs.find((i) => i.key === "callback:callback-3")!.runId!), false);
      assert.equal(acceptDelivery.text.includes(`revision`), false);
      assert.match(acceptDelivery.text, /任务已交付，待你验收/);
      assert.match(acceptDelivery.text, /自动检查：已通过 1\/1 项/);
      const acceptKb = f.keyboards.find((k) => k.messageId === acceptDelivery.messageId)!;
      assert.deepEqual(acceptKb.markup.inline_keyboard[0]!.map((b) => b.text), ["验收通过", "退回续做"]);
      const acceptData = acceptKb.markup.inline_keyboard[0]![0]!.callback_data;
      const acceptCode = /^task_accept:([A-F0-9]{10})$/.exec(acceptData)![1]!;

      // Duplicate/replay check after accept: first succeeds, second is rejected.
      await f.gateway.receive(callback(4, acceptData, acceptDelivery.messageId!));
      const completed1 = await f.host.channelWorkTask(owner.threadId, run1.value.id);
      assert.equal(completed1.ok && completed1.value.status, "completed");
      assert.equal(completed1.ok && completed1.value.acceptance.every((c) => c.status === "passed"), true);
      assert.match(f.sent.at(-1)!, /已验收通过，任务已完成/);
      await f.gateway.receive(callback(5, acceptData, acceptDelivery.messageId!));
      assert.match(f.sent.at(-1)!, /已过期、已处理/);
      await f.gateway.receive(update(6, `验收 ${acceptCode}`));
      assert.match(f.sent.at(-1)!, /已过期、已处理/);

      // 2. Return via button -> next plain-text reply triggers channelResumeWorkTask with instruction -> subsequent chat is normal.
      const run2 = await f.host.current.createWorkTask({
        goal: "撰写第二份报告",
        acceptance: [
          { id: "file", description: "生成交付文件", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "report2.md" } },
          { id: "human", description: "用户确认内容质量", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(run2.ok, true);
      if (!run2.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: run2.value.id, expectedRevision: run2.value.revision }, bind);
      };
      await f.gateway.receive(update(7, "任务：撰写第二份报告"));
      const prop2 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("proposal:")).at(-1)!;
      const start2 = f.keyboards.find((k) => k.messageId === prop2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(8, start2, prop2.messageId!));
      const deliver2Key = "result:callback:callback-8";
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === deliver2Key)?.state === "submitted");
      const deliver2 = f.store.snapshot().deliveries.find((d) => d.key === deliver2Key)!;
      const returnData = f.keyboards.find((k) => k.messageId === deliver2.messageId)!.markup.inline_keyboard[0]![1]!.callback_data;
      await f.gateway.receive(callback(9, returnData, deliver2.messageId!));
      const paused2 = await f.host.channelWorkTask(owner.threadId, run2.value.id);
      assert.equal(paused2.ok && workTaskPhase(paused2.value), "paused");
      assert.match(f.sent.at(-1)!, /已退回任务/);
      const pausedCard2 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("task_paused:")).at(-1)!;
      assert.equal(pausedCard2.keyboard, undefined); // transient only
      assert.deepEqual(f.keyboards.find((k) => k.messageId === pausedCard2.messageId)!.markup.inline_keyboard[0]!.map((b) => b.text), ["继续执行"]);

      // Next plain-text owner reply binds to the returned task with instruction.
      await f.gateway.receive(update(10, "补充一节风险清单"));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:10")?.state === "submitted");
      const resumedInput = f.store.snapshot().inputs.find((i) => i.key === "42:10")!;
      assert.equal(resumedInput.taskId, run2.value.id);
      assert.equal(seenPrompts.some((p) => p.includes("补充一节风险清单")), true);
      const redelivered2 = await f.host.channelWorkTask(owner.threadId, run2.value.id);
      assert.equal(redelivered2.ok && workTaskPhase(redelivered2.value), "awaiting_acceptance");
      assert.equal(await readFile(join(f.workspace, "report2.md"), "utf8"), "# 修订版\n");

      // Subsequent ordinary chat is NOT hijacked.
      f.host.channelRun = origChannelRun;
      await f.gateway.receive(update(11, "今天天气怎么样"));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:11")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:11")?.taskId, null);
      assert.match(f.sent.at(-1)!, /普通对话回复/);
    } finally {
      await f.cleanup();
    }
  });

  it("supports text fallbacks (验收/退回/续做：), paused 继续执行 button, and /new clearing pending return binding", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "t.md", content: "v1" } }, "初稿", "t1");
      if (cur === 1) return response(undefined, "交付一", "d1");
      if (cur === 2) return response({ name: "edit_file", input: { path: "t.md", oldText: "v1", newText: "v2" } }, "二稿", "t2");
      if (cur === 3) return response(undefined, "交付二", "d2");
      if (cur === 4) return response({ name: "edit_file", input: { path: "t.md", oldText: "v2", newText: "v3" } }, "三稿", "t3");
      if (cur === 5) return response(undefined, "交付三", "d3");
      if (cur === 6) return response(undefined, "新对话正常回答", "chat");
      return response(undefined, "完成。", "end");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      const origChannelRun = f.host.channelRun.bind(f.host);

      // Text fallbacks: 退回 <CODE> -> 续做：<说明> -> 验收 <CODE>.
      const created = await f.host.current.createWorkTask({
        goal: "文本指令闭环",
        acceptance: [
          { id: "file", description: "生成交付文件", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "t.md" } },
          { id: "human", description: "用户确认", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: created.value.id, expectedRevision: created.value.revision }, bind);
      };
      await f.gateway.receive(update(2, "任务：文本指令闭环"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const card1 = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const code1 = /^task_accept:([A-F0-9]{10})$/.exec(f.keyboards.find((k) => k.messageId === card1.messageId)!.markup.inline_keyboard[0]![0]!.callback_data)![1]!;

      await f.gateway.receive(update(4, `退回 ${code1}`));
      const paused1 = await f.host.channelWorkTask(owner.threadId, created.value.id);
      assert.equal(paused1.ok && workTaskPhase(paused1.value), "paused");

      // Explicit 续做：<说明> resumes the paused task even after calling it explicitly.
      await f.gateway.receive(update(5, "续做：改写成更精炼的要点"));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:5")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:5")?.taskId, created.value.id);
      const card2 = f.store.snapshot().deliveries.find((d) => d.key === "result:42:5")!;
      const code2 = /^task_accept:([A-F0-9]{10})$/.exec(f.keyboards.find((k) => k.messageId === card2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data)![1]!;

      // Accept via text fallback 验收 <CODE> verifies the text-only acceptance path.
      await f.gateway.receive(update(6, `验收 ${code2}`));
      const doneViaText = await f.host.channelWorkTask(owner.threadId, created.value.id);
      assert.equal(doneViaText.ok && doneViaText.value.status, "completed");
      assert.match(f.sent.at(-1)!, /已验收通过，任务已完成/);

      // Second task: return via text, then /new clears pending return binding so next plain text goes to normal chat.
      const created2 = await f.host.current.createWorkTask({
        goal: "新对话清理续做绑定",
        acceptance: [
          { id: "file", description: "生成交付文件", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "t.md" } },
          { id: "human", description: "用户确认", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created2.ok, true);
      if (!created2.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: created2.value.id, expectedRevision: created2.value.revision }, bind);
      };
      await f.gateway.receive(update(7, "任务：新对话清理续做绑定"));
      const prop2 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("proposal:")).at(-1)!;
      await f.gateway.receive(callback(8, f.keyboards.find((k) => k.messageId === prop2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop2.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-8")?.state === "submitted");
      const card3 = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-8")!;
      const code3 = /^task_accept:([A-F0-9]{10})$/.exec(f.keyboards.find((k) => k.messageId === card3.messageId)!.markup.inline_keyboard[0]![0]!.callback_data)![1]!;
      await f.gateway.receive(update(9, `退回 ${code3}`));
      const paused2 = await f.host.channelWorkTask(owner.threadId, created2.value.id);
      assert.equal(paused2.ok && workTaskPhase(paused2.value), "paused");

      f.host.channelRun = origChannelRun;
      await f.gateway.receive(update(10, "/new"));
      assert.match(f.sent.at(-1)!, /已切换到新对话/);
      await f.gateway.receive(update(11, "这是新对话的普通消息"));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:11")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:11")?.taskId, null);
      assert.match(f.sent.at(-1)!, /新对话正常回答/);
    } finally {
      await f.cleanup();
    }
  });

  it("supports 继续执行 button on paused cards and resumes via channelResumeWorkTask", async () => {
    let calls = 0;
    const f = await fixture(async () => {
      calls += 1;
      if (calls === 1) return response(undefined, "缺少自动检查，先暂停。");
      return response(undefined, "继续执行后回应。");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.gateway.receive(update(2, "任务：只有人工验收的任务"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const taskId = f.store.snapshot().inputs.find((i) => i.key === "callback:callback-3")!.taskId!;
      const paused = await f.host.channelWorkTask(owner.threadId, taskId);
      assert.equal(paused.ok && workTaskPhase(paused.value), "paused");
      const pausedDelivery = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const resumeKb = f.keyboards.find((k) => k.messageId === pausedDelivery.messageId)!;
      assert.deepEqual(resumeKb.markup.inline_keyboard[0]!.map((b) => b.text), ["继续执行"]);
      const resumeData = resumeKb.markup.inline_keyboard[0]![0]!.callback_data;
      assert.equal(pausedDelivery.keyboard, undefined);
      assert.equal(pausedDelivery.text.includes(taskId), false);

      // Non-owner click must not resume.
      await f.gateway.receive(callback(4, resumeData, pausedDelivery.messageId!, 999));
      assert.equal(calls, 1);

      // Owner taps 继续执行 -> resumes same task.
      await f.gateway.receive(callback(5, resumeData, pausedDelivery.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-5")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "callback:callback-5")?.taskId, taskId);
      assert.equal(calls, 2);
    } finally {
      await f.cleanup();
    }
  });

  it("fails closed on adversarial inputs: non-owner, forged/malformed/expired code, wrong chat/messageId, stale revision, failed auto criteria, effectReviewRequired, tampered artifact, and failed card delivery", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "sec.md", content: "ok" } }, "写入完成", "s1");
      if (cur === 1) return response(undefined, "交付完成", "s2");
      if (cur === 2) return response({ name: "write_file", input: { path: "fail.md", content: "ok" } }, "写入失败卡", "s3");
      if (cur === 3) return response(undefined, "失败交付完成", "s4");
      return response(undefined, "普通回复", "s5");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      const origChannelRun = f.host.channelRun.bind(f.host);

      // 1. Direct channelWorkTaskDecision guards: stale revision, failed automatic criteria, effectReviewRequired, wrong thread, tampered artifact.
      const guardTask = await f.host.current.createWorkTask({
        goal: "守卫校验",
        acceptance: [
          { id: "file", description: "文件存在", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "sec.md" } },
          { id: "human", description: "人工验收", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(guardTask.ok, true);
      if (!guardTask.ok) return;

      // Not awaiting acceptance yet (ready) -> fail closed.
      const readyRes = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: guardTask.value.revision, action: "accept" });
      assert.equal(readyRes.ok, false);
      if (!readyRes.ok) assert.equal(readyRes.error.code, "WORK_TASK_INVALID_STATE");

      // Run to awaiting_acceptance via gateway so we also test all card security guards.
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: guardTask.value.id, expectedRevision: guardTask.value.revision }, bind);
      };
      await f.gateway.receive(update(2, "任务：守卫校验"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const delivered = await f.host.channelWorkTask(owner.threadId, guardTask.value.id);
      assert.equal(delivered.ok && workTaskPhase(delivered.value), "awaiting_acceptance");
      if (!delivered.ok) return;
      const card = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const kb = f.keyboards.find((k) => k.messageId === card.messageId)!;
      const acceptData = kb.markup.inline_keyboard[0]![0]!.callback_data;
      const acceptCode = /^task_accept:([A-F0-9]{10})$/.exec(acceptData)![1]!;

      // Non-owner click & text -> ignored, no mutation, live permit preserved.
      await f.gateway.receive(callback(4, acceptData, card.messageId!, 999));
      await f.gateway.receive(update(5, `验收 ${acceptCode}`, 999));
      await f.gateway.receive(update(6, `退回 ${acceptCode}`, 999));
      // Wrong chatId callback from owner -> ignored.
      await f.gateway.receive({
        update_id: 7,
        callback_query: {
          id: "cb-wrong-chat",
          data: acceptData,
          from: { id: owner.userId, is_bot: false, first_name: "Owner" },
          message: { message_id: card.messageId!, chat: { id: owner.chatId + 1, type: "private" }, from: { id: 100, is_bot: true, first_name: "Serika" } },
        },
      });
      // Wrong messageId callback from owner -> rejected without consuming permit.
      await f.gateway.receive(callback(8, acceptData, card.messageId! + 99));
      assert.match(f.sent.at(-1)!, /不匹配/);
      // Forged / malformed codes -> rejected safely, never mapped to "允许".
      await f.gateway.receive(callback(9, "task_accept:0000000000", card.messageId!));
      assert.match(f.sent.at(-1)!, /已过期、已处理|不匹配/);
      await f.gateway.receive(callback(10, "task_accept:BAD", card.messageId!));
      assert.match(f.sent.at(-1)!, /请点击任务卡片/);
      await f.gateway.receive(update(11, "验收 0000000000"));
      assert.match(f.sent.at(-1)!, /已过期、已处理|不匹配/);
      const stillAwaiting = await f.host.channelWorkTask(owner.threadId, guardTask.value.id);
      assert.equal(stillAwaiting.ok && workTaskPhase(stillAwaiting.value), "awaiting_acceptance");

      // Stale revision direct call -> WORK_TASK_REVISION_CONFLICT.
      const stale = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: delivered.value.revision - 1, action: "accept" });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.error.code, "WORK_TASK_REVISION_CONFLICT");

      // Tampered artifact on disk -> accept fails closed, task stays NOT completed.
      await writeFile(join(f.workspace, "sec.md"), "tampered-content");
      const tampered = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: delivered.value.revision, action: "accept" });
      assert.equal(tampered.ok, false);
      const afterTamper = await f.host.channelWorkTask(owner.threadId, guardTask.value.id);
      assert.equal(afterTamper.ok && afterTamper.value.status, "pending");
      assert.equal(afterTamper.ok && afterTamper.value.acceptance.find((c) => c.id === "file")?.status, "failed");

      // Failed automatic criterion blocks accept even after revision updated.
      if (!afterTamper.ok) return;
      const failedAutoRes = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: afterTamper.value.revision, action: "accept" });
      assert.equal(failedAutoRes.ok, false);
      if (!failedAutoRes.ok) assert.equal(failedAutoRes.error.code, "WORK_TASK_INVALID_STATE");

      // Return to paused via request_changes, verify effectReviewRequired rejects accept/return.
      const reqChanges = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: afterTamper.value.revision, action: "request_changes" });
      assert.equal(reqChanges.ok && workTaskPhase(reqChanges.value), "paused");
      if (!reqChanges.ok) return;
      const storePath = join(f.applicationHome, "data", "tasks.json");
      const rawDoc = JSON.parse(await readFile(storePath, "utf8")) as { tasks: { id: string; effectReviewRequired?: boolean; status: string; acceptanceOpen?: boolean }[] };
      const diskTask = rawDoc.tasks.find((t) => t.id === guardTask.value.id)!;
      diskTask.effectReviewRequired = true;
      diskTask.acceptanceOpen = false;
      await writeFile(storePath, JSON.stringify(rawDoc));
      const reviewBlocked = await f.host.channelWorkTaskDecision(owner.threadId, { taskId: guardTask.value.id, expectedRevision: reqChanges.value.revision, action: "accept" });
      assert.equal(reviewBlocked.ok, false);
      if (!reviewBlocked.ok) assert.equal(reviewBlocked.error.code, "WORK_TASK_INVALID_STATE");

      // 2. Expired permit (> 30 min) rejects click/text and failed delivery cleans up permit.
      const failCardTask = await f.host.current.createWorkTask({
        goal: "卡片投递失败测试",
        acceptance: [
          { id: "file", description: "文件存在", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "fail.md" } },
          { id: "human", description: "人工验收", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(failCardTask.ok, true);
      if (!failCardTask.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: failCardTask.value.id, expectedRevision: failCardTask.value.revision }, bind);
      };
      await f.gateway.receive(update(12, "任务：卡片投递失败测试"));
      const prop2 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("proposal:")).at(-1)!;
      const start2 = f.keyboards.find((k) => k.messageId === prop2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data;
      f.failSend(new TelegramApiError("rejected", "not_sent"));
      await f.gateway.receive(callback(13, start2, prop2.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-13")?.state === "failed");
      f.failSend(undefined);
      // Advance > 30 min so any live accept code expires and cannot mutate task.
      f.advanceTime(31 * 60_000);
      await f.gateway.receive(callback(14, acceptData, card.messageId!));
      assert.match(f.sent.at(-1)!, /已过期、已处理|不匹配/);
      await f.gateway.receive(update(15, `验收 ${acceptCode}`));
      assert.match(f.sent.at(-1)!, /已过期、已处理|不匹配/);
      const unchangedFailCard = await f.host.channelWorkTask(owner.threadId, failCardTask.value.id);
      assert.equal(unchangedFailCard.ok && workTaskPhase(unchangedFailCard.value), "awaiting_acceptance");

      // After >30 min, ordinary chat still works normally.
      f.host.channelRun = origChannelRun;
      await f.gateway.receive(update(16, "超时后的普通聊天"));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:16")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:16")?.taskId, null);
    } finally {
      await f.cleanup();
    }
  });

  it("fails closed when 续做： is ambiguous across multiple paused task cards without consuming permits", async () => {
    let calls = 0;
    const f = await fixture(async () => {
      calls += 1;
      if (calls <= 2) return response(undefined, `暂停回复 ${calls}`);
      return response(undefined, "定向续做完成。");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;

      // Create two live paused task cards in the same Thread (no #pendingTaskReturn set).
      await f.gateway.receive(update(2, "任务：第一个暂停任务"));
      const prop1 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("proposal:")).at(-1)!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop1.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop1.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const task1Id = f.store.snapshot().inputs.find((i) => i.key === "callback:callback-3")!.taskId!;
      const card1 = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const code1 = /^task_resume:([A-F0-9]{10})$/.exec(f.keyboards.find((k) => k.messageId === card1.messageId)!.markup.inline_keyboard[0]![0]!.callback_data)![1]!;

      await f.gateway.receive(update(4, "任务：第二个暂停任务"));
      const prop2 = f.store.snapshot().deliveries.filter((d) => d.key.startsWith("proposal:")).at(-1)!;
      await f.gateway.receive(callback(5, f.keyboards.find((k) => k.messageId === prop2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop2.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-5")?.state === "submitted");
      const task2Id = f.store.snapshot().inputs.find((i) => i.key === "callback:callback-5")!.taskId!;
      assert.notEqual(task1Id, task2Id);
      const card2 = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-5")!;
      const code2 = /^task_resume:([A-F0-9]{10})$/.exec(f.keyboards.find((k) => k.messageId === card2.messageId)!.markup.inline_keyboard[0]![0]!.callback_data)![1]!;

      const task1Before = await f.host.channelWorkTask(owner.threadId, task1Id);
      const task2Before = await f.host.channelWorkTask(owner.threadId, task2Id);
      assert.equal(task1Before.ok && workTaskPhase(task1Before.value), "paused");
      assert.equal(task2Before.ok && workTaskPhase(task2Before.value), "paused");
      if (!task1Before.ok || !task2Before.ok) return;

      const origResume = f.host.channelResumeWorkTask.bind(f.host);
      let resumeCalls = 0;
      f.host.channelResumeWorkTask = async (...args) => {
        resumeCalls += 1;
        return origResume(...args);
      };

      await f.gateway.receive(update(6, "续做：补充细节"));
      const reply = f.sent.at(-1)!;
      assert.equal(resumeCalls, 0);
      assert.equal(calls, 2);
      assert.match(reply, /多个已暂停/);
      assert.match(reply, /继续执行/);
      assert.match(reply, /继续任务 短码/);
      assert.equal(reply.includes(task1Id), false);
      assert.equal(reply.includes(task2Id), false);
      assert.equal(reply.includes("revision"), false);

      // Neither task mutated, and permits remain live for explicit targeted resume.
      const task1After = await f.host.channelWorkTask(owner.threadId, task1Id);
      const task2After = await f.host.channelWorkTask(owner.threadId, task2Id);
      assert.equal(task1After.ok && task1After.value.revision, task1Before.value.revision);
      assert.equal(task2After.ok && task2After.value.revision, task2Before.value.revision);
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:6")?.state, "rejected");

      await f.gateway.receive(update(7, `继续任务 ${code1}`));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:7")?.state === "submitted");
      assert.equal(resumeCalls, 1);
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "42:7")?.taskId, task1Id);
      assert.notEqual(code1, code2);
    } finally {
      await f.cleanup();
    }
  });

  it("surfaces WORK_TASK_COMMIT_UNCERTAIN as uncertain outcome requiring desktop verification instead of claiming no-op", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "uncertain.md", content: "draft" } }, "写入完成", "u1");
      return response(undefined, "交付完成", "u2");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      const origChannelRun = f.host.channelRun.bind(f.host);
      const created = await f.host.current.createWorkTask({
        goal: "提交结果不确定测试",
        acceptance: [
          { id: "file", description: "文件存在", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "uncertain.md" } },
          { id: "human", description: "人工验收", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: created.value.id, expectedRevision: created.value.revision }, bind);
      };
      await f.gateway.receive(update(2, "任务：提交结果不确定测试"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const card = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const acceptData = f.keyboards.find((k) => k.messageId === card.messageId)!.markup.inline_keyboard[0]![0]!.callback_data;

      f.host.channelWorkTaskDecision = async () => ({
        ok: false,
        error: { code: "WORK_TASK_COMMIT_UNCERTAIN", message: "commit outcome uncertain" },
      });
      await f.gateway.receive(callback(4, acceptData, card.messageId!));
      const reply = f.sent.at(-1)!;
      assert.match(reply, /不确定/);
      assert.match(reply, /桌面端/);
      assert.match(reply, /切勿盲目重试|不要盲目重试|不要重试/);
      assert.equal(reply.includes("未标记完成"), false);
      assert.equal(reply.includes("未修改状态"), false);
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "callback:callback-4")?.state, "rejected");
    } finally {
      await f.cleanup();
    }
  });

  it("reports uncertain outcome when channelWorkTaskDecision throws unexpectedly instead of claiming no mutation", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "thrown.md", content: "draft" } }, "写入完成", "t1");
      return response(undefined, "交付完成", "t2");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      const origChannelRun = f.host.channelRun.bind(f.host);
      const created = await f.host.current.createWorkTask({
        goal: "决策抛错不确定结果测试",
        acceptance: [
          { id: "file", description: "文件存在", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "thrown.md" } },
          { id: "human", description: "人工验收", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: created.value.id, expectedRevision: created.value.revision }, bind);
      };
      await f.gateway.receive(update(2, "任务：决策抛错不确定结果测试"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");
      const card = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      const acceptData = f.keyboards.find((k) => k.messageId === card.messageId)!.markup.inline_keyboard[0]![0]!.callback_data;

      let decisionCalls = 0;
      f.host.channelWorkTaskDecision = async () => {
        decisionCalls += 1;
        throw new Error("unexpected I/O error after dispatch");
      };
      await f.gateway.receive(callback(4, acceptData, card.messageId!));
      assert.equal(decisionCalls, 1);
      const reply = f.sent.at(-1)!;
      assert.match(reply, /不确定/);
      assert.match(reply, /桌面端/);
      assert.match(reply, /切勿盲目重试/);
      assert.equal(reply.includes("未修改完成状态"), false);
      assert.equal(reply.includes("未标记完成"), false);
      assert.equal(reply.includes("unexpected I/O error"), false);
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "callback:callback-4")?.state, "rejected");

      // Single-use permit was already consumed before dispatch, so a duplicate click cannot re-invoke channelWorkTaskDecision.
      await f.gateway.receive(callback(5, acceptData, card.messageId!));
      assert.equal(decisionCalls, 1);
      assert.equal(f.store.snapshot().inputs.find((i) => i.key === "callback:callback-5")?.state, "rejected");
    } finally {
      await f.cleanup();
    }
  });

  it("rejects expired work task permits and clears pending transient keyboards before the final part is sent", async () => {
    let step = 0;
    const f = await fixture(async () => {
      const cur = step++;
      if (cur === 0) return response({ name: "write_file", input: { path: "expired.md", content: "draft" } }, "写入完成", "e1");
      // Escaped HTML expands past the 3800-char part split while staying within the 2000-char summary cap.
      return response(undefined, "<&> ".repeat(350), "e2");
    });
    try {
      await f.bind();
      const owner = f.store.snapshot().owner!;
      await f.host.setTelegramAutonomyEnabled({ enabled: true, expectedEnabled: false, expectedOwner: { userId: owner.userId, chatId: owner.chatId, threadId: owner.threadId } });
      const origChannelRun = f.host.channelRun.bind(f.host);
      const created = await f.host.current.createWorkTask({
        goal: "过期操作清理临时键盘测试",
        acceptance: [
          { id: "file", description: "文件存在", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "expired.md" } },
          { id: "human", description: "人工验收", method: "human", required: true, verification: { kind: "human" } },
        ],
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      f.host.channelRun = async (threadId, text, task, bind, options) => {
        if (!task) return origChannelRun(threadId, text, task, bind, options);
        return f.host.channelResumeWorkTask(threadId, { taskId: created.value.id, expectedRevision: created.value.revision }, bind);
      };

      const origSend = f.api.send;
      let releasePart0!: () => void;
      let part0Started!: () => void;
      const part0Paused = new Promise<void>((resolve) => { releasePart0 = resolve; });
      const part0Seen = new Promise<void>((resolve) => { part0Started = resolve; });
      let pausedOnce = false;
      const cardMarkups: Array<unknown> = [];
      f.api.send = async (chatId, text, signal, format, markup) => {
        if (!pausedOnce && text.includes("任务已交付，待你验收。")) {
          pausedOnce = true;
          cardMarkups.push(markup);
          part0Started();
          await part0Paused;
          return origSend(chatId, text, signal, format, markup);
        }
        if (pausedOnce && f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "sending") {
          cardMarkups.push(markup);
        }
        return origSend(chatId, text, signal, format, markup);
      };

      await f.gateway.receive(update(2, "任务：过期操作清理临时键盘测试"));
      const prop = f.store.snapshot().deliveries.find((d) => d.key.startsWith("proposal:"))!;
      await f.gateway.receive(callback(3, f.keyboards.find((k) => k.messageId === prop.messageId)!.markup.inline_keyboard[0]![0]!.callback_data, prop.messageId!));
      await part0Seen;

      const cardDelivery = f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")!;
      assert.equal((cardDelivery.parts?.length ?? 0) >= 2, true);
      const code = /验收 ([A-F0-9]{10})/.exec(cardDelivery.text)?.[1];
      assert.notEqual(code, undefined);

      const taskBefore = await f.host.channelWorkTask(owner.threadId, created.value.id);
      assert.equal(taskBefore.ok && workTaskPhase(taskBefore.value), "awaiting_acceptance");
      if (!taskBefore.ok) return;

      // Expire the permit while part 0 is still in flight and the transient keyboard is still buffered.
      f.advanceTime(30 * 60_000);
      const expiredAction = f.gateway.receive(update(4, `验收 ${code}`));
      await until(() => f.store.snapshot().inputs.find((i) => i.key === "42:4")?.state === "rejected");

      releasePart0();
      await expiredAction;
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:callback:callback-3")?.state === "submitted");

      const reply = f.store.snapshot().deliveries.find((d) => d.key === "input:42:4")?.text ?? "";
      assert.match(reply, /已过期/);
      assert.match(reply, /未修改任务/);
      // Part 0 and the final part must both go out without the stale transient keyboard after expiration cleanup.
      assert.equal(cardMarkups.length >= 2, true);
      assert.equal(cardMarkups.every((markup) => markup === undefined), true);

      const taskAfter = await f.host.channelWorkTask(owner.threadId, created.value.id);
      assert.equal(taskAfter.ok && workTaskPhase(taskAfter.value), "awaiting_acceptance");
      assert.equal(taskAfter.ok && taskAfter.value.revision, taskBefore.value.revision);
    } finally {
      await f.cleanup();
    }
  });
});
