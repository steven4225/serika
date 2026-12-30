// [Golden Test Example — 桌面前端纯状态决策]
// 标准写法：将交互分支与展示映射抽为纯 TS 函数，直接构造领域状态断言输入输出与优先级边界；
// 不启动 Electron，绝不读取 .tsx 源码字符串（前端异步派发幂等边界另见同目录 creation-operation.test.ts）。
import assert from "node:assert/strict";
import { it } from "node:test";
import {
  backFrom,
  backLabel,
  bindTaskComposer,
  completionLabel,
  dashboardTabForDetail,
  draftKey,
  pageTitle,
  pagesAfterOpen,
  type PersonalPage,
} from "./navigation.js";
import { resultRow } from "./conversation.js";
import type { WorkTask } from "../../shared/work-tasks.js";

it("task loading or selection changes never silently change the send target to ordinary chat", () => {
  const task: WorkTask = { id: "task-a", revision: 1, threadId: "thread", goal: "写计划", constraints: [],
    acceptance: [], status: "ready", runIds: [], delivery: null, reconciliations: [], createdAt: "now", updatedAt: "now" };
  assert.deepEqual(bindTaskComposer(null, task), { kind: "chat" });
  assert.deepEqual(bindTaskComposer(task.id, task), { kind: "task", task });
  assert.deepEqual(bindTaskComposer(task.id, null), { kind: "task", task: null });
  assert.deepEqual(bindTaskComposer(task.id, { ...task, id: "task-b" }), { kind: "task", task: null });
  for (const status of ["running", "needs_review", "completed"] as const) {
    const ended = { ...task, status };
    assert.deepEqual(bindTaskComposer(task.id, ended), { kind: "task", task: ended });
  }
});

it("unsent drafts have separate workspace, transcript and Thread identities", () => {
  const info = { workspaceRoot: "/workspace-a", directory: "/transcripts", threadId: "thread-a" };
  const key = draftKey(info);
  assert.equal(draftKey({ ...info }), key);
  for (const other of [{ ...info, threadId: "thread-b" }, { ...info, directory: "/other" }, { ...info, workspaceRoot: "/workspace-b" }]) assert.notEqual(draftKey(other), key);
});

it("completion presentation keeps quality separate and cancellation takes precedence", () => {
  const base = { runId: "run", threadId: "thread", agentId: "test", status: "completed" as const, text: "done", steps: 3, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  const delivered = resultRow({ ...base, completion: { reason: "delivered", corrections: 1 } });
  assert.equal(delivered.completion?.corrections, 1);
  assert.match(completionLabel(delivered), /程序检查通过.*任务验收/);
  assert.doesNotMatch(completionLabel(delivered), /任务已完成|质量通过/);
  assert.match(completionLabel({ status: "cancelled", completion: { reason: "delivered", corrections: 0 } }), /已停止/);
  assert.match(completionLabel({ status: "completed", completion: { reason: "needs_review", corrections: 0 } }), /待核对/);
  assert.match(completionLabel({ status: "completed", completion: { reason: "needs_confirmation", corrections: 0 } }), /没有自动重试/);
  assert.match(completionLabel({ status: "completed", completion: { reason: "budget_exhausted", corrections: 2 } }), /尚未完成/);
  assert.equal(completionLabel({ status: "completed" }), "本轮回复结束");
});

const settingsPage = (route: PersonalPage["route"]): PersonalPage => ({ tab: "settings", route });
const page = (tab: PersonalPage["tab"]): PersonalPage => ({ tab, route: "general" });

it("back and Esc climb one level at a time through pages opened inside the pane and keep top-pill ownership", () => {
  assert.equal(pageTitle(settingsPage("general")), "通用与工作区");
  assert.equal(pageTitle(settingsPage("capabilities")), "能力与通道");
  assert.equal(pageTitle(settingsPage("memory")), "记忆与技能");
  assert.equal(pageTitle(settingsPage("advanced")), "高级与诊断");
  assert.equal(pageTitle(page("tasks")), "任务");
  assert.equal(pageTitle(page("memory")), "记忆");
  assert.equal(pageTitle(page("records")), "执行记录");
  assert.equal(pageTitle(page("threads")), "全部对话");

  assert.equal(dashboardTabForDetail("tasks"), "任务");
  assert.equal(dashboardTabForDetail("memory"), "记忆");
  for (const detail of ["settings", "modules", "records", "context"]) {
    assert.equal(dashboardTabForDetail(detail), "设置");
  }
  for (const removed of ["home", "pomodoro", "reminders", "arrangements", "threads", "persona"]) {
    assert.equal(dashboardTabForDetail(removed), null);
  }

  let stack = pagesAfterOpen({ stack: [], current: settingsPage("general"), next: settingsPage("capabilities"), fresh: false });
  assert.deepEqual(stack, []);
  assert.equal(backLabel(stack), "回到手札");
  stack = pagesAfterOpen({ stack, current: settingsPage("capabilities"), next: settingsPage("advanced"), fresh: false });
  assert.deepEqual(stack, []);
  assert.equal(backLabel(stack), "回到手札");
  assert.deepEqual(backFrom(stack), { page: null, stack: [] });

  const records = pagesAfterOpen({ stack: [], current: settingsPage("advanced"), next: page("records"), fresh: false });
  assert.equal(backLabel(records), "返回高级与诊断");
  assert.deepEqual(backFrom(records).page, settingsPage("advanced"));
  assert.deepEqual(backFrom(records).stack, []);

  const threads = pagesAfterOpen({ stack: [], current: settingsPage("advanced"), next: page("threads"), fresh: false });
  assert.equal(backLabel(threads), "返回高级与诊断");
  assert.deepEqual(backFrom(threads).page, settingsPage("advanced"));

  const fromTasks = pagesAfterOpen({ stack: [], current: page("tasks"), next: page("records"), fresh: false });
  assert.equal(backLabel(fromTasks), "返回任务");
  const backToTasks = backFrom(fromTasks);
  assert.deepEqual(backToTasks.page, page("tasks"));
  assert.equal(backLabel(backToTasks.stack), "回到手札");
  assert.deepEqual(backFrom(backToTasks.stack), { page: null, stack: [] });
});

it("top-level entries start fresh, flat settings switches never push stack, and repeated or ancestor opens never grow or cycle", () => {
  const deep: readonly PersonalPage[] = [page("tasks"), settingsPage("general")];
  assert.deepEqual(pagesAfterOpen({ stack: deep, current: page("records"), next: page("memory"), fresh: true }), []);
  assert.deepEqual(pagesAfterOpen({ stack: deep, current: null, next: settingsPage("capabilities"), fresh: false }), []);

  let stack = [...deep];
  for (let i = 0; i < 3; i += 1) {
    stack = pagesAfterOpen({ stack, current: page("records"), next: page("records"), fresh: false });
    stack = pagesAfterOpen({ stack, current: settingsPage("advanced"), next: settingsPage("advanced"), fresh: false });
    stack = pagesAfterOpen({ stack, current: settingsPage("general"), next: settingsPage("capabilities"), fresh: false });
  }
  assert.deepEqual(stack, deep);
  stack.push(page("tasks"));
  assert.equal(deep.length, 2);

  assert.deepEqual(pagesAfterOpen({ stack: deep, current: page("records"), next: page("tasks"), fresh: false }), []);
  assert.deepEqual(
    pagesAfterOpen({ stack: [...deep, page("records")], current: page("threads"), next: settingsPage("general"), fresh: false }),
    [page("tasks")],
  );
  assert.deepEqual(
    pagesAfterOpen({ stack: [page("tasks")], current: page("records"), next: { tab: "tasks", route: "advanced" }, fresh: false }),
    [],
  );

  assert.deepEqual(
    pagesAfterOpen({ stack: [page("tasks")], current: settingsPage("general"), next: settingsPage("advanced"), fresh: false }),
    [page("tasks")],
  );
  assert.deepEqual(
    pagesAfterOpen({ stack: [], current: { tab: "memory", route: "general" }, next: { tab: "memory", route: "advanced" }, fresh: false }),
    [],
  );
});
