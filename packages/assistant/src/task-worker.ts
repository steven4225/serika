import { randomUUID } from "node:crypto";
import type { UIMessage } from "ai";
import { AgentError, type AgentErrorData, type AgentEvent, type RunHandle, type RunRequest, type RunResult } from "@serika/core";
import { FOREGROUND_NOTIFICATION_OMITTED, type DesktopNotificationDelivery } from "./task-notification-copy.js";
import type { TaskError, TaskFinish, TaskRecord, TaskRecordV4, TaskStore } from "./task-store.js";
import type { TaskWorkerSnapshotContext } from "./task-worker-context.js";

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const RETRY_DELAYS = [1_000, 5_000] as const;
const TRANSIENT_MODEL_CODES = new Set(["MODEL_UNAVAILABLE", "MODEL_RATE_LIMIT", "MODEL_TIMEOUT"]);

export interface TaskWorkerRuntime {
  run<TContext>(request: RunRequest<TContext>): Promise<RunHandle>;
}

export interface PreparedWorkerTask {
  agentId: string;
  prompt: string;
  formatResult(text: string): string;
  deterministicResult?: string;
  notifyOnSuccess?: boolean;
  message?: UIMessage;
}

export interface TaskWorkerOptions {
  store: TaskStore;
  runtime: TaskWorkerRuntime;
  signal: AbortSignal;
  pollIntervalMs?: number;
  generateId?: () => string;
  loadWorkspaceContext?: (task: TaskRecord, signal: AbortSignal) => Promise<TaskWorkerSnapshotContext>;
  onTaskStarted?: (task: TaskRecord) => void;
  onTaskFinished?: (task: TaskRecord) => void;
  onTaskRetry?: (task: TaskRecordV4) => void;
  safeRetry?: boolean;
  todoistPlanningAvailable?: boolean;
  now?: () => number;
  notify?: (task: TaskRecord) => Promise<void | DesktopNotificationDelivery>;
  prepareTask?: (task: TaskRecord, signal: AbortSignal) => Promise<PreparedWorkerTask | undefined>;
  prepareSkillTask?: (task: TaskRecord, signal: AbortSignal) => Promise<PreparedWorkerTask>;
  recoverPreparedTasks?: () => Promise<void>;
  settlePreparedTask?: (task: TaskRecord) => Promise<void>;
}

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException("Worker stopped", "AbortError");
const isAbortError = (error: unknown, signal: AbortSignal): boolean =>
  signal.aborted || (error instanceof Error && (error.name === "AbortError" || ("code" in error && error.code === "ABORT_ERR")));
const workerStoppedError = (): TaskError => ({ code: "TASK_INTERRUPTED", message: "Worker stopped while the task was running" });

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

function taskError(error: unknown, fallbackCode = "RUNTIME_ERROR"): TaskError {
  if (error instanceof AgentError) return { code: error.data.code, message: error.data.message };
  if (typeof error === "object" && error !== null) {
    const data = error as Partial<AgentErrorData> & { code?: unknown };
    if (typeof data.code === "string" && typeof data.message === "string") return { code: data.code, message: data.message };
  }
  return { code: fallbackCode, message: errorMessage(error) };
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: TaskError }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function waitForSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(abortReason(signal)); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function consumeEvents(events: RunHandle["events"], onEvent?: (event: AgentEvent) => void): Promise<void> {
  for await (const event of events) onEvent?.(event);
}

async function finishTask(options: TaskWorkerOptions, task: TaskRecordV4, outcome: TaskFinish, notifyOnSuccess = true): Promise<TaskRecord> {
  const attempts = task.attempts.length;
  if (task.arrangement?.kind !== "skill" && options.safeRetry === true && !options.signal.aborted &&
      outcome.status === "failed" && TRANSIENT_MODEL_CODES.has(outcome.error.code) && attempts > 0 && attempts < 3) {
    const retrying = unwrap(await options.store.retry(task.id, {
      error: outcome.error, runId: outcome.runId,
      nextRunAt: new Date((options.now ?? Date.now)() + RETRY_DELAYS[attempts - 1]!).toISOString(),
    }));
    try { options.onTaskRetry?.(retrying); } catch { /* Durable retry wins. */ }
    return retrying;
  }
  const durable: TaskFinish = {
    ...outcome,
    ...(options.notify === undefined || (outcome.status === "completed" && !notifyOnSuccess) ? {} : { notification: true }),
  };
  unwrap(await options.store.recordOutcome(task.id, durable));
  const terminal = unwrap(await options.store.finish(task.id, durable));
  await options.settlePreparedTask?.(terminal);
  try { options.onTaskFinished?.(terminal); } catch { /* Durable terminal write wins. */ }
  return terminal;
}

async function executeTask(options: TaskWorkerOptions, task: TaskRecordV4): Promise<TaskRecord> {
  options.onTaskStarted?.(task);
  if (options.signal.aborted) return finishTask(options, task, { status: "interrupted", runId: null, error: workerStoppedError() });

  let workspaceContext: TaskWorkerSnapshotContext | undefined;
  let prepared: PreparedWorkerTask | undefined;
  try {
    if (task.arrangement?.kind === "reminder") {
      return finishTask(options, task, { status: "completed", runId: null, execution: "deterministic", resultText: task.prompt });
    }
    if (task.arrangement?.kind === "todoist-brief" && options.todoistPlanningAvailable !== true) {
      throw new AgentError({ code: "TOOL_DENIED", message: "This worker has no Todoist planning source configured", retryable: false, phase: "approval" });
    }
    if (task.arrangement?.kind === "skill") {
      if (!options.prepareSkillTask) throw Object.assign(new Error("This worker has no trusted Skill executor"), { code: "SKILL_UNAVAILABLE" });
      prepared = await options.prepareSkillTask(task, options.signal);
    }
    if (task.arrangement === undefined || task.arrangement.kind === "rss-digest") prepared = await options.prepareTask?.(task, options.signal);
    if (task.arrangement?.kind === "rss-digest" && prepared === undefined) {
      throw new AgentError({ code: "TOOL_DENIED", message: "RSS arrangement has no matching authorized subscription binding", retryable: false, phase: "approval" });
    }
    if (task.arrangement === undefined) workspaceContext = await options.loadWorkspaceContext?.(task, options.signal);
  } catch (error) {
    return finishTask(options, task, options.signal.aborted
      ? { status: "interrupted", runId: null, error: workerStoppedError() }
      : { status: "failed", runId: null, error: taskError(error, "WORKSPACE_CONTEXT_READ_FAILED") });
  }
  if (options.signal.aborted) return finishTask(options, task, { status: "interrupted", runId: null, error: workerStoppedError() });
  if (prepared?.deterministicResult !== undefined) {
    return finishTask(options, task, { status: "completed", runId: null, execution: "deterministic", resultText: prepared.deterministicResult }, prepared.notifyOnSuccess !== false);
  }

  let handle: RunHandle;
  try {
    handle = await options.runtime.run({
      agentId: prepared?.agentId ?? (task.arrangement?.kind === "todoist-brief" ? "scheduled-todoist" : "scheduled-responder"),
      threadId: task.threadId!,
      signal: options.signal,
      ...(workspaceContext === undefined ? {} : { context: workspaceContext }),
      messages: [prepared?.message ?? {
        id: (options.generateId ?? randomUUID)(), role: "user", metadata: { source: "scheduled-task" },
        parts: [{ type: "text", text: prepared?.prompt ?? task.prompt }],
      }],
    });
  } catch (error) {
    return finishTask(options, task, options.signal.aborted
      ? { status: "interrupted", runId: null, error: workerStoppedError() }
      : { status: "failed", runId: null, error: taskError(error) });
  }

  let cancelSent = false;
  const cancelHandle = () => { if (!cancelSent) { cancelSent = true; void handle.cancel("worker_stopped").catch(() => undefined); } };
  options.signal.addEventListener("abort", cancelHandle, { once: true });
  if (options.signal.aborted) cancelHandle();

  let planningQuerySucceeded = false;
  const eventsDone = consumeEvents(handle.events, event => {
    if (task.arrangement?.kind !== "todoist-brief" || event.type !== "tool.call.completed" || event.data.toolName !== "todoist_list_tasks") return;
    const out = event.data.output;
    if (typeof out === "object" && out !== null && "ok" in out && out.ok === true && "value" in out && typeof out.value === "object" && out.value !== null && "view" in out.value && out.value.view === "planning") {
      planningQuerySucceeded = true;
    }
  });
  try {
    unwrap(await options.store.recordRunId(task.id, handle.runId));
  } catch (error) {
    cancelHandle();
    await Promise.allSettled([handle.result, eventsDone]);
    options.signal.removeEventListener("abort", cancelHandle);
    throw error;
  }
  let result: RunResult;
  try {
    result = await handle.result;
    await eventsDone;
  } catch (error) {
    return finishTask(options, task, {
      status: options.signal.aborted ? "interrupted" : "failed",
      runId: handle.runId,
      error: options.signal.aborted ? workerStoppedError() : taskError(error),
    });
  } finally {
    options.signal.removeEventListener("abort", cancelHandle);
  }

  if (result.status === "completed" && prepared !== undefined) result = { ...result, text: prepared.formatResult(result.text) };
  if (result.status === "completed" && task.arrangement?.kind === "todoist-brief" && !planningQuerySucceeded) {
    return finishTask(options, task, { status: "failed", runId: handle.runId, error: { code: "TASK_SOURCE_QUERY_FAILED", message: "Todoist report has no successful planning query receipt; model text alone is not a source result" } });
  }
  const outcome: TaskFinish = result.status === "completed"
    ? { status: "completed", runId: result.runId, resultText: result.text }
    : { status: options.signal.aborted ? "interrupted" : "failed", runId: result.runId,
        error: options.signal.aborted ? workerStoppedError() : (result.error ? { code: result.error.code, message: result.error.message } : { code: `RUN_${result.status.toUpperCase()}`, message: `Run ${result.status}` }) };
  return finishTask(options, task, outcome, prepared?.notifyOnSuccess !== false);
}

async function drainNotifications(options: TaskWorkerOptions): Promise<void> {
  if (!options.notify) return;
  const due = unwrap(await options.store.listNotifications((options.now ?? Date.now)()));
  for (const task of due) {
    if (options.signal.aborted) return;
    let delivery: void | DesktopNotificationDelivery;
    try { delivery = await options.notify(task); } catch (error) {
      const attempt = (task.notification?.attempts ?? 0) + 1;
      unwrap(await options.store.recordNotification(task.id, {
        ok: false, error: taskError(error, "NOTIFICATION_FAILED"),
        nextAttemptAt: attempt < 3 ? new Date((options.now ?? Date.now)() + RETRY_DELAYS[attempt - 1]!).toISOString() : null,
      }));
      continue;
    }
    unwrap(await options.store.recordNotification(task.id, delivery === FOREGROUND_NOTIFICATION_OMITTED ? { ok: true, delivery: "omitted" } : { ok: true }));
  }
}

export async function runTaskWorker(options: TaskWorkerOptions): Promise<void> {
  const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(interval) || interval < 0) throw new Error("pollIntervalMs must be a non-negative finite number");

  for (const task of unwrap(await options.store.listRunning())) {
    if (task.pendingOutcome !== null && task.pendingOutcome.runId === task.runId) {
      const terminal = unwrap(await options.store.finish(task.id, task.pendingOutcome));
      try { options.onTaskFinished?.(terminal); } catch { /* Durable outcome wins. */ }
    }
  }
  unwrap(await options.store.interruptRunning());
  await options.recoverPreparedTasks?.();

  while (!options.signal.aborted) {
    await drainNotifications(options);
    if (options.signal.aborted) return;
    let claimed: TaskRecordV4 | null;
    try { claimed = unwrap(await options.store.claimNextDue(options.signal)); } catch (e) {
      if (isAbortError(e, options.signal)) return;
      throw e;
    }
    if (claimed !== null) {
      await executeTask(options, claimed);
      continue;
    }
    try { await waitForSignal(interval, options.signal); } catch (e) {
      if (isAbortError(e, options.signal)) return;
      throw e;
    }
  }
}
