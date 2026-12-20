import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { useWorkTasks, WorkTasksPanel } from "./work-tasks.js";
import { defaultContextBudget } from "@serika/assistant/browser";
import type { AppInfo, MainToRenderer, RendererApi, RssWorkerResponse, UiSnapshot } from "../../shared/ui-contract.js";
import type { WorkTask } from "../../shared/work-tasks.js";
import type { ConversationDraft, ConversationDraftScope } from "../../shared/ui-contract.js";
import "./styles.css";

const params = new URLSearchParams(location.search);
const briefMode = params.get("brief");
const taskFixture = params.get("tasks") === "1";
const previewDrafts = new Map<string, ConversationDraft>();
const listeners = new Set<(message: MainToRenderer) => void>();
let threadId = "preview-a", sequence = 0, memoryEnabled = false;
const reminderArrangement = { kind: "reminder" as const, source: "none" as const, notification: "always" as const, declarationVersion: 1 as const };
const threads = [
  { threadId, title: "周末想把搜索做成聚光灯", transcriptDirectory: "/fixture/transcripts", messageCount: 2, preview: "周末想把搜索做成聚光灯，按消息找回以前聊过的话。" },
  { threadId: "preview-b", title: "明天早上提醒喝水", transcriptDirectory: "/fixture/transcripts", messageCount: 1, preview: "明天早上提醒我喝水。" },
];
const info = (): AppInfo => ({
  entryMode: "test", configPath: "/fixture/config.json", threadId, directory: "/fixture/transcripts",
  workspaceRoot: "/fixture/workspace", projectDirectory: "/fixture/workspace", authorizedDirectories: [{ path: "/fixture/workspace", access: "readwrite" }],
  modelAlias: "mock", modelId: "UI fixture", temporaryThread: false, temporaryDirectory: false, identitySource: "saved",
  computer: { enabled: false, allowedBundleIds: [] }, tuiMode: true, commands: [], hasResume: false,
  totalTimeoutMs: 600000, shellTimeoutMs: 300000, memory: { enabled: memoryEnabled, autoConsolidate: memoryEnabled }, workTasks: true,
  modules: ["read-file", "web", "computer", "memory", "task", "pomodoro", "shell"].map(id => ({ id, enabled: id === "memory" ? memoryEnabled : id !== "computer" })),
});
const snapshot: UiSnapshot = { state: { kind: "idle" }, canSubmit: true, canSteer: false, steers: [], pendingApproval: null, recentOutput: "", outputTruncated: false, toolActivity: [], lastPrimaryResult: null, resultTextTruncated: false, shellProgress: [] };
const changeThread = (id: string) => {
  threadId = id;
  for (const l of [...listeners]) {
    l({ type: "identity-changed", info: info() });
  }
};
const daysAgo = (days: number, hour: number, minute: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const shanghaiAt = (hour: number, minute: number) => {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(`${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00+08:00`).toISOString();
};
const previewWork = (phase: "needs_review" | "paused" | "awaiting_acceptance" | "ready"): Pick<WorkTask, "kind" | "status" | "effectReviewRequired" | "acceptanceOpen" | "runIds"> => ({
  kind: "work", status: "pending", effectReviewRequired: phase === "needs_review", acceptanceOpen: phase === "awaiting_acceptance", runIds: phase === "ready" ? [] : ["run"],
});
function briefTasks(): WorkTask[] {
  if (taskFixture) return [
    ["task_hidden_wake", "awaiting_acceptance", "起床提醒", 1, 10, 53],
    ["task_hidden_research", "paused", "三线关联分析：agent-memory-map × Serika PR #113 × pi-learn", 3, 16, 5],
  ].map(([id, phase, goal, d, h, m]) => {
    const updatedAt = daysAgo(d as number, h as number, m as number);
    return { id: id as string, revision: 2, threadId: "thread_hidden_preview", goal: goal as string, constraints: [], ...previewWork(phase as "paused"), reconciliations: [], createdAt: updatedAt, updatedAt,
      acceptance: [{ id: "file", description: "留下今日说明", method: "automatic", verification: { kind: "artifact_exists", path: "notes/morning.md", requireReadback: true }, required: true, status: "passed", evidenceRefs: [], note: null }],
      delivery: id === "task_hidden_wake" ? { summary: "起床啦。先喝口水，慢慢坐起来，今天的事等清醒了再想。", artifactRefs: ["notes/morning.md"], evidence: [], unresolved: [] } : null };
  });
  if (briefMode === "empty" || briefMode === "degraded") return [];
  return ([["fixture-review", "needs_review", "周末交付的成本说明", 8, 30], ["fixture-paused", "paused", "长对话分页", 9, 10]] as const).map(([id, phase, goal, h, m]) => {
    const updatedAt = shanghaiAt(h, m);
    return { id, revision: 1, threadId: "preview-a", goal, constraints: [], acceptance: [], ...previewWork(phase), delivery: null, reconciliations: [], createdAt: updatedAt, updatedAt };
  });
}
const briefWorker = (): RssWorkerResponse => briefMode === "degraded" ? { ok: false, message: "pid 4242 thread_abc12345 /tmp/runloom.sock" }
  : briefMode === "empty" ? { ok: true, registered: false, running: false, rssEnabled: false }
  : { ok: true, registered: true, running: true, rssEnabled: false, notifyEnabled: true, notificationRoutingEnabled: true };

const api = {
  loadConversationDraft: async (scope: ConversationDraftScope) => ({ draft: previewDrafts.get(JSON.stringify(scope)) ?? { text: "", excludeFromMemory: false }, uncertainSteer: null }),
  saveConversationDraft: async (scope: ConversationDraftScope, draft: ConversationDraft) => { previewDrafts.set(JSON.stringify(scope), draft); },
  saveTaskDraft: async () => {},
  info: async () => info(), snapshot: async () => structuredClone(snapshot), history: async () => [],
  historyPage: async () => ({ threadId: info().threadId, messages: [], beforeId: null }),
  listRuns: async () => ({ ok: true as const, runs: [] }), home: async () => ({ ok: true as const }),
  onMessage: (listener: (message: MainToRenderer) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  listWorkTasks: async () => ({ ok: true as const, value: briefTasks().map((t) => structuredClone(t)) }),
  getWorkTask: async (id: string) => {
    const t = briefTasks().find((x) => x.id === id);
    return t ? { ok: true as const, value: structuredClone(t) } : { ok: false as const, error: { code: "WORK_TASK_NOT_FOUND" as const, message: "fixture 没有这件任务" } };
  },
  getAutomationOverview: async () => ({ ok: true as const, value: { tasksEnabled: true, diagnostics: { skills: [], hooks: [], recent: [] }, recurring: [], truncated: false,
    scheduled: taskFixture || briefMode === "empty" || briefMode === "degraded" ? [] : [{ id: "fixture-water", promptPreview: "喝水", runAt: shanghaiAt(20, 30), status: "pending" as const, finishedAt: null, resultPreview: null, error: null, acknowledgedAt: null, arrangement: reminderArrangement }] } }),
  rssWorkerStatus: async () => briefWorker(),
  getScheduledTask: async (id: string) => ({ ok: true as const, value: taskFixture
    ? { kind: "arrangement" as const, id, prompt: "起床提醒", runAt: daysAgo(0, 10, 53), status: "completed" as const, createdAt: daysAgo(0, 10, 53), startedAt: daysAgo(0, 10, 53), finishedAt: daysAgo(0, 10, 53), threadId: null, runId: null, resultText: "起床啦。先喝口水，慢慢坐起来。", error: null, recurringTaskId: null, acknowledgedAt: null, attempts: [], retryAt: null, notification: null, pendingOutcome: null, arrangement: reminderArrangement }
    : { kind: "arrangement" as const, id, prompt: "喝水", runAt: shanghaiAt(20, 30), status: "pending" as const, createdAt: shanghaiAt(8, 10), startedAt: null, finishedAt: shanghaiAt(8, 10), threadId: null, runId: null, resultText: null, error: null, recurringTaskId: null, acknowledgedAt: shanghaiAt(8, 11), attempts: [], retryAt: null, notification: null, pendingOutcome: null } }),
  takeTaskResultOpen: async () => null,
  getTaskInbox: async () => ({ ok: true as const, value: { truncated: false, tasks: taskFixture
    ? [{ id: "task_hidden_return", promptPreview: "起床提醒", runAt: daysAgo(0, 10, 53), status: "completed" as const, finishedAt: daysAgo(0, 10, 53), resultPreview: null, error: null, acknowledgedAt: null, arrangement: reminderArrangement }]
    : briefMode === "empty" || briefMode === "degraded" ? []
    : ([["备份对话框", 8, 10], ["移动端确认", 8, 20], ["模型测试", 8, 40], ["真机通道", 9, 0]] as const).map(([subject, h, m], i) => ({
      id: `fixture-inbox-${i}`, promptPreview: subject, runAt: shanghaiAt(h, m), status: "pending" as const, finishedAt: shanghaiAt(h, m), resultPreview: null, error: { code: "INTERRUPTED", messagePreview: "中断" }, acknowledgedAt: null, arrangement: reminderArrangement })) } }),
  listThreads: async (query?: string) => {
    const q = (query ?? "").trim().toLocaleLowerCase();
    return threads.map((item) => ({ ...item, matchesQuery: !q || `${item.title} ${item.preview}`.toLocaleLowerCase().includes(q) }));
  },
  createThread: async () => {
    const id = `preview-${++sequence}`;
    threads.push({ threadId: id, title: "新对话", transcriptDirectory: "/fixture/transcripts", messageCount: 0, preview: "" });
    changeThread(id);
  },
  selectThread: async (id: string) => {
    changeThread(id);
  },
  enableMemory: async () => {
    memoryEnabled = true;
    changeThread(threadId);
  },
  listMemories: async () => ({ ok: true as const, value: { entries: [], nextOffset: null } }),
  getMemoryReferences: async () => null,
  getMemoryMaintenance: async () => ({ ok: false as const, error: { code: "MEMORY_READ_FAILED" as const, message: "浏览器 fixture 不读取真实记忆" } }),
  getContextDiagnostics: async () => ({ ok: true as const, value: { threadId, enabled: true, budget: defaultContextBudget(), estimatorVersion: "char-half/v1" as const, latestValidCompaction: null, lastPreparation: null } }),
  notificationStatus: async () => ({ helperConfigured: false, authorization: "unknown" as const, message: "通知未配置。" }),
} satisfies Partial<RendererApi>;

let flowTask: WorkTask = { id: "fixture-task", revision: 1, threadId: "fixture-thread", goal: "保留章节并修改下一步", constraints: [],
  acceptance: [{ id: "human", method: "human", verification: { kind: "human" }, required: true, description: "核对修改", status: "not_run", evidenceRefs: [], note: null }],
  kind: "work", status: "pending", effectReviewRequired: false, acceptanceOpen: false, runIds: [], delivery: null, reconciliations: [], createdAt: "2026-10-04T00:00:00.000Z", updatedAt: "2026-10-04T00:00:00.000Z" };
let flowAttempts = 0, flowMode: "conflict" | "failed" | "lost" | "started" = "conflict";
const bumpFlow = () => {
  flowTask = { ...flowTask, revision: flowTask.revision + 1 };
  for (const l of listeners) {
    l({ type: "work-task-updated", task: flowTask });
  }
};

function WorkTaskFlowPreview() {
  const [version, setVersion] = useState(0);
  const [started, setStarted] = useState("");
  useEffect(() => {
    const n = () => setVersion((v) => v + 1);
    listeners.add(n);
    return () => {
      listeners.delete(n);
    };
  }, []);
  const view = useWorkTasks(true, false, version, (text) => setStarted(text), "fixture-task-identity");
  return <div style={{ padding: 24, height: "100vh", overflow: "auto" }}>
    <h1>隔离任务界面回归</h1>
    <p>模拟 IPC；不读取工作区、不运行模型、不代表原生验收。</p>
    <button onClick={() => bumpFlow()}>模拟版本刷新</button>
    <button onClick={() => {
      flowTask = { ...flowTask, status: "pending", runIds: ["run"] };
      bumpFlow();
    }}>模拟本轮暂停</button>
    <select aria-label="模拟启动结果" value={flowMode} onChange={(e) => {
      flowMode = e.target.value as typeof flowMode;
      setVersion((v) => v + 1);
    }}>
      <option value="conflict">版本冲突</option><option value="failed">启动失败</option><option value="lost">结果未收到</option><option value="started">启动成功</option>
    </select>
    <p role="status">启动请求次数：{flowAttempts}；成功启动：{started || "无"}</p>
    <WorkTasksPanel view={view} onRun={() => undefined} />
  </div>;
}

if (params.has("work-task-flow")) {
  window.runloom = {
    loadConversationDraft: api.loadConversationDraft, saveConversationDraft: api.saveConversationDraft, saveTaskDraft: api.saveTaskDraft,
    listWorkTasks: async () => ({ ok: true as const, value: [structuredClone(flowTask)] }),
    getWorkTask: async () => ({ ok: true as const, value: structuredClone(flowTask) }),
    getWorkTaskContinuation: async () => ({ ok: false as const, error: { code: "WORK_TASK_NOT_FOUND", message: "fixture 没有回执" } }),
    getWorkTaskDeliveryDraft: async () => ({ ok: false as const, error: { code: "WORK_TASK_NOT_FOUND", message: "fixture 没有交付草稿" } }),
    getContextDiagnostics: async () => ({ ok: false as const, error: { code: "IPC_FAILED", message: "fixture 没有准备上下文" } }),
    runWorkTask: async () => {
      flowAttempts += 1;
      await new Promise((r) => setTimeout(r, 100));
      bumpFlow();
      if (flowMode === "lost") throw new Error("fixture transport lost");
      if (flowMode !== "started") return { ok: false as const, reason: "starting" as const };
      flowTask = { ...flowTask, status: "running", runIds: ["fixture-run"] };
      bumpFlow();
      return { ok: true as const, runId: "fixture-run" };
    },
  } as unknown as RendererApi;
  createRoot(document.getElementById("root")!).render(<WorkTaskFlowPreview />);
} else {
  window.runloom = new Proxy(api as unknown as RendererApi, {
    get(target, property) { return property in target ? Reflect.get(target, property) : async () => { throw new Error(`Isolated fixture does not implement ${String(property)}`); }; },
  });
  if (params.has("lifecycle")) Object.assign(window, { lifecycleFixture: { snapshot, emit: (m: MainToRenderer) => { for (const l of listeners) l(m); } } });
  createRoot(document.getElementById("root")!).render(<App />);
}
