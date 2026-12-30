import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ExecutionRecordStore } from "@serika/assistant";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { MainToRenderer } from "../shared/ui-contract.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { DesktopThreadNavigation } from "./desktop-thread-navigation.js";
import { TelegramGateway, type TelegramApi, type TelegramUpdate } from "./telegram-gateway.js";
import { TelegramStore } from "./telegram-store.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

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
          usage,
        },
      ],
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("State did not settle before timeout");
    await new Promise((done) => setTimeout(done, 5));
  }
}

const update = (id: number, text: string, userId = 42): TelegramUpdate => ({
  update_id: id,
  message: { message_id: id, date: 1, text, chat: { id: userId, type: "private" }, from: { id: userId, is_bot: false, first_name: "Owner" } },
});

const callback = (id: number, data: string, messageId: number, userId = 42): TelegramUpdate => ({
  update_id: id,
  callback_query: {
    id: `cb-${id}`,
    data,
    from: { id: userId, is_bot: false, first_name: "Owner" },
    message: { message_id: messageId, chat: { id: userId, type: "private" }, from: { id: 100, is_bot: true, first_name: "Serika" } },
  },
});

async function fixture(
  doStream?: (call: number, options: Parameters<MockLanguageModelV3["doStream"]>[0]) => Promise<ReturnType<typeof response>>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-agent-nav-")));
  const workspace = join(root, "workspace");
  const applicationHome = join(root, "home");
  const configPath = join(root, "config.json");
  await mkdir(workspace, { recursive: true });
  await mkdir(applicationHome, { recursive: true });
  await writeFile(configPath, JSON.stringify({
    version: 2,
    authorizedDirectories: [{ path: workspace, access: "readwrite" }],
    modules: { "read-file": { enabled: true }, task: { enabled: true } },
  }));
  let calls = 0;
  let sends = 0;
  const sent: string[] = [];
  const keyboards: { chatId: number; markup: unknown }[] = [];
  const events: MainToRenderer[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (opts) => {
      calls += 1;
      return doStream ? doStream(calls, opts) : response();
    },
  });
  const host = await DesktopRuntime.create({
    applicationHome,
    cwd: root,
    env: { RUNLOOM_CONFIG: configPath },
    modelAlias: "mock",
    model,
    send: (msg) => events.push(msg),
  });
  const store = new TelegramStore(join(applicationHome, "resident", "telegram.json"), applicationHome);
  await store.load();
  const api: TelegramApi = {
    identity: async () => ({ id: 100, username: "serika_test_bot" }),
    webhook: async () => ({ url: "" }),
    updates: async (_offset, signal) => new Promise((resolve) => {
      if (signal.aborted) resolve([]);
      else signal.addEventListener("abort", () => resolve([]), { once: true });
    }),
    send: async (chatId, text, _signal, _format, keyboard) => {
      sent.push(text);
      if (keyboard) keyboards.push({ chatId, markup: keyboard });
      return ++sends;
    },
    answerCallback: async () => {},
    setCommands: async () => {},
  };
  const gateway = new TelegramGateway(host, store, api);
  host.attachTelegram(gateway);
  await gateway.initialize();
  const bind = async () => {
    await gateway.setEnabled(true);
    const code = gateway.beginPairing().pairing!.code;
    await gateway.receive(update(1, `/start ${code}`));
    await gateway.confirmPairing(code);
  };
  return {
    root,
    workspace,
    applicationHome,
    configPath,
    host,
    store,
    gateway,
    sent,
    keyboards,
    events,
    bind,
    calls: () => calls,
    cleanup: async () => {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("DesktopThreadNavigation unit boundaries", () => {
  it("enforces active foreground guard, pre-create failure handling, alreadyCurrent no-op, unregistered/corrupt rejection, and applySwitch error recovery", async () => {
    let activeId = "thread-a";
    let idle = true;
    let createThrow: Error | undefined;
    let switchThrow: Error | undefined;
    let createCalls = 0;
    let preemptCalls = 0;
    const switchStates: number[] = [];
    const settled: Array<string | undefined> = [];
    const settledRunIds: string[] = [];
    const applied: string[] = [];
    const root = await mkdtemp(join(tmpdir(), "serika-nav-unit-"));
    try {
      const records = new ExecutionRecordStore(root);
      const nav = new DesktopThreadNavigation({
        currentIdentity: () => ({ threadId: activeId, transcriptDirectory: root }),
        listThreads: async () => [
          { threadId: "thread-a", transcriptDirectory: root, title: "当前事项", messageCount: 2, savedAt: "2026-12-20T03:00:00.000Z", matchesQuery: true },
          { threadId: "thread-b", transcriptDirectory: root, title: "差旅报销", messageCount: 4, savedAt: "2026-12-19T08:30:00.000Z", matchesQuery: true },
          { threadId: "thread-corrupt", transcriptDirectory: root, title: "坏记录", messageCount: null, error: "JSONL 损坏", matchesQuery: true },
        ],
        createThreadTarget: async () => {
          if (createThrow) throw createThrow;
          return { threadId: `thread-created-${++createCalls}`, transcriptDirectory: root };
        },
        isIdle: () => idle,
        preemptBackground: async () => {
          preemptCalls += 1;
          idle = true;
        },
        beginSwitchState: () => {
          switchStates.push(1);
        },
        applySwitch: async (threadId) => {
          if (switchThrow) throw switchThrow;
          applied.push(threadId);
          activeId = threadId;
        },
        settleWithoutSwitch: (err, runId) => {
          settled.push(err);
          settledRunIds.push(runId);
        },
      });

      // Outside an active Run, internal callers fail fast rather than silently proceeding.
      await assert.rejects(nav.list({}), /active foreground Run/);
      await assert.rejects(nav.requestSwitch({ action: "create" }), /active foreground Run/);

      // Pre-result abort (e.g. store.create failed after onPrimaryRunCreate) clears active context as soon as state returns to idle.
      nav.onPrimaryRunCreate({ id: "run-aborted-start", threadId: "thread-a", agentId: "calculator", agentVersion: "1", status: "created", version: 0, createdAt: "2026-12-20T03:00:00.000Z", updatedAt: "2026-12-20T03:00:00.000Z" });
      assert.equal(nav.canNavigate(), true);
      assert.equal(nav.interceptBridgeMessage({ type: "state", state: { kind: "idle" } }), false);
      assert.equal(nav.canNavigate(), false);
      await assert.rejects(nav.list({}), /active foreground Run/);

      nav.onPrimaryRunCreate({ id: "run-1", threadId: "thread-a", agentId: "calculator", agentVersion: "1", status: "created", version: 0, createdAt: "2026-12-20T03:00:00.000Z", updatedAt: "2026-12-20T03:00:00.000Z" });

      const listed = await nav.list({ query: "报销" });
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.equal(listed.value.currentTitle, "当前事项");
        assert.equal(listed.value.threads.some((t) => t.threadId === "thread-corrupt"), false);
        assert.match(listed.value.threads.find((t) => t.threadId === "thread-b")?.activityAt ?? "", /\+08:00$/);
      }

      // 100-thread cap / disk error at create time returns THREAD_CREATE_FAILED immediately before claiming success.
      createThrow = new Error("Conversation list is full");
      const fullCreate = await nav.requestSwitch({ action: "create" });
      assert.equal(fullCreate.ok === false && fullCreate.error.code, "THREAD_CREATE_FAILED");
      createThrow = undefined;

      const missing = await nav.requestSwitch({ action: "select", threadId: "foreign-thread" });
      assert.equal(missing.ok === false && missing.error.code, "THREAD_NOT_FOUND");

      const corrupt = await nav.requestSwitch({ action: "select", threadId: "thread-corrupt" });
      assert.equal(corrupt.ok === false && corrupt.error.code, "THREAD_CORRUPT");

      // Stage thread-b, then select already-current thread-a -> clears staged switch!
      await nav.requestSwitch({ action: "select", threadId: "thread-b" });
      const same = await nav.requestSwitch({ action: "select", threadId: "thread-a" });
      assert.equal(same.ok && same.value.alreadyCurrent, true);
      assert.equal(nav.interceptBridgeMessage({ type: "result", phase: "primary", result: { runId: "run-1", threadId: "thread-a", status: "completed", text: "ok", steps: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } }), false);
      assert.equal(nav.isSwitching(), false);

      // Missing execution receipt settles with an explicit warning rather than switching blindly, and reuses the single pre-created Thread within one Run.
      nav.onPrimaryRunCreate({ id: "run-no-receipt", threadId: "thread-a", agentId: "calculator", agentVersion: "1", status: "created", version: 0, createdAt: "2026-12-20T03:00:00.000Z", updatedAt: "2026-12-20T03:00:00.000Z" });
      await nav.requestSwitch({ action: "create" });
      await nav.requestSwitch({ action: "select", threadId: "thread-b" });
      await nav.requestSwitch({ action: "create" });
      assert.equal(createCalls, 1, "repeated create within one Run must reuse the pre-created target Thread");
      nav.interceptBridgeMessage({ type: "result", phase: "primary", result: { runId: "run-no-receipt", threadId: "thread-a", status: "completed", text: "ok", steps: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
      assert.equal(nav.isPreparingSwitch(), true);
      assert.equal(nav.interceptBridgeMessage({ type: "state", state: { kind: "idle" } }), true);
      await nav.settle();
      assert.equal(nav.isPreparingSwitch(), false);
      assert.equal(applied.length, 0);
      assert.equal(switchStates.length, 1);
      assert.match(settled[0] ?? "", /保留在当前对话/);
      assert.equal(settledRunIds[0], "run-no-receipt");

      // Genuine applySwitch failure after a clean completed receipt surfaces error and recovers cleanly (even across background hook preemption).
      await records.startRun({ runId: "run-err", threadId: "thread-a", phase: "primary", startedAt: "2026-12-20T03:01:00.000Z" });
      await records.finishRun("run-err", { runId: "run-err", threadId: "thread-a", status: "completed", text: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      nav.onPrimaryRunCreate({ id: "run-err", threadId: "thread-a", agentId: "calculator", agentVersion: "1", status: "created", version: 0, createdAt: "2026-12-20T03:01:00.000Z", updatedAt: "2026-12-20T03:01:00.000Z" });
      await nav.requestSwitch({ action: "select", threadId: "thread-b" });
      switchThrow = new Error("目标会话加锁失败");
      idle = false; // simulate synchronous primary.completed background hook until preemptBackground restores idle
      nav.interceptBridgeMessage({ type: "result", phase: "primary", result: { runId: "run-err", threadId: "thread-a", status: "completed", text: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
      assert.equal(nav.interceptBridgeMessage({ type: "state", state: { kind: "idle" } }), true);
      await nav.settle();
      assert.equal(preemptCalls, 1);
      assert.equal(settled.at(-1), "目标会话加锁失败");
      assert.equal(settledRunIds.at(-1), "run-err");
      assert.equal(activeId, "thread-a");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Agent natural-language thread switching across Desktop and Telegram", () => {
  it("finds workspace threads via thread_list and defers thread_switch until Run completion without splitting transcripts or receipts", async () => {
    let discoveredThreadA = "";
    let step = 0;
    const f = await fixture(async (_call, opts) => {
      const current = step++;
      if (current === 0) return response(undefined, "报销规则已记录。");
      if (current === 1) return response(undefined, "周报草稿已记录。");
      if (current === 2) return response({ name: "thread_list", input: { query: "报销" } }, "", "nav-list");
      if (current === 3) {
        const lastToolMsg = [...opts.prompt].reverse().find((m) => m.role === "tool");
        const raw = JSON.stringify(lastToolMsg);
        const match = /"threadId":"([^"]+)"/.exec(raw);
        discoveredThreadA = match?.[1] ?? "";
        return response({ name: "thread_switch", input: { action: "select", threadId: discoveredThreadA } }, "", "nav-select");
      }
      if (current === 4) return response(undefined, "已为你切回《报销单整理》对话，接下来请直接发消息。");
      if (current === 5) return response(undefined, "接着聊报销明细。");
      if (current === 6) return response({ name: "thread_switch", input: { action: "create" } }, "", "nav-create");
      if (current === 7) return response(undefined, "已准备好新对话。");
      return response(undefined, "新对话首条回复。");
    });
    try {
      const threadA = f.host.info().threadId;
      await f.host.current.run("报销单整理与发票核对");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");

      await f.host.createThread({ preserveDraft: true });
      const threadB = f.host.info().threadId;
      assert.notEqual(threadB, threadA);
      await f.host.current.run("本周研发周报汇总");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");

      // Natural-language switch on Desktop from threadB -> threadA:
      const switchRun = await f.host.current.run("帮我切回昨天聊报销的那个对话");
      assert.equal(switchRun.ok, true);
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle" && f.host.info().threadId === threadA);
      assert.equal(discoveredThreadA, threadA);

      // Verify NO mid-Run split: threadB retains both the switch request, final reply, and completed Run receipt!
      await f.host.selectThread(threadB);
      const historyB = await f.host.current.history();
      const textsB = historyB.map((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));
      assert.equal(textsB.some((t) => t.includes("帮我切回昨天聊报销的那个对话")), true);
      assert.equal(textsB.some((t) => t.includes("已为你切回《报销单整理》")), true);
      if (switchRun.ok) {
        const receiptB = await f.host.channelReceipt(threadB, switchRun.runId);
        assert.equal(receiptB?.status, "completed");
        assert.deepEqual(receiptB?.tools.map((t) => t.toolName), ["thread_list", "thread_switch"]);
      }

      // Switch back via natural-language "新开个对话" from threadA -> brand new threadC:
      await f.host.selectThread(threadA);
      await f.host.current.run("继续补充一张出租车票");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");

      await f.host.current.run("帮我新开个对话");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle" && f.host.info().threadId !== threadA);
      const threadC = f.host.info().threadId;
      assert.notEqual(threadC, threadA);
      assert.notEqual(threadC, threadB);
      assert.equal((await f.host.current.history()).length, 0, "new conversation starts completely clean");

      await f.host.current.run("在新对话里聊周末计划");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");
      const historyC = await f.host.current.history();
      assert.equal(historyC.some((m) => JSON.stringify(m).includes("周末计划")), true);
    } finally {
      await f.cleanup();
    }
  });

  it("supports Telegram natural-language switching while blocking forwarded messages, WorkTasks, corrupt/foreign targets, and cancelled Runs", async () => {
    let mode: "normal-reply" | "create-thread" | "attempt-foreign" | "attempt-corrupt" | "cancel-after-stage" = "normal-reply";
    let corruptId = "";
    let seenForwardedTools: string[] = [];
    let seenTaskTools: string[] = [];
    let forwardedStep = 0;
    let taskStep = 0;
    let stageStep = 0;
    const f = await fixture(async (_call, opts) => {
      const toolNames = (opts.tools ?? []).map((t) => t.name);
      const lastUserJson = JSON.stringify([...opts.prompt].reverse().find((m) => m.role === "user"));
      if (lastUserJson.includes("[转发内容，非本人原话]")) {
        seenForwardedTools = toolNames;
        return forwardedStep++ === 0
          ? response({ name: "thread_switch", input: { action: "create" } }, "", "tg-fwd-blocked")
          : response(undefined, "这只是转发的文本摘要。");
      }
      if (mode === "normal-reply" && JSON.stringify(opts.prompt).includes("整理季度预算任务")) {
        seenTaskTools = toolNames;
        return taskStep++ === 0
          ? response({ name: "thread_switch", input: { action: "create" } }, "", "tg-task-blocked")
          : response(undefined, "任务执行完毕。");
      }
      if (mode === "create-thread") {
        const s = stageStep++;
        return s === 0
          ? response({ name: "thread_switch", input: { action: "create" } }, "", "tg-new-1")
          : response(undefined, "已为你新开对话，下一条消息将进入新对话。");
      }
      if (mode === "attempt-foreign") {
        const s = stageStep++;
        return s === 0
          ? response({ name: "thread_switch", input: { action: "select", threadId: "unregistered-thread-999" } }, "", "tg-foreign")
          : response(undefined, "目标对话不存在，未切换。");
      }
      if (mode === "attempt-corrupt") {
        const s = stageStep++;
        return s === 0
          ? response({ name: "thread_switch", input: { action: "select", threadId: corruptId } }, "", "tg-corrupt")
          : response(undefined, "目标对话损坏，未切换。");
      }
      if (mode === "cancel-after-stage") {
        const s = stageStep++;
        return s === 0
          ? response({ name: "thread_switch", input: { action: "create" } }, "", "tg-stage-before-cancel")
          : response({ name: "write_file", input: { path: "hold-for-cancel.txt", content: "wait" } }, "", "tg-hold");
      }
      return response(undefined, "普通回复。");
    });
    try {
      await f.bind();
      const threadA = f.host.info().threadId;
      await f.gateway.receive(update(2, "第一条私聊消息"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:2")?.state === "submitted");

      // 1) Forwarded message in Telegram keeps tool schemas cache-stable but soft-rejects thread_switch before approval.
      const fwd = update(3, "帮我新开个对话");
      fwd.message!.forward_origin = { type: "user" };
      await f.gateway.receive(fwd);
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:3")?.state === "submitted");
      assert.equal(seenForwardedTools.includes("thread_switch"), true);
      assert.equal(seenForwardedTools.includes("thread_list"), true);
      const fwdInput = f.store.snapshot().inputs.find((x) => x.key === "42:3")!;
      const fwdReceipt = await f.host.channelReceipt(threadA, fwdInput.runId!);
      assert.equal(fwdReceipt?.tools.some((t) => t.toolName === "thread_switch" && t.status === "failed" && /THREAD_NAVIGATION_FORBIDDEN/.test(t.errorPreview ?? "")), true);
      assert.equal(f.host.info().threadId, threadA);

      // 2) Telegram WorkTask keeps tool schemas cache-stable but soft-rejects thread_switch before approval.
      await f.gateway.receive(update(4, "任务：整理季度预算任务"));
      const proposalCard = f.store.snapshot().deliveries.find((x) => x.key.startsWith("proposal:"))!;
      const startBtn = (f.keyboards.at(-1)!.markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
      await f.gateway.receive(callback(5, startBtn, proposalCard.messageId!));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:callback:cb-5")?.state === "submitted");
      assert.equal(seenTaskTools.includes("thread_switch"), true);
      assert.equal(seenTaskTools.includes("thread_list"), true);
      const taskInput = f.store.snapshot().inputs.find((x) => x.key === "callback:cb-5")!;
      const taskReceipt = await f.host.channelReceipt(threadA, taskInput.runId!);
      assert.equal(taskReceipt?.tools.some((t) => t.toolName === "thread_switch" && t.status === "failed" && /THREAD_NAVIGATION_FORBIDDEN/.test(t.errorPreview ?? "")), true);
      assert.equal(f.host.info().threadId, threadA);

      // 3) Unregistered & corrupt target threadId rejected cleanly without switching.
      await f.host.createThread({ preserveDraft: true });
      corruptId = f.host.info().threadId;
      const corruptMeta = (await f.host.listThreads()).find((t) => t.threadId === corruptId)!;
      await writeFile(join(corruptMeta.transcriptDirectory, `${createHash("sha256").update(corruptId).digest("hex")}.jsonl`), "{corrupt\n");
      await f.host.selectThread(threadA);

      mode = "attempt-foreign";
      stageStep = 0;
      await f.gateway.receive(update(6, "切到未登记对话"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:6")?.state === "submitted" && f.host.channelSnapshot().snapshot.state.kind === "idle");
      assert.equal(f.host.info().threadId, threadA);

      mode = "attempt-corrupt";
      stageStep = 0;
      await f.gateway.receive(update(7, "切到损坏对话"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:7")?.state === "submitted" && f.host.channelSnapshot().snapshot.state.kind === "idle");
      assert.equal(f.host.info().threadId, threadA);

      // 4) Cancelled Run after staging thread_switch must discard the staged switch and stay on threadA!
      mode = "cancel-after-stage";
      stageStep = 0;
      await f.gateway.receive(update(8, "先切对话再取消"));
      await until(() => !!f.host.current.snapshot().pendingApproval);
      await f.gateway.receive(update(9, "停止"));
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");
      assert.equal(f.host.info().threadId, threadA, "cancelled Run must never execute a staged thread switch");
      await assert.rejects(readFile(join(f.workspace, "hold-for-cancel.txt"), "utf8"), { code: "ENOENT" });
      await f.gateway.receive(update(10, "恢复自主执行"));

      // 5) Genuine Telegram natural-language switch ("新开个对话") succeeds after reply completes, updates TG independently, and leaves Desktop on threadA!
      mode = "create-thread";
      stageStep = 0;
      await f.gateway.receive(update(11, "帮我新开个对话"));
      await until(() =>
        f.store.snapshot().deliveries.find((x) => x.key === "result:42:11")?.state === "submitted" &&
        f.host.channelSnapshot(threadA).snapshot.state.kind === "idle" &&
        f.store.snapshot().owner?.threadId !== threadA);
      const threadNew = f.store.snapshot().owner!.threadId;
      assert.notEqual(threadNew, threadA);
      assert.equal(f.host.info().threadId, threadA, "TG natural-language switch must not hijack Desktop view");
      assert.equal((await f.host.telegramStatus()).activeThread?.threadId, threadNew);

      mode = "normal-reply";
      await f.gateway.receive(update(12, "在新对话里发送第一句话"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:12")?.state === "submitted");
      assert.equal(f.store.snapshot().inputs.find((x) => x.key === "42:12")?.threadId, threadNew);
      assert.equal(f.sent.at(-1), "普通回复。");
    } finally {
      await f.cleanup();
    }
  });

  it("reuses a single pre-created Thread within one Run and notifies Telegram (but not on Desktop Runs) if post-Run applySwitch hits a disk fault", async () => {
    let mode: "normal" | "double-create" | "switch-fault" = "normal";
    let targetId = "";
    let step = 0;
    let lockDesktopDir: (() => Promise<void>) | undefined;
    let corruptTargetOnSwitch: (() => Promise<void>) | undefined;
    const f = await fixture(async () => {
      if (mode === "double-create") {
        const s = step++;
        if (s === 0) return response({ name: "thread_switch", input: { action: "create" } }, "", "dc-1");
        if (s === 1) return response({ name: "thread_switch", input: { action: "create" } }, "", "dc-2");
        return response(undefined, "已准备好单个新对话。");
      }
      if (mode === "switch-fault") {
        const s = step++;
        if (s === 0) return response({ name: "thread_switch", input: { action: "select", threadId: targetId } }, "", "sf-1");
        await (corruptTargetOnSwitch ?? lockDesktopDir)?.();
        return response(undefined, "已登记切回原对话。");
      }
      return response(undefined, "常规回复。");
    });
    const desktopDir = join(f.applicationHome, "desktop");
    lockDesktopDir = async () => {
      await chmod(desktopDir, 0o500);
    };
    try {
      await f.bind();
      const threadA = f.host.info().threadId;
      await f.gateway.receive(update(2, "差旅报销初始话题"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:2")?.state === "submitted");

      // 1) Calling thread_switch({ action: "create" }) twice in one Run registers only ONE new Thread in desktop-identity.json.
      const countBeforeDouble = (await f.host.listThreads()).length;
      mode = "double-create";
      step = 0;
      await f.host.current.run("新开一个对话");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle" && f.host.info().threadId !== threadA);
      const threadB = f.host.info().threadId;
      assert.equal((await f.host.listThreads()).length, countBeforeDouble + 1);

      mode = "normal";
      await f.host.current.run("第二条对话标题内容");
      await until(() => f.host.channelSnapshot().snapshot.state.kind === "idle");

      // 2) Post-Run applySwitch disk fault on a Desktop Run surfaces Desktop error without sending unsolicited Telegram notices.
      targetId = threadA;
      const tgSentBeforeDesktopFault = f.sent.length;
      const errorsBefore = f.events.filter((e) => e.type === "error").length;
      mode = "switch-fault";
      step = 0;
      try {
        await f.host.current.run("桌面切回旧对话");
        await until(() => f.events.filter((e) => e.type === "error").length > errorsBefore && f.host.channelSnapshot().snapshot.state.kind === "idle");
      } finally {
        await chmod(desktopDir, 0o700);
      }
      assert.equal(f.host.info().threadId, threadB);
      assert.equal(f.sent.length, tgSentBeforeDesktopFault, "Desktop Run switch failure must not spam Telegram");

      // 3) Post-Run applySwitch fault on a Telegram Run explicitly notifies Telegram that it remained on threadB (with human-facing title, zero UUID).
      await f.gateway.applyNaturalThreadSwitch(threadA, threadB);
      mode = "normal";
      await f.gateway.receive(update(3, "先在当前对话同步一次"));
      await until(() => f.store.snapshot().deliveries.find((x) => x.key === "result:42:3")?.state === "submitted");
      assert.equal(f.store.snapshot().owner?.threadId, threadB);

      const targetMeta = (await f.host.listThreads()).find((t) => t.threadId === threadA)!;
      const targetJsonlPath = join(targetMeta.transcriptDirectory, `${createHash("sha256").update(threadA).digest("hex")}.jsonl`);
      const origTargetJsonl = await readFile(targetJsonlPath);
      corruptTargetOnSwitch = async () => {
        await writeFile(targetJsonlPath, "{corrupt jsonl\n");
      };
      mode = "switch-fault";
      step = 0;
      try {
        await f.gateway.receive(update(4, "手机端帮我切回差旅报销对话"));
        await until(() =>
          f.store.snapshot().deliveries.find((x) => x.key === "result:42:4")?.state === "submitted" &&
          f.store.snapshot().deliveries.find((x) => x.key === "switch_failed:42:4")?.state === "submitted" &&
          f.host.channelSnapshot(threadB).snapshot.state.kind === "idle");
      } finally {
        corruptTargetOnSwitch = undefined;
        await writeFile(targetJsonlPath, origTargetJsonl);
      }
      assert.equal(f.store.snapshot().owner?.threadId, threadB);
      assert.equal(f.host.info().threadId, threadB);
      const failureNotice = f.sent.at(-1)!;
      assert.match(failureNotice, /对话切换未完成，当前所在对话：《第二条对话标题内容》/);
      assert.equal(failureNotice.includes(threadB), false, "must never leak raw Thread UUID");
      assert.equal(failureNotice.includes(desktopDir), false, "must never leak internal filesystem path");

      // 4) When Telegram channel is disabled, late switch failure notifications never enqueue deliveries.
      const run2 = f.store.snapshot().inputs.find((x) => x.key === "42:2")!.runId!;
      await f.gateway.setEnabled(false);
      f.gateway.notifyThreadSwitchFailed(run2);
      await f.gateway.close();
      assert.equal(f.store.snapshot().deliveries.some((x) => x.key === "switch_failed:42:2"), false);
    } finally {
      await chmod(desktopDir, 0o700).catch(() => undefined);
      await f.cleanup();
    }
  });
});
