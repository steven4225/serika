import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { AgentEvent, RunResult } from "@serika/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  canSubmitComposer,
  type AppInfo, type AssistantSteerRecord, type ExecutionRunRecord,
  type GetRunResponse, type MainToRenderer, type PendingApproval, type UiSnapshot,
} from "../../shared/ui-contract.js";
import {
  OUTPUT_MAX_CHARS,
  attentionKind,
  createRuntimeStore,
  headerStatus,
  initialRuntimeState,
  isMockModel,
  type RuntimeBridge,
  type RuntimeStore,
} from "./app/runtime-store.js";
import { ApprovalCard } from "./approval.js";
import { emptyLiveRun, finishRun, resultRow, rowsFromHistory, type ConversationRow, type ToolRow } from "./conversation.js";
import { SerikaPersona } from "./icons.js";
import { MessageContent, markdownUrl, parseMarkdownCallout, tokenizeCode } from "./markdown.js";
import {
  ErrorBanner,
  FailureAlert,
  PersonalConversation,
  PersonalPromptEditor,
  PersonalPromptOptions,
  PersonalTool,
  SteerStatus,
  compactWorkSummary,
  conversationTurns,
  presentFailure,
  toolPresentation,
  workSummary,
} from "./personal/conversation.js";
import { matchGlobalShortcut } from "./personal/settings.js";

const approval = (id: string): PendingApproval => ({
  approvalId: id, toolCallId: `call-${id}`, toolName: "write_file", input: { path: "a.txt" }, preview: "写入 a.txt",
});
const running = { kind: "running", runId: "run-1", phase: "primary" } as const;
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await flush();
  }
};
const snapshotOf = (fields: Partial<UiSnapshot>): UiSnapshot => ({
  state: { kind: "idle" }, canSubmit: true, canSteer: false, steers: [], pendingApproval: null, recentOutput: "",
  outputTruncated: false, toolActivity: [], lastPrimaryResult: null, resultTextTruncated: false, shellProgress: [], ...fields,
});
const result = (runId: string, status: RunResult["status"] = "completed"): RunResult => ({
  runId, threadId: "thread-1", status, text: "完成", steps: 1, usage: {} as RunResult["usage"],
});
const steer = (id: string, runId: string, status: AssistantSteerRecord["status"] = "accepted"): AssistantSteerRecord => ({
  id, runId, text: `补充 ${id}`, status, receivedAt: "2026-01-01T00:00:00Z",
});
const stepEvent = (runId: string, sequence: number): AgentEvent =>
  ({ type: "step.started", runId, sequence, occurredAt: "2026-01-01T00:00:00Z", data: { stepNumber: sequence } }) as unknown as AgentEvent;
const record = (runId: string, steers: AssistantSteerRecord[] = []): ExecutionRunRecord =>
  ({ runId, steers, tools: [] }) as unknown as ExecutionRunRecord;
const shellChunk = (toolCallId: string, sequence: number, text: string) =>
  ({ toolCallId, sequence, stream: "stdout" as const, text, truncated: false });

function recordErrors(store: RuntimeStore, errors: string[]) {
  let shown = store.getState().error;
  store.subscribe(() => {
    const next = store.getState().error;
    if (next !== shown) {
      shown = next;
      if (next !== null) errors.push(next);
    }
  });
}

function harness() {
  const calls: string[] = [];
  const pendingSnapshots: Array<{ resolve: (s: UiSnapshot) => void; reject: (e: unknown) => void }> = [];
  const runs = new Map<string, GetRunResponse | Error>();
  const errors: string[] = [];
  const bridge: RuntimeBridge = {
    snapshot: () => {
      calls.push("snapshot");
      return new Promise((resolve, reject) => {
        pendingSnapshots.push({ resolve, reject });
      });
    },
    getRun: async (runId) => {
      calls.push(`getRun:${runId}`);
      const res = runs.get(runId);
      if (res instanceof Error) throw res;
      return res ?? { ok: true, run: null };
    },
  };
  const store = createRuntimeStore({ bridge: () => bridge });
  recordErrors(store, errors);
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  return { store, calls, pendingSnapshots, runs, errors, notifications: () => notified };
}

describe("RuntimeStore state transitions, receipts, history pagination, and startup lifecycle", () => {
  it("handles initial state, output cap, approvals/Herdr, snapshots, Steer hydration, and Run event/receipt settlement", async () => {
    const h = harness();
    assert.equal(h.store.getState(), initialRuntimeState);
    assert.equal(h.store.latestPrimaryId(), null);

    const stopSub = h.store.subscribe(() => {});
    h.store.receive({ type: "state", state: running });
    assert.equal(h.store.getState().memoryRefresh, 0);
    h.store.receive({ type: "state", state: { kind: "idle" } });
    assert.deepEqual([h.store.getState().memoryRefresh, h.store.getState().contextRefresh, h.store.getState().taskRefresh], [1, 1, 1]);
    stopSub();

    h.store.receive({ type: "output", text: "x".repeat(OUTPUT_MAX_CHARS) });
    h.store.receive({ type: "output", text: "yz" });
    assert.equal(h.store.getState().output, `${"x".repeat(OUTPUT_MAX_CHARS - 2)}yz`);

    h.store.receive({ type: "approval", approval: approval("a") });
    h.store.receive({ type: "approval-cleared", approvalId: "stale" });
    assert.equal(h.store.getState().approval?.approvalId, "a");
    h.store.receive({ type: "approval-cleared", approvalId: "a" });
    assert.equal(h.store.getState().approval, null);

    const selection = {
      selectionId: "sel-1", toolCallId: "c-1",
      candidates: [{ candidateId: "cand", title: "Pi", status: "idle" as const, target: { authorizedDirectory: "/w", session: "s", paneId: "p", terminalId: "t" } }],
    };
    h.store.applySnapshot(snapshotOf({ state: running, pendingHerdrSelection: selection }));
    h.store.receive({ type: "herdr-selection-cleared", selectionId: "old" });
    assert.deepEqual(h.store.getState().herdrSelection, selection);
    h.store.receive({ type: "herdr-selection-cleared", selectionId: "sel-1" });
    assert.equal(h.store.getState().herdrSelection, null);

    h.store.applySnapshot(snapshotOf({
      state: running,
      toolActivity: [{ toolCallId: "t1", toolName: "shell_exec", status: "completed", summary: "", truncated: true }],
      shellProgress: [shellChunk("t1", 0, "hello")],
    }));
    assert.equal(h.store.getState().live.rows[0]?.kind === "tool" ? h.store.getState().live.rows[0].stdout : "", "hello");

    h.store.onRunEvent({ type: "event", phase: "primary", event: { type: "tool.call.requested", runId: "run-1", sequence: 1, occurredAt: "2026-01-01T00:00:00Z", data: { toolCallId: "missed", toolName: "read_file", input: { path: "a.txt" } } } as AgentEvent });
    h.store.onRunEvent({ type: "event", phase: "primary", event: { type: "message.delta", runId: "run-1", sequence: 2, occurredAt: "2026-01-01T00:00:00Z", data: { text: "streaming" } } as AgentEvent });
    h.store.applySnapshot(snapshotOf({ state: running, toolActivity: [{ toolCallId: "missed", toolName: "read_file", status: "completed", summary: "{}", truncated: false }] }));
    assert.equal(h.store.getState().live.streaming, "streaming");
    assert.equal(h.store.getState().live.rows.find((r) => r.kind === "tool" && r.toolCallId === "missed")?.status, "ok");

    assert.equal(h.store.onRunState(running, () => false), false);
    h.pendingSnapshots.at(-1)!.resolve(snapshotOf({ state: running, canSteer: true }));
    await flush();
    assert.equal(h.store.getState().canSteer, true);

    assert.equal(h.store.mergeSteer(steer("s1", "other")), false);
    assert.equal(h.store.mergeSteer(steer("s1", "run-1", "applied")), true);
    assert.equal(h.store.mergeSteer(steer("s1", "run-1", "accepted")), false);
    h.store.onRunSteer(steer("s2", "run-1"));
    assert.deepEqual(h.store.getState().steers.map((s) => s.id), ["s1", "s2"]);

    h.store.onRunShellProgress({ type: "shell-progress", phase: "primary", runId: "run-2", progress: shellChunk("sh", 0, "wrong") });
    h.store.onRunShellProgress({ type: "shell-progress", phase: "primary", runId: "run-1", progress: shellChunk("sh", 0, "ok") });
    assert.equal(h.store.getState().live.rows.some((r) => r.kind === "tool" && r.stdout === "ok"), true);

    const liveBeforeFinish = h.store.getState().live;
    h.runs.set("run-1", { ok: true, run: record("run-1", [steer("s1", "run-1", "applied")]) });
    h.store.finishPrimaryRun(result("run-1"));
    assert.deepEqual(h.store.getState().lastResult, resultRow(result("run-1")));
    assert.deepEqual(h.store.getState().live, { rows: finishRun(liveBeforeFinish, result("run-1")), streaming: "" });
    await flush();
    assert.equal(h.store.getState().finalRecord?.runId, "run-1");

    assert.equal(h.store.onRunState({ kind: "running", runId: null, phase: "primary" }, () => false), true);
    assert.equal(h.store.getState().live, emptyLiveRun);
    assert.equal(h.store.latestPrimaryId(), null);

    h.runs.set("run-miss", { ok: true, run: null });
    h.store.finishPrimaryRun(result("run-miss"));
    await flush();
    assert.match(h.store.getState().error ?? "", /最终执行回执缺失/);
  });

  it("manages history reload/pagination, execution record queries/timers, thread titles, startup sequence, and focus/retry", async () => {
    const pending: Array<{ name: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const calls: string[] = [];
    const wait = <T,>(name: string) =>
      new Promise<T>((resolve, reject) => {
        calls.push(name);
        pending.push({ name, resolve: resolve as (v: unknown) => void, reject });
      });
    const answer = (name: string, val: unknown) => {
      const idx = pending.findIndex((p) => p.name === name);
      pending.splice(idx, 1)[0]!.resolve(val);
    };
    const fail = (name: string, err: unknown) => {
      const idx = pending.findIndex((p) => p.name === name);
      pending.splice(idx, 1)[0]!.reject(err);
    };

    let retries = 0;
    const histStore = createRuntimeStore({
      bridge: () => ({
        snapshot: () => new Promise(() => {}),
        getRun: async (id) => (id === "r1" ? { ok: true, run: record("r1") } : { ok: true, run: null }),
        historyPage: (inArg) => wait(inArg?.beforeId ? `historyPage:${inArg.beforeId}` : "historyPage"),
        listRuns: () => wait("listRuns"),
        info: () => wait("info"),
        listThreads: async () => [{ threadId: "thread-1", title: "周末计划" }] as never,
        retryConnection: async () => {
          retries += 1;
          if (retries === 2) throw new Error("closed");
        },
      }),
    });
    const errors: string[] = [];
    recordErrors(histStore, errors);

    const r1 = histStore.reloadHistory();
    answer("historyPage", { threadId: "thread-1", messages: [{ id: "m2", role: "user", parts: [{ type: "text", text: "新" }] }], beforeId: "m2", memoryReceiptError: "回执异常" });
    fail("listRuns", new Error("closed"));
    answer("info", { threadId: "thread-1" });
    await r1;
    assert.deepEqual(errors, ["回执异常"]);

    const steps: string[] = [];
    const older = histStore.loadOlderHistory(() => ({ beforeShow: () => steps.push("before"), afterShow: () => steps.push("after") }));
    answer("historyPage:m2", { threadId: "thread-1", messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "旧" }] }], beforeId: null });
    answer("info", { threadId: "thread-1" });
    answer("listRuns", { ok: true, runs: [] });
    await older;
    assert.deepEqual(histStore.getState().history.rows.map((r) => (r as { text?: string }).text), ["旧", "新"]);
    assert.deepEqual(steps, ["before", "after"]);

    await histStore.openRecord("r1", "call-7");
    assert.equal(histStore.getState().recordDetail.status, "ready");
    histStore.closeRecord();
    assert.equal(histStore.getState().recordDetail.status, "idle");

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      calls.length = 0;
      histStore.setTraceVisible(true);
      histStore.refreshOpenTrace();
      histStore.refreshOpenTrace();
      mock.timers.tick(250);
      assert.deepEqual(calls, ["listRuns"]);
      answer("listRuns", { ok: true, runs: [] });
      await flush();
    } finally {
      mock.timers.reset();
    }

    histStore.readThreads({ threadId: "thread-1" } as AppInfo, true);
    await flush();
    assert.equal(histStore.getState().conversationTitle, "周末计划");
    histStore.setError(null);
    await histStore.retryConnection();
    assert.equal(histStore.getState().error, null);
    await histStore.retryConnection();
    assert.match(histStore.getState().error ?? "", /连接恢复失败/);

    const listeners = new Set<(m: MainToRenderer) => void>();
    const startCalls: string[] = [];
    const hostEvents: string[] = [];
    let snapAnswer = snapshotOf({ state: running });
    const startStore = createRuntimeStore({
      bridge: () => ({
        onMessage: (fn: (m: MainToRenderer) => void) => {
          startCalls.push("onMessage");
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        info: async () => {
          startCalls.push("info");
          return { threadId: "thread-1", workspaceRoot: "/w", configPath: "/c" } as AppInfo;
        },
        loadConversationDraft: async () => {
          startCalls.push("draft");
          return { draft: { text: "草稿", excludeFromMemory: false }, uncertainSteer: null };
        },
        takeTaskResultOpen: async () => {
          startCalls.push("route");
          return { taskId: "task-1", workspaceRoot: "/w" };
        },
        snapshot: async () => {
          startCalls.push("snapshot");
          return snapAnswer;
        },
        historyPage: async () => {
          startCalls.push("historyPage");
          return { threadId: "thread-1", messages: [], beforeId: null };
        },
        listRuns: async () => {
          startCalls.push("listRuns");
          return { ok: true, runs: [] };
        },
        home: async () => {
          startCalls.push("home");
          return { ok: true };
        },
        getRun: async () => ({ ok: true, run: record("run-1") }),
      } as unknown as RuntimeBridge),
    });

    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const winTarget = new EventTarget();
    const docTarget = Object.assign(new EventTarget(), { visibilityState: "visible" });
    Object.defineProperty(globalThis, "window", { configurable: true, value: winTarget });
    Object.defineProperty(globalThis, "document", { configurable: true, value: docTarget });
    try {
      startStore.start({
        applyDraft: (_i, s) => { hostEvents.push(`draft:${s.draft.text}`); },
        draftUnreadable: () => { hostEvents.push("unreadable"); },
        openTaskResult: (r) => { hostEvents.push(`open:${r.taskId}`); },
        settleSentAttachments: (res) => { hostEvents.push(`settle:${res.runId}`); },
      });
      await settle();
      assert.equal(startStore.getState().initializing, false);
      assert.deepEqual(hostEvents, ["draft:草稿", "open:task-1"]);
      snapAnswer = snapshotOf({ lastPrimaryResult: result("run-1") });
      winTarget.dispatchEvent(new Event("focus"));
      await settle();
      assert.equal(startStore.latestCompletedPrimaryId(), "run-1");
      for (const fn of [...listeners]) {
        fn({ type: "state", state: { kind: "running", runId: null, phase: "primary" } });
        fn({ type: "result", phase: "primary", result: result("run-2") });
      }
      assert.equal(hostEvents.includes("settle:run-2"), true);
    } finally {
      startStore.dispose();
      if (prevWin) {
        Object.defineProperty(globalThis, "window", prevWin);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (prevDoc) {
        Object.defineProperty(globalThis, "document", prevDoc);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    }
  });

  it("guards reminder false-success, unknown effects, XSS/ReDoS in Markdown & code, approvals, and status chrome", () => {
    const user: ConversationRow = { kind: "text", role: "user", key: "u", text: "请求", committed: true };
    const reply: ConversationRow = { kind: "text", role: "assistant", key: "a", text: "完成", committed: true };
    const renderConv = (rows: readonly ConversationRow[], runningState = false, streaming = "") =>
      renderToStaticMarkup(createElement(PersonalConversation, { rows, running: runningState, streaming, workspaceRoot: "/abs/ws" }));

    const failRem = rowsFromHistory([
      { id: "u", role: "user", parts: [{ type: "text", text: "提醒喝水" }] },
      { id: "a", role: "assistant", parts: [{ type: "dynamic-tool", toolCallId: "r", toolName: "task_write", state: "output-available", input: { action: "create" }, output: { ok: false, error: { code: "FAIL", message: "err" } } }, { type: "text", text: "已定：喝水 scheduled" }] },
    ]);
    const primary = renderConv(failRem).split('class="personal-message role-assistant')[1]?.split("原始回复")[0] ?? "";
    assert.match(primary, /没有设成/);
    assert.doesNotMatch(primary, /已定/);
    const legacyFailRem = rowsFromHistory([
      { id: "u", role: "user", parts: [{ type: "text", text: "提醒喝水" }] },
      { id: "a", role: "assistant", parts: [{ type: "dynamic-tool", toolCallId: "r", toolName: "task_create", state: "output-available", input: {}, output: { ok: false, error: { code: "FAIL", message: "err" } } }, { type: "text", text: "已定：喝水 scheduled" }] },
    ]);
    assert.match(renderConv(legacyFailRem).split('class="personal-message role-assistant')[1]?.split("原始回复")[0] ?? "", /没有设成/);

    const liveEdit: ToolRow = { kind: "tool", key: "ed", toolCallId: "ed", toolName: "edit_file", status: "ok", inputPath: "src/sum.js", fileChange: { before: "a-b", after: "a+b", truncated: false }, receipt: { kind: "file", path: "src/sum.js", bytes: 12 } };
    assert.equal(toolPresentation(liveEdit).status, "返回成功");
    assert.equal(compactWorkSummary([liveEdit], false, false).facts, "修改 1 个文件");
    const recipeOk: ToolRow = { kind: "tool", key: "rc-ok", toolCallId: "rc-ok", toolName: "recipe_run", status: "ok", exitCode: 0, output: "done" };
    const recipeFail: ToolRow = { kind: "tool", key: "rc-fail", toolCallId: "rc-fail", toolName: "recipe_run", status: "failed", exitCode: 1, output: "boom" };
    assert.equal(toolPresentation(recipeOk).name, "运行命令配方");
    assert.equal(toolPresentation(recipeOk).icon, "terminal");
    assert.equal(compactWorkSummary([recipeOk], false, false).facts, "1 次命令");
    assert.match(compactWorkSummary([recipeFail], false, false).notice, /曾有 1 次命令失败/);
    assert.equal(renderToStaticMarkup(createElement(PersonalTool, { row: { ...liveEdit, historical: true } })), renderToStaticMarkup(createElement(PersonalTool, { row: liveEdit })).replaceAll("本次调用", "历史记录"));

    const unknownTool: ToolRow = { kind: "tool", key: "sh", toolCallId: "sh", toolName: "shell_exec", status: "unknown", inputCommand: 'printf "<script>x</script>"', exitCode: 0, output: "at /abs/ws/a.js:1" };
    const unkHtml = renderConv([user, unknownTool, reply]);
    assert.match(unkHtml, /needs-attention" open=""[\s\S]*效果未知[\s\S]*&lt;script&gt;[\s\S]*\.\/a\.js:1/);
    assert.doesNotMatch(unkHtml, /<script>|exit 0/);
    assert.equal(workSummary([unknownTool]).needsAttention, true);
    assert.equal(conversationTurns([user, { ...user, key: "st", steer: true }, reply], false).length, 1);

    const mdHtml = renderToStaticMarkup(createElement(MessageContent, {
      text: '## 结论\n\n<script>alert(1)</script>\n\n[坏](javascript:alert(1)) [好](https://example.com) ![图](https://example.com/a.png)\n\n```ts\nconst s = "<script>"; /* unclosed const\n```',
    }));
    assert.doesNotMatch(mdHtml, /<script|<img|javascript:|file:\/\/\//i);
    assert.match(mdHtml, /href="https:\/\/example.com"[\s\S]*tok-string[\s\S]*tok-comment/);
    assert.equal(markdownUrl("file:///etc/passwd"), "");
    const t0 = performance.now();
    assert.equal(tokenizeCode(`${"/* ".repeat(8000)}const x = 1;`, "ts").length, 1);
    assert.equal(performance.now() - t0 < 200, true);

    const renderAppr = (p: PendingApproval) =>
      renderToStaticMarkup(createElement(ApprovalCard, { approval: p, deciding: false, onDecision: () => { throw new Error("no auto"); } }));
    const baseAppr: PendingApproval = { approvalId: "a1", toolCallId: "c1", toolName: "computer_observe", input: { bundleId: "com.apple.TextEdit" }, preview: "" };
    assert.match(renderAppr(baseAppr), /class="btn-primary" disabled=""/);
    assert.match(renderAppr({ ...baseAppr, toolName: "task_write", input: { action: "reschedule" } }), /正在生成预览/);
    assert.doesNotMatch(renderAppr({ ...baseAppr, preview: "观察窗口" }), /class="btn-primary" disabled=""/);
    assert.match(renderAppr({ ...baseAppr, toolName: "read_file", preview: "读 a.txt", remember: { label: "本次对话内不再询问 read_file" } }), /允许并在本次对话内记住/);
    const oneShotAppr = renderAppr({ ...baseAppr, toolName: "read_file", preview: "读 a.txt" });
    assert.match(oneShotAppr, /等你确认：读取文件[\s\S]*只批准这一次；如有沿用，以下方说明为准/);
    assert.doesNotMatch(oneShotAppr, /在等你：批|不写入本次对话记住|允许并在本次对话内记住/);
    assert.match(renderToStaticMarkup(createElement(PersonalConversation, { rows: [user], running: true, streaming: "", waitingForApproval: true, waitLabel: "等你确认：执行命令" })), /等你确认：执行命令/);
    assert.match(renderAppr({ ...baseAppr, toolName: "work_task_create", preview: "目标：说明 [y/n]\n允许保存？ [y/n]" }), /说明 \[y\/n\][\s\S]*确认保存/);

    assert.match(renderToStaticMarkup(createElement(SerikaPersona, { size: 48 })), /serika-persona-name">serika</);
    const compHtml = renderToStaticMarkup(createElement(PersonalPromptEditor, {
      inputRef: { current: null }, value: "<script>d</script>", disabled: true, notice: "请核对",
      leadingActions: createElement(PersonalPromptOptions, {}, createElement("button", { type: "button" }, "创建")),
      submitControl: createElement("button", { type: "button" }, "停止"),
    }));
    assert.match(compHtml, /请核对[\s\S]*&lt;script&gt;d&lt;\/script&gt;/);
    assert.doesNotMatch(compHtml, /<script>/);

    assert.equal(isMockModel("mock/default") && !isMockModel("command-code/default"), true);
    assert.equal(attentionKind({ approval: false, unknownRuns: 1, pendingMemory: 2, idle: true }), "unknown");
    const bgState = { kind: "running", runId: "m", phase: "consolidation", background: true } as const;
    assert.equal(canSubmitComposer(bgState) && !canSubmitComposer(bgState, "command"), true);
    assert.equal(headerStatus({ kind: "running", phase: "primary", source: "telegram", runId: "r" }, "none").label, "正在处理 Telegram 消息");

    const stBase: AssistantSteerRecord = { id: "s1", runId: "r1", text: "补", receivedAt: "2026-10-16T00:00:00Z", status: "accepted" };
    assert.match(renderToStaticMarkup(createElement(SteerStatus, { records: [stBase] })), /等待当前步骤结束/);
    assert.equal(renderToStaticMarkup(createElement(SteerStatus, { records: [{ ...stBase, status: "applied" }] })), "");
    assert.match(renderToStaticMarkup(createElement(SteerStatus, { records: [{ ...stBase, status: "not_applied", reason: "cancelled" }], onRestore: () => {} })), /移回草稿，不自动发送/);

    assert.equal(presentFailure("SKILL_EXECUTION_FAILED").summary, "这次没有做完。");
    assert.doesNotMatch(renderToStaticMarkup(createElement(ErrorBanner, { message: "SKILL_EXECUTION_FAILED" })).split("<details")[0]!, /SKILL_/);
    assert.match(renderToStaticMarkup(createElement(FailureAlert, { text: "MEMORY_FILE_INVALID: bad" })), /记忆暂时读不出来/);
  });
});

describe("Markdown GFM callouts and diff/patch tokenization", () => {
  it("renders all five GitHub callouts with Chinese labels, keeps normal/malformed blockquotes, and blocks embedded XSS", () => {
    const cases = [
      { marker: "NOTE", kind: "note", label: "说明", body: "普通说明内容" },
      { marker: "tip", kind: "tip", label: "提示", body: "大小写不敏感提示" },
      { marker: "IMPORTANT", kind: "important", label: "重要", body: "必须先看" },
      { marker: "WARNING", kind: "warning", label: "注意", body: "留意风险" },
      { marker: "CAUTION", kind: "caution", label: "警示", body: "危险操作" },
    ] as const;

    for (const c of cases) {
      const html = renderToStaticMarkup(createElement(MessageContent, {
        text: `> [!${c.marker}]\n> ${c.body}`,
      }));
      assert.match(html, new RegExp(`<aside class="md-callout md-callout-${c.kind}" role="note">`));
      assert.match(html, new RegExp(`<div class="md-callout-title">${c.label}</div>`));
      assert.match(html, new RegExp(`<div class="md-callout-body">[\\s\\S]*${c.body}[\\s\\S]*</div></aside>`));
      assert.doesNotMatch(html, new RegExp(`\\[!${c.marker}\\]`, "i"));
    }

    const spacedCallout = renderToStaticMarkup(createElement(MessageContent, {
      text: "> [!TIP]   \n>\n> 第一段\n>\n> 第二段",
    }));
    assert.match(spacedCallout, /<aside class="md-callout md-callout-tip" role="note">[\s\S]*<p>第一段<\/p>[\s\S]*<p>第二段<\/p>/);
    assert.doesNotMatch(spacedCallout, /<p><\/p>/);

    const normalQuote = renderToStaticMarkup(createElement(MessageContent, { text: "> 普通引用" }));
    assert.match(normalQuote, /<blockquote class="md-quote">[\s\S]*普通引用[\s\S]*<\/blockquote>/);
    assert.doesNotMatch(normalQuote, /md-callout/);

    const unknownQuote = renderToStaticMarkup(createElement(MessageContent, { text: "> [!UNKNOWN]\n> 保持普通引用" }));
    assert.match(unknownQuote, /<blockquote class="md-quote">[\s\S]*\[!UNKNOWN\][\s\S]*<\/blockquote>/);
    assert.doesNotMatch(unknownQuote, /md-callout/);

    assert.equal(parseMarkdownCallout("[!NOTE] inline text"), null);
    assert.equal(parseMarkdownCallout("[!UNKNOWN]\nbody"), null);
    assert.deepEqual(parseMarkdownCallout("  [!WARNING] \r\n正文"), { kind: "warning", label: "注意", rest: "正文" });

    const xssCallout = renderToStaticMarkup(createElement(MessageContent, {
      text: "> [!CAUTION]\n> <script>alert(1)</script>\n> [x](javascript:alert(1))",
    }));
    assert.match(xssCallout, /md-callout-caution/);
    assert.doesNotMatch(xssCallout, /<script|javascript:/i);
  });

  it("highlights diff/patch lines accurately, preserves byte-exact text, and scales linearly on 20,000 lines", () => {
    const sample = [
      "diff --git a/a.ts b/a.ts",
      "index 1111111..2222222 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");

    for (const lang of ["diff", "patch"]) {
      const tokens = tokenizeCode(sample, lang);
      assert.equal(tokens.map((t) => t.text).join(""), sample);
      assert.deepEqual(tokens.map((t) => t.kind), [
        "comment",
        "comment",
        "comment",
        "comment",
        "diff-hunk",
        "plain",
        "diff-del",
        "diff-add",
        "diff-add",
      ]);
    }

    const diffHtml = renderToStaticMarkup(createElement(MessageContent, {
      text: `\`\`\`diff\n${sample}\n\`\`\``,
    }));
    assert.match(diffHtml, /class="tok-comment">--- a\/a\.ts\n<\/span>/);
    assert.match(diffHtml, /class="tok-comment">\+\+\+ b\/a\.ts\n<\/span>/);
    assert.match(diffHtml, /class="tok-diff-hunk">@@ -1,3 \+1,4 @@\n<\/span>/);
    assert.match(diffHtml, /class="tok-diff-del">-const b = 2;\n<\/span>/);
    assert.match(diffHtml, /class="tok-diff-add">\+const b = 3;\n<\/span>/);

    const lines: string[] = [];
    for (let i = 0; i < 20_000; i += 1) {
      const mod = i % 5;
      if (mod === 0) lines.push(`@@ -${i},1 +${i},1 @@ ${"x".repeat(40)}`);
      else if (mod === 1) lines.push(`--- a/file-${i}.ts`);
      else if (mod === 2) lines.push(`+++ b/file-${i}.ts`);
      else if (mod === 3) lines.push(`-removed line ${i}`);
      else lines.push(`+added line ${i}`);
    }
    const largeDiff = lines.join("\r\n");
    const t0 = performance.now();
    const largeTokens = tokenizeCode(largeDiff, "diff");
    const elapsedMs = performance.now() - t0;
    assert.equal(elapsedMs < 150, true, `expected <150ms, got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(largeTokens.length, 20_000);
    assert.equal(largeTokens.map((t) => t.text).join(""), largeDiff);
  });
});

describe("matchGlobalShortcut", () => {
  const key = (overrides: Partial<Parameters<typeof matchGlobalShortcut>[0]> = {}) => ({
    key: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    ...overrides,
  });

  it("matches Cmd/Ctrl + B, N, and comma case-insensitively", () => {
    assert.equal(matchGlobalShortcut(key({ metaKey: true, key: "b" })), "toggle-sidebar");
    assert.equal(matchGlobalShortcut(key({ ctrlKey: true, key: "B" })), "toggle-sidebar");
    assert.equal(matchGlobalShortcut(key({ metaKey: true, key: "n" })), "new-chat");
    assert.equal(matchGlobalShortcut(key({ ctrlKey: true, key: "N" })), "new-chat");
    assert.equal(matchGlobalShortcut(key({ metaKey: true, key: "," })), "open-settings");
    assert.equal(matchGlobalShortcut(key({ ctrlKey: true, key: "," })), "open-settings");
  });

  it("ignores altKey, shiftKey, isComposing, repeat, defaultPrevented, both modifiers, and unrelated keys", () => {
    assert.equal(matchGlobalShortcut(key({ metaKey: true, altKey: true, key: "b" })), null);
    assert.equal(matchGlobalShortcut(key({ ctrlKey: true, shiftKey: true, key: "n" })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, isComposing: true, key: "," })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, repeat: true, key: "b" })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, defaultPrevented: true, key: "n" })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, ctrlKey: true, key: "b" })), null);
    assert.equal(matchGlobalShortcut(key({ key: "b" })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, key: "k" })), null);
    assert.equal(matchGlobalShortcut(key({ ctrlKey: true, key: "Enter" })), null);
    assert.equal(matchGlobalShortcut(key({ metaKey: true, key: "" })), null);
  });
});
