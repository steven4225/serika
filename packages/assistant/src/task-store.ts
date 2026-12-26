import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { creationReceipt, readCreationReceipt, type CreationReceipt } from "./creation-idempotency.js";
import { acquireFlock } from "./flock.js";
import { latestOccurrence, nextOccurrence, type Recurrence } from "./recurrence.js";
import { arrangementNeedsAttention, arrangementSettlement, arrangementWaiting, isSilentTaskCompletion, taskLifecycleStatuses, type TaskLifecycleStatus } from "./task-lifecycle.js";
import { readStoredWorkTask, WORK_TASK_MAX_ENTRIES, WorkTaskStoreError, type WorkTask } from "./work-task-store.js";
import { abortReason, throwIfAborted } from "./workspace-path.js";

export const TASK_WORKER_LOCK_FILE_NAME = "task-worker.lock";
export const TASK_PROMPT_MAX_BYTES = 16 * 1024;
export const TASK_LIST_DEFAULT_LIMIT = 20;
export const TASK_LIST_MAX_LIMIT = 50;
export const TASK_PREVIEW_MAX_CHARACTERS = 120;
export const RSS_DIGEST_TASK_PROMPT = "[runloom:rss-digest:v1] 定期 RSS 资讯简报：仅整理程序提供的订阅快照，不猜测当前新闻。";
export const taskStatuses = taskLifecycleStatuses;
export type TaskStatus = TaskLifecycleStatus;
export const TASK_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const TASK_MAX_ATTEMPTS = 3;
export const TASK_MAX_NOTIFICATION_ATTEMPTS = 3;

const legacyTaskStatuses = ["scheduled", "running", "completed", "failed", "cancelled", "interrupted"] as const;
export type LegacyTaskStatus = (typeof legacyTaskStatuses)[number];

export interface TaskError { code: string; message: string }

export type TaskArrangement =
  | { kind: "reminder"; source: "none"; notification: "always"; declarationVersion: 1 }
  | { kind: "todoist-brief"; source: "todoist-planning"; notification: "always"; declarationVersion: 1 }
  | { kind: "rss-digest"; source: "existing-rss-binding"; notification: "new-items"; declarationVersion: 1 }
  | { kind: "skill"; source: "none"; notification: "always"; declarationVersion: 1; skillId: string; skillHash: string };

export interface TaskRecord {
  kind: "arrangement";
  id: string;
  prompt: string;
  runAt: string;
  status: TaskStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  threadId: string | null;
  runId: string | null;
  resultText: string | null;
  error: TaskError | null;
  recurringTaskId?: string | null;
  arrangement?: TaskArrangement;
  execution?: "deterministic";
}

export interface TaskRecordV3 extends TaskRecord {
  recurringTaskId: string | null;
  acknowledgedAt: string | null;
}

export interface TaskAttempt {
  number: number;
  runId: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  error: TaskError | null;
}

export interface TaskNotification {
  status: "pending" | "submitted" | "failed" | "omitted";
  attempts: number;
  nextAttemptAt: string | null;
  error: TaskError | null;
}

export type TaskNotificationRecord =
  | { ok: true; delivery?: "omitted" }
  | { ok: false; error: TaskError; nextAttemptAt: string | null };

export interface TaskRecordV4 extends TaskRecordV3 {
  creation?: CreationReceipt;
  attempts: TaskAttempt[];
  retryAt: string | null;
  notification: TaskNotification | null;
  pendingOutcome: TaskFinish | null;
}

export type LegacyTaskRecord = Omit<TaskRecordV4, "kind" | "status"> & { status: LegacyTaskStatus };
export interface TaskDocumentV4 { version: 4; tasks: LegacyTaskRecord[]; recurringTasks: RecurringTaskRecord[] }
export interface TaskDocumentV5 { version: 5; tasks: Array<TaskRecordV4 | WorkTask>; recurringTasks: RecurringTaskRecord[] }
export type TaskDocument = TaskDocumentV5;
export type RecurringTaskStatus = "active" | "paused" | "cancelled";

export interface RecurringTaskRecord {
  creation?: CreationReceipt;
  id: string;
  prompt: string;
  recurrence: Recurrence;
  status: RecurringTaskStatus;
  createdAt: string;
  nextRunAt: string | null;
  arrangement?: TaskArrangement;
}

export interface CreateRecurringTaskInput { operationId?: string; prompt: string; recurrence: Recurrence; arrangement?: TaskArrangement }
export interface RecurringTaskListInput { status?: RecurringTaskStatus; limit?: number }
export interface RecurringTaskSummary {
  id: string;
  promptPreview: string;
  recurrence: Recurrence;
  status: RecurringTaskStatus;
  nextRunAt: string | null;
  arrangement?: TaskArrangement;
}
export interface RecurringTaskList { recurringTasks: RecurringTaskSummary[]; truncated: boolean }
export interface RecurringTaskDetail { recurringTask: RecurringTaskRecord; latestTask: TaskRecordV4 | null }
export interface CreateTaskInput { operationId?: string; prompt: string; runAt: string; arrangement?: TaskArrangement }

export interface TaskSummaryV3 {
  id: string;
  promptPreview: string;
  runAt: string;
  status: TaskStatus;
  finishedAt: string | null;
  resultPreview: string | null;
  error: { code: string; messagePreview: string } | null;
  recurringTaskId?: string | null;
  arrangement?: TaskArrangement;
  settlement?: "failed" | "interrupted";
  silentCompletion?: true;
  acknowledgedAt: string | null;
}

export type TaskListStatusFilter = TaskStatus | "attention";
export interface TaskListInput {
  status?: TaskListStatusFilter;
  limit?: number;
  recurringTaskId?: string;
  inbox?: boolean;
  before?: { createdAt: string; id: string };
}
export interface TaskListV3 { tasks: TaskSummaryV3[]; truncated: boolean; nextCursor?: { createdAt: string; id: string } }

export type TaskFinish =
  | { status: "completed"; runId: string; resultText: string; notification?: boolean }
  | { status: "completed"; runId: null; execution: "deterministic"; resultText: string; notification?: boolean }
  | { status: "failed" | "interrupted"; runId: string | null; error: TaskError; notification?: boolean };

export const taskStoreErrorCodes = [
  "INVALID_INPUT", "TASK_NOT_FOUND", "TASK_NOT_CANCELLABLE", "TASK_NOT_RESCHEDULABLE", "TASK_NOT_ACKNOWLEDGEABLE",
  "TASK_FILE_INVALID", "TASK_VERSION_UNSUPPORTED", "TASK_MIGRATION_REQUIRED", "RECURRING_TASK_NOT_FOUND",
  "RECURRING_TASK_CANCELLED", "READ_FAILED", "WRITE_FAILED", "COMMIT_UNCERTAIN",
] as const;
export type TaskStoreErrorCode = (typeof taskStoreErrorCodes)[number];
export interface TaskFailure { ok: false; error: { code: TaskStoreErrorCode; message: string } }
export type TaskStoreResult<T> = { ok: true; value: T } | TaskFailure;

export interface TaskStore {
  getHealthCounts(): Promise<TaskStoreResult<{ unacknowledgedCount: number; notificationFailureCount: number }>>;
  recordOutcome(id: string, outcome: TaskFinish): Promise<TaskStoreResult<TaskRecordV4>>;
  listRunning(): Promise<TaskStoreResult<TaskRecordV4[]>>;
  recordRunId(id: string, runId: string): Promise<TaskStoreResult<TaskRecordV4>>;
  retry(id: string, input: { error: TaskError; runId: string | null; nextRunAt: string }): Promise<TaskStoreResult<TaskRecordV4>>;
  listNotifications(now?: number): Promise<TaskStoreResult<TaskRecordV4[]>>;
  recordNotification(id: string, outcome: TaskNotificationRecord): Promise<TaskStoreResult<TaskRecordV4>>;
  create(input: CreateTaskInput, signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4>>;
  list(input?: TaskListInput): Promise<TaskStoreResult<TaskListV3>>;
  get(id: string): Promise<TaskStoreResult<TaskRecordV4>>;
  cancel(id: string, signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4>>;
  reschedule(id: string, runAt: string, signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4>>;
  acknowledge(id: string, signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4>>;
  claimNextDue(signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4 | null>>;
  finish(id: string, outcome: TaskFinish, signal?: AbortSignal): Promise<TaskStoreResult<TaskRecordV4>>;
  interruptRunning(signal?: AbortSignal): Promise<TaskStoreResult<number>>;
  listRecurring: (input?: RecurringTaskListInput) => Promise<TaskStoreResult<RecurringTaskList>>;
  createRecurring: (input: CreateRecurringTaskInput, signal?: AbortSignal) => Promise<TaskStoreResult<RecurringTaskRecord>>;
  getRecurring: (id: string) => Promise<TaskStoreResult<RecurringTaskDetail>>;
  pauseRecurring: (id: string, signal?: AbortSignal) => Promise<TaskStoreResult<RecurringTaskRecord>>;
  resumeRecurring: (id: string, signal?: AbortSignal) => Promise<TaskStoreResult<RecurringTaskRecord>>;
  cancelRecurring: (id: string, signal?: AbortSignal) => Promise<TaskStoreResult<RecurringTaskRecord>>;
}

export interface TaskStoreOptions { now?: () => number; generateId?: () => string }

export class TaskStoreError extends Error {
  constructor(readonly code: TaskStoreErrorCode, message: string) {
    super(message);
    this.name = "TaskStoreError";
  }
}

const neverAborted = new AbortController().signal;
const storedTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const inputDatePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;
const taskStatusSet = new Set<TaskStatus>(taskStatuses);
const legacyTaskStatusSet = new Set<LegacyTaskStatus>(legacyTaskStatuses);
const recurringStatusSet = new Set<RecurringTaskStatus>(["active", "paused", "cancelled"]);

const fail = (code: TaskStoreErrorCode, message: string): TaskFailure => ({ ok: false, error: { code, message } });
function raise(code: TaskStoreErrorCode, message: string): never { throw new TaskStoreError(code, message); }
const fsCode = (e: unknown): string | undefined => typeof e === "object" && e !== null && "code" in e ? String(e.code) : undefined;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTaskStatus = (v: unknown): v is TaskStatus => typeof v === "string" && taskStatusSet.has(v as TaskStatus);
const isLegacyTaskStatus = (v: unknown): v is LegacyTaskStatus => typeof v === "string" && legacyTaskStatusSet.has(v as LegacyTaskStatus);
const isRecurringStatus = (v: unknown): v is RecurringTaskStatus => typeof v === "string" && recurringStatusSet.has(v as RecurringTaskStatus);
const preview = (v: string): string => Array.from(v).slice(0, TASK_PREVIEW_MAX_CHARACTERS).join("");
const byCreatedDesc = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
  (Date.parse(b.createdAt) - Date.parse(a.createdAt)) || b.id.localeCompare(a.id);

export function validateTaskArrangement(value: unknown): TaskArrangement {
  if (!isObject(value) || Object.keys(value).some(k => !["kind", "source", "notification", "declarationVersion", ...(value.kind === "skill" ? ["skillId", "skillHash"] : [])].includes(k)) || value.declarationVersion !== 1) {
    raise("INVALID_INPUT", "Invalid task arrangement declaration");
  }
  if (value.kind === "reminder" && value.source === "none" && value.notification === "always") return { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 };
  if (value.kind === "todoist-brief" && value.source === "todoist-planning" && value.notification === "always") return { kind: "todoist-brief", source: "todoist-planning", notification: "always", declarationVersion: 1 };
  if (value.kind === "rss-digest" && value.source === "existing-rss-binding" && value.notification === "new-items") return { kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 };
  if (value.kind === "skill" && value.source === "none" && value.notification === "always" &&
      typeof value.skillId === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value.skillId) &&
      typeof value.skillHash === "string" && /^[a-f0-9]{64}$/.test(value.skillHash)) {
    return { kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: value.skillId, skillHash: value.skillHash };
  }
  raise("INVALID_INPUT", "Task source and notification must match the declared arrangement");
}

function storedArrangement(value: unknown): TaskArrangement | undefined {
  if (value === undefined) return undefined;
  try { return validateTaskArrangement(value); } catch { raise("TASK_FILE_INVALID", "Invalid stored task arrangement"); }
}

const allowsDeterministic = (task: { prompt?: unknown; arrangement?: unknown; recurringTaskId?: unknown }): boolean =>
  (isObject(task.arrangement) && task.arrangement.kind === "reminder") ||
  (task.prompt === RSS_DIGEST_TASK_PROMPT && typeof task.recurringTaskId === "string" && task.recurringTaskId.length > 0);

function validatePrompt(value: unknown, code: TaskStoreErrorCode = "INVALID_INPUT"): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) raise(code, "Task prompt must not be blank");
  if (Buffer.byteLength(value, "utf8") > TASK_PROMPT_MAX_BYTES) raise(code, `Task prompt exceeds the ${TASK_PROMPT_MAX_BYTES}-byte limit`);
}

function validateSkillPrompt(prompt: string, arrangement: unknown, code: TaskStoreErrorCode = "INVALID_INPUT"): void {
  if (isObject(arrangement) && arrangement.kind === "skill" && Buffer.byteLength(prompt, "utf8") > 4096) {
    raise(code, "Scheduled Skill input exceeds 4 KiB");
  }
}

function checkDateParts(match: RegExpExecArray, code: TaskStoreErrorCode, msg: string): void {
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map(i => Number(match[i]));
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const ms = match[7] === undefined ? 0 : Number(`0.${match[7]}`) * 1_000;
  if (month! < 1 || month! > 12 || hour! > 23 || minute! > 59 || second > 59 || ms > 999) raise(code, msg);
  const daysInMonth = new Date(Date.UTC(year!, month!, 0)).getUTCDate();
  if (day! < 1 || day! > daysInMonth || new Date(Date.UTC(year!, month! - 1, 1)).getUTCMonth() !== month! - 1) raise(code, msg);
}

function normalizeRunAt(value: unknown): string {
  if (typeof value !== "string") raise("INVALID_INPUT", "Task runAt must be an ISO date-time with a timezone");
  const match = inputDatePattern.exec(value);
  if (!match) raise("INVALID_INPUT", "Task runAt must include a date, time, and explicit timezone");
  checkDateParts(match, "INVALID_INPUT", "Task runAt must be a valid ISO date-time");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) raise("INVALID_INPUT", "Task runAt must be a valid ISO date-time");
  return new Date(time).toISOString();
}

function validateStoredTimestamp(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string") raise("TASK_FILE_INVALID", `${field} must be a UTC ISO timestamp`);
  const match = storedTimestampPattern.exec(value);
  if (!match) raise("TASK_FILE_INVALID", `${field} must be a UTC ISO timestamp`);
  checkDateParts(match, "TASK_FILE_INVALID", `${field} must be a valid UTC ISO timestamp`);
  if (!Number.isFinite(Date.parse(value))) raise("TASK_FILE_INVALID", `${field} must be a valid UTC ISO timestamp`);
}

function validateTaskError(value: unknown): TaskError {
  if (!isObject(value) || typeof value.code !== "string" || !value.code || typeof value.message !== "string" || !value.message) {
    raise("TASK_FILE_INVALID", "Task error must contain non-empty code and message");
  }
  return { code: value.code, message: value.message };
}

function validateFinish(outcome: unknown): asserts outcome is TaskFinish {
  if (!isObject(outcome) || !["completed", "failed", "interrupted"].includes(outcome.status as string)) raise("INVALID_INPUT", "Task finish status is invalid");
  if (outcome.notification !== undefined && typeof outcome.notification !== "boolean") raise("INVALID_INPUT", "Notification must be boolean");
  if (outcome.status === "completed") {
    const det = outcome.runId === null && outcome.execution === "deterministic";
    if ((!det && (typeof outcome.runId !== "string" || !outcome.runId)) || (outcome.execution !== undefined && !det) || typeof outcome.resultText !== "string") {
      raise("INVALID_INPUT", "Completed task outcome must contain runId and resultText");
    }
    return;
  }
  if (outcome.runId !== null && (typeof outcome.runId !== "string" || !outcome.runId)) raise("INVALID_INPUT", "Failed task runId must be a non-empty string or null");
  if (!isObject(outcome.error) || typeof outcome.error.code !== "string" || !outcome.error.code || typeof outcome.error.message !== "string" || !outcome.error.message) {
    raise("INVALID_INPUT", "Failed task outcome must contain an error");
  }
}

function validateDeliveryFields(value: Record<string, unknown>, version: number): Pick<TaskRecordV4, "attempts" | "retryAt" | "notification" | "pendingOutcome"> {
  if (version < 4) return {
    attempts: value.startedAt === null ? [] : [{ number: 1, runId: value.runId as string | null, startedAt: value.startedAt as string, finishedAt: value.finishedAt as string | null, status: value.status as TaskAttempt["status"], error: value.error as TaskError | null }],
    retryAt: null, notification: null, pendingOutcome: null,
  };
  if (!Array.isArray(value.attempts) || value.attempts.length > TASK_MAX_ATTEMPTS) raise("TASK_FILE_INVALID", "Invalid task attempts");
  const count = value.attempts.length;
  const attempts = value.attempts.map((raw, index): TaskAttempt => {
    if (!isObject(raw) || raw.number !== index + 1 || !["running", "completed", "failed", "interrupted"].includes(raw.status as string)) raise("TASK_FILE_INVALID", "Invalid task attempt");
    validateStoredTimestamp(raw.startedAt, "Attempt startedAt");
    if (raw.finishedAt !== null) validateStoredTimestamp(raw.finishedAt, "Attempt finishedAt");
    if (raw.runId !== null && (typeof raw.runId !== "string" || !raw.runId)) raise("TASK_FILE_INVALID", "Invalid attempt Run id");
    const error = raw.error === null ? null : validateTaskError(raw.error);
    if ((raw.status === "running") !== (raw.finishedAt === null) || ((raw.status === "failed" || raw.status === "interrupted") !== (error !== null)) || (raw.status === "completed" && raw.runId === null && value.execution !== "deterministic") || (raw.status === "running" && index !== count - 1)) {
      raise("TASK_FILE_INVALID", "Inconsistent attempt state");
    }
    return { number: index + 1, startedAt: raw.startedAt, finishedAt: raw.finishedAt as string | null, runId: raw.runId as string | null, status: raw.status as TaskAttempt["status"], error };
  });
  if (value.retryAt !== null) {
    validateStoredTimestamp(value.retryAt, "Task retryAt");
    if (value.status !== "scheduled" || attempts.length === 0 || attempts.length >= TASK_MAX_ATTEMPTS) raise("TASK_FILE_INVALID", "Invalid retry state");
  }
  const last = attempts.at(-1);
  if (value.status === "running" && (last?.status !== "running" || last.runId !== value.runId || last.startedAt !== value.startedAt)) raise("TASK_FILE_INVALID", "Running attempt does not match task");
  if (value.status !== "running" && last?.status === "running") raise("TASK_FILE_INVALID", "Unexpected running attempt");
  if (["completed", "failed", "interrupted"].includes(value.status as string) && (!last || last.status !== value.status || last.runId !== value.runId || last.finishedAt !== value.finishedAt || last.startedAt !== value.startedAt)) raise("TASK_FILE_INVALID", "Terminal attempt does not match task");
  if (value.status === "scheduled" && attempts.length > 0 && (value.retryAt === null || last?.status !== "failed")) raise("TASK_FILE_INVALID", "Scheduled attempt requires a failed retry");
  let notification: TaskNotification | null = null;
  if (value.notification !== null) {
    const raw = value.notification;
    if (!isObject(raw) || !["pending", "submitted", "failed", "omitted"].includes(raw.status as string) || !Number.isInteger(raw.attempts) || (raw.attempts as number) < 0 || (raw.attempts as number) > TASK_MAX_NOTIFICATION_ATTEMPTS || !["completed", "failed", "interrupted"].includes(value.status as string)) {
      raise("TASK_FILE_INVALID", "Invalid notification state");
    }
    if (raw.nextAttemptAt !== null) validateStoredTimestamp(raw.nextAttemptAt, "Notification nextAttemptAt");
    const error = raw.error === null ? null : validateTaskError(raw.error);
    const settled = raw.status === "submitted" || raw.status === "omitted";
    if ((raw.status === "failed") !== (error !== null) || (raw.status === "failed" && raw.attempts === 0) || (settled && (raw.nextAttemptAt !== null || raw.attempts === 0)) || (raw.status === "pending" && (raw.attempts !== 0 || raw.nextAttemptAt === null)) || (raw.attempts === TASK_MAX_NOTIFICATION_ATTEMPTS && raw.nextAttemptAt !== null)) {
      raise("TASK_FILE_INVALID", "Inconsistent notification state");
    }
    notification = { status: raw.status as TaskNotification["status"], attempts: raw.attempts as number, nextAttemptAt: raw.nextAttemptAt as string | null, error };
  }
  let pendingOutcome: TaskFinish | null = null;
  if (value.pendingOutcome !== null) {
    try { validateFinish(value.pendingOutcome); } catch { raise("TASK_FILE_INVALID", "Invalid pending outcome"); }
    pendingOutcome = value.pendingOutcome;
    if (value.status !== "running" || pendingOutcome.runId !== value.runId) raise("TASK_FILE_INVALID", "Pending outcome does not match running task");
    if (pendingOutcome.status === "completed" && pendingOutcome.runId === null && !allowsDeterministic(value)) raise("TASK_FILE_INVALID", "Deterministic outcome is not permitted for this task");
  }
  return { attempts, retryAt: value.retryAt as string | null, notification, pendingOutcome };
}

function finishAttempt(task: TaskRecordV4, outcome: TaskFinish, at: string): void {
  const attempt = task.attempts.at(-1);
  if (!attempt || attempt.status !== "running") raise("TASK_FILE_INVALID", "No running attempt");
  if (attempt.runId !== null && attempt.runId !== outcome.runId) raise("INVALID_INPUT", "Run id does not match running attempt");
  attempt.runId = outcome.runId;
  attempt.status = outcome.status;
  attempt.finishedAt = at;
  attempt.error = outcome.status === "completed" ? null : { ...outcome.error };
}

function validateRecord(value: unknown, version: 1 | 2 | 3 | 4): LegacyTaskRecord {
  if (!isObject(value)) raise("TASK_FILE_INVALID", "Task records must be objects");
  const arrangement = storedArrangement(value.arrangement);
  if (value.execution !== undefined && (value.execution !== "deterministic" || value.status !== "completed" || value.runId !== null || !allowsDeterministic(value))) {
    raise("TASK_FILE_INVALID", "Invalid deterministic execution receipt");
  }
  if (typeof value.id !== "string" || !value.id) raise("TASK_FILE_INVALID", "Task id must be non-empty");
  validatePrompt(value.prompt, "TASK_FILE_INVALID");
  validateSkillPrompt(value.prompt, arrangement, "TASK_FILE_INVALID");
  validateStoredTimestamp(value.runAt, "Task runAt");
  if (!isLegacyTaskStatus(value.status)) raise("TASK_FILE_INVALID", "Task status is invalid");
  validateStoredTimestamp(value.createdAt, "Task createdAt");
  for (const field of ["startedAt", "finishedAt"] as const) if (value[field] !== null) validateStoredTimestamp(value[field], `Task ${field}`);
  for (const field of ["threadId", "runId"] as const) {
    if (value[field] !== null && (typeof value[field] !== "string" || !(value[field] as string).length)) raise("TASK_FILE_INVALID", `Task ${field} must be a non-empty string or null`);
  }
  if (value.resultText !== null && typeof value.resultText !== "string") raise("TASK_FILE_INVALID", "Task resultText must be a string or null");
  const error = value.error === null ? null : validateTaskError(value.error);
  let acknowledgedAt: string | null = null;
  if (version >= 3 && value.acknowledgedAt !== null) {
    validateStoredTimestamp(value.acknowledgedAt, "Task acknowledgedAt");
    acknowledgedAt = value.acknowledgedAt;
  }
  if (version !== 1 && value.recurringTaskId !== null && (typeof value.recurringTaskId !== "string" || !value.recurringTaskId)) {
    raise("TASK_FILE_INVALID", "Task recurringTaskId must be a non-empty string or null");
  }
  if ((value.status === "scheduled" || value.status === "cancelled") &&
      (value.startedAt !== null || value.threadId !== null || value.runId !== null || value.resultText !== null || error !== null || (value.status === "scheduled" && value.finishedAt !== null) || acknowledgedAt !== null)) {
    raise("TASK_FILE_INVALID", `Task ${value.status} state has inconsistent execution fields`);
  }
  if (value.status === "running" && (value.startedAt === null || value.finishedAt !== null || value.threadId === null || (version < 4 && value.runId !== null) || value.resultText !== null || error !== null || acknowledgedAt !== null)) {
    raise("TASK_FILE_INVALID", "Task running state has inconsistent execution fields");
  }
  if (value.status === "completed" && (value.startedAt === null || value.finishedAt === null || value.threadId === null || (value.runId === null && value.execution !== "deterministic") || value.resultText === null || error !== null)) {
    raise("TASK_FILE_INVALID", "Task completed state has inconsistent execution fields");
  }
  if ((value.status === "failed" || value.status === "interrupted") && (value.startedAt === null || value.finishedAt === null || value.threadId === null || value.resultText !== null || error === null)) {
    raise("TASK_FILE_INVALID", `Task ${value.status} state has inconsistent execution fields`);
  }
  return {
    id: value.id, prompt: value.prompt, runAt: value.runAt, status: value.status,
    createdAt: value.createdAt, startedAt: value.startedAt as string | null, finishedAt: value.finishedAt as string | null,
    threadId: value.threadId as string | null, runId: value.runId as string | null, resultText: value.resultText as string | null,
    error, acknowledgedAt, recurringTaskId: version !== 1 ? (value.recurringTaskId as string | null) : null,
    ...(arrangement ? { arrangement } : {}),
    ...(value.execution === "deterministic" ? { execution: "deterministic" as const } : {}),
    ...validateDeliveryFields(value, version),
    ...(value.creation === undefined ? {} : { creation: readCreationReceipt(value.creation)! }),
  };
}

function normalizeRecurrenceShape(value: Record<string, unknown>): Recurrence {
  return value.kind === "daily"
    ? { kind: "daily", time: value.time as string, utcOffset: value.utcOffset as string }
    : { kind: "weekly", weekday: value.weekday as number, time: value.time as string, utcOffset: value.utcOffset as string };
}

function validateRecurringTask(value: unknown): RecurringTaskRecord {
  if (!isObject(value)) raise("TASK_FILE_INVALID", "Recurring task records must be objects");
  if (typeof value.id !== "string" || !value.id) raise("TASK_FILE_INVALID", "Recurring task id must be non-empty");
  validatePrompt(value.prompt, "TASK_FILE_INVALID");
  validateSkillPrompt(value.prompt, value.arrangement, "TASK_FILE_INVALID");
  if (!isObject(value.recurrence)) raise("TASK_FILE_INVALID", "Recurring task recurrence must be an object");
  try { nextOccurrence(value.recurrence as Recurrence, "2026-01-01T00:00:00.000Z"); } catch { raise("TASK_FILE_INVALID", "Recurring task recurrence is invalid"); }
  const recurrence = normalizeRecurrenceShape(value.recurrence);
  if (!isRecurringStatus(value.status)) raise("TASK_FILE_INVALID", "Recurring task status is invalid");
  validateStoredTimestamp(value.createdAt, "Recurring task createdAt");
  if (value.nextRunAt !== null) validateStoredTimestamp(value.nextRunAt, "Recurring task nextRunAt");
  if (value.status === "active" && value.nextRunAt === null) raise("TASK_FILE_INVALID", "Active recurring task must have nextRunAt");
  if (value.status !== "active" && value.nextRunAt !== null) raise("TASK_FILE_INVALID", `Recurring task ${value.status} state must not have nextRunAt`);
  return {
    id: value.id, prompt: value.prompt, recurrence, status: value.status, createdAt: value.createdAt,
    nextRunAt: value.nextRunAt as string | null,
    ...(value.creation === undefined ? {} : { creation: readCreationReceipt(value.creation)! }),
    ...(value.arrangement === undefined ? {} : { arrangement: storedArrangement(value.arrangement)! }),
  };
}

function validateRecurringCollection(rawList: unknown, tasks: ReadonlyArray<{ kind?: string; recurringTaskId?: string | null; creation?: CreationReceipt }>): RecurringTaskRecord[] {
  if (!Array.isArray(rawList)) raise("TASK_FILE_INVALID", "Task file recurringTasks must be an array");
  const ids = new Set<string>();
  const recurringTasks = rawList.map(raw => {
    const rec = validateRecurringTask(raw);
    if (ids.has(rec.id)) raise("TASK_FILE_INVALID", `Duplicate recurring task id: ${rec.id}`);
    ids.add(rec.id);
    return rec;
  });
  for (const t of tasks) {
    if ((t.kind === undefined || t.kind === "arrangement") && t.recurringTaskId != null && !ids.has(t.recurringTaskId)) {
      raise("TASK_FILE_INVALID", `Task references missing recurring task: ${t.recurringTaskId}`);
    }
  }
  const ops = [...tasks, ...recurringTasks].flatMap(t => t.creation ? [t.creation.operationId] : []);
  if (new Set(ops).size !== ops.length) raise("TASK_FILE_INVALID", "Duplicate creation operation ID");
  return recurringTasks;
}

export function readLegacyTaskDocument(value: unknown): TaskDocumentV4 {
  if (!isObject(value)) raise("TASK_FILE_INVALID", "Task file must contain a JSON object");
  if (value.version !== 1 && value.version !== 2 && value.version !== 3 && value.version !== 4) raise("TASK_VERSION_UNSUPPORTED", "Unsupported task file version");
  if (!Array.isArray(value.tasks)) raise("TASK_FILE_INVALID", "Task file tasks must be an array");
  const ids = new Set<string>();
  const tasks = value.tasks.map(raw => {
    const task = validateRecord(raw, value.version as 1 | 2 | 3 | 4);
    if (ids.has(task.id)) raise("TASK_FILE_INVALID", `Duplicate task id: ${task.id}`);
    ids.add(task.id);
    return task;
  });
  return { version: 4, tasks, recurringTasks: value.version === 1 ? [] : validateRecurringCollection(value.recurringTasks, tasks) };
}

function migrationRequired(file: string): never {
  const quote = (entry: string) => `'${entry.replaceAll("'", "'\\''")}'`;
  const script = fileURLToPath(new URL("../scripts/task-store-upgrade.mjs", import.meta.url));
  const command = [process.execPath, script, "--data", dirname(file)].map(quote).join(" ");
  raise("TASK_MIGRATION_REQUIRED", `任务记录需要离线升级到 tasks.json v5。先预览：${command} --dry-run；确认后：${command} --upgrade。启动时不会自动迁移。`);
}

function legacyStatusForV5(value: unknown): LegacyTaskStatus {
  if (!isObject(value) || !isTaskStatus(value.status)) raise("TASK_FILE_INVALID", "Task status is invalid");
  if (value.status === "running" || value.status === "completed" || value.status === "cancelled") return value.status;
  if (value.error === null) return "scheduled";
  const last = Array.isArray(value.attempts) ? value.attempts.at(-1) : undefined;
  return isObject(last) && last.status === "interrupted" ? "interrupted" : "failed";
}

function validateArrangementRecord(value: Record<string, unknown>): TaskRecordV4 {
  const legacy = validateRecord({ ...value, status: legacyStatusForV5(value) }, 4);
  if (value.kind !== "arrangement") raise("TASK_FILE_INVALID", "Arrangement task kind is invalid");
  if (!isTaskStatus(value.status)) raise("TASK_FILE_INVALID", "Task status is invalid");
  const task: TaskRecordV4 = { ...legacy, kind: "arrangement", status: value.status };
  if (task.status === "pending" && task.error !== null) {
    const settlement = arrangementSettlement(task);
    if (settlement === null || legacy.status !== settlement) raise("TASK_FILE_INVALID", "Pending attention does not match its attempt");
  } else if (legacy.status === "scheduled" && task.status !== "pending") {
    raise("TASK_FILE_INVALID", "Waiting arrangement must stay pending");
  } else if (task.status !== "pending" && task.status !== legacy.status) {
    raise("TASK_FILE_INVALID", "Task status does not match its execution fields");
  }
  if (arrangementWaiting(task) && task.finishedAt !== null) raise("TASK_FILE_INVALID", "Waiting arrangement has finishedAt");
  return task;
}

function validateDocument(value: unknown): TaskDocumentV5 {
  if (!isObject(value)) raise("TASK_FILE_INVALID", "Task file must contain a JSON object");
  if (value.version === 1 || value.version === 2 || value.version === 3 || value.version === 4) raise("TASK_MIGRATION_REQUIRED", "Task file requires the offline v5 upgrade");
  if (value.version !== 5) raise("TASK_VERSION_UNSUPPORTED", "Unsupported task file version");
  if (!Array.isArray(value.tasks)) raise("TASK_FILE_INVALID", "Task file tasks must be an array");
  const ids = new Set<string>();
  let workTasks = 0;
  const tasks = value.tasks.map(raw => {
    if (!isObject(raw)) raise("TASK_FILE_INVALID", "Task records must be objects");
    let task: TaskRecordV4 | WorkTask;
    if (raw.kind === "work") {
      try { task = readStoredWorkTask(raw); } catch (e) {
        if (e instanceof WorkTaskStoreError) raise("TASK_FILE_INVALID", e.message);
        throw e;
      }
      workTasks += 1;
    } else task = validateArrangementRecord(raw);
    if (ids.has(task.id)) raise("TASK_FILE_INVALID", `Duplicate task id: ${task.id}`);
    ids.add(task.id);
    return task;
  });
  if (workTasks > WORK_TASK_MAX_ENTRIES) raise("TASK_FILE_INVALID", "Work task limit reached");
  return { version: 5, tasks, recurringTasks: validateRecurringCollection(value.recurringTasks, tasks) };
}

function validateLimit(limit: unknown, label: string): number {
  if (limit === undefined) return TASK_LIST_DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > TASK_LIST_MAX_LIMIT) {
    raise("INVALID_INPUT", `${label} limit must be an integer from 1 to ${TASK_LIST_MAX_LIMIT}`);
  }
  return limit;
}

function errorResult(error: unknown, signal: AbortSignal, write: boolean): TaskFailure {
  if (error instanceof TaskStoreError && error.code === "COMMIT_UNCERTAIN") return fail(error.code, error.message);
  if (signal.aborted) throw abortReason(signal);
  if (error instanceof TaskStoreError) return fail(error.code, error.message);
  return fail(write ? "WRITE_FAILED" : "READ_FAILED", write ? "Unable to write tasks" : "Unable to read tasks");
}

function arrangementById(document: TaskDocument, id: string): TaskRecordV4 {
  const task = document.tasks.find(candidate => candidate.id === id);
  if (!task || task.kind !== "arrangement") raise("TASK_NOT_FOUND", `Task not found: ${id}`);
  return task;
}

export interface TaskFilePort {
  readonly filePath: string;
  read(): Promise<TaskDocumentV5>;
  edit<T>(operation: (document: TaskDocumentV5) => T): Promise<T>;
}

export class WorkspaceTaskStore implements TaskStore, TaskFilePort {
  readonly #root: string;
  readonly #file: string;
  readonly #directory: string;
  readonly #lockFile: string;
  readonly #now: () => number;
  readonly #generateId: () => string;
  #commitUncertain = false;
  #writeFailed = false;

  constructor(filePath: string, options: TaskStoreOptions = {}) {
    this.#file = resolve(filePath);
    this.#directory = dirname(this.#file);
    this.#root = dirname(this.#directory);
    this.#lockFile = `${this.#file}.lock`;
    this.#now = options.now ?? Date.now;
    this.#generateId = options.generateId ?? randomUUID;
  }

  get filePath(): string { return this.#file; }
  read(): Promise<TaskDocumentV5> { return this.#read(); }
  edit<T>(operation: (document: TaskDocumentV5) => T): Promise<T> { return this.#update(neverAborted, operation); }

  async create(input: CreateTaskInput, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    try {
      throwIfAborted(signal);
      if (!isObject(input)) raise("INVALID_INPUT", "Task input must be an object");
      validatePrompt(input.prompt);
      validateSkillPrompt(input.prompt, input.arrangement);
      if (isObject(input.arrangement) && input.arrangement.kind === "skill" && Object.keys(input).some(k => !["prompt", "runAt", "arrangement", "operationId"].includes(k))) {
        raise("INVALID_INPUT", "Unexpected scheduled Skill field");
      }
      const runAt = normalizeRunAt(input.runAt);
      const arrangement = input.arrangement === undefined ? undefined : validateTaskArrangement(input.arrangement);
      const receipt = creationReceipt(input.operationId as string | undefined, { kind: "once", prompt: input.prompt, runAt, ...(arrangement ? { arrangement } : {}) });
      if (!receipt && Date.parse(runAt) <= this.#now()) raise("INVALID_INPUT", "Task runAt must be later than the current time");
      const task: TaskRecordV4 = {
        ...(receipt ? { creation: receipt } : {}),
        kind: "arrangement", id: this.#generateId(), prompt: input.prompt, runAt, status: "pending",
        createdAt: new Date(this.#now()).toISOString(), startedAt: null, finishedAt: null, threadId: null, runId: null,
        resultText: null, error: null, acknowledgedAt: null, recurringTaskId: null,
        attempts: [], retryAt: null, notification: null, pendingOutcome: null,
        ...(arrangement ? { arrangement } : {}),
      };
      if (!task.id) raise("WRITE_FAILED", "Task id generator returned an empty id");
      const value = await this.#update(signal, document => {
        const existing = receipt && [...document.tasks, ...document.recurringTasks].find(item => item.creation?.operationId === receipt.operationId);
        if (existing) {
          if (existing.creation!.requestHash !== receipt.requestHash || !("runAt" in existing)) raise("INVALID_INPUT", "同一创建操作的内容已变化，请先核对原安排。");
          return existing as TaskRecordV4;
        }
        if (Date.parse(runAt) <= this.#now()) raise("INVALID_INPUT", "Task runAt must be later than the current time");
        document.tasks.push(task);
        return task;
      });
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async createRecurring(input: CreateRecurringTaskInput, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<RecurringTaskRecord>> {
    try {
      throwIfAborted(signal);
      const now = this.#now();
      if (!isObject(input)) raise("INVALID_INPUT", "Recurring task input must be an object");
      validatePrompt(input.prompt);
      validateSkillPrompt(input.prompt, input.arrangement);
      if (isObject(input.arrangement) && input.arrangement.kind === "skill" && Object.keys(input).some(k => !["prompt", "recurrence", "arrangement", "operationId"].includes(k))) {
        raise("INVALID_INPUT", "Unexpected scheduled Skill field");
      }
      if (!isObject(input.recurrence)) raise("INVALID_INPUT", "Recurring task recurrence must be an object");
      let nextRunAt: string;
      try { nextRunAt = nextOccurrence(input.recurrence as Recurrence, new Date(now).toISOString()); } catch (e) {
        if (e instanceof TypeError || e instanceof RangeError) raise("INVALID_INPUT", e.message);
        throw e;
      }
      const recurrence = normalizeRecurrenceShape(input.recurrence);
      const arrangement = input.arrangement === undefined ? undefined : validateTaskArrangement(input.arrangement);
      const receipt = creationReceipt(input.operationId as string | undefined, { kind: "recurring", prompt: input.prompt, recurrence, ...(arrangement ? { arrangement } : {}) });
      const recurringTask: RecurringTaskRecord = {
        ...(receipt ? { creation: receipt } : {}),
        id: this.#generateId(), prompt: input.prompt, recurrence: structuredClone(recurrence),
        status: "active", createdAt: new Date(now).toISOString(), nextRunAt,
        ...(arrangement ? { arrangement } : {}),
      };
      if (!recurringTask.id) raise("WRITE_FAILED", "Recurring task id generator returned an empty id");
      const value = await this.#update(signal, document => {
        const existing = receipt && [...document.tasks, ...document.recurringTasks].find(item => item.creation?.operationId === receipt.operationId);
        if (existing) {
          if (existing.creation!.requestHash !== receipt.requestHash || !("recurrence" in existing)) raise("INVALID_INPUT", "同一创建操作的内容已变化，请先核对原安排。");
          return existing as RecurringTaskRecord;
        }
        document.recurringTasks.push(recurringTask);
        return recurringTask;
      });
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async list(input?: TaskListInput): Promise<TaskStoreResult<TaskListV3>> {
    try {
      if (input !== undefined && !isObject(input)) raise("INVALID_INPUT", "Task list input must be an object");
      if (input?.status !== undefined && !isTaskStatus(input.status) && input.status !== "attention") raise("INVALID_INPUT", "Task list status is invalid");
      if (input?.recurringTaskId !== undefined && (typeof input.recurringTaskId !== "string" || !input.recurringTaskId)) raise("INVALID_INPUT", "Task recurringTaskId must be a non-empty string");
      if (input?.inbox !== undefined && typeof input.inbox !== "boolean") raise("INVALID_INPUT", "Task inbox filter must be a boolean");
      const rawBefore = input?.before as unknown;
      if (rawBefore !== undefined && (!isObject(rawBefore) || typeof rawBefore.createdAt !== "string" || !Number.isFinite(Date.parse(rawBefore.createdAt)) || typeof rawBefore.id !== "string" || !rawBefore.id)) {
        raise("INVALID_INPUT", "Task list cursor is invalid");
      }
      const before = input?.before as TaskListInput["before"];
      const limit = validateLimit(input?.limit, "Task list");
      const document = await this.#read();
      const sorted = document.tasks.filter((task): task is TaskRecordV4 => {
        if (task.kind !== "arrangement") return false;
        if (before) {
          const diff = Date.parse(task.createdAt) - Date.parse(before.createdAt);
          if (diff > 0 || (diff === 0 && task.id.localeCompare(before.id) >= 0)) return false;
        }
        if (input?.recurringTaskId !== undefined && task.recurringTaskId !== input.recurringTaskId) return false;
        if (input?.inbox === true && (task.acknowledgedAt !== null || (task.status !== "completed" && !arrangementNeedsAttention(task)))) return false;
        if (input?.status === undefined) return true;
        if (input.status === "attention") return arrangementNeedsAttention(task);
        if (input.status === "pending") return arrangementWaiting(task);
        return task.status === input.status;
      }).sort(byCreatedDesc);
      const visible = sorted.slice(0, limit);
      return {
        ok: true,
        value: {
          tasks: visible.map(task => ({
            id: task.id, promptPreview: preview(task.prompt), runAt: task.runAt, status: task.status, finishedAt: task.finishedAt,
            resultPreview: task.status === "completed" && task.resultText !== null ? preview(task.resultText) : null,
            error: arrangementNeedsAttention(task) && task.error !== null ? { code: task.error.code, messagePreview: preview(task.error.message) } : null,
            ...(arrangementSettlement(task) === null ? {} : { settlement: arrangementSettlement(task)! }),
            ...(isSilentTaskCompletion(task) ? { silentCompletion: true as const } : {}),
            acknowledgedAt: task.acknowledgedAt ?? null, recurringTaskId: task.recurringTaskId ?? null,
            ...(task.arrangement === undefined ? {} : { arrangement: { ...task.arrangement } }),
          })),
          truncated: sorted.length > limit,
          ...(sorted.length > limit && visible.length ? { nextCursor: { createdAt: visible.at(-1)!.createdAt, id: visible.at(-1)!.id } } : {}),
        },
      };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  async listRecurring(input?: RecurringTaskListInput): Promise<TaskStoreResult<RecurringTaskList>> {
    try {
      if (input !== undefined && !isObject(input)) raise("INVALID_INPUT", "Recurring task list input must be an object");
      if (input?.status !== undefined && !isRecurringStatus(input.status)) raise("INVALID_INPUT", "Recurring task list status is invalid");
      const limit = validateLimit(input?.limit, "Recurring task list");
      const document = await this.#read();
      const sorted = (input?.status === undefined ? [...document.recurringTasks] : document.recurringTasks.filter(t => t.status === input.status)).sort(byCreatedDesc);
      return {
        ok: true,
        value: {
          recurringTasks: sorted.slice(0, limit).map(t => ({
            id: t.id, promptPreview: preview(t.prompt), recurrence: structuredClone(t.recurrence),
            status: t.status, nextRunAt: t.nextRunAt, ...(t.arrangement === undefined ? {} : { arrangement: { ...t.arrangement } }),
          })),
          truncated: sorted.length > limit,
        },
      };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  async getRecurring(id: string): Promise<TaskStoreResult<RecurringTaskDetail>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Recurring task id must be non-empty");
    try {
      const document = await this.#read();
      const recurringTask = document.recurringTasks.find(c => c.id === id);
      if (!recurringTask) return fail("RECURRING_TASK_NOT_FOUND", `Recurring task not found: ${id}`);
      const latestTask = document.tasks.filter((t): t is TaskRecordV4 => t.kind === "arrangement" && t.recurringTaskId === id).sort(byCreatedDesc)[0];
      return { ok: true, value: { recurringTask: structuredClone(recurringTask), latestTask: latestTask ? structuredClone(latestTask) : null } };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  pauseRecurring(id: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<RecurringTaskRecord>> {
    return this.#updateRecurring(id, signal, task => {
      if (task.status === "cancelled") raise("RECURRING_TASK_CANCELLED", `Recurring task is cancelled: ${id}`);
      if (task.status === "active") { task.status = "paused"; task.nextRunAt = null; }
      return task;
    });
  }

  resumeRecurring(id: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<RecurringTaskRecord>> {
    return this.#updateRecurring(id, signal, task => {
      if (task.status === "cancelled") raise("RECURRING_TASK_CANCELLED", `Recurring task is cancelled: ${id}`);
      if (task.status === "paused") { task.status = "active"; task.nextRunAt = nextOccurrence(task.recurrence, new Date(this.#now()).toISOString()); }
      return task;
    });
  }

  cancelRecurring(id: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<RecurringTaskRecord>> {
    return this.#updateRecurring(id, signal, task => {
      if (task.status !== "cancelled") { task.status = "cancelled"; task.nextRunAt = null; }
      return task;
    });
  }

  async get(id: string): Promise<TaskStoreResult<TaskRecordV4>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Task id must be non-empty");
    try {
      const task = (await this.#read()).tasks.find(c => c.id === id);
      return !task || task.kind !== "arrangement" ? fail("TASK_NOT_FOUND", `Task not found: ${id}`) : { ok: true, value: structuredClone(task) };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  cancel(id: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    return this.#updateTask(id, task => {
      if (task.status === "cancelled") return task;
      if (!arrangementWaiting(task)) raise("TASK_NOT_CANCELLABLE", `Task cannot be cancelled in ${task.status} state`);
      task.status = "cancelled";
      task.retryAt = null;
      task.finishedAt = new Date(this.#now()).toISOString();
      return task;
    }, signal);
  }

  async reschedule(id: string, runAt: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Task id must be non-empty");
    try {
      throwIfAborted(signal);
      const normalized = normalizeRunAt(runAt);
      const value = await this.#update(signal, document => {
        const task = arrangementById(document, id);
        if (!arrangementWaiting(task) || task.recurringTaskId != null) raise("TASK_NOT_RESCHEDULABLE", `Task cannot be rescheduled in ${task.status} state`);
        if (Date.parse(normalized) <= this.#now()) raise("INVALID_INPUT", "Task runAt must be later than the current time");
        task.runAt = normalized;
        if (task.retryAt !== null) task.retryAt = normalized;
        return task;
      });
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  acknowledge(id: string, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    return this.#updateTask(id, task => {
      if (task.status !== "completed" && !arrangementNeedsAttention(task)) raise("TASK_NOT_ACKNOWLEDGEABLE", `Task cannot be acknowledged in ${task.status} state`);
      if (task.acknowledgedAt === null) task.acknowledgedAt = new Date(this.#now()).toISOString();
      return task;
    }, signal);
  }

  async claimNextDue(signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4 | null>> {
    try {
      throwIfAborted(signal);
      const now = this.#now();
      const value = await this.#update(signal, document => {
        const dueTasks = document.tasks
          .filter((t): t is TaskRecordV4 => t.kind === "arrangement" && arrangementWaiting(t) && Date.parse(t.retryAt ?? t.runAt) <= now && t.attempts.length < TASK_MAX_ATTEMPTS)
          .map(task => ({ kind: "task" as const, runAt: task.retryAt ?? task.runAt, createdAt: task.createdAt, id: task.id, task }));
        const dueRecurring = document.recurringTasks
          .filter(t => t.status === "active" && t.nextRunAt !== null && Date.parse(t.nextRunAt) <= now)
          .map(task => ({ kind: "recurring" as const, runAt: task.nextRunAt!, createdAt: task.createdAt, id: task.id, task }));
        const due = [...dueTasks, ...dueRecurring].sort((a, b) =>
          (Date.parse(a.runAt) - Date.parse(b.runAt)) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)) || a.id.localeCompare(b.id))[0];
        if (!due) return null;
        const nowIso = new Date(now).toISOString();
        if (due.kind === "task") {
          due.task.status = "running";
          due.task.startedAt = nowIso;
          due.task.threadId = this.#generateId();
          due.task.retryAt = null;
          due.task.attempts.push({ number: due.task.attempts.length + 1, runId: null, startedAt: nowIso, finishedAt: null, status: "running", error: null });
          if (!due.task.threadId) raise("WRITE_FAILED", "Task thread id generator returned an empty id");
          return due.task;
        }
        const taskId = this.#generateId(), threadId = this.#generateId();
        if (!taskId || !threadId || taskId === threadId) raise("WRITE_FAILED", "Recurring task id generator returned invalid ids");
        const task: TaskRecordV4 = {
          kind: "arrangement", id: taskId, prompt: due.task.prompt,
          runAt: due.task.arrangement ? latestOccurrence(due.task.recurrence, nowIso) : due.task.nextRunAt!,
          status: "running", createdAt: nowIso, startedAt: nowIso, finishedAt: null, threadId, runId: null,
          resultText: null, error: null, acknowledgedAt: null, recurringTaskId: due.task.id,
          attempts: [{ number: 1, runId: null, startedAt: nowIso, finishedAt: null, status: "running", error: null }],
          retryAt: null, notification: null, pendingOutcome: null,
          ...(due.task.arrangement ? { arrangement: { ...due.task.arrangement } } : {}),
        };
        due.task.nextRunAt = nextOccurrence(due.task.recurrence, nowIso);
        document.tasks.push(task);
        return task;
      });
      return { ok: true, value: value === null ? null : structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async finish(id: string, outcome: TaskFinish, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Task id must be non-empty");
    try {
      throwIfAborted(signal);
      validateFinish(outcome);
      const value = await this.#update(signal, document => {
        const task = arrangementById(document, id);
        if (task.status !== "running") raise("INVALID_INPUT", "Only a running task can be finished");
        if (outcome.status === "completed" && outcome.runId === null && !allowsDeterministic(task)) raise("INVALID_INPUT", "Deterministic completion is not permitted for this task");
        if (task.pendingOutcome !== null && !isDeepStrictEqual(task.pendingOutcome, outcome)) raise("INVALID_INPUT", "Finish outcome differs from persisted outcome");
        const now = this.#now(), finishedAt = new Date(now).toISOString();
        task.status = outcome.status === "completed" ? "completed" : "pending";
        task.finishedAt = finishedAt;
        task.runId = outcome.runId;
        task.acknowledgedAt = null;
        task.retryAt = null;
        task.pendingOutcome = null;
        if (outcome.status === "completed" && outcome.runId === null) task.execution = "deterministic";
        finishAttempt(task, outcome, finishedAt);
        task.notification = outcome.notification === true ? { status: "pending", attempts: 0, nextAttemptAt: finishedAt, error: null } : null;
        task.resultText = outcome.status === "completed" ? outcome.resultText : null;
        task.error = outcome.status === "completed" ? null : { ...outcome.error };
        if (task.recurringTaskId != null) {
          const rec = document.recurringTasks.find(c => c.id === task.recurringTaskId);
          if (rec?.status === "active" && rec.nextRunAt !== null && Date.parse(rec.nextRunAt) <= now) {
            rec.nextRunAt = nextOccurrence(rec.recurrence, finishedAt);
          }
        }
        return task;
      });
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async interruptRunning(signal: AbortSignal = neverAborted): Promise<TaskStoreResult<number>> {
    try {
      throwIfAborted(signal);
      const value = await this.#update(signal, document => {
        let interrupted = 0;
        const finishedAt = new Date(this.#now()).toISOString();
        for (const task of document.tasks) {
          if (task.kind !== "arrangement" || task.status !== "running") continue;
          if (task.pendingOutcome !== null) raise("INVALID_INPUT", "Pending outcomes must be recovered before interrupting");
          task.status = "pending";
          task.finishedAt = finishedAt;
          task.error = { code: "WORKER_INTERRUPTED", message: "Task was interrupted by worker shutdown or restart" };
          task.acknowledgedAt = null;
          finishAttempt(task, { status: "interrupted", runId: task.runId, error: task.error }, finishedAt);
          interrupted += 1;
        }
        return interrupted;
      });
      return { ok: true, value };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async listRunning(): Promise<TaskStoreResult<TaskRecordV4[]>> {
    try {
      const tasks = (await this.#read()).tasks.filter((t): t is TaskRecordV4 => t.kind === "arrangement" && t.status === "running");
      if (tasks.length > 100) raise("TASK_FILE_INVALID", "Too many running tasks to recover safely");
      return { ok: true, value: structuredClone(tasks) };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  async getHealthCounts(): Promise<TaskStoreResult<{ unacknowledgedCount: number; notificationFailureCount: number }>> {
    try {
      const tasks = (await this.#read()).tasks;
      return {
        ok: true,
        value: {
          unacknowledgedCount: tasks.filter(t => t.kind === "arrangement" && t.acknowledgedAt === null && (t.status === "completed" || arrangementNeedsAttention(t))).length,
          notificationFailureCount: tasks.filter(t => t.kind === "arrangement" && t.notification?.status === "failed").length,
        },
      };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  recordRunId(id: string, runId: string): Promise<TaskStoreResult<TaskRecordV4>> {
    if (typeof runId !== "string" || !runId) return Promise.resolve(fail("INVALID_INPUT", "Run id must be non-empty"));
    return this.#updateTask(id, task => {
      if (task.status !== "running" || task.pendingOutcome !== null) raise("INVALID_INPUT", "Only a running task accepts a Run id");
      if (task.runId !== null && task.runId !== runId) raise("INVALID_INPUT", "Run id already recorded");
      task.runId = runId;
      task.attempts.at(-1)!.runId = runId;
      return task;
    });
  }

  async recordOutcome(id: string, outcome: TaskFinish): Promise<TaskStoreResult<TaskRecordV4>> {
    try { validateFinish(outcome); } catch (error) { return errorResult(error, neverAborted, true); }
    return this.#updateTask(id, task => {
      if (task.status !== "running" || task.runId !== outcome.runId || task.pendingOutcome !== null) raise("INVALID_INPUT", "Outcome does not match active Run");
      if (outcome.status === "completed" && outcome.runId === null && !allowsDeterministic(task)) raise("INVALID_INPUT", "Deterministic completion is not permitted for this task");
      task.pendingOutcome = structuredClone(outcome);
      return task;
    });
  }

  async retry(id: string, input: { error: TaskError; runId: string | null; nextRunAt: string }): Promise<TaskStoreResult<TaskRecordV4>> {
    try {
      validateFinish({ status: "failed", runId: input.runId, error: input.error });
      const next = normalizeRunAt(input.nextRunAt);
      return await this.#updateTask(id, task => {
        if (task.status !== "running" || task.attempts.length >= TASK_MAX_ATTEMPTS || task.pendingOutcome !== null) raise("INVALID_INPUT", "Task cannot be retried");
        if (Date.parse(next) <= this.#now()) raise("INVALID_INPUT", "Retry must be in the future");
        finishAttempt(task, { status: "failed", runId: input.runId, error: input.error }, new Date(this.#now()).toISOString());
        task.status = "pending";
        task.retryAt = next;
        task.startedAt = null; task.finishedAt = null; task.runId = null; task.threadId = null; task.error = null; task.resultText = null;
        return task;
      });
    } catch (error) { return errorResult(error, neverAborted, true); }
  }

  async listNotifications(now = this.#now()): Promise<TaskStoreResult<TaskRecordV4[]>> {
    try {
      if (!Number.isFinite(now)) raise("INVALID_INPUT", "Notification time must be finite");
      const due = (await this.#read()).tasks.filter((t): t is TaskRecordV4 =>
        t.kind === "arrangement" && t.acknowledgedAt === null && t.notification !== null &&
        (t.notification.status === "pending" || t.notification.status === "failed") &&
        t.notification.attempts < TASK_MAX_NOTIFICATION_ATTEMPTS && t.notification.nextAttemptAt !== null &&
        Date.parse(t.notification.nextAttemptAt) <= now);
      return { ok: true, value: structuredClone(due.slice(0, TASK_LIST_MAX_LIMIT)) };
    } catch (error) { return errorResult(error, neverAborted, false); }
  }

  async recordNotification(id: string, outcome: TaskNotificationRecord): Promise<TaskStoreResult<TaskRecordV4>> {
    try {
      if (!outcome.ok) {
        validateTaskError(outcome.error);
        if (outcome.nextAttemptAt !== null) validateStoredTimestamp(outcome.nextAttemptAt, "Notification nextAttemptAt");
      }
      return await this.#updateTask(id, task => {
        const n = task.notification;
        if (!n || (n.status !== "pending" && n.status !== "failed") || n.attempts >= TASK_MAX_NOTIFICATION_ATTEMPTS) raise("INVALID_INPUT", "Notification is not pending");
        if (!outcome.ok && outcome.nextAttemptAt !== null && Date.parse(outcome.nextAttemptAt) <= this.#now()) raise("INVALID_INPUT", "Notification retry must be in the future");
        n.attempts += 1;
        n.status = !outcome.ok ? "failed" : outcome.delivery === "omitted" ? "omitted" : "submitted";
        n.error = outcome.ok ? null : { ...outcome.error };
        n.nextAttemptAt = outcome.ok || n.attempts >= TASK_MAX_NOTIFICATION_ATTEMPTS ? null : outcome.nextAttemptAt;
        return task;
      });
    } catch (error) { return errorResult(error, neverAborted, true); }
  }

  async #updateTask(id: string, operation: (task: TaskRecordV4) => TaskRecordV4, signal: AbortSignal = neverAborted): Promise<TaskStoreResult<TaskRecordV4>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Task id must be non-empty");
    try {
      throwIfAborted(signal);
      const value = await this.#update(signal, document => operation(arrangementById(document, id)));
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async #updateRecurring(id: string, signal: AbortSignal, operation: (task: RecurringTaskRecord) => RecurringTaskRecord): Promise<TaskStoreResult<RecurringTaskRecord>> {
    if (typeof id !== "string" || !id) return fail("INVALID_INPUT", "Recurring task id must be non-empty");
    try {
      throwIfAborted(signal);
      const value = await this.#update(signal, document => {
        const task = document.recurringTasks.find(c => c.id === id);
        if (!task) raise("RECURRING_TASK_NOT_FOUND", `Recurring task not found: ${id}`);
        return operation(task);
      });
      return { ok: true, value: structuredClone(value) };
    } catch (error) { return errorResult(error, signal, true); }
  }

  async #read(): Promise<TaskDocumentV5> {
    await this.#inspectRoot();
    let dirStats;
    try { dirStats = await lstat(this.#directory); } catch (e) {
      if (fsCode(e) === "ENOENT") return { version: 5, tasks: [], recurringTasks: [] };
      throw e;
    }
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) raise("TASK_FILE_INVALID", "Task storage path is not a regular directory");
    try {
      const legacy = await lstat(join(this.#directory, "work-tasks.json"));
      if (legacy.isFile() || legacy.isSymbolicLink()) migrationRequired(this.#file);
    } catch (e) { if (fsCode(e) !== "ENOENT") throw e; }
    let fileStats;
    try { fileStats = await lstat(this.#file); } catch (e) {
      if (fsCode(e) === "ENOENT") return { version: 5, tasks: [], recurringTasks: [] };
      throw e;
    }
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) raise("TASK_FILE_INVALID", "Task storage path is not a regular file");
    if (fileStats.size > TASK_FILE_MAX_BYTES) raise("TASK_FILE_INVALID", "Task file exceeds size limit");
    let value: unknown;
    try { value = JSON.parse(await readFile(this.#file, "utf8")); } catch { raise("TASK_FILE_INVALID", "Task file must contain valid JSON"); }
    if (isObject(value) && (value.version === 1 || value.version === 2 || value.version === 3 || value.version === 4)) migrationRequired(this.#file);
    return validateDocument(value);
  }

  async #inspectRoot(): Promise<void> {
    let details;
    try { details = await lstat(this.#root); } catch { raise("READ_FAILED", "Workspace cannot be inspected"); }
    if (details.isSymbolicLink() || !details.isDirectory()) raise("READ_FAILED", "Workspace is not a directory");
  }

  async #ensureDirectory(): Promise<void> {
    await this.#inspectRoot();
    await mkdir(this.#directory, { recursive: true });
    const details = await lstat(this.#directory);
    if (details.isSymbolicLink() || !details.isDirectory()) raise("WRITE_FAILED", "Task storage path is not a regular directory");
  }

  async #update<T>(signal: AbortSignal, operation: (document: TaskDocument) => T): Promise<T> {
    await this.#ensureDirectory();
    const lock = await acquireFlock(this.#lockFile, signal);
    try {
      if (this.#commitUncertain) raise("COMMIT_UNCERTAIN", "Task save acknowledgement is uncertain; restart and reread before further writes");
      if (this.#writeFailed) raise("WRITE_FAILED", "Task storage failed; restart and reconcile before further dispatch");
      throwIfAborted(signal);
      const document = await this.#read();
      const before = JSON.stringify(document);
      const value = operation(document);
      if (JSON.stringify(document) !== before) {
        const serialized = `${JSON.stringify(document)}\n`;
        if (Buffer.byteLength(serialized, "utf8") > TASK_FILE_MAX_BYTES) raise("TASK_FILE_INVALID", "Task file exceeds size limit");
        validateDocument(JSON.parse(serialized) as unknown);
        await this.#write(document, signal);
      }
      return value;
    } finally { await lock.release(); }
  }

  async #write(document: TaskDocumentV5, signal: AbortSignal): Promise<void> {
    await this.#ensureDirectory();
    const temporary = join(this.#directory, `.tasks.json.runloom-${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let created = false, renamed = false;
    try {
      handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      throwIfAborted(signal);
      await handle.writeFile(`${JSON.stringify(document)}\n`, "utf8");
      await handle.sync();
      throwIfAborted(signal);
      await handle.close();
      handle = undefined;
      await rename(temporary, this.#file);
      renamed = true;
      created = false;
      if (process.platform !== "win32") {
        const dir = await open(this.#directory, "r");
        try { await dir.sync(); } finally { await dir.close(); }
      }
    } catch (error) {
      if (handle !== undefined) await handle.close().catch(() => undefined);
      if (created) await rm(temporary, { force: true }).catch(() => undefined);
      if (!signal.aborted || error !== abortReason(signal)) this.#writeFailed = true;
      if (renamed) {
        this.#commitUncertain = true;
        raise("COMMIT_UNCERTAIN", "Task file was replaced but acknowledgement is uncertain; restart and reread, do not repeat execution");
      }
      throw error;
    }
  }
}

export const TaskStore = WorkspaceTaskStore;

export function restoreTaskDocument(value: unknown, restoredAt: string): TaskDocumentV5 {
  validateStoredTimestamp(restoredAt, "Restore time");
  const document = validateDocument(value);
  for (const task of document.tasks) {
    if (task.kind !== "arrangement") continue;
    task.retryAt = null;
    task.pendingOutcome = null;
    if (task.notification === null || (task.notification.status !== "submitted" && task.notification.status !== "omitted")) task.notification = null;
    if (arrangementWaiting(task)) { task.status = "cancelled"; task.finishedAt = restoredAt; }
    if (task.status === "running") {
      const error = { code: "RESTORED_INTERRUPTED", message: "Restored execution requires review; no model or tool was replayed" };
      task.status = "pending"; task.finishedAt = restoredAt; task.error = error;
      const attempt = task.attempts.at(-1)!;
      attempt.status = "interrupted"; attempt.finishedAt = restoredAt; attempt.error = error;
    }
  }
  for (const rec of document.recurringTasks) if (rec.status === "active") { rec.status = "paused"; rec.nextRunAt = null; }
  return validateDocument(document);
}

export { validateDocument as validateTaskDocument };
export const createTaskStore = (filePath: string, options: TaskStoreOptions = {}): WorkspaceTaskStore => new WorkspaceTaskStore(filePath, options);
export const taskWorkerLockPath = (dataDirectory: string): string => resolve(dataDirectory, TASK_WORKER_LOCK_FILE_NAME);
