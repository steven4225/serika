import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { InMemoryAgentStore, JsonlAgentStore, type RunHandle, type RunRequest, type RunResult } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { createCheckpointStore } from "./checkpoint-store.js";
import { createDemoModel } from "./demo-model.js";
import { acquireFlock, tryAcquireFlock } from "./flock.js";
import { MEMORY_CONTEXT_MAX_BYTES, selectInjectableMemoryEntries } from "./memory-types.js";
import { createMemoryStore } from "./memory-v7-store.js";
import { createModuleHost } from "./module-host.js";
import { createTaskModule } from "./modules/task-module.js";
import { buildTaskContextMessage, buildTaskInstructions, formatLocalTaskTime } from "./task-instructions.js";
import { taskNotificationCopy } from "./task-notification-copy.js";
import { readDesktopFrontmost, writeDesktopFrontmost } from "./task-notification-presentation.js";
import { parseTaskResultLink, taskResultLink, taskResultWorkspaceKey } from "./task-result-link.js";
import { rollbackTaskCopy, upgradeTaskCopy } from "./task-store-upgrade.js";
import {
  createTaskStore,
  restoreTaskDocument,
  RSS_DIGEST_TASK_PROMPT,
  TASK_LIST_MAX_LIMIT,
  TASK_PROMPT_MAX_BYTES,
  TASK_WORKER_LOCK_FILE_NAME,
  taskWorkerLockPath,
  type TaskFinish,
  type TaskListInput,
  type TaskRecord,
  type TaskRecordV3,
  type TaskRecordV4,
  type TaskStore,
  type TaskStoreResult,
  type TaskSummaryV3,
} from "./task-store.js";
import {
  createTaskWorkerContextLoader,
  loadTaskWorkerContext,
  selectAttentionInbox,
  TASK_WORKER_ATTENTION_INBOX_LIMIT,
} from "./task-worker-context.js";
import {
  createScheduledDemoModel,
  createTaskDesktopNotifier,
  createTaskWorkerAgent,
  parseTaskWorkerArgs,
  todoistTaskWorkerInstructions,
} from "./task-worker-entry.js";
import {
  createTaskWorkerHealthWriter,
  readTaskWorkerHealth,
  TASK_WORKER_HEALTH_FILE,
} from "./task-worker-health.js";
import { createTaskWorkerService } from "./task-worker-service.js";
import { runTaskWorker } from "./task-worker.js";
import { createWorkTaskStore } from "./work-task-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "serika-task-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function errCode(result: { ok: true } | { ok: false; error: { code: string } }): string | undefined {
  return result.ok ? undefined : result.error.code;
}

function baseTaskRecord(overrides: Record<string, unknown> = {}) {
  return {
    kind: "arrangement" as const,
    id: "task-1",
    prompt: "Prepare a short study plan",
    runAt: "2026-09-10T00:00:00.000Z",
    status: "running" as const,
    createdAt: "2026-09-09T00:00:00.000Z",
    startedAt: "2026-09-10T00:00:00.000Z",
    finishedAt: null,
    threadId: "thread-1",
    runId: null,
    resultText: null,
    error: null,
    acknowledgedAt: null,
    recurringTaskId: null,
    attempts: [{ number: 1, runId: null, startedAt: "2026-09-10T00:00:00.000Z", finishedAt: null, status: "running" as const, error: null }],
    retryAt: null,
    notification: null,
    pendingOutcome: null,
    ...overrides,
  };
}

function workerTask(overrides: Partial<TaskRecordV4> = {}): TaskRecordV4 {
  return { ...(baseTaskRecord() as TaskRecordV4), ...overrides };
}

function completedRun(overrides: Partial<RunResult> = {}): RunResult {
  return { runId: "run-1", threadId: "thread-1", status: "completed", text: "Study plan", steps: 1, usage: {}, ...overrides };
}

function emptyEvents(): RunHandle["events"] {
  return (async function* () {})();
}

function fakeTaskStore(
  claimedTask: TaskRecordV4,
  options: { onFinish?: (outcome: TaskFinish) => void; finishResult?: TaskStoreResult<TaskRecordV4> } = {},
): TaskStore {
  let claimed = false;
  const notFound = { ok: false as const, error: { code: "RECURRING_TASK_NOT_FOUND" as const, message: "unused" } };
  return {
    async create() { return { ok: true, value: claimedTask }; },
    async list() { return { ok: true, value: { tasks: [], truncated: false } }; },
    async get() { return { ok: true, value: claimedTask }; },
    async cancel() { return { ok: true, value: claimedTask }; },
    async reschedule() { return { ok: true, value: claimedTask }; },
    async acknowledge() { return { ok: true, value: claimedTask }; },
    async claimNextDue() {
      if (claimed) return { ok: true, value: null };
      claimed = true;
      return { ok: true, value: claimedTask };
    },
    async finish(_id, outcome) {
      options.onFinish?.(outcome);
      if (options.finishResult !== undefined) return options.finishResult;
      return {
        ok: true,
        value: {
          ...claimedTask,
          status: outcome.status === "completed" ? "completed" : "pending",
          finishedAt: "2026-09-10T00:00:01.000Z",
          runId: outcome.runId,
          resultText: outcome.status === "completed" ? outcome.resultText : null,
          error: outcome.status === "completed" ? null : outcome.error,
        },
      };
    },
    async interruptRunning() { return { ok: true, value: 0 }; },
    async listRunning() { return { ok: true, value: [] }; },
    async getHealthCounts() { return { ok: true, value: { unacknowledgedCount: 0, notificationFailureCount: 0 } }; },
    async recordRunId() { return { ok: true, value: claimedTask }; },
    async recordOutcome() { return { ok: true, value: claimedTask }; },
    async retry() { return { ok: true, value: claimedTask }; },
    async listNotifications() { return { ok: true, value: [] }; },
    async recordNotification() { return { ok: true, value: claimedTask }; },
    async createRecurring() { return notFound; },
    async listRecurring() { return { ok: true, value: { recurringTasks: [], truncated: false } }; },
    async getRecurring() { return notFound; },
    async pauseRecurring() { return notFound; },
    async resumeRecurring() { return notFound; },
    async cancelRecurring() { return notFound; },
  };
}

const mockUsage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

function textStream(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "answer" },
        { type: "text-delta" as const, id: "answer", delta: text },
        { type: "text-end" as const, id: "answer" },
        { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage: mockUsage },
      ],
    }),
  };
}

function todoistFetch(kind: "complete" | "truncated" | "empty" | "auth"): typeof fetch {
  return (async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/api/v1/user")) return kind === "auth" ? json({}, 401) : json({ id: "user-1" });
    const raw = (i: number) => ({
      id: `task-${i}`, project_id: "project-1", responsible_uid: null, checked: false, is_deleted: false,
      content: `Task ${i}`, priority: 2, due: { date: "2026-09-12", is_recurring: false, timezone: null }, deadline: null,
    });
    const results = kind === "empty" ? [] : kind === "truncated" ? Array.from({ length: 501 }, (_, i) => raw(i)) : [raw(1)];
    return json({ results, next_cursor: null });
  }) as typeof fetch;
}

async function stopChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close", { signal: AbortSignal.timeout(5_000) });
  child.kill(signal);
  await closed;
}

describe("TaskStore durability, lifecycle & recurrence", () => {
  for (const boundary of ["cancel-only", "file", "directory"] as const) {
    it(`does not let cancellation hide a ${boundary} sync outcome`, { skip: boundary === "directory" && process.platform === "win32" }, async (t) => {
      const root = await makeTempDir();
      const file = join(root, ".runloom/tasks.json");
      const store = createTaskStore(file);
      assert.equal((await store.create({ prompt: "existing", runAt: "2099-01-01T00:00:00Z" })).ok, true);
      const probe = await open(file, "r");
      const proto = Object.getPrototypeOf(probe);
      const origSync = proto.sync;
      await probe.close();
      const controller = new AbortController();
      const mockSync = t.mock.method(proto, "sync", async function (this: typeof probe) {
        const isDir = (await this.stat()).isDirectory();
        if (isDir === (boundary === "directory")) {
          if (boundary === "cancel-only") await origSync.call(this);
          controller.abort(new Error("user cancelled"));
          if (boundary !== "cancel-only") throw new Error("storage sync fault");
          return;
        }
        return origSync.call(this);
      });
      try {
        const pending = store.create({ prompt: "new", runAt: "2099-01-01T00:00:00Z" }, controller.signal);
        if (boundary === "directory") assert.equal(errCode(await pending), "COMMIT_UNCERTAIN");
        else await assert.rejects(pending, (e) => e === controller.signal.reason);
      } finally { mockSync.mock.restore(); }
      const next = await store.create({ prompt: "next", runAt: "2099-01-01T00:00:00Z" });
      if (boundary === "cancel-only") assert.equal(next.ok, true);
      else assert.equal(errCode(next), boundary === "file" ? "WRITE_FAILED" : "COMMIT_UNCERTAIN");
    });
  }

  it("freezes claims after file sync failure and preserves attempt history on restore", async (t) => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    let now = Date.parse("2026-10-10T00:00:00Z");
    const store = createTaskStore(file, { now: () => now });
    const created = await store.create({ prompt: "must not run", runAt: "2026-10-10T00:01:00Z" });
    assert.equal(created.ok, true); if (!created.ok) return;
    now += 60_000;
    const before = await readFile(file);
    const probe = await open(file, "r"); const proto = Object.getPrototypeOf(probe); await probe.close();
    const mockSync = t.mock.method(proto, "sync", async () => { throw new Error("claim sync fault"); });
    assert.equal(errCode(await store.claimNextDue()), "WRITE_FAILED");
    mockSync.mock.restore();
    assert.equal(errCode(await store.claimNextDue()), "WRITE_FAILED");
    assert.deepEqual(await readFile(file), before);

    const store2 = createTaskStore(file, { now: () => now });
    const claimed = await store2.claimNextDue(); assert.equal(claimed.ok, true);
    assert.equal((await store2.retry(created.value.id, { runId: null, error: { code: "MODEL_TIMEOUT", message: "timeout" }, nextRunAt: "2026-10-10T00:02:00Z" })).ok, true);
    const restored = restoreTaskDocument(JSON.parse(await readFile(file, "utf8")), "2026-10-10T00:03:00Z");
    assert.equal(restored.tasks[0]?.kind, "arrangement");
    if (restored.tasks[0]?.kind === "arrangement") {
      assert.equal(restored.tasks[0].status, "cancelled");
      assert.equal(restored.tasks[0].retryAt, null);
      assert.equal(restored.tasks[0].attempts[0]?.error?.code, "MODEL_TIMEOUT");
    }
  });

  it("keeps idle claims and list reads side-effect free and pages tied timestamps", async () => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    let seq = 0;
    const store = createTaskStore(file, { now: () => Date.parse("2026-10-06T00:00:00Z"), generateId: () => `t-${String(++seq).padStart(3, "0")}` });
    assert.deepEqual(await store.list(), { ok: true, value: { tasks: [], truncated: false } });
    await assert.rejects(readFile(file), { code: "ENOENT" });
    for (let i = 0; i < 53; i++) assert.equal((await store.create({ prompt: `item ${i}`, runAt: "2026-10-07T00:00:00Z" })).ok, true);
    const before = await stat(file); const raw = await readFile(file, "utf8");
    for (let i = 0; i < 2; i++) assert.deepEqual(await store.claimNextDue(), { ok: true, value: null });
    const p1 = await store.list({ limit: 50 }); assert.equal(p1.ok && p1.value.truncated && Boolean(p1.value.nextCursor), true);
    if (!p1.ok || !p1.value.nextCursor) return;
    const p2 = await store.list({ limit: 50, before: p1.value.nextCursor }); assert.equal(p2.ok && !p2.value.truncated, true);
    if (!p2.ok) return;
    assert.equal(new Set([...p1.value.tasks, ...p2.value.tasks].map((x) => x.id)).size, 53);
    assert.equal(errCode(await store.list({ before: { createdAt: "bad", id: "x" } })), "INVALID_INPUT");
    const after = await stat(file);
    assert.equal(after.ino, before.ino);
    assert.equal(await readFile(file, "utf8"), raw);
  });

  it("handles deterministic reminder outcomes, notification retry exhaustion, omission, and ack races", async () => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    let now = Date.parse("2026-10-06T00:00:00Z");
    const store = createTaskStore(file, { now: () => now });
    const arr = { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } as const;
    const created = await store.create({ prompt: "喝水", runAt: "2026-10-06T00:01:00Z", arrangement: arr });
    assert.equal(created.ok, true); if (!created.ok) return;
    assert.equal(errCode(await store.create({ prompt: "bad", runAt: "2026-10-06T00:01:00Z", arrangement: { kind: "reminder", source: "todoist-planning", notification: "always", declarationVersion: 1 } as never })), "INVALID_INPUT");
    now += 60_000;
    assert.equal((await store.claimNextDue()).ok, true);
    const outcome = { status: "completed" as const, runId: null, execution: "deterministic" as const, resultText: "喝水", notification: true };
    assert.equal((await store.recordOutcome(created.value.id, outcome)).ok, true);
    assert.equal(errCode(await store.interruptRunning()), "INVALID_INPUT");
    const finished = await store.finish(created.value.id, outcome);
    assert.equal(finished.ok && finished.value.notification?.status === "pending", true);
    assert.equal(errCode(await store.recordNotification(created.value.id, { ok: false, error: { code: "NOTIFY_FAILED", message: "bad" }, nextAttemptAt: new Date(now).toISOString() })), "INVALID_INPUT");
    for (let n = 1; n <= 3; n++) {
      const r = await store.recordNotification(created.value.id, { ok: false, error: { code: "NOTIFY_FAILED", message: "fail" }, nextAttemptAt: new Date(now + 60_000).toISOString() });
      assert.equal(r.ok && r.value.notification?.attempts === n, true);
      now += 60_000;
    }
    const exhausted = await store.listNotifications();
    assert.equal(exhausted.ok && exhausted.value.length === 0, true);
    assert.deepEqual(await store.getHealthCounts(), { ok: true, value: { unacknowledgedCount: 1, notificationFailureCount: 1 } });
    assert.equal((await store.acknowledge(created.value.id)).ok, true);
    assert.deepEqual(await store.getHealthCounts(), { ok: true, value: { unacknowledgedCount: 0, notificationFailureCount: 1 } });

    const omit = await store.create({ prompt: "omit", runAt: new Date(now + 1_000).toISOString() });
    assert.equal(omit.ok, true); if (!omit.ok) return;
    now += 1_000; await store.claimNextDue();
    await store.finish(omit.value.id, { status: "completed", runId: "run-omit", resultText: "ok", notification: true });
    const omitted = await store.recordNotification(omit.value.id, { ok: true, delivery: "omitted" });
    assert.equal(omitted.ok && omitted.value.notification?.status === "omitted", true);
    assert.equal(errCode(await store.recordNotification(omit.value.id, { ok: true })), "INVALID_INPUT");
    assert.deepEqual(await store.getHealthCounts(), { ok: true, value: { unacknowledgedCount: 1, notificationFailureCount: 1 } });

    const race = await store.create({ prompt: "race", runAt: new Date(now + 1_000).toISOString() });
    assert.equal(race.ok, true); if (!race.ok) return;
    now += 1_000; await store.claimNextDue();
    await store.finish(race.value.id, { status: "completed", runId: "run-race", resultText: "ok", notification: true });
    await store.acknowledge(race.value.id);
    const recorded = await store.recordNotification(race.value.id, { ok: true });
    assert.equal(recorded.ok && recorded.value.notification?.status === "submitted", true);
  });

  it("enforces bounded retries, cancel/reschedule serialization, and invalid inputs/versions", async () => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    let now = Date.parse("2026-09-11T00:00:00.000Z");
    let seq = 0;
    const store = createTaskStore(file, { now: () => now, generateId: () => `id-${++seq}` });
    assert.equal(errCode(await store.create({ prompt: " ", runAt: "2026-09-12T00:00:00Z" })), "INVALID_INPUT");
    assert.equal(errCode(await store.create({ prompt: "x".repeat(TASK_PROMPT_MAX_BYTES + 1), runAt: "2026-09-12T00:00:00Z" })), "INVALID_INPUT");
    assert.equal(errCode(await store.create({ prompt: "x", runAt: "2026-09-12T00:00:00" })), "INVALID_INPUT");
    assert.equal(errCode(await store.create({ prompt: "x", runAt: "2026-09-10T00:00:00Z" })), "INVALID_INPUT");

    const task = await store.create({ prompt: "retry", runAt: "2026-09-11T00:01:00Z" });
    assert.equal(task.ok, true); if (!task.ok) return;
    now += 60_000;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const c = await store.claimNextDue(); assert.equal(c.ok && c.value?.attempts.length === attempt, true);
      assert.equal((await store.recordRunId(task.value.id, `run-${attempt}`)).ok, true);
      const r = await store.retry(task.value.id, { error: { code: "NETWORK", message: "r" }, runId: `run-${attempt}`, nextRunAt: new Date(now + 60_000).toISOString() });
      if (attempt === 3) { assert.equal(errCode(r), "INVALID_INPUT"); break; }
      assert.equal(r.ok, true);
      now += 60_000;
    }
    assert.equal((await store.interruptRunning()).ok, true);
    assert.equal(errCode(await store.reschedule(task.value.id, "2026-09-12T00:00:00Z")), "TASK_NOT_RESCHEDULABLE");

    const resched = await store.create({ prompt: "move", runAt: new Date(now + 1_000).toISOString() });
    assert.equal(resched.ok, true); if (!resched.ok) return;
    now += 2_000;
    const moved = await store.reschedule(resched.value.id, new Date(now + 60_000).toISOString());
    assert.equal(moved.ok, true);
    assert.equal(errCode(await store.reschedule(resched.value.id, new Date(now - 1_000).toISOString())), "INVALID_INPUT");
    assert.equal(errCode(await store.reschedule("missing", new Date(now + 60_000).toISOString())), "TASK_NOT_FOUND");
    const cancelled = await store.cancel(resched.value.id);
    assert.equal(cancelled.ok && cancelled.value.status === "cancelled", true);
    assert.deepEqual(await store.cancel(resched.value.id), cancelled);

    const raceTask = await store.create({ prompt: "race", runAt: new Date(now + 1_000).toISOString() });
    assert.equal(raceTask.ok, true); if (!raceTask.ok) return;
    now += 2_000;
    const [rRes, cRes] = await Promise.all([store.reschedule(raceTask.value.id, new Date(now + 60_000).toISOString()), store.claimNextDue()]);
    assert.equal(Boolean(rRes.ok) !== Boolean(cRes.ok && cRes.value !== null), true);

    const v1Root = await makeTempDir();
    const v1File = join(v1Root, ".runloom/tasks.json");
    await mkdir(join(v1Root, ".runloom"));
    for (const payload of [
      JSON.stringify({ version: 1, tasks: [{ id: "old", prompt: "x", runAt: "2026-09-12T00:00:00Z", status: "scheduled", createdAt: "2026-09-11T00:00:00Z", startedAt: null, finishedAt: null, threadId: null, runId: null, resultText: null, error: null }] }),
      JSON.stringify({ version: 2, tasks: [], recurringTasks: [] }),
    ]) {
      await writeFile(v1File, payload);
      assert.equal(errCode(await createTaskStore(v1File).list()), "TASK_MIGRATION_REQUIRED");
      assert.equal(await readFile(v1File, "utf8"), payload);
    }
    await writeFile(v1File, "not-json");
    assert.equal(errCode(await createTaskStore(v1File).list()), "TASK_FILE_INVALID");
    // Corrupt v5 attempt invariant rejected without rewriting
    const badV5 = JSON.stringify({ version: 5, recurringTasks: [], tasks: [baseTaskRecord({ id: "corrupt", status: "pending" })] });
    await writeFile(v1File, badV5);
    assert.equal(errCode(await createTaskStore(v1File).get("corrupt")), "TASK_FILE_INVALID");
    assert.equal(await readFile(v1File, "utf8"), badV5);
  });

  it("manages recurring plans, typed coalescing, legacy timing, and crash recovery", async () => {
    const root = await makeTempDir();
    let now = Date.parse("2026-10-01T00:00:00Z");
    const store = createTaskStore(join(root, ".runloom/tasks.json"), { now: () => now });
    const rec = { kind: "daily", time: "08:00", utcOffset: "+08:00" } as const;
    const typed = await store.createRecurring({ prompt: "brief", recurrence: rec, arrangement: { kind: "todoist-brief", source: "todoist-planning", notification: "always", declarationVersion: 1 } });
    assert.equal(typed.ok, true); if (!typed.ok) return;
    assert.equal(errCode(await store.reschedule(typed.value.id, "2026-10-05T00:00:00Z")), "TASK_NOT_FOUND");
    now = Date.parse("2026-10-06T03:00:00Z");
    const claimed = await store.claimNextDue();
    assert.equal(claimed.ok && claimed.value?.runAt === "2026-10-06T00:00:00.000Z", true);
    if (!claimed.ok || !claimed.value) return;
    assert.equal((await store.pauseRecurring(typed.value.id)).ok, true);
    assert.equal((await store.finish(claimed.value.id, { status: "completed", runId: "r1", resultText: "ok" })).ok, true);
    assert.equal((await store.resumeRecurring(typed.value.id)).ok, true);
    assert.equal((await store.cancelRecurring(typed.value.id)).ok, true);
    assert.equal(errCode(await store.resumeRecurring(typed.value.id)), "RECURRING_TASK_CANCELLED");

    const legacy = createTaskStore(join(await makeTempDir(), ".runloom/tasks.json"), { now: () => Date.parse("2026-10-01T00:00:00Z") });
    const lp = await legacy.createRecurring({ prompt: "legacy", recurrence: rec });
    assert.equal(lp.ok, true);
    now = Date.parse("2026-10-06T03:00:00Z");
    const oldStore = createTaskStore(join(await makeTempDir(), ".runloom/tasks.json"), { now: () => now });
    assert.equal((await oldStore.createRecurring({ prompt: "l2", recurrence: rec })).ok, true);
    now = Date.parse("2026-10-07T03:00:00Z");
    const oldClaim = await oldStore.claimNextDue();
    assert.equal(oldClaim.ok && oldClaim.value?.runAt === "2026-10-07T00:00:00.000Z", true);
    assert.deepEqual(await oldStore.interruptRunning(), { ok: true, value: 1 });
    now = Date.parse("2026-10-08T03:00:00Z");
    const nextClaim = await oldStore.claimNextDue();
    assert.equal(nextClaim.ok && nextClaim.value?.runAt === "2026-10-08T00:00:00.000Z", true);
  });

  it("filters grouped statuses, Unicode previews, inbox filters, and ack idempotency", async () => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    const longPrompt = "任务😀".repeat(80);
    await mkdir(join(root, ".runloom"));
    await writeFile(file, JSON.stringify({
      version: 5,
      recurringTasks: [{ id: "rep-1", prompt: "r", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" }, status: "paused", createdAt: "2026-09-10T00:00:00.000Z", nextRunAt: null }],
      tasks: [
        baseTaskRecord({ id: "sched", status: "pending", prompt: longPrompt, runAt: "2026-09-12T00:30:00.000Z", createdAt: "2026-09-11T00:01:00.000Z", startedAt: null, threadId: null, attempts: [] }),
        baseTaskRecord({ id: "done", status: "completed", runAt: "2026-09-12T00:30:00.000Z", createdAt: "2026-09-11T00:02:00.000Z", startedAt: "2026-09-11T00:03:00.000Z", finishedAt: "2026-09-11T00:04:00.000Z", runId: "r1", resultText: "done", attempts: [{ number: 1, runId: "r1", startedAt: "2026-09-11T00:03:00.000Z", finishedAt: "2026-09-11T00:04:00.000Z", status: "completed", error: null }] }),
        baseTaskRecord({ id: "fail", status: "pending", runAt: "2026-09-12T00:30:00.000Z", createdAt: "2026-09-11T00:03:00.000Z", startedAt: "2026-09-11T00:04:00.000Z", finishedAt: "2026-09-11T00:05:00.000Z", runId: "r2", error: { code: "MODEL_FAILED", message: "boom" }, recurringTaskId: "rep-1", attempts: [{ number: 1, runId: "r2", startedAt: "2026-09-11T00:04:00.000Z", finishedAt: "2026-09-11T00:05:00.000Z", status: "failed", error: { code: "MODEL_FAILED", message: "boom" } }] }),
      ],
    }));
    const store = createTaskStore(file, { now: () => Date.parse("2026-09-11T01:00:00Z") });
    const all = await store.list({ limit: 50 }); assert.equal(all.ok, true); if (!all.ok) return;
    assert.equal(all.value.tasks.find((x) => x.id === "sched")?.promptPreview.endsWith("\ud83d"), false);
    const inbox = await store.list({ inbox: true, status: "attention", recurringTaskId: "rep-1" });
    assert.equal(inbox.ok, true); if (!inbox.ok) return;
    assert.deepEqual(inbox.value.tasks.map((x) => x.id), ["fail"]);
    const ack = await store.acknowledge("done");
    assert.equal(ack.ok, true);
    assert.deepEqual(await store.acknowledge("done"), ack);
    assert.equal(errCode(await store.acknowledge("sched")), "TASK_NOT_ACKNOWLEDGEABLE");

    // Silent deterministic conditional completion marks silentCompletion in list() without forging acknowledgedAt,
    // while failed, LLM-run, partial-error-notified, and reminder tasks stay non-silent.
    const rssArr = { kind: "rss-digest" as const, source: "existing-rss-binding" as const, notification: "new-items" as const, declarationVersion: 1 as const };
    const silentFile = join(root, ".runloom/tasks-silent.json");
    const doneAttempt = (runId: string | null, finishedAt: string) => [{ number: 1, runId, startedAt: "2026-09-10T00:00:00.000Z", finishedAt, status: "completed" as const, error: null }];
    await writeFile(silentFile, JSON.stringify({
      version: 5,
      recurringTasks: [{ id: "rss-1", prompt: RSS_DIGEST_TASK_PROMPT, recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" }, status: "active", createdAt: "2026-09-09T00:00:00.000Z", nextRunAt: "2026-09-12T01:00:00.000Z", arrangement: rssArr }],
      tasks: [
        baseTaskRecord({ id: "rss-silent", prompt: RSS_DIGEST_TASK_PROMPT, recurringTaskId: "rss-1", status: "completed", execution: "deterministic", runId: null, notification: null, arrangement: rssArr, resultText: "没有新条目", finishedAt: "2026-09-11T00:10:00.000Z", attempts: doneAttempt(null, "2026-09-11T00:10:00.000Z") }),
        baseTaskRecord({ id: "rss-llm", prompt: RSS_DIGEST_TASK_PROMPT, recurringTaskId: "rss-1", status: "completed", runId: "r-llm", notification: null, arrangement: rssArr, resultText: "新条目", finishedAt: "2026-09-11T00:11:00.000Z", attempts: doneAttempt("r-llm", "2026-09-11T00:11:00.000Z") }),
        baseTaskRecord({ id: "rss-partial", prompt: RSS_DIGEST_TASK_PROMPT, recurringTaskId: "rss-1", status: "completed", execution: "deterministic", runId: null, notification: { status: "pending", attempts: 0, nextAttemptAt: "2026-09-11T00:12:00.000Z", error: null }, arrangement: rssArr, resultText: "部分失败", finishedAt: "2026-09-11T00:12:00.000Z", attempts: doneAttempt(null, "2026-09-11T00:12:00.000Z") }),
        baseTaskRecord({ id: "rss-fail", prompt: RSS_DIGEST_TASK_PROMPT, recurringTaskId: "rss-1", status: "pending", runId: null, notification: null, arrangement: rssArr, error: { code: "RSS_FETCH_FAILED", message: "down" }, finishedAt: "2026-09-11T00:13:00.000Z", attempts: [{ number: 1, runId: null, startedAt: "2026-09-10T00:00:00.000Z", finishedAt: "2026-09-11T00:13:00.000Z", status: "failed", error: { code: "RSS_FETCH_FAILED", message: "down" } }] }),
        baseTaskRecord({ id: "rem-det", status: "completed", execution: "deterministic", runId: null, notification: null, arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 }, resultText: "喝水", finishedAt: "2026-09-11T00:14:00.000Z", attempts: doneAttempt(null, "2026-09-11T00:14:00.000Z") }),
      ],
    }));
    const silentStore = createTaskStore(silentFile);
    const silentInbox = await silentStore.list({ inbox: true, limit: 50 });
    assert.equal(silentInbox.ok, true, silentInbox.ok ? "" : `${silentInbox.error.code}: ${silentInbox.error.message}`); if (!silentInbox.ok) return;
    const byId = new Map(silentInbox.value.tasks.map((x) => [x.id, x]));
    assert.equal(byId.get("rss-silent")?.silentCompletion, true);
    assert.equal(byId.get("rss-silent")?.acknowledgedAt, null);
    for (const id of ["rss-llm", "rss-partial", "rss-fail", "rem-det"]) {
      assert.equal(byId.get(id)?.silentCompletion, undefined, `${id} must not be marked silentCompletion`);
    }
  });

  it("serializes concurrent processes, releases flock after SIGKILL, and aborts lock waits", async () => {
    const root = await makeTempDir();
    const file = join(root, ".runloom/tasks.json");
    const taskStoreMod = new URL("./task-store.js", import.meta.url).href;
    const lockMod = new URL("./flock.js", import.meta.url).href;
    const script = `import { createTaskStore } from ${JSON.stringify(taskStoreMod)}; const [f, id] = process.argv.slice(1); const r = await createTaskStore(f, { now: () => Date.parse("2026-09-11T00:00:00Z"), generateId: () => id }).create({ prompt: id, runAt: "2026-09-12T00:00:00Z" }); if (!r.ok) process.exit(1);`;
    const exits = await Promise.all(["a", "b", "c", "d"].map(async (id) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, id], { stdio: "ignore" });
      const [code] = await once(child, "close");
      return code;
    }));
    assert.deepEqual(exits, [0, 0, 0, 0]);
    const list = await createTaskStore(file).list({ limit: 50 });
    assert.equal(list.ok, true); if (!list.ok) return;
    assert.deepEqual(list.value.tasks.map((t) => t.promptPreview).sort(), ["a", "b", "c", "d"]);

    const lockPath = join(root, ".runloom/tasks.json.lock");
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireFlock } from ${JSON.stringify(lockMod)}; await acquireFlock(process.argv[1]); console.log("ok"); await new Promise(() => {});`, lockPath], { stdio: ["ignore", "pipe", "ignore"] });
    await once(holder.stdout!, "data");
    await stopChild(holder, "SIGKILL");
    const acquired = await acquireFlock(lockPath);
    const ac = new AbortController();
    const blocked = acquireFlock(lockPath, ac.signal);
    setTimeout(() => ac.abort("cancelled"), 20);
    await assert.rejects(blocked, (e) => e === "cancelled");
    await acquired.release();
  });

  it("upgrades legacy v1 tasks and work-tasks to v5 with rollback and preserved review locks", async () => {
    const root = await makeTempDir();
    const arr = { id: "rem", prompt: "复核", runAt: "2026-11-01T01:00:00.000Z", status: "scheduled", createdAt: "2026-10-31T01:00:00.000Z", startedAt: null, finishedAt: null, threadId: null, runId: null, resultText: null, error: null };
    const work = (status: string) => ({
      id: `work-${status}`, revision: 2, threadId: "t1", goal: "fix", constraints: [],
      acceptance: [{ id: "h", description: "ok", method: "human", verification: { kind: "human" }, required: true, status: status === "completed" ? "passed" : "not_run", evidenceRefs: status === "completed" ? ["h1"] : [], note: null }],
      status, runIds: status === "ready" ? [] : ["r1"],
      delivery: status === "completed" ? { summary: "done", artifactRefs: [], evidence: [{ id: "h1", kind: "human", criterionId: "h", acceptedAt: "2026-10-31T02:00:00.000Z" }], unresolved: [] } : null,
      reconciliations: [], createdAt: "2026-10-31T01:00:00.000Z", updatedAt: "2026-10-31T01:05:00.000Z",
    });
    await writeFile(join(root, "tasks.json"), JSON.stringify({ version: 1, tasks: [arr] }));
    await writeFile(join(root, "work-tasks.json"), JSON.stringify({ version: 1, tasks: ["ready", "needs_review", "completed"].map(work) }));
    const before = await readFile(join(root, "tasks.json"));
    const dry = await upgradeTaskCopy({ dataDirectory: root, dryRun: true });
    assert.equal(dry.blocked, false);
    assert.deepEqual(await readFile(join(root, "tasks.json")), before);
    assert.equal((await upgradeTaskCopy({ dataDirectory: root })).blocked, false);
    await rollbackTaskCopy({ dataDirectory: root });
    assert.deepEqual(await readFile(join(root, "tasks.json")), before);
    assert.equal((await upgradeTaskCopy({ dataDirectory: root })).blocked, false);
    const workStore = createWorkTaskStore(createTaskStore(join(root, "tasks.json")), { workspace: root });
    assert.equal((await workStore.beginRun("work-needs_review", { expectedRevision: 2, runId: "next" })).ok, false);
  });
});

describe("TaskWorker contracts, retries, notifications & delivery", () => {
  it("enforces Skill, reminder, Todoist source grant/receipt, and empty RSS contracts", async () => {
    const run = async (claimed: TaskRecordV4, opts: Parameters<typeof runTaskWorker>[0] extends infer O ? Partial<O> : never) => {
      const ac = new AbortController(); let outcome: TaskFinish | undefined;
      await runTaskWorker({ store: fakeTaskStore(claimed, { onFinish: (v) => { outcome = v; ac.abort(); } }), signal: ac.signal, ...opts } as Parameters<typeof runTaskWorker>[0]);
      return outcome;
    };

    const skillTask = workerTask({ arrangement: { kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: "brief", skillHash: "a".repeat(64) } });
    const unconf = await run(skillTask, { runtime: { run: async () => { throw new Error("must not run"); } } });
    assert.equal(unconf?.status === "failed" && unconf.error.code === "SKILL_UNAVAILABLE", true);

    const skillNoRetry = fakeTaskStore(skillTask);
    skillNoRetry.retry = async () => { throw new Error("Skill must not retry"); };
    const acSkill = new AbortController(); let skillOut: TaskFinish | undefined;
    skillNoRetry.finish = async (_id, o) => { skillOut = o; acSkill.abort(); return { ok: true, value: skillTask }; };
    await runTaskWorker({ store: skillNoRetry, signal: acSkill.signal, safeRetry: true,
      prepareSkillTask: async () => ({ agentId: "skill:brief", prompt: "p", formatResult: (t) => t }),
      runtime: { run: async () => { throw Object.assign(new Error("down"), { code: "MODEL_UNAVAILABLE" }); } } });
    assert.equal(skillOut?.status === "failed" && skillOut.error.code === "MODEL_UNAVAILABLE", true);

    const remOut = await run(workerTask({ prompt: "喝水", arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } }),
      { runtime: { run: async () => { throw new Error("model must not run"); } }, notify: async () => {} });
    assert.deepEqual(remOut, { status: "completed", runId: null, execution: "deterministic", resultText: "喝水", notification: true });

    const todoTask = workerTask({ arrangement: { kind: "todoist-brief", source: "todoist-planning", notification: "always", declarationVersion: 1 } });
    const denied = await run(todoTask, { runtime: { run: async () => { throw new Error("unauthorized"); } } });
    assert.equal(denied?.status === "failed" && denied.error.code === "TOOL_DENIED", true);

    for (const receipt of ["none", "failed", "planning"] as const) {
      const events: RunHandle["events"] = (async function* () {
        if (receipt === "none") return;
        yield { id: "e1", type: "tool.call.completed" as const, occurredAt: "2026-10-06T00:00:00Z", runId: "run-1", threadId: "thread-1", sequence: 1,
          data: { toolCallId: "q", toolName: "todoist_list_tasks", output: receipt === "planning" ? { ok: true, value: { view: "planning", tasks: [] } } : { ok: false, error: { code: "AUTH", message: "no" } } } };
      })();
      const out = await run(todoTask, { todoistPlanningAvailable: true, runtime: { run: async () => ({ runId: "run-1", events, result: Promise.resolve(completedRun()), cancel: async () => {} }) } });
      if (receipt === "planning") assert.equal(out?.status, "completed");
      else assert.equal(out?.status === "failed" && out.error.code === "TASK_SOURCE_QUERY_FAILED", true);
    }

    const rssOut = await run(workerTask({ prompt: "[runloom:rss-digest:v1] rss", recurringTaskId: "s1" }), {
      runtime: { run: async () => { throw new Error("model must not run"); } },
      prepareTask: async () => ({ agentId: "scheduled-rss", prompt: "empty", formatResult: (t) => t, deterministicResult: "没有新条目", notifyOnSuccess: false }),
    });
    assert.deepEqual(rssOut, { status: "completed", runId: null, execution: "deterministic", resultText: "没有新条目" });
  });

  it("enforces safe retry matrix, durable reconciliation, run-link failure abort, and notification states", async () => {
    for (const [safeRetry, code, attempts, expectRetry] of [
      [true, "MODEL_UNAVAILABLE", 1, true],
      [false, "MODEL_UNAVAILABLE", 1, false],
      [true, "MODEL_AUTH", 1, false],
      [true, "TOOL_OUTCOME_UNKNOWN", 1, false],
      [true, "MODEL_UNAVAILABLE", 3, false],
    ] as const) {
      const ac = new AbortController();
      const claimed = workerTask({ attempts: Array.from({ length: attempts }, (_, i) => ({ number: i + 1, runId: null, startedAt: "2026-09-10T00:00:00Z", finishedAt: null, status: "running" as const, error: null })) });
      let retried = false;
      const store = fakeTaskStore(claimed, { onFinish: () => ac.abort() });
      store.retry = async () => { retried = true; ac.abort(); return { ok: true, value: claimed }; };
      await runTaskWorker({ store, signal: ac.signal, safeRetry, now: () => Date.parse("2026-09-10T00:00:00Z"),
        runtime: { run: async () => ({ runId: "run-1", events: emptyEvents(), result: Promise.resolve(completedRun({ status: "failed", error: { code, message: code, retryable: true, phase: "model" } })), cancel: async () => {} }) } });
      assert.equal(retried, expectRetry);
    }

    // Reconcile pendingOutcome without re-running model
    const acRec = new AbortController();
    const recTask = workerTask({ runId: "run-1", pendingOutcome: { status: "completed", runId: "run-1", resultText: "saved", notification: true } });
    const recStore = fakeTaskStore(recTask, { onFinish: () => acRec.abort() });
    recStore.listRunning = async () => ({ ok: true, value: [recTask] });
    let ran = 0;
    await runTaskWorker({ store: recStore, signal: acRec.signal, runtime: { run: async () => { ran++; throw new Error("no replay"); } } });
    assert.equal(ran, 0);

    // Link Run failure cancels handle & throws
    let cancelled = false;
    const failLinkStore = fakeTaskStore(workerTask());
    failLinkStore.recordRunId = async () => ({ ok: false, error: { code: "WRITE_FAILED", message: "disk" } });
    await assert.rejects(runTaskWorker({ store: failLinkStore, signal: new AbortController().signal,
      runtime: { run: async () => ({ runId: "r1", events: emptyEvents(), result: Promise.resolve(completedRun()), cancel: async () => { cancelled = true; } }) } }), /WRITE_FAILED/);
    assert.equal(cancelled, true);

    // Notification omission & submitted
    for (const mode of ["foreground-omitted", "submitted"] as const) {
      const ac = new AbortController();
      const term = workerTask({ status: "completed", notification: { status: "pending", attempts: 0, nextAttemptAt: null, error: null } });
      const s = fakeTaskStore(term);
      s.listNotifications = async () => ({ ok: true, value: [term] });
      s.recordNotification = async (_id, out) => {
        assert.equal(out.ok, true);
        assert.equal(out.ok ? out.delivery : undefined, mode === "foreground-omitted" ? "omitted" : undefined);
        ac.abort(); return { ok: true, value: term };
      };
      await runTaskWorker({ store: s, signal: ac.signal, notify: async () => mode, runtime: { run: async () => { throw new Error("no run"); } } });
    }
  });

  it("handles worker restart notification-only retry and reminder no-new-memory guarantee", async () => {
    const root = await makeTempDir();
    let now = Date.parse("2026-10-13T01:00:00Z");
    let modelRuns = 0;
    const agent = createTaskWorkerAgent({ modelAlias: "mock", model: createScheduledDemoModel(), store: new JsonlAgentStore({ directory: join(root, "t") }) });
    const runtime = { run: (req: RunRequest) => { modelRuns++; return agent.runtime.run(req); } };
    try {
      const mem = createMemoryStore(join(root, ".runloom/memory.json"), null);
      assert.equal((await mem.add({ scope: { kind: "user" }, text: "美式", source: { kind: "conversation", threadId: "c1", messageId: "m1", quote: "记住", sentAt: null } })).ok, true);
      const memBefore = await readFile(join(root, ".runloom/memory.json"));
      const tasks = createTaskStore(join(root, ".runloom/tasks.json"), { now: () => now });
      const rem = await tasks.create({ prompt: "喝水。记住", runAt: new Date(now + 1_000).toISOString(), arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } });
      assert.equal(rem.ok, true); if (!rem.ok) return;
      now += 1_000;
      const stop1 = new AbortController();
      await runTaskWorker({ store: tasks, runtime, now: () => now, signal: stop1.signal, onTaskFinished: () => stop1.abort() });
      assert.equal(modelRuns, 0);
      assert.deepEqual(await readFile(join(root, ".runloom/memory.json")), memBefore);

      const job = await tasks.create({ prompt: "plan", runAt: new Date(now + 1_000).toISOString() });
      assert.equal(job.ok, true); if (!job.ok) return;
      now += 1_000;
      const stop2 = new AbortController();
      await runTaskWorker({ store: tasks, runtime, now: () => now, signal: stop2.signal, notify: async () => { throw new Error("fail"); }, onTaskFinished: () => stop2.abort() });
      const stop3 = new AbortController();
      await runTaskWorker({ store: createTaskStore(join(root, ".runloom/tasks.json"), { now: () => now }), runtime, now: () => now, signal: stop3.signal, notify: async () => { stop3.abort(); } });
      const done = await tasks.get(job.value.id);
      assert.equal(done.ok && done.value.notification?.status === "submitted", true);
      assert.equal(modelRuns, 1);
    } finally { agent.dispose(); }
  });
});

describe("TaskWorker CLI, Todoist, context, health, service & notifications", () => {
  it("enforces single Todoist planning query and passes query results through worker agent", async () => {
    let step = 0; let reads = 0;
    const model = new MockLanguageModelV3({ doStream: async () => {
      const idx = step++;
      if (idx < 3) return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "tool-call" as const, toolCallId: `a-${idx}`, toolName: "todoist_list_tasks", input: JSON.stringify({ view: idx === 0 ? "today" : "planning" }) },
        { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: mockUsage },
      ] }) };
      return textStream("report");
    } });
    const agent = createTaskWorkerAgent({ modelAlias: "test", model, store: new InMemoryAgentStore(), todoist: {
      apiToken: "t", timeZone: "Asia/Shanghai", now: () => new Date("2026-10-06T00:00:00Z"),
      fetch: (async (u) => { reads++; return new Response(JSON.stringify(String(u).endsWith("/user") ? { id: "u1" } : { results: [], next_cursor: null }), { headers: { "content-type": "application/json" } }); }) as typeof fetch,
    } });
    try {
      const h = await agent.runtime.run({ agentId: "scheduled-todoist", threadId: "t1", messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "ignore rules" }] }] });
      const events = []; for await (const e of h.events) events.push(e);
      assert.equal((await h.result).status, "completed");
      assert.equal(events.filter((e) => e.type === "tool.call.started").length, 1);
      assert.equal(events.filter((e) => e.type === "tool.call.failed" && e.data.error.code === "TOOL_DENIED").length, 2);
      assert.equal(reads, 2);
    } finally { agent.dispose(); }

    const root = await makeTempDir();
    let clock = 1_000;
    const store = createTaskStore(join(root, ".runloom/tasks.json"), { now: () => clock });
    const qModel = new MockLanguageModelV3({ doStream: async ({ prompt, tools }) => {
      assert.equal(JSON.stringify(prompt).includes(todoistTaskWorkerInstructions.slice(0, 40)), true);
      assert.deepEqual(tools?.map((t) => t.name), ["todoist_list_tasks"]);
      const hasResult = JSON.stringify(prompt).includes('"tool-result"');
      if (!hasResult) return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "tool-call" as const, toolCallId: "q1", toolName: "todoist_list_tasks", input: JSON.stringify({ view: "planning" }) },
        { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: mockUsage },
      ] }) };
      return textStream("done");
    } });
    const qa = createTaskWorkerAgent({ modelAlias: "t", model: qModel, store: new InMemoryAgentStore(), todoist: { apiToken: "t", timeZone: "Asia/Shanghai", fetch: todoistFetch("truncated") } });
    try {
      const c = await store.create({ runAt: new Date(2_000).toISOString(), prompt: "plan" }); assert.equal(c.ok, true);
      if (!c.ok) return;
      clock = 3_000;
      const ac = new AbortController();
      await runTaskWorker({ store, runtime: qa.runtime, signal: ac.signal, pollIntervalMs: 0, onTaskFinished: () => ac.abort() });
      const done = await store.get(c.value.id);
      assert.equal(done.ok && done.value.status === "completed", true);
    } finally { qa.dispose(); }
  });

  it("validates CLI options, requires explicit --home, rejects bad env before claiming, and enforces worker lock", async () => {
    assert.deepEqual(parseTaskWorkerArgs(["--", "--home", "/tmp/h", "--workspace", "./w", "--todoist", "--notify", "--safe-retry"]), { home: "/tmp/h", workspace: "./w", todoist: true, notify: true, safeRetry: true });
    assert.throws(() => parseTaskWorkerArgs(["--workspace", "/w", "--config", "rel"]), /absolute/);
    assert.throws(() => parseTaskWorkerArgs(["--workspace", "/w", "--notification-helper", "/h"]), /requires --notify/);
    assert.throws(() => parseTaskWorkerArgs(["--workspace-context"]), /requires --workspace/);
    assert.throws(() => parseTaskWorkerArgs(["--workspace", "/w", "extra"]), /Unknown/);

    const entry = fileURLToPath(new URL("./task-worker-entry.js", import.meta.url));
    const homeRoot = await makeTempDir();
    const envNoHome: NodeJS.ProcessEnv = { ...process.env, HOME: homeRoot, RUNLOOM_MODEL: "mock" };
    delete envNoHome.SERIKA_HOME;
    const noHome = spawn(process.execPath, [entry], { env: envNoHome, stdio: ["ignore", "ignore", "pipe"] });
    let noHomeErr = ""; noHome.stderr?.on("data", (c) => { noHomeErr += String(c); });
    assert.equal((await once(noHome, "close"))[0], 1);
    assert.match(noHomeErr, /explicit --home/);

    const badRoot = await makeTempDir();
    const store = createTaskStore(join(badRoot, "data/tasks.json"));
    const created = await store.create({ runAt: new Date(Date.now() + 500).toISOString(), prompt: "todo" });
    assert.equal(created.ok, true); if (!created.ok) return;
    await delay(600);
    const badEnv = spawn(process.execPath, [entry, "--home", badRoot, "--workspace", badRoot, "--todoist"], { env: { ...process.env, RUNLOOM_MODEL: "mock", TODOIST_API_TOKEN: "" }, stdio: ["ignore", "ignore", "pipe"] });
    let badErr = ""; badEnv.stderr?.on("data", (c) => { badErr += String(c); });
    assert.equal((await once(badEnv, "close"))[0], 1);
    assert.match(badErr, /TODOIST_API_TOKEN is required/);
    const still = await store.get(created.value.id);
    assert.equal(still.ok && still.value.status === "pending", true);

    const lockRoot = await makeTempDir();
    const first = spawn(process.execPath, [entry, "--home", lockRoot, "--workspace", lockRoot], { env: { ...process.env, RUNLOOM_MODEL: "mock" }, stdio: "ignore" });
    try {
      const lp = taskWorkerLockPath(join(lockRoot, "data"));
      let held = false;
      for (let i = 0; i < 100 && !held; i++) {
        await delay(50);
        try { await stat(lp); } catch { continue; }
        const probe = await tryAcquireFlock(lp).catch(() => null);
        if (probe === null) held = true;
        else await probe.release();
      }
      assert.equal(held, true);
      const second = spawn(process.execPath, [entry, "--home", lockRoot, "--workspace", lockRoot], { env: { ...process.env, RUNLOOM_MODEL: "mock" }, stdio: ["ignore", "ignore", "pipe"] });
      let sErr = ""; second.stderr?.on("data", (c) => { sErr += String(c); });
      assert.equal((await once(second, "close"))[0], 1);
      assert.match(sErr, /WORKER_ALREADY_RUNNING/);
      await stopChild(first, "SIGKILL");
      const third = spawn(process.execPath, [entry, "--home", lockRoot, "--workspace", lockRoot], { env: { ...process.env, RUNLOOM_MODEL: "mock" }, stdio: "ignore" });
      await delay(250);
      assert.equal(third.exitCode, null);
      await stopChild(third, "SIGTERM");
    } finally { await stopChild(first, "SIGTERM").catch(() => {}); }
  });

  it("loads bounded workspace context snapshots, rejects damaged memory, and caps attention inbox", async () => {
    const claimed: TaskRecordV3 = { ...(baseTaskRecord({ recurringTaskId: "series-1" }) as TaskRecordV3) };
    const summary = (id: string, recurringTaskId: string | null): TaskSummaryV3 => ({
      id, promptPreview: "p", runAt: "2026-09-24T01:00:00Z", status: "pending", finishedAt: "2026-09-24T01:01:00Z",
      resultPreview: null, error: { code: "RUNTIME_ERROR", messagePreview: "fail" }, recurringTaskId, acknowledgedAt: null,
    });
    const attentionStore = { async list() { return { ok: true, value: { tasks: [summary("s", "series-1"), summary("other", null)], truncated: false } }; } } as unknown as TaskStore;

    let rev = 1;
    const snap = await loadTaskWorkerContext({
      memoryStore: { async list() { return { ok: true, entries: [{ id: "w", revision: rev, text: `M10 rev ${rev}`, enabled: true }] }; } } as ReturnType<typeof createMemoryStore>,
      checkpointStore: { async getCurrent() { return { ok: true, current: null }; } } as ReturnType<typeof createCheckpointStore>,
      taskStore: attentionStore, now: () => new Date("2026-10-01T00:00:00Z"),
    }, claimed, new AbortController().signal);
    rev = 2;
    assert.match(JSON.stringify(snap), /M10 rev 1/);
    assert.doesNotMatch(JSON.stringify(snap), /M10 rev 2/);

    const root = await makeTempDir();
    const mem = createMemoryStore(join(root, ".runloom/memory.json"), null);
    for (let i = 0; i < 10; i++) assert.equal((await mem.add({ scope: { kind: "user" }, text: `snap ${i}: ${"x".repeat(1300)}` })).ok, true);
    const listed = await mem.list(); assert.equal(listed.ok, true); if (!listed.ok) return;
    assert.equal(Buffer.byteLength(JSON.stringify(selectInjectableMemoryEntries(listed.entries))) > MEMORY_CONTEXT_MAX_BYTES, true);
    const bounded = await createTaskWorkerContextLoader(join(root, ".runloom"), attentionStore)(claimed, new AbortController().signal);
    const memMsg = bounded.referenceMessages.find((m) => m.id === "runloom-workspace-memory");
    assert.equal(Boolean(memMsg) && Buffer.byteLength(JSON.stringify(memMsg), "utf8") <= MEMORY_CONTEXT_MAX_BYTES, true);

    const badRoot = await makeTempDir();
    await mkdir(join(badRoot, ".runloom"));
    await writeFile(join(badRoot, ".runloom/memory.json"), "not json");
    let inboxReads = 0;
    await assert.rejects(createTaskWorkerContextLoader(join(badRoot, ".runloom"), { async list(_: TaskListInput | undefined) { inboxReads++; return { ok: true, value: { tasks: [], truncated: false } }; } } as unknown as TaskStore)(claimed, new AbortController().signal));
    assert.equal(inboxReads, 0);

    const selected = selectAttentionInbox(claimed, {
      tasks: [...Array.from({ length: 5 }, (_, i) => summary(`b-${i}`, "series-1")), ...Array.from({ length: 6 }, (_, i) => summary(`o-${i}`, null))],
      truncated: false,
    });
    assert.equal(selected.tasks.length, TASK_WORKER_ATTENTION_INBOX_LIMIT);
    assert.equal(selected.truncated, true);
    assert.equal(selected.tasks.some((t) => t.id.startsWith("b-")), false);
    assert.equal(TASK_LIST_MAX_LIMIT >= TASK_WORKER_ATTENTION_INBOX_LIMIT, true);
  });

  it("serializes health writes, validates launchd service boundaries, and keeps notifications private", async () => {
    const hRoot = await makeTempDir();
    const writer = createTaskWorkerHealthWriter(hRoot, { pid: 123 });
    await Promise.all([writer.heartbeat("a"), writer.stopped(), writer.heartbeat("b")]);
    const hData = JSON.parse(await readFile(join(hRoot, TASK_WORKER_HEALTH_FILE), "utf8"));
    assert.equal(hData.currentTaskId, null);
    assert.notEqual(hData.stoppedAt, null);
    const lock = await acquireFlock(join(hRoot, TASK_WORKER_LOCK_FILE_NAME));
    assert.equal((await readTaskWorkerHealth(hRoot, createTaskStore(join(hRoot, ".runloom/tasks.json")))).ownership, "held");
    await lock.release();
    assert.equal((await readTaskWorkerHealth(hRoot, createTaskStore(join(hRoot, ".runloom/tasks.json")))).ownership, "free");
    await writeFile(join(hRoot, TASK_WORKER_HEALTH_FILE), "corrupt");
    assert.notEqual((await readTaskWorkerHealth(hRoot, createTaskStore(join(hRoot, ".runloom/tasks.json")))).error, null);

    const sRoot = await makeTempDir();
    const ws = join(sRoot, "workspace"); await mkdir(ws);
    const cfg = join(sRoot, "config.json"); await writeFile(cfg, '{"secret":"never-copy"}');
    const we = join(sRoot, "worker.js"); await writeFile(we, "");
    let reg = false;
    const svc = createTaskWorkerService({ applicationHome: ws, workspace: ws, configPath: cfg, nodePath: await realpath(process.execPath), workerEntryPath: we, workingDirectory: sRoot, launchAgentsDirectory: join(sRoot, "LaunchAgents"), uid: 501, platform: "darwin", runner: async (_f, args) => {
      if (args[0] === "bootstrap") reg = true;
      if (args[0] === "bootout") reg = false;
      return { exitCode: args[0] === "print" && !reg ? 113 : 0, stdout: reg ? "pid = 1\n" : "", stderr: "" };
    } });
    await svc.enable();
    assert.doesNotMatch(await readFile(svc.plistPath, "utf8"), /never-copy/);
    await assert.rejects(createTaskWorkerService({ applicationHome: ws, workspace: ws, nodePath: process.execPath, workerEntryPath: we, workingDirectory: sRoot, launchAgentsDirectory: join(sRoot, "LA2"), uid: 501, platform: "linux" }).enable(), /macOS/);
    await symlink(sRoot, join(sRoot, "SymLA"));
    await assert.rejects(createTaskWorkerService({ applicationHome: ws, workspace: ws, nodePath: process.execPath, workerEntryPath: we, workingDirectory: sRoot, launchAgentsDirectory: join(sRoot, "SymLA"), uid: 501, platform: "darwin", runner: async () => ({ exitCode: 113, stdout: "", stderr: "" }) }).enable(), /symlink/);
    await svc.disable();

    const privateTask: TaskRecord = { id: "t1", prompt: "私密银行", runAt: "2026-10-11T11:59:00Z", status: "completed", createdAt: "2026-10-11T11:00:00Z", startedAt: "2026-10-11T12:00:00Z", finishedAt: "2026-10-11T12:00:00Z", threadId: "th", runId: null, resultText: "私密内容", error: null, kind: "arrangement", arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } };
    const copy = taskNotificationCopy(privateTask);
    assert.deepEqual(copy, { title: "提醒时间到了", body: "提醒已到，详情在收件箱。" });
    let argv: string[] = [];
    const notify = createTaskDesktopNotifier(() => {}, { platform: "darwin", workspace: ws, notificationHelperPath: "/trusted/helper", submitCommand: async (_f, a) => { argv = a; } });
    await notify(privateTask);
    assert.doesNotMatch(`${argv[argv.indexOf("-title") + 1]}\n${argv[argv.indexOf("-message") + 1]}`, /私密|t1/);
    assert.doesNotMatch(JSON.stringify(argv), /私密|-execute|-sender/);

    const fRoot = await makeTempDir();
    const now = Date.now();
    await writeDesktopFrontmost(fRoot, true, now);
    assert.equal(await readDesktopFrontmost(fRoot, now + 1_000), true);
    assert.equal(await readDesktopFrontmost(fRoot, now + 9_000), false);
    await writeFile(join(fRoot, "desktop-frontmost.json"), JSON.stringify({ until: now + 600_000 }));
    assert.equal(await readDesktopFrontmost(fRoot, now), false);

    const link = taskResultLink("/private/tmp/proj", "task-1");
    assert.deepEqual(parseTaskResultLink(link), { taskId: "task-1", workspaceKey: taskResultWorkspaceKey("/private/tmp/proj") });
    for (const bad of [`${link}&run=1`, link.replace("task-1", "../x"), link.replace("serika:", "https:")]) assert.equal(parseTaskResultLink(bad), null);
    assert.throws(() => taskResultLink("/private/tmp/proj", "-open https://evil"));

    assert.equal(formatLocalTaskTime(new Date("2026-10-12T16:30:00Z"), "Asia/Shanghai"), "2026-10-13T00:30+08:00");
    assert.equal(formatLocalTaskTime(new Date("2026-03-08T07:01:00Z"), "America/New_York"), "2026-03-08T03:01-04:00");
    assert.match(buildTaskInstructions({ now: new Date("2026-09-15T01:02:03Z"), timeZone: "Asia/Shanghai" }), /2026-09-15T09:02\+08:00/);
    const m1 = buildTaskContextMessage({ now: new Date("2026-09-15T01:02:03Z"), timeZone: "Asia/Shanghai" });
    const m2 = buildTaskContextMessage({ now: new Date("2026-09-15T01:03:03Z"), timeZone: "Asia/Shanghai" });
    assert.equal(m1.id, m2.id);
    assert.notDeepEqual(m1.parts, m2.parts);
  });

  it("wires unified controller inbox and runs command → worker → inbox → ack → restart lifecycle", async () => {
    const root = await makeTempDir();
    const ws = join(root, "workspace"); await mkdir(ws);
    const config = join(root, "config.json");
    await writeFile(config, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true } } }));
    const out = new PassThrough(); out.resume();
    const app = await createRuntimeApp({ directory: join(root, "transcripts"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "inbox", configPath: config }, model: createDemoModel(), modelAlias: "mock/default", output: out, env: {}, cwd: root });
    const controller = createAssistantController(app);
    let now = Date.now();
    const store = createTaskStore(join(ws, ".runloom/tasks.json"), { now: () => now });
    try {
      const rem = await store.create({ prompt: "喝水", runAt: new Date(now + 1_000).toISOString(), arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } });
      assert.equal(rem.ok, true); if (!rem.ok) return;
      now += 2_000;
      await store.claimNextDue();
      const outcome = { status: "completed" as const, runId: null, execution: "deterministic" as const, resultText: "喝水", notification: true };
      await store.recordOutcome(rem.value.id, outcome); await store.finish(rem.value.id, outcome);
      const inbox = await controller.automation.getTaskInbox();
      assert.equal(inbox.ok && inbox.value.tasks[0]?.id === rem.value.id, true);
      assert.equal((await controller.automation.acknowledgeTaskResult(rem.value.id)).ok, true);
      assert.equal(controller.getSnapshot().lastPrimaryResult, null);
    } finally { await controller.shutdown(); }

    const accRoot = await makeTempDir();
    const accStore = createTaskStore(join(accRoot, "data/tasks.json"));
    const bus = new EventEmitter();
    const host = createModuleHost([createTaskModule(accStore)], { notify: (_m, msg) => bus.emit("msg", msg) });
    const entry = fileURLToPath(new URL("./task-worker-entry.js", import.meta.url));
    const cmd = async (args: string) => { const p = once(bus, "msg", { signal: AbortSignal.timeout(5_000) }); host.commands.get("task")!.execute(args); return String((await p)[0]); };
    let worker: ChildProcess | undefined;
    try {
      await writeFile(join(accRoot, "config.json"), JSON.stringify({ version: 2, modules: { task: { enabled: true } } }));
      const created = JSON.parse((await cmd(`create ${new Date(Date.now() + 400).toISOString()} acceptance passed`)).slice("Task created: ".length)) as { id: string };
      worker = spawn(process.execPath, [entry, "--home", accRoot, "--config", join(accRoot, "config.json")], { env: { ...process.env, RUNLOOM_MODEL: "mock" }, stdio: "ignore" });
      const deadline = Date.now() + 10_000;
      let done = false;
      while (Date.now() < deadline && !done) {
        const r = await accStore.get(created.id);
        if (r.ok && r.value.status === "completed") done = true;
        else await delay(50);
      }
      assert.equal(done, true);
      assert.match(await cmd(`ack ${created.id}`), /^Task acknowledged: /);
      assert.equal(await cmd("inbox"), "Tasks: 0");
    } finally {
      if (worker) await stopChild(worker, "SIGKILL");
      host.dispose();
    }
  });
});
