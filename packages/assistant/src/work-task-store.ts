import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { creationReceipt, readCreationReceipt, type CreationReceipt } from "./creation-idempotency.js";
import { hasMatchingFileReadback, matchesFileWritePath, readFileWriteReceipt, type ExecutionRecordStore } from "./execution-record-store.js";
import { tryAcquireFlock, type FlockHandle } from "./flock.js";
import { taskLifecycleStatuses, type TaskLifecycleStatus } from "./task-lifecycle.js";
import type { TaskFilePort } from "./task-store.js";
import { workTaskPhase } from "./work-task-phase.js";
import { invalidatesTaskTest, matchesTaskTestCommand, resolveToolShellCommand, type ResolveRecipeCommand, type TaskTestToolInfo } from "./work-task-shell-evidence.js";
import { loadCleanRunSuffix } from "./work-task-verification.js";
import { artifactReceiptPath, rejectSymlinkComponents, validateWorkspacePath } from "./workspace-path.js";

export const WORK_TASK_FILE_MAX_BYTES = 512 * 1024;
export const WORK_TASK_MAX_ENTRIES = 100;
export const WORK_TASK_MAX_BYTES = 32 * 1024;

const LIMITS = {
  goalBytes: 2_048, textBytes: 1_024, noteBytes: 2_048, deliverySummaryBytes: 8_192,
  constraints: 24, acceptance: 24, runIds: 64, refs: 64, reconciliations: 64,
} as const;

export const workTaskStatuses = taskLifecycleStatuses;
export type WorkTaskStatus = TaskLifecycleStatus;
const legacyWorkTaskStatuses = ["ready", "running", "paused", "needs_review", "awaiting_acceptance", "completed", "cancelled"] as const;
type LegacyWorkTaskStatus = (typeof legacyWorkTaskStatuses)[number];
export const workTaskPhases = legacyWorkTaskStatuses;
export type WorkTaskPhase = LegacyWorkTaskStatus;
export const acceptanceStatuses = ["passed", "failed", "blocked", "not_run"] as const;
export type AcceptanceStatus = (typeof acceptanceStatuses)[number];
export const workTaskObservedOutcomes = ["applied", "partially_applied", "not_applied", "still_unknown"] as const;
export type WorkTaskObservedOutcome = (typeof workTaskObservedOutcomes)[number];
export { workTaskPhase };

export type AcceptanceVerification =
  | { kind: "human" }
  | { kind: "artifact_exists"; path: string; requireReadback?: boolean }
  | { kind: "shell_exit_zero"; command: string; cwd: string };

export type WorkTaskEvidence =
  | { id: string; kind: "tool"; runId: string; toolCallId: string; toolName: "shell_exec" | "recipe_run"; command: string; cwd: string; verifiedAt: string; outcome: "succeeded" }
  | { id: string; kind: "artifact"; runId: string; toolCallId: string; path: string; sha256: string; verifiedAt: string }
  | { id: string; kind: "human"; criterionId: string; acceptedAt: string };

export interface AcceptanceCriterion {
  id: string;
  description: string;
  method: "automatic" | "human";
  verification: AcceptanceVerification;
  required: boolean;
  status: AcceptanceStatus;
  evidenceRefs: string[];
  note: string | null;
}

export interface WorkTaskDelivery { summary: string; artifactRefs: string[]; evidence: WorkTaskEvidence[]; unresolved: string[] }
export interface WorkTaskReconciliation {
  id: string;
  runId: string;
  actor: "human";
  observedOutcome: WorkTaskObservedOutcome;
  decision: "continue" | "cancel";
  note: string;
  confirmedAt: string;
}

export interface WorkTask {
  kind: "work";
  creation?: CreationReceipt;
  id: string;
  revision: number;
  threadId: string;
  goal: string;
  constraints: string[];
  acceptance: AcceptanceCriterion[];
  status: WorkTaskStatus;
  effectReviewRequired: boolean;
  acceptanceOpen: boolean;
  runIds: string[];
  delivery: WorkTaskDelivery | null;
  reconciliations: WorkTaskReconciliation[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkTaskInput {
  operationId?: string;
  threadId: string;
  goal: string;
  constraints?: string[];
  acceptance: Array<Pick<AcceptanceCriterion, "id" | "description" | "method" | "verification" | "required">>;
  projectId?: string;
  home?: string;
}

export interface WorkTaskListInput { status?: WorkTaskStatus; threadId?: string; limit?: number }

export type WorkTaskErrorCode =
  | "WORK_TASK_INVALID_INPUT" | "WORK_TASK_NOT_FOUND" | "WORK_TASK_REVISION_CONFLICT" | "WORK_TASK_INVALID_STATE"
  | "WORK_TASK_LIMIT_EXCEEDED" | "WORK_TASK_FILE_INVALID" | "WORK_TASK_VERSION_UNSUPPORTED"
  | "WORK_TASK_SYMLINK_NOT_ALLOWED" | "WORK_TASK_READ_FAILED" | "WORK_TASK_WRITE_FAILED" | "WORK_TASK_COMMIT_UNCERTAIN";

export interface WorkTaskFailure { ok: false; error: { code: WorkTaskErrorCode; message: string } }
export type WorkTaskResult<T> = { ok: true; value: T } | WorkTaskFailure;

export interface WorkTaskStore {
  claimThread(threadId: string): Promise<FlockHandle>;
  create(input: CreateWorkTaskInput): Promise<WorkTaskResult<WorkTask>>;
  get(id: string): Promise<WorkTaskResult<WorkTask>>;
  list(input?: WorkTaskListInput): Promise<WorkTaskResult<WorkTask[]>>;
  beginRun(id: string, input: { expectedRevision: number; runId: string }): Promise<WorkTaskResult<WorkTask>>;
  pause(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>>;
  requestChanges(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>>;
  markNeedsReview(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>>;
  settleRecoveredRun(id: string, input: { expectedRevision: number; latestRunId: string; disposition: "paused" | "needs_review" }): Promise<WorkTaskResult<WorkTask>>;
  reconcile(id: string, input: { expectedRevision: number; observedOutcome: WorkTaskObservedOutcome; decision: "continue" | "cancel"; note: string }): Promise<WorkTaskResult<WorkTask>>;
  submitDelivery(id: string, input: { expectedRevision: number; delivery: WorkTaskDelivery }): Promise<WorkTaskResult<WorkTask>>;
  recordAcceptance(id: string, input: { expectedRevision: number; criterionId: string; actor: "automatic" | "human"; status: AcceptanceStatus; evidence?: WorkTaskEvidence[]; note?: string | null }): Promise<WorkTaskResult<WorkTask>>;
  cancel(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>>;
}

interface LegacyWorkTask extends Omit<WorkTask, "kind" | "status" | "effectReviewRequired" | "acceptanceOpen"> { status: LegacyWorkTaskStatus }
interface WorkTaskDocument { version: 1; tasks: LegacyWorkTask[] }

export class WorkTaskStoreError extends Error {
  constructor(readonly code: WorkTaskErrorCode, message: string) {
    super(message);
    this.name = "WorkTaskStoreError";
  }
}

function raise(code: WorkTaskErrorCode, message: string): never { throw new WorkTaskStoreError(code, message); }
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fileCode = (e: unknown): string | undefined => isRecord(e) && typeof e.code === "string" ? e.code : undefined;
const codeFor = (file: boolean): WorkTaskErrorCode => file ? "WORK_TASK_FILE_INVALID" : "WORK_TASK_INVALID_INPUT";
const timestamp = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const requiredPassed = (task: { acceptance: AcceptanceCriterion[] }): boolean => task.acceptance.filter(i => i.required).every(i => i.status === "passed");

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], field: string, file = true): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) raise(codeFor(file), `${field} contains unsupported fields`);
}

function text(value: unknown, field: string, maxBytes: number, file = false): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > maxBytes) raise(codeFor(file), `${field} is invalid`);
  return value;
}

function strings(value: unknown, field: string, maxItems: number, maxBytes: number, file = false): string[] {
  if (!Array.isArray(value) || value.length > maxItems) raise(codeFor(file), `${field} is invalid`);
  return value.map((item, index) => text(item, `${field}[${index}]`, maxBytes, file));
}

function parseVerification(value: unknown, method: "automatic" | "human", field: string, file: boolean): AcceptanceVerification {
  const code = codeFor(file);
  if (!isRecord(value) || typeof value.kind !== "string") raise(code, `${field} is invalid`);
  if (value.kind === "human") {
    if (method !== "human" || Object.keys(value).some(k => k !== "kind")) raise(code, `${field} does not match method`);
    return { kind: "human" };
  }
  if (method !== "automatic") raise(code, `${field} does not match method`);
  if (value.kind === "artifact_exists") {
    assertKeys(value, ["kind", "path", "requireReadback"], field, file);
    if (value.requireReadback !== undefined && typeof value.requireReadback !== "boolean") raise(code, `${field} contains unsupported fields`);
    return { kind: "artifact_exists", path: text(value.path, `${field}.path`, LIMITS.textBytes, file), ...(value.requireReadback === undefined ? {} : { requireReadback: value.requireReadback }) };
  }
  if (value.kind === "shell_exit_zero") {
    assertKeys(value, ["kind", "command", "cwd"], field, file);
    return { kind: "shell_exit_zero", command: text(value.command, `${field}.command`, LIMITS.textBytes, file), cwd: value.cwd === undefined ? "." : text(value.cwd, `${field}.cwd`, LIMITS.textBytes, file) };
  }
  raise(code, `${field} is invalid`);
}

function parseEvidenceList(value: unknown, field: string, file: boolean): WorkTaskEvidence[] {
  const code = codeFor(file);
  if (!Array.isArray(value) || value.length > LIMITS.refs) raise(code, `${field} is invalid`);
  const parsed = value.map((item, idx): WorkTaskEvidence => {
    const f = `${field}[${idx}]`;
    if (!isRecord(item) || typeof item.kind !== "string") raise(code, `${f} is invalid`);
    const id = text(item.id, `${f}.id`, 128, file);
    if (item.kind === "tool") {
      assertKeys(item, ["id", "kind", "runId", "toolCallId", "toolName", "command", "cwd", "verifiedAt", "outcome"], f, file);
      if (!timestamp(item.verifiedAt) || item.outcome !== "succeeded" || (item.toolName !== "shell_exec" && item.toolName !== "recipe_run")) raise(code, `${f} is invalid`);
      return { id, kind: "tool", runId: text(item.runId, `${f}.runId`, 128, file), toolCallId: text(item.toolCallId, `${f}.toolCallId`, 128, file), toolName: item.toolName, command: text(item.command, `${f}.command`, LIMITS.textBytes, file), cwd: text(item.cwd, `${f}.cwd`, LIMITS.textBytes, file), verifiedAt: item.verifiedAt, outcome: "succeeded" };
    }
    if (item.kind === "artifact") {
      assertKeys(item, ["id", "kind", "runId", "toolCallId", "path", "sha256", "verifiedAt"], f, file);
      if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256) || !timestamp(item.verifiedAt)) raise(code, `${f} is invalid`);
      return { id, kind: "artifact", runId: text(item.runId, `${f}.runId`, 128, file), toolCallId: text(item.toolCallId, `${f}.toolCallId`, 128, file), path: text(item.path, `${f}.path`, LIMITS.textBytes, file), sha256: item.sha256, verifiedAt: item.verifiedAt };
    }
    if (item.kind === "human") {
      assertKeys(item, ["id", "kind", "criterionId", "acceptedAt"], f, file);
      if (!timestamp(item.acceptedAt)) raise(code, `${f} is invalid`);
      return { id, kind: "human", criterionId: text(item.criterionId, `${f}.criterionId`, 128, file), acceptedAt: item.acceptedAt };
    }
    raise(code, `${f} is invalid`);
  });
  if (new Set(parsed.map(i => i.id)).size !== parsed.length) raise(code, `${field} contains duplicate IDs`);
  return parsed;
}

function parseCriterion(value: unknown, field: string, file: boolean): AcceptanceCriterion {
  const code = codeFor(file);
  if (!isRecord(value)) raise(code, `${field} is invalid`);
  assertKeys(value, file ? ["id", "description", "method", "verification", "required", "status", "evidenceRefs", "note"] : ["id", "description", "method", "verification", "required"], field, file);
  if ((value.method !== "automatic" && value.method !== "human") || typeof value.required !== "boolean") raise(code, `${field} is invalid`);
  if (file && (!acceptanceStatuses.includes(value.status as AcceptanceStatus) || (value.note !== null && (typeof value.note !== "string" || Buffer.byteLength(value.note, "utf8") > LIMITS.noteBytes)))) {
    raise("WORK_TASK_FILE_INVALID", `${field} is invalid`);
  }
  return {
    id: text(value.id, `${field}.id`, 128, file),
    description: text(value.description, `${field}.description`, LIMITS.textBytes, file),
    method: value.method,
    verification: parseVerification(value.verification, value.method, `${field}.verification`, file),
    required: value.required,
    status: file ? value.status as AcceptanceStatus : "not_run",
    evidenceRefs: file ? strings(value.evidenceRefs, `${field}.evidenceRefs`, LIMITS.refs, 128, true) : [],
    note: file ? value.note as string | null : null,
  };
}

function parseDelivery(value: unknown, file: boolean): WorkTaskDelivery {
  if (!isRecord(value)) raise(codeFor(file), "delivery is invalid");
  assertKeys(value, ["summary", "artifactRefs", "evidence", "unresolved"], "delivery", file);
  return {
    summary: text(value.summary, "delivery.summary", LIMITS.deliverySummaryBytes, file),
    artifactRefs: strings(value.artifactRefs, "delivery.artifactRefs", LIMITS.refs, LIMITS.textBytes, file),
    evidence: parseEvidenceList(value.evidence, "delivery.evidence", file),
    unresolved: strings(value.unresolved, "delivery.unresolved", LIMITS.refs, LIMITS.textBytes, file),
  };
}

function parseReconciliation(value: unknown): WorkTaskReconciliation {
  if (!isRecord(value)) raise("WORK_TASK_FILE_INVALID", "Reconciliation must be an object");
  assertKeys(value, ["id", "runId", "actor", "observedOutcome", "decision", "note", "confirmedAt"], "reconciliation");
  if (value.actor !== "human" || !workTaskObservedOutcomes.includes(value.observedOutcome as WorkTaskObservedOutcome) ||
      (value.decision !== "continue" && value.decision !== "cancel") || !timestamp(value.confirmedAt)) {
    raise("WORK_TASK_FILE_INVALID", "Reconciliation is invalid");
  }
  if (value.decision === "continue" && value.observedOutcome === "still_unknown") raise("WORK_TASK_FILE_INVALID", "A still-unknown reconciliation cannot continue");
  return {
    id: text(value.id, "reconciliation.id", 128, true), runId: text(value.runId, "reconciliation.runId", 128, true),
    actor: "human", observedOutcome: value.observedOutcome as WorkTaskObservedOutcome, decision: value.decision,
    note: text(value.note, "reconciliation.note", LIMITS.noteBytes, true), confirmedAt: value.confirmedAt,
  };
}

const evidenceMatches = (task: { acceptance: AcceptanceCriterion[] }, criterion: AcceptanceCriterion, item: WorkTaskEvidence): boolean =>
  criterion.verification.kind === "human" ? item.kind === "human" && item.criterionId === criterion.id
    : criterion.verification.kind === "artifact_exists" ? item.kind === "artifact" && item.path === criterion.verification.path
    : item.kind === "tool" && (item.toolName === "shell_exec" || item.toolName === "recipe_run") && matchesTaskTestCommand(task, criterion, item);

function parseTask(value: unknown): LegacyWorkTask {
  if (!isRecord(value)) raise("WORK_TASK_FILE_INVALID", "Task must be an object");
  assertKeys(value, ["id", "revision", "threadId", "goal", "constraints", "acceptance", "status", "runIds", "delivery", "reconciliations", "createdAt", "updatedAt", "creation"], "task");
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || !legacyWorkTaskStatuses.includes(value.status as LegacyWorkTaskStatus) ||
      !timestamp(value.createdAt) || !timestamp(value.updatedAt) || !Array.isArray(value.acceptance) || value.acceptance.length > LIMITS.acceptance || value.delivery === undefined) {
    raise("WORK_TASK_FILE_INVALID", "Task contains invalid fields");
  }
  const acceptance = value.acceptance.map((item, index) => parseCriterion(item, `acceptance[${index}]`, true));
  const runIds = strings(value.runIds, "runIds", LIMITS.runIds, 128, true);
  const reconciliations = value.reconciliations === undefined ? []
    : Array.isArray(value.reconciliations) && value.reconciliations.length <= LIMITS.reconciliations ? value.reconciliations.map(parseReconciliation)
    : raise("WORK_TASK_FILE_INVALID", "Reconciliation list is invalid");
  if (!acceptance.length || !acceptance.some(i => i.required) || new Set(acceptance.map(i => i.id)).size !== acceptance.length || new Set(runIds).size !== runIds.length) {
    raise("WORK_TASK_FILE_INVALID", "Task contains duplicate IDs");
  }
  const task: LegacyWorkTask = {
    ...(value.creation === undefined ? {} : { creation: readCreationReceipt(value.creation)! }),
    id: text(value.id, "id", 128, true), revision: value.revision as number,
    threadId: text(value.threadId, "threadId", 256, true), goal: text(value.goal, "goal", LIMITS.goalBytes, true),
    constraints: strings(value.constraints, "constraints", LIMITS.constraints, LIMITS.textBytes, true), acceptance,
    status: value.status as LegacyWorkTaskStatus, runIds, delivery: value.delivery === null ? null : parseDelivery(value.delivery, true),
    reconciliations, createdAt: value.createdAt, updatedAt: value.updatedAt,
  };
  const savedEvidence = new Map(task.delivery?.evidence.map(i => [i.id, i]) ?? []);
  if (task.acceptance.some(c => c.evidenceRefs.some(id => !savedEvidence.has(id)))) raise("WORK_TASK_FILE_INVALID", "Acceptance criterion references missing evidence");
  if ((task.delivery?.evidence.some(i => i.kind !== "human" && !task.runIds.includes(i.runId)) ?? false) ||
      task.reconciliations.some(i => !task.runIds.includes(i.runId)) ||
      new Set(task.reconciliations.map(i => i.id)).size !== task.reconciliations.length ||
      task.acceptance.some(c => new Set(c.evidenceRefs).size !== c.evidenceRefs.length)) {
    raise("WORK_TASK_FILE_INVALID", "Task evidence does not belong to its Run history");
  }
  if (task.acceptance.some(c => c.status === "passed" && !c.evidenceRefs.some(id => { const item = savedEvidence.get(id); return item !== undefined && evidenceMatches(task, c, item); }))) {
    raise("WORK_TASK_FILE_INVALID", "Passed acceptance criterion lacks matching evidence");
  }
  if (task.status === "completed" && (task.delivery === null || !requiredPassed(task))) raise("WORK_TASK_FILE_INVALID", "Completed task has unmet required criteria");
  if (task.status === "awaiting_acceptance" && task.delivery === null) raise("WORK_TASK_FILE_INVALID", "Awaiting task lacks delivery");
  if (task.status === "ready" && (task.delivery !== null || task.runIds.length !== 0)) raise("WORK_TASK_FILE_INVALID", "Ready task contains delivery or Run IDs");
  if (["running", "paused", "needs_review"].includes(task.status) && task.delivery !== null &&
      task.acceptance.some(c => c.status !== "not_run" || c.evidenceRefs.length !== 0 || c.note !== null)) {
    raise("WORK_TASK_FILE_INVALID", "Historical delivery cannot carry active acceptance");
  }
  if (["running", "paused", "needs_review", "awaiting_acceptance", "completed"].includes(task.status) && task.runIds.length === 0) {
    raise("WORK_TASK_FILE_INVALID", "Started task lacks Run history");
  }
  if (task.updatedAt < task.createdAt) raise("WORK_TASK_FILE_INVALID", "Task timestamps are out of order");
  if (Buffer.byteLength(JSON.stringify(task), "utf8") > WORK_TASK_MAX_BYTES) raise("WORK_TASK_FILE_INVALID", "Task exceeds size limit");
  return task;
}

export function validateWorkTaskDocument(value: unknown): WorkTaskDocument {
  if (!isRecord(value)) raise("WORK_TASK_FILE_INVALID", "Work task file must be an object");
  assertKeys(value, ["version", "tasks"], "document");
  if (value.version !== 1) raise("WORK_TASK_VERSION_UNSUPPORTED", "Unsupported work task version");
  if (!Array.isArray(value.tasks) || value.tasks.length > WORK_TASK_MAX_ENTRIES) raise("WORK_TASK_FILE_INVALID", "Task list is invalid");
  const tasks = value.tasks.map(parseTask);
  if (new Set(tasks.map(t => t.id)).size !== tasks.length) raise("WORK_TASK_FILE_INVALID", "Duplicate task ID");
  const ops = tasks.flatMap(t => t.creation ? [t.creation.operationId] : []);
  if (new Set(ops).size !== ops.length) raise("WORK_TASK_FILE_INVALID", "Duplicate creation operation ID");
  return { version: 1, tasks };
}

export function mapLegacyWorkTask(task: LegacyWorkTask): WorkTask {
  const phase = task.status;
  return {
    kind: "work", ...(task.creation === undefined ? {} : { creation: task.creation }),
    id: task.id, revision: task.revision, threadId: task.threadId, goal: task.goal,
    constraints: task.constraints, acceptance: task.acceptance,
    status: phase === "completed" || phase === "cancelled" || phase === "running" ? phase : "pending",
    effectReviewRequired: phase === "needs_review", acceptanceOpen: phase === "awaiting_acceptance",
    runIds: task.runIds, delivery: task.delivery, reconciliations: task.reconciliations,
    createdAt: task.createdAt, updatedAt: task.updatedAt,
  };
}

export const mapLegacyWorkTasks = (value: unknown): WorkTask[] => validateWorkTaskDocument(value).tasks.map(mapLegacyWorkTask);

export function readStoredWorkTask(value: unknown): WorkTask {
  if (!isRecord(value) || value.kind !== "work") raise("WORK_TASK_FILE_INVALID", "Work task kind is invalid");
  assertKeys(value, ["kind", "effectReviewRequired", "acceptanceOpen", "id", "revision", "threadId", "goal", "constraints", "acceptance", "status", "runIds", "delivery", "reconciliations", "createdAt", "updatedAt", "creation"], "task");
  const legacyStatus: LegacyWorkTaskStatus =
    value.status === "completed" || value.status === "cancelled" || value.status === "running" ? value.status
    : value.status !== "pending" || typeof value.effectReviewRequired !== "boolean" || typeof value.acceptanceOpen !== "boolean" ? raise("WORK_TASK_FILE_INVALID", "Work task status is invalid")
    : value.effectReviewRequired ? "needs_review"
    : value.acceptanceOpen ? "awaiting_acceptance"
    : (Array.isArray(value.runIds) ? value.runIds.length : 0) === 0 && value.delivery === null ? "ready" : "paused";
  const { kind: _k, effectReviewRequired: _r, acceptanceOpen: _o, ...rest } = value;
  const task = mapLegacyWorkTask(parseTask({ ...rest, status: legacyStatus }));
  if (!workTaskStatuses.includes(value.status as WorkTaskStatus) || value.status !== task.status) raise("WORK_TASK_FILE_INVALID", "Work task status is invalid");
  if (value.effectReviewRequired !== task.effectReviewRequired || value.acceptanceOpen !== task.acceptanceOpen) raise("WORK_TASK_FILE_INVALID", "Work task review gate does not match its lifecycle");
  return task;
}

export const validateArchivedWorkTask = (value: unknown): WorkTask =>
  isRecord(value) && value.kind === "work" ? readStoredWorkTask(value) : mapLegacyWorkTask(parseTask(value));

class WorkTaskStoreImpl implements WorkTaskStore {
  readonly #root: string;
  readonly #tasks: TaskFilePort;
  readonly #now: () => Date;
  readonly #generateId: () => string;
  readonly #executionRecords: Pick<ExecutionRecordStore, "getRun"> | undefined;
  readonly #toolMetadata: ((toolName: string) => TaskTestToolInfo | undefined) | undefined;
  readonly #resolveRecipeCommand: ResolveRecipeCommand | undefined;

  constructor(tasks: TaskFilePort, options: {
    workspace: string; now?: () => Date; generateId?: () => string;
    executionRecords?: Pick<ExecutionRecordStore, "getRun">;
    toolMetadata?: ((toolName: string) => TaskTestToolInfo | undefined) | undefined;
    resolveRecipeCommand?: ResolveRecipeCommand | undefined;
  }) {
    this.#tasks = tasks;
    this.#root = resolve(options.workspace);
    this.#now = options.now ?? (() => new Date());
    this.#generateId = options.generateId ?? randomUUID;
    this.#executionRecords = options.executionRecords;
    this.#toolMetadata = options.toolMetadata;
    this.#resolveRecipeCommand = options.resolveRecipeCommand;
  }

  async claimThread(threadId: string): Promise<FlockHandle> {
    try {
      const normalized = text(threadId, "threadId", 256);
      await this.#inspectRoot();
      const directory = dirname(this.#tasks.filePath);
      try { await mkdir(directory, { recursive: true }); } catch (e) { if (fileCode(e) !== "EEXIST") raise("WORK_TASK_WRITE_FAILED", "Unable to create work task directory"); }
      const dirStats = await lstat(directory);
      if (dirStats.isSymbolicLink()) raise("WORK_TASK_SYMLINK_NOT_ALLOWED", "Work task directory must not be a symlink");
      if (!dirStats.isDirectory()) raise("WORK_TASK_FILE_INVALID", "Work task directory is invalid");
      const path = join(directory, `.work-task-owner-${createHash("sha256").update(normalized).digest("hex")}.lock`);
      try {
        const stats = await lstat(path);
        if (stats.isSymbolicLink()) raise("WORK_TASK_SYMLINK_NOT_ALLOWED", "Work task thread lock must not be a symlink");
        if (!stats.isFile()) raise("WORK_TASK_FILE_INVALID", "Work task thread lock is not a regular file");
      } catch (e) { if (fileCode(e) !== "ENOENT") throw e; }
      const handle = await tryAcquireFlock(path);
      if (!handle) raise("WORK_TASK_INVALID_STATE", "Work task Thread is already controlled by another process");
      return handle;
    } catch (error) {
      if (error instanceof WorkTaskStoreError) throw error;
      raise("WORK_TASK_WRITE_FAILED", "Unable to claim work task Thread");
    }
  }

  async create(input: CreateWorkTaskInput): Promise<WorkTaskResult<WorkTask>> {
    try {
      if (!isRecord(input) || !Array.isArray(input.acceptance) || !input.acceptance.length || input.acceptance.length > LIMITS.acceptance) {
        raise("WORK_TASK_INVALID_INPUT", "Acceptance criteria are required");
      }
      const criteria = input.acceptance.map((item, idx) => parseCriterion(item, `acceptance[${idx}]`, false));
      if (new Set(criteria.map(i => i.id)).size !== criteria.length) raise("WORK_TASK_INVALID_INPUT", "Acceptance criterion IDs must be unique");
      if (!criteria.some(i => i.required)) raise("WORK_TASK_INVALID_INPUT", "At least one required acceptance criterion is required");
      if (input.projectId === "" || input.home === "") raise("WORK_TASK_INVALID_INPUT", "Work task ownership is invalid");
      const at = this.#now().toISOString();
      const task: WorkTask = {
        kind: "work", id: text(this.#generateId(), "id", 128), revision: 1,
        threadId: text(input.threadId, "threadId", 256), goal: text(input.goal, "goal", LIMITS.goalBytes),
        constraints: strings(input.constraints ?? [], "constraints", LIMITS.constraints, LIMITS.textBytes),
        acceptance: criteria, status: "pending", effectReviewRequired: false, acceptanceOpen: false,
        runIds: [], delivery: null, createdAt: at, updatedAt: at, reconciliations: [],
      };
      const receipt = creationReceipt(input.operationId, {
        threadId: task.threadId, ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.home === undefined ? {} : { home: input.home }), goal: task.goal, constraints: task.constraints,
        acceptance: task.acceptance.map(({ id, description, method, verification, required }) => ({ id, description, method, verification, required })),
      });
      if (receipt) task.creation = receipt;
      for (const c of task.acceptance) if (c.verification.kind === "artifact_exists") c.verification.path = artifactReceiptPath(c.verification.path);
      if (Buffer.byteLength(JSON.stringify(task), "utf8") > WORK_TASK_MAX_BYTES) raise("WORK_TASK_LIMIT_EXCEEDED", "Work task exceeds size limit");
      return await this.#mutate(document => {
        const existing = receipt && document.tasks.find(i => i.creation?.operationId === receipt.operationId);
        if (existing) {
          if (existing.kind !== "work" || existing.creation!.requestHash !== receipt.requestHash) raise("WORK_TASK_INVALID_INPUT", "同一创建操作的内容已变化，请先核对原任务。");
          return existing;
        }
        if (document.tasks.filter(i => i.kind === "work").length >= WORK_TASK_MAX_ENTRIES) raise("WORK_TASK_LIMIT_EXCEEDED", "Work task limit reached");
        if (document.tasks.some(i => i.id === task.id)) raise("WORK_TASK_INVALID_INPUT", "Generated task ID already exists");
        document.tasks.unshift(task);
        return task;
      });
    } catch (error) { return this.#error(error, "WORK_TASK_WRITE_FAILED"); }
  }

  async get(id: string): Promise<WorkTaskResult<WorkTask>> {
    try {
      text(id, "id", 128);
      await this.#inspectRoot();
      const task = (await this.#tasks.read()).tasks.find((i): i is WorkTask => i.kind === "work" && i.id === id);
      return task ? { ok: true, value: structuredClone(task) } : { ok: false, error: { code: "WORK_TASK_NOT_FOUND", message: "Work task not found" } };
    } catch (error) { return this.#error(error, "WORK_TASK_READ_FAILED"); }
  }

  async list(input: WorkTaskListInput = {}): Promise<WorkTaskResult<WorkTask[]>> {
    try {
      if ((input.status !== undefined && !workTaskStatuses.includes(input.status)) ||
          (input.threadId !== undefined && (typeof input.threadId !== "string" || !input.threadId)) ||
          (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > WORK_TASK_MAX_ENTRIES))) {
        raise("WORK_TASK_INVALID_INPUT", "Invalid work task list filter");
      }
      await this.#inspectRoot();
      let tasks = (await this.#tasks.read()).tasks.filter((t): t is WorkTask => t.kind === "work");
      if (input.status) tasks = tasks.filter(t => t.status === input.status);
      if (input.threadId) tasks = tasks.filter(t => t.threadId === input.threadId);
      return { ok: true, value: structuredClone(tasks.slice(0, input.limit ?? 20)) };
    } catch (error) { return this.#error(error, "WORK_TASK_READ_FAILED"); }
  }

  beginRun(id: string, input: { expectedRevision: number; runId: string }): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, input.expectedRevision, (task, document) => {
      if (!["ready", "paused"].includes(workTaskPhase(task))) raise("WORK_TASK_INVALID_STATE", "Task cannot begin a Run in its current state");
      const runId = text(input.runId, "runId", 128);
      if (document.tasks.some(i => i.kind === "work" && i.runIds.includes(runId))) raise("WORK_TASK_INVALID_INPUT", "Run is already linked to a work task");
      if (task.runIds.length >= LIMITS.runIds) raise("WORK_TASK_LIMIT_EXCEEDED", "Run history limit reached");
      task.runIds.push(runId);
      task.status = "running"; task.effectReviewRequired = false; task.acceptanceOpen = false;
    });
  }

  pause(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, expectedRevision, task => {
      if (task.status !== "running") raise("WORK_TASK_INVALID_STATE", "Only a running task can be paused");
      task.status = "pending";
    });
  }

  markNeedsReview(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, expectedRevision, task => {
      if (!["ready", "running", "paused"].includes(workTaskPhase(task))) raise("WORK_TASK_INVALID_STATE", "Task cannot require review in its current state");
      task.status = "pending"; task.effectReviewRequired = true; task.acceptanceOpen = false;
    });
  }

  settleRecoveredRun(id: string, input: { expectedRevision: number; latestRunId: string; disposition: "paused" | "needs_review" }): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, input.expectedRevision, task => {
      if (task.status !== "running") raise("WORK_TASK_INVALID_STATE", "Only a running task can be recovered");
      if (task.runIds.at(-1) !== text(input.latestRunId, "latestRunId", 128)) raise("WORK_TASK_REVISION_CONFLICT", "Work task Run history changed during recovery");
      if (input.disposition !== "paused" && input.disposition !== "needs_review") raise("WORK_TASK_INVALID_INPUT", "Recovery disposition is invalid");
      task.status = "pending"; task.effectReviewRequired = input.disposition === "needs_review"; task.acceptanceOpen = false;
    });
  }

  reconcile(id: string, input: { expectedRevision: number; observedOutcome: WorkTaskObservedOutcome; decision: "continue" | "cancel"; note: string }): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, input.expectedRevision, task => {
      if (workTaskPhase(task) !== "needs_review") raise("WORK_TASK_INVALID_STATE", "Only a task requiring review can be reconciled");
      if (!workTaskObservedOutcomes.includes(input.observedOutcome) || (input.decision !== "continue" && input.decision !== "cancel")) raise("WORK_TASK_INVALID_INPUT", "Reconciliation input is invalid");
      if (input.decision === "continue" && input.observedOutcome === "still_unknown") raise("WORK_TASK_INVALID_INPUT", "A still-unknown outcome cannot be continued");
      const runId = task.runIds.at(-1);
      if (!runId) raise("WORK_TASK_INVALID_STATE", "Reconciliation requires a task Run");
      if (task.reconciliations.length >= LIMITS.reconciliations) raise("WORK_TASK_LIMIT_EXCEEDED", "Reconciliation history limit reached");
      const recId = text(this.#generateId(), "reconciliation.id", 128);
      if (task.reconciliations.some(i => i.id === recId)) raise("WORK_TASK_INVALID_INPUT", "Generated reconciliation ID already exists");
      task.reconciliations.push({ id: recId, runId, actor: "human", observedOutcome: input.observedOutcome, decision: input.decision, note: text(input.note, "reconciliation.note", LIMITS.noteBytes), confirmedAt: this.#now().toISOString() });
      task.effectReviewRequired = false; task.acceptanceOpen = false;
      task.status = input.decision === "continue" ? "pending" : "cancelled";
    });
  }

  requestChanges(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, expectedRevision, task => {
      if (workTaskPhase(task) !== "awaiting_acceptance") raise("WORK_TASK_INVALID_STATE", "Only an awaiting delivery can be returned for changes");
      for (const c of task.acceptance) { c.status = "not_run"; c.evidenceRefs = []; c.note = null; }
      task.acceptanceOpen = false; task.status = "pending";
    });
  }

  submitDelivery(id: string, input: { expectedRevision: number; delivery: WorkTaskDelivery }): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, input.expectedRevision, task => {
      if (!["paused", "awaiting_acceptance"].includes(workTaskPhase(task))) raise("WORK_TASK_INVALID_STATE", "Task cannot submit delivery in its current state");
      const delivery = parseDelivery(input.delivery, false);
      if (delivery.evidence.length !== 0) raise("WORK_TASK_INVALID_INPUT", "Delivery evidence is program-verified and cannot be supplied by the caller");
      task.delivery = delivery;
      for (const c of task.acceptance) { c.status = "not_run"; c.evidenceRefs = []; c.note = null; }
      task.status = "pending"; task.acceptanceOpen = true; task.effectReviewRequired = false;
    });
  }

  async recordAcceptance(id: string, input: { expectedRevision: number; criterionId: string; actor: "automatic" | "human"; status: AcceptanceStatus; evidence?: WorkTaskEvidence[]; note?: string | null }): Promise<WorkTaskResult<WorkTask>> {
    const staleArtifacts = new Set<string>();
    try {
      const snapshot = await this.get(id);
      if (!snapshot.ok) return snapshot;
      if (snapshot.value.revision !== input.expectedRevision) {
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) raise("WORK_TASK_INVALID_INPUT", "expectedRevision must be a positive integer");
        raise("WORK_TASK_REVISION_CONFLICT", `Work task revision is ${snapshot.value.revision}; expected ${input.expectedRevision}`);
      }
      const sc = snapshot.value.acceptance.find(i => i.id === input.criterionId);
      if (workTaskPhase(snapshot.value) !== "awaiting_acceptance" || !snapshot.value.delivery) raise("WORK_TASK_INVALID_STATE", "Delivery must be active before recording acceptance");
      if (!sc) raise("WORK_TASK_INVALID_INPUT", "Acceptance criterion not found");
      if (input.actor !== sc.method || !acceptanceStatuses.includes(input.status)) raise("WORK_TASK_INVALID_INPUT", "Acceptance input does not match criterion method");
      const supplied = input.evidence ?? [];
      if (!Array.isArray(supplied) || (input.status === "passed" ? supplied.length !== 1 : supplied.length !== 0)) {
        raise("WORK_TASK_INVALID_INPUT", "Passed acceptance requires exactly one proof; other statuses require none");
      }
      if (input.actor === "automatic" && input.status === "passed") await this.#verifyAutomaticEvidence(snapshot.value, sc, supplied);
      sc.status = input.status;
      if (requiredPassed(snapshot.value)) {
        for (const prior of snapshot.value.acceptance) {
          if (prior.id === input.criterionId || !prior.required || prior.verification.kind !== "artifact_exists") continue;
          const proof = snapshot.value.delivery.evidence.find((i): i is Extract<WorkTaskEvidence, { kind: "artifact" }> =>
            i.kind === "artifact" && prior.evidenceRefs.includes(i.id) && i.path === (prior.verification as { path: string }).path);
          if (!proof) raise("WORK_TASK_FILE_INVALID", "Passed artifact criterion lacks matching evidence");
          try { await this.#verifyCurrentArtifact(proof); } catch (e) {
            if (!(e instanceof WorkTaskStoreError) || e.code !== "WORK_TASK_INVALID_INPUT") throw e;
            staleArtifacts.add(prior.id);
          }
        }
      }
    } catch (error) { return this.#error(error, "WORK_TASK_READ_FAILED"); }

    return this.#update(id, input.expectedRevision, task => {
      if (workTaskPhase(task) !== "awaiting_acceptance" || !task.delivery) raise("WORK_TASK_INVALID_STATE", "Only an awaiting delivery can change acceptance");
      if (!acceptanceStatuses.includes(input.status)) raise("WORK_TASK_INVALID_INPUT", "Acceptance status is invalid");
      const criterion = task.acceptance.find(i => i.id === input.criterionId);
      if (!criterion) raise("WORK_TASK_INVALID_INPUT", "Acceptance criterion not found");
      if (input.actor !== criterion.method) raise("WORK_TASK_INVALID_INPUT", "Acceptance actor does not match criterion method");
      const additions = parseEvidenceList(input.evidence ?? [], "evidence", false);
      const allIds = new Set(task.delivery.evidence.map(i => i.id));
      if (additions.some(i => allIds.has(i.id))) raise("WORK_TASK_INVALID_INPUT", "Evidence ID already exists");
      if (input.status === "passed" && !additions.some(i => evidenceMatches(task, criterion, i) && (i.kind === "human" || task.runIds.includes(i.runId)))) {
        raise("WORK_TASK_INVALID_INPUT", "Passed criterion requires matching task evidence");
      }
      task.delivery.evidence.push(...additions);
      criterion.status = input.status;
      criterion.evidenceRefs = additions.map(i => i.id);
      criterion.note = input.note == null ? null : text(input.note, "note", LIMITS.noteBytes);
      for (const prior of task.acceptance) {
        if (!staleArtifacts.has(prior.id) || prior.verification.kind !== "artifact_exists") continue;
        prior.status = "failed"; prior.evidenceRefs = [];
        prior.note = `结单复核未能确认 ${prior.verification.path} 与已验收的内容一致，请核对后重新交付。`;
      }
      if (task.delivery !== null && requiredPassed(task)) { task.status = "completed"; task.acceptanceOpen = false; }
      else { task.status = "pending"; task.acceptanceOpen = task.delivery !== null; }
    });
  }

  async #verifyAutomaticEvidence(task: WorkTask, criterion: AcceptanceCriterion, candidates: WorkTaskEvidence[]): Promise<void> {
    const candidate = candidates.find((i): i is Exclude<WorkTaskEvidence, { kind: "human" }> => i.kind !== "human" && evidenceMatches(task, criterion, i));
    if (!candidate || !task.runIds.includes(candidate.runId)) raise("WORK_TASK_INVALID_INPUT", "Automatic acceptance lacks matching task evidence");
    if (!this.#executionRecords) raise("WORK_TASK_INVALID_STATE", "Automatic acceptance requires execution receipts");
    const suffix = await loadCleanRunSuffix({ executionRecords: this.#executionRecords, task });
    if (!suffix.ok) {
      raise("WORK_TASK_INVALID_INPUT", suffix.reason === "missing_latest"
        ? "Automatic evidence requires a current task Run receipt"
        : "Latest task Run contains an uncertain or foreign receipt");
    }
    if (!suffix.runs.some(run => run.runId === candidate.runId)) {
      raise("WORK_TASK_INVALID_INPUT", "Automatic evidence must come from the latest contiguous clean task Run suffix");
    }
    const timeline = suffix.runs.flatMap(run => run.tools.map(tool => ({ runId: run.runId, tool })));
    if (candidate.kind === "tool") {
      let matchIndex = -1;
      for (let i = timeline.length - 1; i >= 0; i -= 1) {
        const command = await resolveToolShellCommand(timeline[i]!.tool, this.#resolveRecipeCommand);
        if (command !== null && command.command === candidate.command && command.cwd === candidate.cwd) {
          matchIndex = i;
          break;
        }
      }
      const match = matchIndex >= 0 ? timeline[matchIndex]! : undefined;
      if (match?.runId !== candidate.runId || match.tool.toolCallId !== candidate.toolCallId || match.tool.toolName !== candidate.toolName) {
        raise("WORK_TASK_INVALID_INPUT", "Automatic evidence is not the latest matching tool receipt");
      }
      if (match.tool.status !== "completed" || match.tool.inputTruncated || match.tool.resultTruncated ||
          match.tool.shell?.exitCode !== 0 || match.tool.shell.timedOut || match.tool.shell.cancelled ||
          timeline.slice(matchIndex + 1).some(entry => invalidatesTaskTest(entry.tool, this.#toolMetadata))) {
        raise("WORK_TASK_INVALID_INPUT", "Shell evidence does not match its execution receipt");
      }
      return;
    }
    const match = timeline.filter(entry => matchesFileWritePath(entry.tool, candidate.path)).at(-1);
    if (match?.runId !== candidate.runId || match.tool.toolCallId !== candidate.toolCallId) {
      raise("WORK_TASK_INVALID_INPUT", "Automatic evidence is not the latest matching tool receipt");
    }
    if (match.tool.status !== "completed") raise("WORK_TASK_INVALID_INPUT", "Automatic evidence has no matching completed tool receipt");
    const written = readFileWriteReceipt(match.tool, candidate.path);
    if (!written || (written.sha256 !== null && written.sha256 !== candidate.sha256)) raise("WORK_TASK_INVALID_INPUT", "Artifact evidence does not match its write receipt");
    const bytes = await this.#verifyCurrentArtifact(candidate);
    if (written.bytes !== null && bytes !== written.bytes) raise("WORK_TASK_INVALID_INPUT", "Artifact byte count no longer matches its write receipt");
    if (criterion.verification.kind === "artifact_exists" && criterion.verification.requireReadback === true &&
        !hasMatchingFileReadback(timeline.map(entry => entry.tool), match.tool, candidate.path, candidate.sha256, bytes)) {
      raise("WORK_TASK_INVALID_INPUT", "Artifact requires a matching successful readback after its latest write/edit");
    }
  }

  async #verifyCurrentArtifact(candidate: Extract<WorkTaskEvidence, { kind: "artifact" }>): Promise<number> {
    try {
      const path = validateWorkspacePath(this.#root, candidate.path);
      if (!path.ok || await rejectSymlinkComponents(this.#root, path.relativePath, new AbortController().signal)) raise("WORK_TASK_INVALID_INPUT", "Artifact path is not a safe workspace file");
      const stats = await lstat(path.target);
      if (!stats.isFile() || stats.size > 8 * 1024 * 1024) raise("WORK_TASK_INVALID_INPUT", "Artifact is not a verifiable regular file");
      const content = await readFile(path.target);
      if (createHash("sha256").update(content).digest("hex") !== candidate.sha256) raise("WORK_TASK_INVALID_INPUT", "Artifact hash no longer matches current content");
      return content.length;
    } catch (error) {
      if (error instanceof WorkTaskStoreError) throw error;
      raise("WORK_TASK_INVALID_INPUT", "Artifact could not be verified");
    }
  }

  cancel(id: string, expectedRevision: number): Promise<WorkTaskResult<WorkTask>> {
    return this.#update(id, expectedRevision, task => {
      if (["running", "needs_review", "completed", "cancelled"].includes(workTaskPhase(task))) {
        raise("WORK_TASK_INVALID_STATE", "Task cannot be cancelled in its current state; needs_review requires reconciliation");
      }
      task.status = "cancelled"; task.acceptanceOpen = false; task.effectReviewRequired = false;
    });
  }

  async #update(id: string, expectedRevision: number, update: (task: WorkTask, document: Awaited<ReturnType<TaskFilePort["read"]>>) => void): Promise<WorkTaskResult<WorkTask>> {
    try {
      text(id, "id", 128);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) raise("WORK_TASK_INVALID_INPUT", "expectedRevision must be a positive integer");
      return await this.#mutate(document => {
        const task = document.tasks.find((i): i is WorkTask => i.kind === "work" && i.id === id);
        if (!task) raise("WORK_TASK_NOT_FOUND", "Work task not found");
        if (task.revision !== expectedRevision) raise("WORK_TASK_REVISION_CONFLICT", `Work task revision is ${task.revision}; expected ${expectedRevision}`);
        update(task, document);
        task.revision += 1;
        task.updatedAt = this.#now().toISOString();
        if (Buffer.byteLength(JSON.stringify(task), "utf8") > WORK_TASK_MAX_BYTES) raise("WORK_TASK_LIMIT_EXCEEDED", "Work task exceeds size limit");
        return task;
      });
    } catch (error) { return this.#error(error, "WORK_TASK_WRITE_FAILED"); }
  }

  async #mutate<T>(update: (document: Awaited<ReturnType<TaskFilePort["read"]>>) => T): Promise<WorkTaskResult<T>> {
    try { return { ok: true, value: structuredClone(await this.#tasks.edit(doc => update(doc))) }; }
    catch (error) { return this.#error(error, "WORK_TASK_WRITE_FAILED"); }
  }

  async #inspectRoot(): Promise<void> {
    let stats;
    try { stats = await lstat(this.#root); } catch { raise("WORK_TASK_READ_FAILED", "Workspace is unavailable"); }
    if (stats.isSymbolicLink()) raise("WORK_TASK_SYMLINK_NOT_ALLOWED", "Workspace must not be a symlink");
    if (!stats.isDirectory()) raise("WORK_TASK_READ_FAILED", "Workspace is not a directory");
  }

  #error(error: unknown, fallback: WorkTaskErrorCode): WorkTaskFailure {
    if (error instanceof WorkTaskStoreError) return { ok: false, error: { code: error.code, message: error.message } };
    if (error instanceof Error && error.name === "TaskStoreError" && "code" in error) {
      const code = String((error as { code: unknown }).code);
      const mapped: WorkTaskErrorCode = code === "TASK_MIGRATION_REQUIRED" || code === "TASK_VERSION_UNSUPPORTED" ? "WORK_TASK_VERSION_UNSUPPORTED"
        : code === "TASK_FILE_INVALID" ? "WORK_TASK_FILE_INVALID"
        : code === "COMMIT_UNCERTAIN" ? "WORK_TASK_COMMIT_UNCERTAIN"
        : code === "READ_FAILED" ? "WORK_TASK_READ_FAILED" : "WORK_TASK_WRITE_FAILED";
      return { ok: false, error: { code: mapped, message: error.message } };
    }
    return { ok: false, error: { code: fallback, message: fallback === "WORK_TASK_READ_FAILED" ? "Unable to read work task store" : "Unable to write work task store" } };
  }
}

export const createWorkTaskStore = (
  tasks: TaskFilePort,
  options: {
    workspace: string; now?: () => Date; generateId?: () => string;
    executionRecords?: Pick<ExecutionRecordStore, "getRun">;
    toolMetadata?: ((toolName: string) => TaskTestToolInfo | undefined) | undefined;
    resolveRecipeCommand?: ResolveRecipeCommand | undefined;
  },
): WorkTaskStore => new WorkTaskStoreImpl(tasks, options);
