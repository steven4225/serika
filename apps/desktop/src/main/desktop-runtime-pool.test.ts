import assert from "node:assert/strict";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { tryAcquireFlock, type ThreadBackground } from "@serika/assistant";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { MainToRenderer } from "../shared/ui-contract.js";
import { DesktopRuntime, MAX_POOLED_BRIDGES } from "./desktop-runtime.js";
import { TelegramGateway, type TelegramApi, type TelegramUpdate } from "./telegram-gateway.js";
import { TelegramStore } from "./telegram-store.js";
import {
  MAX_CONCURRENT_FOREGROUND_RUNS,
  SIDE_EFFECT_LOCKED_BY_UNKNOWN_REASON,
  WorkspaceExecutionCoordinator,
  sideEffectDomainForTool,
  sideEffectDomainsConflict,
} from "./workspace-side-effect-mutex.js";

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

const tgUpdate = (id: number, text: string, userId = 42): TelegramUpdate => ({
  update_id: id,
  message: { message_id: id, date: 1, text, chat: { id: userId, type: "private" }, from: { id: userId, is_bot: false, first_name: "Owner" } },
});

async function makeFixture(options: {
  stream: (opts: Parameters<MockLanguageModelV3["doStream"]>[0]) => Promise<ReturnType<typeof toolOrText>>;
  shellEnabled?: boolean;
  desktopAutonomy?: boolean;
  telegramAutonomy?: boolean;
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-m2-pool-")));
  const workspace = join(root, "workspace");
  const applicationHome = join(root, "profile");
  const configPath = join(root, "config.json");
  await mkdir(workspace, { recursive: true });
  const baseConfig: Record<string, unknown> = {
    version: 2,
    authorizedDirectories: [{ path: workspace, access: "readwrite" }],
    modules: { "read-file": { enabled: true }, shell: { enabled: options.shellEnabled === true }, task: { enabled: true } },
  };
  if (options.desktopAutonomy) baseConfig.desktopAutonomy = { authorizedDirectory: workspace };
  if (options.telegramAutonomy) {
    baseConfig.telegramAutonomy = { authorizedDirectory: workspace, botId: 100, userId: 42, chatId: 42 };
  }
  await writeFile(configPath, JSON.stringify(baseConfig));
  const events: MainToRenderer[] = [];
  const sent: string[] = [];
  let sends = 0;
  const host = await DesktopRuntime.create({
    applicationHome,
    cwd: root,
    env: { RUNLOOM_CONFIG: configPath },
    modelAlias: "mock",
    model: new MockLanguageModelV3({ doStream: (opts) => options.stream(opts) }),
    send: (msg) => { events.push(msg); },
  });
  const store = new TelegramStore(join(applicationHome, "resident", "telegram.json"), applicationHome);
  await store.load();
  const api: TelegramApi = {
    identity: async () => ({ id: 100, username: "serika_pool_bot" }),
    webhook: async () => ({ url: "" }),
    updates: async (_offset, signal) => new Promise((resolve) => {
      if (signal.aborted) resolve([]);
      else signal.addEventListener("abort", () => resolve([]), { once: true });
    }),
    send: async (_chatId, text) => { sent.push(text); return ++sends; },
    answerCallback: async () => {},
    setCommands: async () => {},
  };
  const gateway = new TelegramGateway(host, store, api);
  host.attachTelegram(gateway);
  await gateway.initialize();
  const bind = async () => {
    await gateway.setEnabled(true);
    const code = gateway.beginPairing().pairing!.code;
    await gateway.receive(tgUpdate(1, `/start ${code}`));
    await gateway.confirmPairing(code);
  };
  return {
    root, workspace, applicationHome, configPath, host, store, gateway, events, sent, bind,
    cleanup: async () => {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function lockPathForThread(transcriptDirectory: string, threadId: string): string {
  const hash = createHash("sha256").update(threadId).digest("hex");
  return join(transcriptDirectory, `${hash}.jsonl.append.lock`);
}

describe("WorkspaceExecutionCoordinator unit contracts", () => {
  it("enforces MAX_CONCURRENT_FOREGROUND_RUNS=2, rejects same-thread duplicates, and maps conflict domains accurately", async () => {
    assert.equal(MAX_CONCURRENT_FOREGROUND_RUNS, 2);
    const coord = new WorkspaceExecutionCoordinator();
    const a = await coord.tryAcquireForegroundRun("t-a");
    assert.equal(a.ok, true);
    const dupA = await coord.tryAcquireForegroundRun("t-a");
    assert.deepEqual(dupA, { ok: false, reason: "same_thread_busy" });
    const b = await coord.tryAcquireForegroundRun("t-b");
    assert.equal(b.ok, true);
    const c = await coord.tryAcquireForegroundRun("t-c");
    assert.deepEqual(c, { ok: false, reason: "workspace_capacity" });
    assert.equal(coord.canStartForegroundRun("t-c"), false);
    if (a.ok) { a.release(); a.release(); } // idempotent
    assert.equal(coord.activeForegroundCount, 1);
    assert.equal(coord.canStartForegroundRun("t-c"), true);
    const c2 = await coord.tryAcquireForegroundRun("t-c");
    assert.equal(c2.ok, true);
    if (b.ok) b.release();
    if (c2.ok) c2.release();
    assert.equal(coord.activeForegroundCount, 0);

    const ctx = { projectDirectory: "/tmp/proj", workspaceRoot: "/tmp/ws" };
    assert.equal(sideEffectDomainForTool("shell_exec", { command: "ls" }, ctx), "workspace:*");
    assert.equal(sideEffectDomainForTool("recipe_run", {}, ctx), "workspace:*");
    assert.equal(sideEffectDomainForTool("terminal_exec", {}, ctx), "workspace:*");
    assert.equal(sideEffectDomainForTool("write_file", {}, ctx), "workspace:*");
    assert.equal(sideEffectDomainForTool("write_file", { path: "~" }, ctx), `file:${(process.platform === "darwin" || process.platform === "win32" ? homedir().toLowerCase() : homedir())}`);
    assert.equal(sideEffectDomainForTool("write_file", { path: "~/sub/a.txt" }, ctx), `file:${(process.platform === "darwin" || process.platform === "win32" ? join(homedir(), "sub/a.txt").toLowerCase() : join(homedir(), "sub/a.txt"))}`);
    const fileA = sideEffectDomainForTool("write_file", { path: "a.txt" }, ctx);
    const fileB = sideEffectDomainForTool("edit_file", { path: "b.txt" }, ctx);
    assert.equal(sideEffectDomainsConflict(fileA, fileB), false);
    assert.equal(sideEffectDomainsConflict(fileA, "workspace:*"), true);
    assert.equal(sideEffectDomainForTool("herdr_pi_control", {}, ctx), "herdr");
    assert.equal(sideEffectDomainForTool("computer_action", {}, ctx), "computer");
    assert.equal(sideEffectDomainForTool("mcp_notion__create_page", {}, ctx), "mcp:notion");
    assert.equal(sideEffectDomainsConflict("herdr", "computer"), false);
    assert.equal(sideEffectDomainsConflict("mcp:notion", "mcp:notion"), true);
  });

  it("serializes background pipelines one at a time, preempts on foreground start, and re-queues paused work", async () => {
    const coord = new WorkspaceExecutionCoordinator();
    const events: string[] = [];
    let runningNow = 0;
    let maxRunning = 0;
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const makeBg = (id: string): ThreadBackground => ({
      idle() {
        runningNow += 1;
        maxRunning = Math.max(maxRunning, runningNow);
        events.push(`start:${id}`);
        const g = deferred();
        gates.set(id, g);
        void g.promise.then(() => {
          runningNow -= 1;
          events.push(`end:${id}`);
          coord.notifyBackgroundSettled(id);
        });
      },
      async pause() {
        events.push(`pause:${id}`);
        gates.get(id)?.resolve();
      },
      async close() {
        events.push(`close:${id}`);
        gates.get(id)?.resolve();
      },
    });
    const bgA = coord.wrapThreadBackground("t-a", makeBg("t-a"))!;
    const bgB = coord.wrapThreadBackground("t-b", makeBg("t-b"))!;

    bgA.idle();
    bgB.idle();
    assert.deepEqual(events, ["start:t-a"], "second thread must wait instead of running concurrently");

    const fg = await coord.tryAcquireForegroundRun("t-c");
    assert.equal(fg.ok, true);
    assert.equal(events.includes("pause:t-a"), true, "foreground Run must preempt active background");
    await until(() => events.includes("end:t-a"));
    assert.equal(events.includes("start:t-b"), false, "queued background must not start while foreground is active");

    if (fg.ok) fg.release();
    assert.equal(maxRunning, 1, "at most one background pipeline may execute at a time");
    await until(() => events.includes("start:t-a") && events.filter((e) => e === "start:t-a").length === 2);
    gates.get("t-a")?.resolve();
    await until(() => events.includes("start:t-b"));
    gates.get("t-b")?.resolve();
    await until(() => events.includes("end:t-b"));
    assert.equal(maxRunning, 1);
  });

  it("preserves FIFO fairness, aborts queued waiters cleanly, and latches unknown until cleared", async () => {
    const coord = new WorkspaceExecutionCoordinator();
    const ac1 = new AbortController();
    const l1 = await coord.acquire({
      toolName: "write_file", toolCallId: "c1", input: { path: "shared.txt" },
      threadId: "t-a", runId: "r-a", projectDirectory: "/tmp/p", signal: ac1.signal,
    });
    assert.equal(l1.allow, true);

    const ac2 = new AbortController();
    const wait2 = coord.acquire({
      toolName: "write_file", toolCallId: "c2", input: { path: "shared.txt" },
      threadId: "t-b", runId: "r-b", projectDirectory: "/tmp/p", signal: ac2.signal,
    });
    const ac3 = new AbortController();
    const wait3 = coord.acquire({
      toolName: "write_file", toolCallId: "c3", input: { path: "shared.txt" },
      threadId: "t-c", runId: "r-c", projectDirectory: "/tmp/p", signal: ac3.signal,
    });

    ac2.abort(new DOMException("cancelled while queued", "AbortError"));
    await assert.rejects(wait2, /cancelled while queued/);
    assert.equal(coord.hasUnknownLocks(), false, "abort while queued must never latch unknown");

    if (l1.allow) {
      l1.lease.markDispatched();
      l1.lease.latchUnknown();
    }
    const res3 = await wait3;
    assert.deepEqual(res3, { allow: false, reason: SIDE_EFFECT_LOCKED_BY_UNKNOWN_REASON });
    assert.equal(coord.hasUnknownLocks({ runId: "r-a" }), true);
    assert.equal(coord.clearUnknownForRun("r-a"), true);
    assert.equal(coord.hasUnknownLocks(), false);
    const res4 = await coord.acquire({
      toolName: "write_file", toolCallId: "c4", input: { path: "shared.txt" },
      threadId: "t-c", runId: "r-c2", projectDirectory: "/tmp/p", signal: new AbortController().signal,
    });
    assert.equal(res4.allow, true);
    if (res4.allow) res4.lease.releaseUndispatched();
  });
});

describe("DesktopRuntime per-Thread pool, decoupling, eviction & side-effect mutex", () => {
  it("runs Desktop and Telegram in parallel on separate Threads, decouples views, and rejects a 3rd concurrent Run", async () => {
    const deskStarted = deferred();
    const deskRelease = deferred();
    const tgStarted = deferred();
    const tgRelease = deferred();
    let tgSawDeskActive = false;
    let deskActive = false;

    const f = await makeFixture({
      stream: async (opts) => {
        const text = JSON.stringify(opts.prompt);
        if (text.includes("DESKTOP_JOB")) {
          deskActive = true;
          deskStarted.resolve();
          await deskRelease.promise;
          deskActive = false;
          return toolOrText(undefined, "DESKTOP_DONE");
        }
        if (text.includes("TG_JOB")) {
          tgSawDeskActive = deskActive;
          tgStarted.resolve();
          await tgRelease.promise;
          return toolOrText(undefined, "TG_DONE");
        }
        return toolOrText(undefined, "THIRD_DONE");
      },
    });
    try {
      await f.bind();
      const threadA = f.host.info().threadId;
      const threadB = await f.host.channelCreateAndSelectThread("force-new");
      await f.gateway.applyNaturalThreadSwitch(threadA, threadB);
      assert.notEqual(threadB, threadA);
      assert.equal(f.host.info().threadId, threadA, "TG thread switch must not switch Desktop view");

      const desktopEventsBefore = f.events.length;
      const deskRun = await f.host.current.run("DESKTOP_JOB");
      assert.equal(deskRun.ok, true);
      await deskStarted.promise;

      // TG starts concurrently on threadB while Desktop is mid-stream on threadA!
      await f.gateway.receive(tgUpdate(3, "TG_JOB"));
      await tgStarted.promise;
      assert.equal(tgSawDeskActive, true, "Desktop and Telegram Runs must truly overlap");
      assert.equal(f.host.info().threadId, threadA);

      // 3rd concurrent Thread C must be rejected immediately (capacity 2, no queue).
      const threadC = (await f.host.channelCreateThread().catch(async () => {
        const threads = await f.host.channelCreateAndSelectThread("nonexistent");
        return { threadId: threads };
      })).threadId;
      assert.equal(f.host.channelCanStartRun(threadC), false);
      const thirdRun = await f.host.channelRun(threadC, "THIRD_JOB", false, async () => {});
      assert.deepEqual(thirdRun, { ok: false, reason: "busy" });

      // Global directory authorization via Telegram must check workspace-wide idle (reject while TG threadB is running even when Desktop threadA is idle).
      deskRelease.resolve();
      await until(() => f.host.channelSnapshot(threadA).snapshot.state.kind === "idle");
      assert.equal(f.host.channelSnapshot(threadB).snapshot.state.kind, "running");
      await f.gateway.receive(tgUpdate(4, `授权目录 只读 ${f.workspace}`));
      assert.match(f.sent.at(-1)!, /请等待当前执行结束/);

      tgRelease.resolve();
      await until(() => f.store.snapshot().deliveries.find((d) => d.key === "result:42:3")?.state === "submitted");

      // Desktop event stream must not leak TG threadB stream/state/result messages.
      const leaked = f.events.slice(desktopEventsBefore).filter((msg) => {
        const raw = JSON.stringify(msg);
        return raw.includes("TG_DONE") || raw.includes("TG_JOB");
      });
      assert.deepEqual(leaked, [], "Desktop must not receive Telegram thread stream/result messages");

      // After capacity frees up, Thread C succeeds immediately.
      assert.equal(f.host.channelCanStartRun(threadC), true);
      const thirdRetry = await f.host.channelRun(threadC, "THIRD_JOB", false, async () => {});
      assert.equal(thirdRetry.ok, true);
      await until(() => f.host.channelSnapshot(threadC).snapshot.state.kind === "idle");
    } finally {
      deskRelease.resolve();
      tgRelease.resolve();
      await f.cleanup();
    }
  });

  it("bounds pooled bridges to MAX_POOLED_BRIDGES, releases flock on eviction, and never evicts pinned slots", async () => {
    const activeStarted = deferred();
    const activeRelease = deferred();
    const f = await makeFixture({
      stream: async (opts) => {
        const text = JSON.stringify(opts.prompt);
        if (text.includes("HOLD_ACTIVE")) {
          activeStarted.resolve();
          await activeRelease.promise;
          return toolOrText(undefined, "HELD_DONE");
        }
        if (text.includes("HOLD_APPROVAL")) {
          return toolOrText({ name: "write_file", input: { path: "pinned.txt", content: "wait" } });
        }
        return toolOrText(undefined, "OK");
      },
    });
    try {
      const ids: string[] = [f.host.info().threadId];
      for (let i = 0; i < MAX_POOLED_BRIDGES + 2; i += 1) {
        ids.push(await f.host.channelCreateAndSelectThread("force-new"));
      }
      const list = await f.host.listThreads();
      const dirFor = (id: string) => list.find((t) => t.threadId === id)!.transcriptDirectory;

      // Pin ids[1] with an active Run and ids[2] awaiting approval.
      const runActive = await f.host.channelRun(ids[1]!, "HOLD_ACTIVE", false, async () => {});
      assert.equal(runActive.ok, true);
      await activeStarted.promise;

      const runApproval = await f.host.channelRun(ids[2]!, "HOLD_APPROVAL", false, async () => {});
      assert.equal(runApproval.ok, true);
      await until(() => f.host.channelSnapshot(ids[2]!).snapshot.pendingApproval !== null);

      // Wait briefly — ids[1] and ids[2] stay pinned. Open remaining idle threads to exceed cap=4.
      for (const id of ids.slice(3)) {
        const res = await f.host.channelRun(id, "SIMPLE", false, async () => {});
        assert.equal(res.ok, false, "capacity=2 rejects while ids[1] and ids[2] hold foreground slots");
      }
      // Release ids[1] so we can cycle idle threads through the pool (> MAX_POOLED_BRIDGES).
      activeRelease.resolve();
      await until(() => f.host.channelSnapshot(ids[1]!).snapshot.state.kind === "idle");

      for (const id of ids.slice(3)) {
        const res = await f.host.channelRun(id, "SIMPLE", false, async () => {});
        assert.equal(res.ok, true);
        await until(() => f.host.channelSnapshot(id).snapshot.state.kind === "idle");
      }

      // Desktop (ids[0]) and awaiting-approval (ids[2]) remain pinned and live!
      assert.equal(f.host.info().threadId, ids[0]);
      assert.ok(f.host.channelSnapshot(ids[2]!).snapshot.pendingApproval !== null);

      // Oldest unpinned idle thread (ids[1]) must have been evicted and its flock released!
      const lockPath = lockPathForThread(dirFor(ids[1]!), ids[1]!);
      const acquired = await tryAcquireFlock(lockPath);
      assert.ok(acquired !== null, "evicted bridge must release its JSONL append flock lease");
      await acquired.release();
      // While pinned thread ids[2] still holds its lock.
      const pinnedLock = await tryAcquireFlock(lockPathForThread(dirFor(ids[2]!), ids[2]!));
      assert.equal(pinnedLock, null, "pinned bridge must retain its flock lease");
    } finally {
      activeRelease.resolve();
      await f.cleanup();
    }
  });

  it("allows concurrent execution while another Thread waits on human approval, cancels queued writes cleanly, and latches TOOL_OUTCOME_UNKNOWN", async () => {
    let mode: "approval-parallel" | "queue-cancel" | "unknown-latch" = "approval-parallel";
    let calls = 0;
    const f = await makeFixture({
      shellEnabled: true,
      desktopAutonomy: true,
      telegramAutonomy: true,
      stream: async (opts) => {
        const text = JSON.stringify(opts.prompt);
        let lastUserIdx = -1;
        for (let i = opts.prompt.length - 1; i >= 0; i -= 1) {
          if (opts.prompt[i]?.role === "user") { lastUserIdx = i; break; }
        }
        const hasToolInTurn = lastUserIdx >= 0 && opts.prompt.slice(lastUserIdx + 1).some((m) => m.role === "tool");
        if (mode === "approval-parallel") {
          if (text.includes("TG_WAIT_APPROVAL")) {
            return toolOrText({ name: "shell_exec", input: { command: "echo hi", cwd: "." } });
          }
          if (text.includes("DESKTOP_WRITE_OK")) {
            return hasToolInTurn
              ? toolOrText(undefined, "DESKTOP_WROTE")
              : toolOrText({ name: "write_file", input: { path: "desktop-ok.txt", content: "parallel-ok" } });
          }
        }
        if (mode === "queue-cancel") {
          if (text.includes("SLOW_SHELL")) {
            return hasToolInTurn
              ? toolOrText(undefined, "SHELL_DONE")
              : toolOrText({ name: "shell_exec", input: { command: "printf running > slow.marker; sleep 0.5", cwd: "." } });
          }
          if (text.includes("QUEUED_WRITE")) {
            return hasToolInTurn
              ? toolOrText(undefined, "WRITE_DONE")
              : toolOrText({ name: "write_file", input: { path: "never-written.txt", content: "should-cancel" } });
          }
        }
        if (mode === "unknown-latch") {
          calls += 1;
          if (text.includes("TRIGGER_UNKNOWN")) {
            return toolOrText({ name: "shell_exec", input: { command: "printf mid > unk.marker; sleep 60", cwd: "." } });
          }
          if (text.includes("BLOCKED_WRITE")) {
            return hasToolInTurn
              ? toolOrText(undefined, "AFTER_TOOL")
              : toolOrText({ name: "write_file", input: { path: "after-unknown.txt", content: "blocked-then-ok" } });
          }
        }
        return toolOrText(undefined, `done-${calls}`);
      },
    });
    try {
      // 1) Waiting on approval in Telegram threadB does NOT block Desktop writing in threadA.
      await f.bind();
      const threadA = f.host.info().threadId;
      const threadB = await f.host.channelCreateAndSelectThread("force-new");
      await f.gateway.applyNaturalThreadSwitch(threadA, threadB);
      assert.notEqual(threadB, threadA);
      // Forwarded TG message never gains autonomy, so shell_exec pauses for human approval while Desktop writes freely!
      const fwdApproval = tgUpdate(3, "TG_WAIT_APPROVAL");
      fwdApproval.message!.forward_origin = { type: "user" };
      await f.gateway.receive(fwdApproval);
      await until(() => f.host.channelSnapshot(threadB).snapshot.pendingApproval !== null);

      const desktopWrite = await f.host.current.run("DESKTOP_WRITE_OK");
      assert.equal(desktopWrite.ok, true);
      await until(() => f.host.channelSnapshot(threadA).snapshot.state.kind === "idle");
      assert.equal(await readFile(join(f.workspace, "desktop-ok.txt"), "utf8"), "parallel-ok");
      await f.host.channelCancel(threadB);
      await until(() => f.host.channelSnapshot(threadB).snapshot.state.kind === "idle");

      // 2) Cancel threadB while waiting on mutex queue behind threadA's shell_exec -> zero false TOOL_OUTCOME_UNKNOWN!
      mode = "queue-cancel";
      const slowShell = await f.host.current.run("SLOW_SHELL");
      assert.equal(slowShell.ok, true);
      await until(async () => {
        try { return await readFile(join(f.workspace, "slow.marker"), "utf8") === "running"; } catch { return false; }
      });
      const queuedRun = await f.host.channelRun(threadB, "QUEUED_WRITE", false, async () => {});
      assert.equal(queuedRun.ok, true);
      await new Promise((done) => setTimeout(done, 40));
      await f.host.channelCancel(threadB);
      await until(() =>
        f.host.channelSnapshot(threadA).snapshot.state.kind === "idle" &&
        f.host.channelSnapshot(threadB).snapshot.state.kind === "idle",
      );
      await assert.rejects(readFile(join(f.workspace, "never-written.txt"), "utf8"), { code: "ENOENT" });
      if (queuedRun.ok) {
        const queuedReceipt = await f.host.channelReceipt(threadB, queuedRun.runId);
        assert.notEqual(queuedReceipt?.tools.some((t) => t.status === "unknown"), true, "cancel while queued must not latch TOOL_OUTCOME_UNKNOWN");
      }

      // 3) Mid-execution abort on TG threadB latches TOOL_OUTCOME_UNKNOWN, blocking Desktop threadA until reviewed!
      mode = "unknown-latch";
      await f.gateway.receive(tgUpdate(4, "TRIGGER_UNKNOWN"));
      await until(async () => {
        try { return await readFile(join(f.workspace, "unk.marker"), "utf8") === "mid"; } catch { return false; }
      });
      await f.gateway.receive(tgUpdate(5, "停止"));
      await until(() => f.store.snapshot().inputs.find((x) => x.key === "42:4")?.state === "unknown");

      const blockedRun = await f.host.current.run("BLOCKED_WRITE");
      assert.equal(blockedRun.ok, true);
      await until(() => f.host.channelSnapshot(threadA).snapshot.state.kind === "idle");
      await assert.rejects(readFile(join(f.workspace, "after-unknown.txt"), "utf8"), { code: "ENOENT" });
      if (blockedRun.ok) {
        const blockedReceipt = await f.host.channelReceipt(threadA, blockedRun.runId);
        assert.equal(
          blockedReceipt?.tools.some((t) => /SIDE_EFFECT_LOCKED_BY_UNKNOWN/.test(t.errorPreview ?? "")),
          true,
          "threadA write must be denied while threadB has an unreviewed TOOL_OUTCOME_UNKNOWN",
        );
      }

      // Desktop switches to threadB and reviews the unknown input -> lock clears!
      await f.host.selectThread(threadB);
      await f.host.reviewTelegramInput({ key: "42:4", note: "已核对 unk.marker，允许继续" });
      await f.host.selectThread(threadA);
      const retryRun = await f.host.current.run("BLOCKED_WRITE");
      assert.equal(retryRun.ok, true);
      await until(() => f.host.channelSnapshot(threadA).snapshot.state.kind === "idle");
      assert.equal(await readFile(join(f.workspace, "after-unknown.txt"), "utf8"), "blocked-then-ok");
    } finally {
      await chmod(join(f.applicationHome, "desktop"), 0o700).catch(() => undefined);
      await f.cleanup();
    }
  });
});
