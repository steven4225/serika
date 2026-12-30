import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantController,
  createRuntimeApp,
  createTaskStore,
  type ContextDiagnostics,
  type TaskRecordV4,
} from "@serika/assistant";
import { createTaskDesktopNotifier } from "@serika/assistant/testing";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RuntimeBridge, TeeOutput } from "../../main/runtime-bridge.js";
import {
  createSavedTaskNoticeReader,
  createTaskNoticeDismissals,
  readSavedTaskNotice,
} from "../../shared/ui-contract.js";
import type { ExecutionRunRecord, RendererApi } from "../../shared/ui-contract.js";
import { sanitizeWorkTaskInput, workTaskPhase, type WorkTask, type WorkTaskContinuation, type WorkTaskPhase } from "../../shared/work-tasks.js";
import { ApprovalCard } from "./approval.js";
import { createAndStartTask } from "./create-task.js";
import { recipeUsePrompt } from "./skills-panel.js";
import {
  inboxPrimaryLine,
  presentHomeTaskItem,
  presentReminderConfirmation,
  presentReminderReply,
  reminderRows,
  reminderSpeechLine,
  scheduleStatusLabel,
  type ReminderSpeechClock,
} from "./reminder-copy.js";
import {
  ContinuationSummary,
  CurrentTask,
  ReminderHome,
  SavedTaskNoticeView,
  TASK_TEMPLATES,
  WorkTasksPanel,
  isTaskRun,
  readTaskSelection,
  restoredTaskId,
  saveTaskSelection,
  selectCurrentTask,
  taskActions,
  taskFormAcceptance,
  taskNextAction,
  taskRecoveryGuidance,
  taskResultPresentation,
  taskSelectionKey,
  taskVerificationSummary,
  unreconciledRuns,
  type WorkTaskView,
} from "./work-tasks.js";

const baseTask: WorkTask = {
  id: "task", revision: 3, threadId: "thread", goal: "写计划", constraints: [],
  acceptance: [{ id: "human", description: "可执行", method: "human", verification: { kind: "human" }, required: true, status: "not_run", evidenceRefs: [], note: null }],
  kind: "work", status: "pending", effectReviewRequired: false, acceptanceOpen: false,
  runIds: ["run"], delivery: null, reconciliations: [], createdAt: "2026-10-03T00:00:00Z", updatedAt: "2026-10-03T00:00:00Z",
};

function asPhase(phase: WorkTaskPhase): WorkTask {
  return {
    ...baseTask,
    status: phase === "running" || phase === "completed" || phase === "cancelled" ? phase : "pending",
    effectReviewRequired: phase === "needs_review",
    acceptanceOpen: phase === "awaiting_acceptance",
    runIds: phase === "ready" ? [] : ["run"],
  };
}

function mkView(task: WorkTask | null, overrides: Partial<WorkTaskView> = {}): WorkTaskView {
  const noOp = async () => false;
  return {
    tasks: task ? [task] : [], task, enabled: true, loading: false, error: null, notice: null, locked: false, acting: false,
    draftReady: true, draftError: null, draftSaving: false, flushDrafts: async () => {}, creationDraft: null, setCreationDraft: () => {},
    composerTaskId: null, setComposerTaskId: () => {}, clearInstruction: () => {}, reloadDrafts: () => {}, retryDrafts: () => {},
    instruction: "", setInstruction: () => {}, select: () => {}, reread: () => {},
    create: noOp, run: noOp, deliver: noOp, accept: noOp, reconcile: noOp, cancel: noOp, rework: noOp, ...overrides,
  };
}

describe("work task UI controls, data projections, creation atomicity, and continuation diagnostics", () => {
  it("enforces phase-gated actions, unknown reconciliation locks, form contracts, and createAndStartTask ordering", async () => {
    const draftHtml = renderToStaticMarkup(createElement(WorkTasksPanel, {
      view: mkView(null, { creationDraft: { goal: "整理来源", constraints: "保留原文", artifacts: "report.md", human: "准确", commands: "node check.mjs", testCwd: "proj", template: "document" } }),
      onRun: () => {},
    }));
    assert.match(draftHtml, /整理来源[\s\S]*创建任务，不执行[\s\S]*任务草稿已保存/);

    const reviewHtml = renderToStaticMarkup(createElement(WorkTasksPanel, { view: mkView(asPhase("needs_review")), onRun: () => {} }));
    assert.match(reviewHtml, /阅读最新回执[\s\S]*disabled="">记录核对，回到暂停[\s\S]*disabled="">记录核对并取消/);
    assert.doesNotMatch(reviewHtml, /取消此任务|<button[^>]*>开始下一轮/);

    const acceptHtml = renderToStaticMarkup(createElement(WorkTasksPanel, {
      view: mkView({ ...asPhase("awaiting_acceptance"), delivery: { summary: "计划", artifactRefs: [], evidence: [], unresolved: [] } }, { locked: true, loading: true, error: "文件坏了" }),
      onRun: () => {},
    }));
    assert.match(acceptHtml, /旧内容，操作已停用[\s\S]*disabled="">通过此项/);

    assert.match(renderToStaticMarkup(createElement(CurrentTask, { view: mkView(asPhase("paused")), onOpen: () => {} })), /本轮结束 · 未验收[\s\S]*检查产物并交付/);
    assert.match(renderToStaticMarkup(createElement(CurrentTask, { view: mkView(asPhase("running")), onOpen: () => {}, compact: true })), /正在执行[\s\S]*查看任务/);

    assert.equal(restoredTaskId([{ ...asPhase("completed"), id: "old" }, { ...asPhase("needs_review"), id: "unk" }], "old"), "unk");
    const criteria = taskFormAcceptance("report.md", "内容可用", "pnpm test", "project");
    assert.equal(sanitizeWorkTaskInput("createWorkTask", { goal: "Deliver", acceptance: criteria }).ok, true);
    const revTask: WorkTask = { ...asPhase("awaiting_acceptance"), acceptance: criteria.map((c) => ({ ...c, status: c.method === "automatic" ? "passed" : "not_run", evidenceRefs: [], note: null })) };
    assert.equal(taskVerificationSummary(revTask), "程序检查通过 · 等待你审核");
    assert.deepEqual(taskActions(asPhase("needs_review")), { run: false, delivery: false, accept: false, rework: false, reconcile: true, cancel: false });
    assert.equal(workTaskPhase(selectCurrentTask([asPhase("completed"), asPhase("needs_review")])!), "needs_review");
    assert.match(taskNextAction(asPhase("needs_review")), /先核对/);
    assert.equal(TASK_TEMPLATES.maintain.draft.artifacts, "work-plan.md");

    const selMap = new Map<string, string>();
    const selStore = { getItem: (k: string) => selMap.get(k) ?? null, setItem: (k: string, v: string) => { selMap.set(k, v); }, removeItem: (k: string) => { selMap.delete(k); } };
    const idKey = taskSelectionKey({ configPath: "/c", workspaceRoot: "/w", threadId: "a", directory: "/d" })!;
    saveTaskSelection(selStore, idKey, "t-20");
    assert.equal(readTaskSelection(selStore, idKey), "t-20");
    assert.equal(readTaskSelection(selStore, taskSelectionKey({ configPath: "/c", workspaceRoot: "/other", threadId: "a", directory: "/d" })!), null);

    const runRec = { runId: "run", workTaskId: "task", threadId: "thread", phase: "primary", tools: [{ status: "unknown" }] } as ExecutionRunRecord;
    const reconciled = { ...asPhase("paused"), reconciliations: [{ id: "r1", runId: "run", actor: "human" as const, observedOutcome: "not_applied" as const, decision: "continue" as const, note: "checked", confirmedAt: "2026-10-03T00:00:00Z" }] };
    assert.equal(unreconciledRuns([runRec], [reconciled]).length, 0);
    assert.equal(isTaskRun(reconciled, { ...runRec, phase: "consolidation" }), false);

    const order: string[] = [];
    const opStore = { getItem: (k: string) => selMap.get(k) ?? null, setItem: (k: string, v: string) => { selMap.set(k, v); }, removeItem: (k: string) => { selMap.delete(k); } };
    const scope = { workspaceRoot: "/w", directory: "/d", threadId: "thread" };
    let failBind = true;
    const opIds: string[] = [];
    const api: Pick<RendererApi, "createWorkTask" | "saveTaskDraft" | "runWorkTask"> = {
      createWorkTask: async (inArg) => {
        opIds.push(inArg.operationId!);
        order.push("create");
        return { ok: true, value: { id: "t1", revision: 1, threadId: "thread" } as WorkTask };
      },
      saveTaskDraft: async () => {
        if (failBind) throw new Error("bind failed");
        order.push("bind");
      },
      runWorkTask: async () => {
        order.push("start");
        return { ok: true, runId: "r1" };
      },
    };
    await assert.rejects(createAndStartTask(api, opStore, scope, "goal", () => order.push("attach")), /bind failed/);
    failBind = false;
    assert.deepEqual(await createAndStartTask(api, opStore, scope, "goal", () => order.push("attach")), { kind: "started" });
    assert.equal(opIds[0], opIds[1]);
    assert.deepEqual(order, ["create", "create", "bind", "attach", "start"]);
  });

  it("separates continuation compaction sources across live Runs vs restart/ordinary chat", async () => {
    const contData: WorkTaskContinuation = {
      taskId: "task", revision: 2, receiptUnavailable: false, requiresReview: true,
      previousDelivery: { summary: "旧计划", artifactRefs: ["plan.md"], unresolved: ["待核验"], truncated: false },
      latestRun: { runId: "latest", status: "interrupted", conclusion: "已修改", conclusionTruncated: false, tools: [{ toolCallId: "e", toolName: "edit_file", status: "unknown", path: "plan.md" }], toolsTruncated: false },
    };
    const diag = {
      latestValidCompaction: { id: "hist" },
      lastPreparationSource: { messageId: "u", workTaskId: "task", runId: "latest" },
      lastPreparation: { at: "now", outcome: "reused", compactionId: "hist", estimatedInputTokens: 2000, error: null },
    } as ContextDiagnostics;
    assert.match(renderToStaticMarkup(createElement(ContinuationSummary, { task: { ...baseTask, runIds: ["latest"] }, data: contData, diagnostics: diag, onRun: () => {} })), /复用了已有压缩记录/);
    assert.doesNotMatch(renderToStaticMarkup(createElement(ContinuationSummary, { task: { ...baseTask, runIds: ["latest"] }, data: contData, diagnostics: { ...diag, lastPreparationSource: null }, onRun: () => {} })), /复用了已有压缩记录/);
    assert.match(taskRecoveryGuidance({ ...asPhase("paused"), effectReviewRequired: true }, contData) ?? "", /先核对实际效果/);

    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-cont-panel-")));
    let bridge: RuntimeBridge | undefined;
    try {
      await mkdir(join(root, "workspace"));
      await mkdir(join(root, "transcripts"));
      await writeFile(join(root, "config.json"), JSON.stringify({ version: 2, authorizedDirectories: [{ path: join(root, "workspace"), access: "readwrite" }], modules: {} }));
      const open = async () => {
        const model = new MockLanguageModelV3({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: "ok" }, { type: "text-end", id: "a" }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } }] }) }) });
        const out = new TeeOutput(() => {});
        const app = await createRuntimeApp({ directory: join(root, "transcripts"), assistant: { dataDirectory: join(dirname(join(root, "config.json")), "workspace/.runloom"), threadId: "p-th", configPath: join(root, "config.json") }, modelAlias: "mock", model, output: out, env: {}, cwd: root });
        const ctrl = createAssistantController(app);
        out.attach(ctrl);
        return new RuntimeBridge(app, ctrl, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, out, () => {});
      };
      bridge = await open();
      const c = await bridge.createWorkTask({ goal: "下一步", acceptance: [baseTask.acceptance[0]!] });
      assert.ok(c.ok);
      await bridge.runWorkTask({ id: c.value.id, expectedRevision: 1 });
      while (bridge.snapshot().state.kind !== "idle") await delay(10);
      const p = await bridge.getWorkTask(c.value.id);
      const cont = await bridge.getWorkTaskContinuation({ id: c.value.id, expectedRevision: p.ok ? p.value.revision : 2 });
      const ctx1 = await bridge.getContextDiagnostics();
      assert.ok(p.ok && cont.ok && ctx1.ok);
      assert.match(renderToStaticMarkup(createElement(ContinuationSummary, { task: p.value, data: cont.value, diagnostics: ctx1.value, onRun: () => {} })), /本次未使用摘要压缩/);
      await bridge.shutdown();
      bridge = await open();
      const ctx2 = await bridge.getContextDiagnostics();
      assert.ok(ctx2.ok);
      assert.match(renderToStaticMarkup(createElement(ContinuationSummary, { task: p.value, data: cont.value, diagnostics: ctx2.value, onRun: () => {} })), /没有与此任务最新 Run 对得上的准备结果/);
    } finally {
      await bridge?.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("saved task notice banner, reminder copy, inbox presentation, and Beijing midnight boundary", () => {
  it("guards banner privacy/dismissals, false-success reminder copy, and Beijing midnight 今天/明天 15:00 scheduling", async (t) => {
    const saved = (ov: Partial<TaskRecordV4> = {}): TaskRecordV4 => ({
      id: "task-water", prompt: "内部", status: "completed", acknowledgedAt: null, notification: null,
      runAt: "2026-10-11T11:59:00Z", finishedAt: "2026-10-11T12:00:00Z", resultText: "该喝水了。",
      arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 }, ...ov,
    }) as TaskRecordV4;
    const port = (items: TaskRecordV4[]): Pick<RendererApi, "getTaskInbox" | "getScheduledTask"> => ({
      getTaskInbox: async () => ({ ok: true, value: { tasks: items.map((x) => ({ ...x, promptPreview: x.prompt, resultPreview: "cache" })), truncated: false } }),
      getScheduledTask: async (id) => ({ ok: true, value: items.find((x) => x.id === id)! }),
    });

    const cur = saved();
    assert.equal(await readSavedTaskNotice(port([saved({ id: "old", finishedAt: "2026-10-11T10:00:00Z" }), cur])), cur);
    const rssSilent = saved({
      id: "rss-silent", finishedAt: "2026-10-11T13:00:00Z", execution: "deterministic", notification: null,
      arrangement: { kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 },
    });
    const rssFailed = saved({
      id: "rss-failed", status: "pending", finishedAt: "2026-10-11T14:00:00Z", error: { code: "RSS_FETCH_FAILED", message: "down" },
      arrangement: { kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 },
    });
    const rssPartial = saved({
      id: "rss-partial", finishedAt: "2026-10-11T14:30:00Z", execution: "deterministic",
      notification: { status: "pending", attempts: 0, nextAttemptAt: "2026-10-11T14:30:00Z", error: null },
      arrangement: { kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 },
    });
    assert.equal(await readSavedTaskNotice(port([cur, rssSilent])), cur);
    assert.equal(await readSavedTaskNotice(port([cur, rssSilent, rssFailed])), rssFailed);
    assert.equal(await readSavedTaskNotice(port([cur, rssSilent, rssPartial])), rssPartial);
    const promptText = recipeUsePrompt({ id: "build-check" }, { description: "运行构建检查" });
    assert.match(promptText, /运行构建检查/);
    assert.match(promptText, /build-check/);
    assert.doesNotMatch(promptText, /[0-9a-f]{32,}|recipe_list|recipe_run/);
    const failNotif = saved({ notification: { status: "failed", attempts: 1, submittedAt: null, error: { code: "ERR", message: "secret" } } as never });
    const bannerHtml = renderToStaticMarkup(createElement(SavedTaskNoticeView, { task: failNotif, onOpen() {}, onDismiss() {} }));
    assert.match(bannerHtml, /系统通知.*失败[\s\S]*打开系统通知设置/);
    assert.doesNotMatch(bannerHtml, /secret|task-water/);

    const storeMap = new Map<string, string>();
    const disA = createTaskNoticeDismissals({ getItem: (k) => storeMap.get(k) ?? null, setItem: (k, v) => { storeMap.set(k, v); } }, "/ws-a");
    disA.dismiss(cur);
    assert.equal(await readSavedTaskNotice(port([cur]), disA.has), null);
    assert.equal(createTaskNoticeDismissals({ getItem: (k) => storeMap.get(k) ?? null, setItem: () => {} }, "/ws-b").has(cur), false);

    let finishRead!: (r: TaskRecordV4) => void;
    const published: unknown[] = [];
    const reader = createSavedTaskNoticeReader(
      {
        getTaskInbox: port([cur]).getTaskInbox,
        getScheduledTask: () =>
          new Promise((r) => {
            finishRead = async () => ({ ok: true, value: cur });
            r({ ok: true, value: cur });
          }),
      },
      (v) => published.push(v),
      () => {},
    );
    reader.dispose();
    await reader.refresh();
    void finishRead;

    let script = "";
    await createTaskDesktopNotifier(() => {}, { platform: "darwin", submit: async (s) => { script = s; } })(cur);
    assert.match(script, /提醒已到，详情在收件箱[\s\S]*提醒时间到了/);
    assert.doesNotMatch(script, /该喝水了|task-water/);

    const clock: ReminderSpeechClock = { now: new Date("2026-10-10T04:00:00Z"), timeZone: "Asia/Shanghai" };
    assert.equal(scheduleStatusLabel("scheduled", "2026-10-10T01:00:00Z", clock.now, "reminder"), "已到点，尚未执行");
    assert.equal(reminderSpeechLine("已定：明天 9:00 开会 scheduled"), "已定：明天 9:00 开会");
    assert.doesNotMatch(presentReminderReply("已定：喝水\n后台当前不可用", { toolName: "task_write", inputAction: "create", status: "ok", reminder: { readback: "已定：喝水\n后台当前不可用", backgroundReady: false } }).primary, /已定/);
    assert.match(presentReminderConfirmation({ reminder: { action: "save", time: "9:00", repeat: "每天", subject: "喝水" } })?.title ?? "", /设置提醒：每天 9:00 喝水/);
    assert.equal(reminderRows({ scheduled: [{ id: "w", promptPreview: "喝水", status: "scheduled", runAt: "2026-10-10T01:00:00Z", arrangement: { kind: "reminder" } }], recurring: [] }, clock).rows[0]?.status, "已到点，尚未执行");
    assert.doesNotMatch(presentHomeTaskItem({ text: "x", task: { status: "scheduled", id: "task-w", prompt: "喝水", runAt: "2026-10-11T01:00:00Z", detail: null } }, clock).primary, /task-w|scheduled/);
    assert.equal(inboxPrimaryLine({ promptPreview: "喝水", status: "completed", runAt: "2026-10-11T01:00:00Z", finishedAt: "2026-10-11T01:00:05Z", arrangement: { kind: "reminder" } }, clock).status, "执行结束");
    assert.doesNotMatch(renderToStaticMarkup(createElement(ReminderHome, { rows: [{ id: "task-w", subject: "喝水", when: "每天 9:00", status: "重复", kind: "recurring", canCancel: true }], other: 0, truncated: false, loading: false, error: "", pendingCancel: null, working: false, onCancel() {}, onConfirmCancel() {}, onDismissCancel() {} })), /task-w/);
    const renderRemHome = (error: string) => renderToStaticMarkup(createElement(ReminderHome, { rows: [{ id: "task-w", subject: "喝水", when: "每天 9:00", status: "重复", kind: "recurring", canCancel: true }], other: 0, truncated: false, loading: false, error, pendingCancel: null, working: false, onCancel() {}, onConfirmCancel() {}, onDismissCancel() {} }));
    const remCancelErr = renderRemHome("取消没有完成：连接断开");
    assert.match(remCancelErr, /<p class="error" role="alert">取消没有完成：连接断开<\/p>/);
    assert.doesNotMatch(remCancelErr, /读取失败不代表没有提醒|。。/);
    const remReadErr = renderRemHome("提醒读取失败，不代表没有提醒。请稍后重试。");
    assert.match(remReadErr, /<p class="error" role="alert">提醒读取失败，不代表没有提醒。请稍后重试。<\/p>/);
    assert.doesNotMatch(remReadErr, /。。/);
    assert.equal(taskResultPresentation(saved({ arrangement: { kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: "brief", skillHash: "a".repeat(64) } })).kind, "Skill brief");

    const prevTZ = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-12T16:30:00.000Z") });
    const root = await mkdtemp(join(tmpdir(), "serika-midnight-"));
    try {
      for (const [rel, expRunAt] of [["今天", "2026-10-13T07:00:00.000Z"], ["明天", "2026-10-14T07:00:00.000Z"]] as const) {
        const ws = join(root, rel);
        await mkdir(ws);
        const cfg = join(root, `${rel}.json`);
        await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true } } }));
        let calls = 0;
        const model = new MockLanguageModelV3({
          doStream: async ({ prompt }) => {
            calls += 1;
            const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
            if (calls > 1) return { stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage }] }) };
            const m = /The current local time is (\d{4}-\d{2}-\d{2})T[^ ]+([+-]\d{2}:\d{2})/.exec(JSON.stringify(prompt))!;
            const d = new Date(`${m[1]}T00:00:00Z`);
            if (rel === "明天") d.setUTCDate(d.getUTCDate() + 1);
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "stream-start", warnings: [] },
                  { type: "tool-call", toolCallId: "mc", toolName: "task_write", input: JSON.stringify({ action: "create", prompt: "开会", runAt: `${d.toISOString().slice(0, 10)}T15:00:00${m[2]}`, arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } }) },
                  { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
                ],
              }),
            };
          },
        });
        const out = new PassThrough();
        const app = await createRuntimeApp({ directory: join(root, `tr-${rel}`), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "m", configPath: cfg }, modelAlias: "mock", model, output: out, env: {}, cwd: root });
        const ctrl = createAssistantController(app);
        out.on("data", (c: Buffer) => ctrl.recordOutput(c.toString()));
        try {
          await ctrl.run(`${rel}下午3点提醒我开会`);
          for (let i = 0; i < 300 && !ctrl.getSnapshot().pendingApproval?.preview.includes("时间："); i += 1) await delay(10);
          const appr = ctrl.getSnapshot().pendingApproval!;
          assert.match(renderToStaticMarkup(createElement(ApprovalCard, { approval: appr, deciding: false, onDecision: () => {} })), new RegExp(`设置提醒：${rel} 15:00 开会`));
          ctrl.confirm({ approvalId: appr.approvalId, decision: "allow" });
          for (let i = 0; i < 300 && ctrl.getSnapshot().state.kind !== "idle"; i += 1) await delay(10);
          assert.equal((await readFile(join(ws, ".runloom/tasks.json"), "utf8")).includes(expRunAt), true);
        } finally {
          await ctrl.shutdown();
        }
      }
    } finally {
      t.mock.timers.reset();
      if (prevTZ === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTZ;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
