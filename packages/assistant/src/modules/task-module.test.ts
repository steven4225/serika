import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import { createModuleHost, type ToolPermissionFacts } from "../module-host.js";
import { reminderReadback } from "../reminder-speech.js";
import type {
  RecurringTaskDetail,
  RecurringTaskList,
  RecurringTaskRecord,
  TaskListV3,
  TaskRecordV4,
  TaskStore,
  TaskStoreResult,
} from "../task-store.js";
import {
  createTaskModule,
  formatTaskRescheduleConfirmation,
  TASK_COMMAND_USAGE,
  TASK_REPEAT_COMMAND_USAGE,
  type TaskModuleOptions,
} from "./task-module.js";

const reminder = { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } as const;
const todoist = { kind: "todoist-brief", source: "todoist-planning", notification: "always", declarationVersion: 1 } as const;

function taskRecord(overrides: Partial<TaskRecordV4> = {}): TaskRecordV4 {
  return {
    id: "task-1", prompt: "prepare a plan", runAt: "2026-09-12T01:00:00.000Z", status: "pending",
    createdAt: "2026-09-11T01:00:00.000Z", startedAt: null, finishedAt: null, threadId: null, runId: null,
    resultText: null, error: null, acknowledgedAt: null, recurringTaskId: null,
    attempts: [], retryAt: null, notification: null, pendingOutcome: null, ...overrides, kind: "arrangement",
  };
}

function recurringRecord(overrides: Partial<RecurringTaskRecord> = {}): RecurringTaskRecord {
  return {
    id: "repeat-1", prompt: "prepare a daily plan", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" },
    status: "active", createdAt: "2026-09-11T01:00:00.000Z", nextRunAt: "2026-09-12T01:00:00.000Z", ...overrides,
  };
}

function sampleList(): TaskListV3 {
  return {
    tasks: [{
      id: "task-1", promptPreview: "prepare a plan", runAt: "2026-09-12T01:00:00.000Z",
      status: "pending", finishedAt: null, resultPreview: null, error: null, acknowledgedAt: null,
    }],
    truncated: false,
  };
}

function setup(overrides: Partial<TaskStore> = {}, options: TaskModuleOptions = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const rec = <T>(method: string, value: T) => async (...args: unknown[]): Promise<T> => {
    calls.push({ method, args });
    return value;
  };
  const detail: RecurringTaskDetail = {
    recurringTask: recurringRecord(),
    latestTask: { ...taskRecord({ id: "task-latest", status: "completed", startedAt: "2026-09-11T01:00:00.000Z", finishedAt: "2026-09-11T01:01:00.000Z", threadId: "t1", runId: "r1", resultText: "daily plan" }), recurringTaskId: "repeat-1" },
  };
  const recList: RecurringTaskList = {
    recurringTasks: [{ id: "repeat-1", promptPreview: "prepare a daily plan", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" }, status: "active", nextRunAt: "2026-09-12T01:00:00.000Z" }],
    truncated: false,
  };
  const store: TaskStore = {
    create: rec("create", { ok: true, value: taskRecord() }),
    list: rec("list", { ok: true, value: sampleList() }),
    get: rec("get", { ok: true, value: taskRecord() }),
    cancel: rec("cancel", { ok: true, value: taskRecord({ status: "cancelled" }) }),
    reschedule: rec("reschedule", { ok: true, value: taskRecord({ runAt: "2026-09-13T01:00:00.000Z" }) }),
    acknowledge: rec("acknowledge", { ok: true, value: taskRecord({ acknowledgedAt: "2026-09-12T02:00:00.000Z" }) }),
    claimNextDue: rec("claimNextDue", { ok: true, value: null }),
    finish: rec("finish", { ok: true, value: taskRecord() }),
    interruptRunning: rec("interruptRunning", { ok: true, value: 0 }),
    listRunning: rec("listRunning", { ok: true, value: [] }),
    getHealthCounts: rec("getHealthCounts", { ok: true, value: { unacknowledgedCount: 0, notificationFailureCount: 0 } }),
    recordRunId: rec("recordRunId", { ok: true, value: taskRecord() }),
    recordOutcome: rec("recordOutcome", { ok: true, value: taskRecord() }),
    retry: rec("retry", { ok: true, value: taskRecord() }),
    listNotifications: rec("listNotifications", { ok: true, value: [] }),
    recordNotification: rec("recordNotification", { ok: true, value: taskRecord() }),
    createRecurring: rec("createRecurring", { ok: true, value: recurringRecord() }),
    listRecurring: rec("listRecurring", { ok: true, value: recList }),
    getRecurring: rec("getRecurring", { ok: true, value: detail }),
    pauseRecurring: rec("pauseRecurring", { ok: true, value: recurringRecord({ status: "paused", nextRunAt: null }) }),
    resumeRecurring: rec("resumeRecurring", { ok: true, value: recurringRecord() }),
    cancelRecurring: rec("cancelRecurring", { ok: true, value: recurringRecord({ status: "cancelled", nextRunAt: null }) }),
    ...overrides,
  };
  const tools: RegisteredTool[] = [];
  const commands = new Map<string, { name: string; execute(args: string): void | Promise<void> }>();
  const notifications: string[] = [];
  createTaskModule(store, options).setup({
    registerTool: (t) => tools.push(t), addInstructions: () => {}, isAssembled: () => false,
    registerCommand: (c) => commands.set(c.name, c), notify: (m) => notifications.push(m),
  });
  return { tools, commands, notifications, calls, store };
}

const toolByName = (tools: RegisteredTool[], name: string) => {
  const t = tools.find((x) => x.metadata.name === name);
  assert.ok(t, `missing ${name}`);
  return t;
};
const ctx = (abortSignal?: AbortSignal) => ({ toolCallId: "t", messages: [] as [], context: {} as Record<string, never>, ...(abortSignal ? { abortSignal } : {}) });
const settle = () => new Promise<void>((r) => setImmediate(r));

describe("createTaskModule", () => {
  it("declares confirmation cards, Skill/reminder instructions, and frozen tool metadata", async () => {
    let status = async () => ({ available: true, registered: true, running: true, todoistPlanningAvailable: false });
    const { store, tools, commands } = setup({ get: async (id) => ({ ok: true, value: id === "reminder" ? taskRecord({ arrangement: reminder }) : taskRecord() }) });
    const host = createModuleHost([createTaskModule(store, {
      automationStatus: () => status(), arrangementDestination: () => "飞书群",
      schedulableSkills: [{ id: "brief", hash: "h1", description: "d".repeat(100) }],
    })], { notify() {} });
    try {
      assert.deepEqual(tools.map((t) => [t.metadata.name, t.metadata.risk, t.metadata.idempotent]), [
        ["task_read", "read", true],
        ["task_write", "write", false],
      ]);
      assert.ok(commands.has("task"));
      const card = (name: string, input: unknown) => host.toolPermissions.get(name)!.confirmation!({ toolName: name, input } as Parameters<NonNullable<ToolPermissionFacts["confirmation"]>>[0]);
      assert.equal(card("task_write", { action: "create", prompt: "x", runAt: "2026-09-12T01:00:00.000Z" }), undefined);
      const skill = { kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: "brief", skillHash: "h1" };
      assert.match(String(await card("task_write", { action: "create", prompt: "x", runAt: "2026-09-12T01:00:00.000Z", arrangement: skill })), /飞书群.*已注册且正在运行/s);
      status = async () => { throw new Error("down"); };
      assert.match(String(await card("task_write", { action: "create", prompt: "x", runAt: "2026-09-12T01:00:00.000Z", arrangement: skill })), /尚未注册.*Error: down/s);
      const cancelled = await card("task_write", { action: "cancel", id: "reminder" });
      assert.equal(typeof cancelled === "object" && cancelled !== null && "reminder" in cancelled && cancelled.reminder.action === "cancel", true);
      assert.equal(card("task_read", { action: "list" }), undefined);
      assert.ok(host.instructions("task").endsWith(`Available schedule Skills: ${JSON.stringify([{ id: "brief", hash: "h1", description: "d".repeat(80) }])}`));
    } finally { host.dispose(); }
  });

  it("validates Skill pins, reminder arrangements, Todoist availability, RSS rejection, and post-save setup", async () => {
    const skillArr = { kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: "brief", skillHash: "a".repeat(64) } as const;
    for (const action of ["create", "repeat_create"] as const) {
      const input = action === "create"
        ? { action, prompt: "p", runAt: "2099-01-01T00:00:00Z", arrangement: skillArr }
        : { action, prompt: "p", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" } as const, arrangement: skillArr };
      const unavail = setup();
      assert.equal((await toolByName(unavail.tools, "task_write").tool.execute!(input, ctx()) as { ok: boolean }).ok, false);
      assert.equal(unavail.calls.length, 0);
      const ok = setup({ create: async (v) => ({ ok: true, value: taskRecord({ arrangement: v.arrangement! }) }), createRecurring: async (v) => ({ ok: true, value: recurringRecord({ arrangement: v.arrangement! }) }) }, {
        checkSkillArrangement: async () => ({ ok: true, value: null }),
      });
      assert.equal((await toolByName(ok.tools, "task_write").tool.execute!(input, ctx()) as { ok: boolean }).ok, true);
      const stale = setup({}, { checkSkillArrangement: async () => ({ ok: false, error: { code: "SKILL_CHANGED", message: "stale" } }) });
      assert.equal((await toolByName(stale.tools, "task_write").tool.execute!(input, ctx()) as { ok: boolean }).ok, false);
    }

    const clock = { now: new Date("2026-09-11T01:00:00.000Z"), timeZone: "Asia/Shanghai" };
    const rem = setup({
      create: async (i) => ({ ok: true, value: taskRecord({ prompt: i.prompt, arrangement: i.arrangement! }) }),
      createRecurring: async (i) => ({ ok: true, value: recurringRecord({ prompt: i.prompt, arrangement: i.arrangement! }) }),
    }, { now: () => clock.now, timeZone: clock.timeZone, afterArrangementSaved: async () => ({ enabled: true, ready: true }) });
    const r1 = await toolByName(rem.tools, "task_write").tool.execute!({ action: "create", prompt: "喝水", runAt: "2026-09-12T01:00:00Z", arrangement: reminder }, ctx()) as { readback: string };
    assert.equal(r1.readback, reminderReadback("schedule", { prompt: "喝水", runAt: "2026-09-12T01:00:00Z", clock }));
    const r2 = await toolByName(rem.tools, "task_write").tool.execute!({ action: "repeat_create", prompt: "喝水", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" }, arrangement: reminder }, ctx()) as { readback: string };
    assert.equal(r2.readback, "已定：每天 9:00 提醒喝水");

    // Todoist unavailable / check fails -> rejected before store write; RSS / invalid fields rejected
    for (const opts of [{}, { todoistPlanning: { available: true, check: async () => false } }, { todoistPlanning: { available: false, check: async () => { throw new Error("down"); } } }]) {
      const fx = setup({}, opts);
      const res = await toolByName(fx.tools, "task_write").tool.execute!({ action: "create", prompt: "d", runAt: "2026-09-12T01:00:00Z", arrangement: todoist }, ctx()) as { ok: boolean };
      assert.equal(res.ok, false); assert.equal(fx.calls.length, 0);
    }
    const rssFx = setup({}, { todoistPlanning: { available: true } });
    for (const bad of [{ kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 }, { ...reminder, source: "todoist-planning" }, { ...reminder, allowShell: true }]) {
      assert.equal((await toolByName(rssFx.tools, "task_write").tool.execute!({ action: "create", prompt: "x", runAt: "2026-09-12T01:00:00Z", arrangement: bad }, ctx()) as { ok: boolean }).ok, false);
    }
    assert.equal(rssFx.calls.length, 0);

    // Service setup runs after commit; failure keeps warning without rolling back; reschedule checks readiness only
    const failSvc = setup({}, { afterArrangementSaved: async () => { throw new Error("launchd unavailable"); } });
    const saved = await toolByName(failSvc.tools, "task_write").tool.execute!({ action: "create", prompt: "喝水", runAt: "2026-09-12T01:00:00Z", arrangement: reminder }, ctx()) as { ok: boolean; service: { enabled: boolean; message?: string } };
    assert.equal(saved.ok, true); assert.equal(saved.service.enabled, false);
    assert.match(saved.service.message ?? "", /launchd unavailable/);

    let checks = 0; let enables = 0;
    const statusFx = setup({
      reschedule: async () => ({ ok: true, value: taskRecord({ arrangement: reminder }) }),
      resumeRecurring: async () => ({ ok: true, value: recurringRecord({ arrangement: reminder }) }),
    }, { afterArrangementSaved: async () => { enables++; return { enabled: true }; }, backgroundStatus: async () => { checks++; return { ready: false }; } });
    await toolByName(statusFx.tools, "task_write").tool.execute!({ action: "reschedule", id: "task-1", runAt: "2026-09-12T01:00:00Z" }, ctx());
    await toolByName(statusFx.tools, "task_write").tool.execute!({ action: "repeat_resume", id: "repeat-1" }, ctx());
    assert.equal(checks, 2); assert.equal(enables, 0);

    // Cancellation before save aborts; cancellation after save still settles service setup
    const beforeAc = new AbortController();
    const cancelBefore = setup({}, { todoistPlanning: { available: false, check: async () => { beforeAc.abort(new Error("stop")); return true; } } });
    await assert.rejects(toolByName(cancelBefore.tools, "task_write").tool.execute!({ action: "create", prompt: "d", runAt: "2026-09-12T01:00:00Z", arrangement: todoist }, ctx(beforeAc.signal)) as Promise<unknown>, /stop/);
    assert.equal(cancelBefore.calls.length, 0);
  });

  it("routes task & recurring tools through store and validates flat action schemas", async () => {
    const signal = new AbortController().signal;
    const { tools, calls } = setup();
    await toolByName(tools, "task_write").tool.execute!({ action: "create", prompt: "p", runAt: "2026-09-12T01:00:00+00:00" }, ctx(signal));
    await toolByName(tools, "task_read").tool.execute!({ action: "list", inbox: true }, ctx(signal));
    await toolByName(tools, "task_read").tool.execute!({ action: "get", id: "task-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "cancel", id: "task-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "reschedule", id: "task-1", runAt: "2026-09-13T09:00:00+08:00" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "ack", id: "task-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "repeat_create", prompt: "p", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" } }, ctx(signal));
    await toolByName(tools, "task_read").tool.execute!({ action: "repeat_list", status: "paused", limit: 5 }, ctx(signal));
    await toolByName(tools, "task_read").tool.execute!({ action: "repeat_get", id: "repeat-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "repeat_pause", id: "repeat-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "repeat_resume", id: "repeat-1" }, ctx(signal));
    await toolByName(tools, "task_write").tool.execute!({ action: "repeat_cancel", id: "repeat-1" }, ctx(signal));
    assert.deepEqual(calls.map((c) => c.method), [
      "create", "list", "get", "cancel", "reschedule", "acknowledge",
      "createRecurring", "listRecurring", "getRecurring", "pauseRecurring", "resumeRecurring", "cancelRecurring",
    ]);
    const readSchema = toolByName(tools, "task_read").tool.inputSchema as unknown as { safeParse(v: unknown): { success: boolean } };
    const writeSchema = toolByName(tools, "task_write").tool.inputSchema as unknown as { safeParse(v: unknown): { success: boolean } };
    assert.equal(readSchema.safeParse({ action: "list", status: "pending" }).success, true);
    assert.equal(readSchema.safeParse({ action: "list", status: "paused" }).success, false);
    assert.equal(readSchema.safeParse({ action: "list", id: "task-1" }).success, false);
    assert.equal(readSchema.safeParse({ action: "repeat_list", status: "active" }).success, true);
    assert.equal(readSchema.safeParse({ action: "repeat_list", status: "pending" }).success, false);
    assert.equal(readSchema.safeParse({ action: "repeat_list", inbox: true }).success, false);
    assert.equal(readSchema.safeParse({ action: "get" }).success, false);
    assert.equal(readSchema.safeParse({ action: "get", id: "t1", limit: 1 }).success, false);
    assert.equal(readSchema.safeParse({ action: "repeat_get", id: "r1", status: "active" }).success, false);
    assert.equal(writeSchema.safeParse({ action: "repeat_create", prompt: "w", recurrence: { kind: "weekly", weekday: 1, time: "09:00", utcOffset: "+08:00" } }).success, true);
    assert.equal(writeSchema.safeParse({ action: "repeat_create", prompt: "w", recurrence: { kind: "weekly", weekday: 8, time: "09:00", utcOffset: "+08:00" } }).success, false);
    assert.equal(writeSchema.safeParse({ action: "create", prompt: "p", runAt: "2026-09-12T01:00:00Z", id: "t1" }).success, false);
    assert.equal(writeSchema.safeParse({ action: "create", prompt: "p", runAt: "2026-09-12T01:00:00Z", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" } }).success, false);
    assert.equal(writeSchema.safeParse({ action: "repeat_create", prompt: "p", runAt: "2026-09-12T01:00:00Z", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" } }).success, false);
    assert.equal(writeSchema.safeParse({ action: "reschedule", id: "t1" }).success, false);
    assert.equal(writeSchema.safeParse({ action: "reschedule", id: "t1", runAt: "2026-09-12T01:00:00Z", prompt: "x" }).success, false);
    assert.equal(writeSchema.safeParse({ action: "cancel", id: "t1", runAt: "2026-09-12T01:00:00Z" }).success, false);
    assert.equal(writeSchema.safeParse({ action: "ack" }).success, false);
  });

  it("handles /task and /task repeat commands, errors, reschedule confirmation, and malformed syntax", async () => {
    const fx = setup();
    const cmd = fx.commands.get("task")!;
    await cmd.execute("create 2026-09-12T09:00:00+08:00 plan");
    await cmd.execute("list pending");
    await cmd.execute("show task-1");
    await cmd.execute("inbox");
    await cmd.execute("ack task-1");
    await cmd.execute("cancel task-1");
    await cmd.execute("reschedule task-1 2026-09-13T09:00:00+08:00");
    await cmd.execute("repeat create daily 09:00 +08:00 prepare");
    await cmd.execute("repeat create weekly 1 10:30 -05:00 plan");
    await cmd.execute("repeat list paused");
    await cmd.execute("repeat show repeat-1");
    await cmd.execute("repeat pause repeat-1");
    await cmd.execute("repeat resume repeat-1");
    await cmd.execute("repeat cancel repeat-1");
    assert.match(fx.notifications[0] ?? "", /^Task created:/);
    assert.match(fx.notifications[6] ?? "", /previous runAt \(observed\).*new runAt/);
    assert.match(fx.notifications[10] ?? "", /Latest task: task-latest/);

    const prompt = formatTaskRescheduleConfirmation({ id: "task-1", runAt: "2026-09-13T09:00:00+08:00" }, { ok: true, value: taskRecord() });
    assert.match(prompt, /Tool: task_write \(reschedule\)/);
    assert.match(prompt, /store rechecks task status under its lock/);

    const bad = setup();
    const bCmd = bad.commands.get("task")!;
    for (const args of ["", "list nope", "ack", "reschedule task-1"]) bCmd.execute(args);
    for (const args of ["repeat", "repeat create weekly x 10:00 +08:00 p", "repeat list nope"]) bCmd.execute(args);
    assert.deepEqual(bad.notifications, [
      TASK_COMMAND_USAGE, TASK_COMMAND_USAGE, TASK_COMMAND_USAGE, TASK_COMMAND_USAGE,
      TASK_REPEAT_COMMAND_USAGE, TASK_REPEAT_COMMAND_USAGE, TASK_REPEAT_COMMAND_USAGE,
    ]);
    assert.equal(bad.calls.length, 0);

    let finish!: (r: TaskStoreResult<TaskRecordV4>) => void;
    const pendingFx = setup({ get: async () => new Promise<TaskStoreResult<TaskRecordV4>>((r) => { finish = r; }) });
    const exec = pendingFx.commands.get("task")!.execute("show task-1");
    await settle(); assert.deepEqual(pendingFx.notifications, []);
    finish({ ok: false, error: { code: "READ_FAILED", message: "disk" } });
    await exec;
    assert.deepEqual(pendingFx.notifications, ["READ_FAILED: disk"]);
  });
});
