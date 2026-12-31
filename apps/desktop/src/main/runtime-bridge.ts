import { lstat } from "node:fs/promises";
import { Writable } from "node:stream";
import {
  BUILTIN_MODULE_IDS, ExecutionRecordStore, validateChatAttachments, workTaskPhase,
  type AssistantController, type AssistantEvent, type AssistantRunOptions,
  type AutomationDiagnostics, type AutomationScheduleAction, type ChatAttachment, type DreamingChangeInput,
  type ExecutionRunRecord, type HomeSnapshot, type MemoryAction, type MemoryEditInput,
  type MemoryLibraryAction, type MemoryListInput, type MemoryResult, type ModuleNotification,
  type RecipeChange, type RssAction, type RuntimeApp, type ScheduleSkillInput,
  type SelectHerdrTargetInput, type SkillResult, type SkillRunInput, type TelegramAutonomyGrant,
} from "@serika/assistant";
import { ShellProgressBuffer, toGetRunResponse, toListRunsResponse, wrapExecutionQuery } from "../shared/execution-records.js";
import {
  historyPage,
  type AppInfo, type CommandResponse, type ConfirmInput, type ConfirmResponse,
  type GetRunResponse, type HistoryPageInput, type InspectedModelsView, type ListRunsResponse,
  type MainToRenderer, type ModelThinkingMode, type RunResponse, type UiSnapshot,
} from "../shared/ui-contract.js";
import {
  sanitizeWorkTaskInput, type WorkTask, type WorkTaskArtifactInput, type WorkTaskArtifactPreview,
  type WorkTaskContinuation, type WorkTaskDeliveryDraft, type WorkTaskInputs,
  type WorkTaskOperationMethods, type WorkTaskReadInput, type WorkTaskReadResult, type WorkTaskResult,
} from "../shared/work-tasks.js";
import { readLoadedBuild } from "./build-identity.js";
import type { DesktopThread } from "./desktop-identity.js";

const validTaskRead = (input: unknown): input is WorkTaskReadInput =>
  typeof input === "object" && input !== null && "id" in input && typeof input.id === "string" &&
  input.id.trim().length > 0 && "expectedRevision" in input &&
  Number.isSafeInteger(input.expectedRevision) && (input.expectedRevision as number) > 0;

export type Send = (message: MainToRenderer) => void;

export class TeeOutput extends Writable {
  #send: Send;
  #controller: AssistantController | undefined;
  #pending: string[] = [];
  #home = false;

  constructor(send: Send) {
    super({ decodeStrings: false });
    this.#send = send;
  }

  attach(controller: AssistantController): void {
    this.#controller = controller;
    for (const text of this.#pending) controller.recordOutput(text);
    this.#pending = [];
  }

  beginHome(): void {
    this.#home = true;
    this.#send({ type: "home", snapshot: null });
  }
  endHome(): void { this.#home = false; }
  homeSnapshot(snapshot: HomeSnapshot): void {
    if (this.#home) this.#send({ type: "home", snapshot });
  }
  moduleNotification(notification: ModuleNotification): void {
    this.#send({ type: "module-notification", moduleId: notification.moduleId, message: notification.message });
  }

  override _write(chunk: string | Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (this.#controller !== undefined) this.#controller.recordOutput(text);
    else this.#pending.push(text);
    callback();
  }
}

const WORK_TASK_METHODS: WorkTaskOperationMethods = {
  createWorkTask: "create", runWorkTask: "run", submitWorkTaskDelivery: "submitDelivery",
  recordHumanAcceptance: "recordHumanAcceptance", reconcileWorkTask: "reconcile",
  cancelWorkTask: "cancel", requestWorkTaskChanges: "requestChanges",
};

const invalidInput = (message: string): MemoryResult<never> => ({ ok: false, error: { code: "INVALID_INPUT", message } });

export function assistantEventToRenderer(event: AssistantEvent): MainToRenderer | null {
  switch (event.type) {
    case "state": return { type: "state", state: event.state };
    case "approval": return { type: "approval", approval: event.approval };
    case "approval-cleared": return { type: "approval-cleared", approvalId: event.approvalId };
    case "herdr-selection": return { type: "herdr-selection", selection: event.selection };
    case "herdr-selection-cleared": return { type: "herdr-selection-cleared", selectionId: event.selectionId };
    case "steer": return { type: "steer", steer: event.steer };
    case "run-event": return { type: "event", phase: event.phase, event: event.event };
    case "run-result": return { type: "result", phase: event.phase, result: event.result };
    case "shell-progress": return { type: "shell-progress", phase: event.phase, runId: event.runId, progress: event.progress };
    case "memory-updated": return { type: "memory-updated", reason: event.reason };
    case "memory-references-changed": return { type: "memory-references-changed" };
    case "work-task-updated": return { type: "work-task-updated", task: event.task };
    case "output": return { type: "output", text: event.text };
    case "error": return { type: "error", message: event.message };
  }
}

interface BridgeIdentity {
  modelAlias: string; modelId?: string; thinking?: ModelThinkingMode; models?: InspectedModelsView;
  identitySource?: "saved" | "explicit"; entryMode?: "daily" | "test"; temporaryThread: boolean; temporaryDirectory: boolean;
}

export interface RuntimeBridgeHooks {
  acquireForeground?: (origin: "desktop" | "telegram") => Promise<{ ok: true; release(): void } | { ok: false; reason: "busy" }>;
  onForegroundEnded?: () => void;
  onTaskReconciled?: (task: WorkTask) => void | Promise<void>;
  onGetRun?: (runId: string, run: ExecutionRunRecord | null) => void | Promise<void>;
}

export class RuntimeBridge {
  readonly #app: RuntimeApp;
  readonly #controller: AssistantController;
  readonly #output: TeeOutput;
  readonly #identity: BridgeIdentity;
  readonly #shell = new ShellProgressBuffer();
  readonly #send: Send;
  readonly #hooks: RuntimeBridgeHooks | undefined;
  readonly #unsubscribe: () => void;
  #activeOrigin: "desktop" | "telegram" | undefined;
  #activeForegroundRelease: (() => void) | undefined;
  #sawPrimaryRunning = false;

  constructor(
    app: RuntimeApp,
    controller: AssistantController,
    identity: BridgeIdentity,
    output: TeeOutput,
    send: Send,
    hooks?: RuntimeBridgeHooks,
  ) {
    this.#app = app;
    this.#controller = controller;
    this.#identity = identity;
    this.#output = output;
    this.#send = send;
    this.#hooks = hooks;
    this.#unsubscribe = controller.subscribe((event) => {
      if (event.type === "state" && event.state.kind === "running" && event.state.phase === "primary") {
        if (!event.state.background) this.#sawPrimaryRunning = true;
        if (event.state.runId === null) this.#shell.clear();
      }
      if (event.type === "shell-progress") this.#shell.apply(event.progress);
      const message = assistantEventToRenderer(event);
      if (message !== null) send(message);
      if (event.type === "state" && (this.#activeForegroundRelease || this.#activeOrigin !== undefined) && (
        event.state.kind === "idle" ||
        (this.#sawPrimaryRunning && event.state.kind === "running" && event.state.background === true)
      )) {
        this.#releaseForeground();
      }
    });
  }

  get activeOrigin(): "desktop" | "telegram" | undefined { return this.#activeOrigin; }

  #releaseForeground(): void {
    const release = this.#activeForegroundRelease;
    const hadOrigin = this.#activeOrigin !== undefined;
    if (!release && !hadOrigin) return;
    this.#activeForegroundRelease = undefined;
    this.#activeOrigin = undefined;
    this.#sawPrimaryRunning = false;
    release?.();
    this.#hooks?.onForegroundEnded?.();
  }

  info(): AppInfo {
    const autoConsolidate = this.#app.memoryExtraction !== undefined;
    const cfg = this.#app.moduleConfig;
    return {
      build: readLoadedBuild(),
      ...(this.#app.getCapabilities ? { capabilities: this.#app.getCapabilities() } : {}),
      modules: BUILTIN_MODULE_IDS.map((id) => ({ id, enabled: cfg?.enabled[id] === true })),
      autonomy: { enabled: this.#app.desktopAutonomyEnabled === true, directory: this.#app.projectDirectory ?? null },
      ...(cfg?.terminalTarget ? { terminalTarget: cfg.terminalTarget } : {}),
      configPath: cfg?.configPath ?? null,
      moduleOptions: { webSearch: cfg?.webSearchEnabled === true, webFeed: cfg?.webFeedEnabled === true, autoConsolidate },
      modelAlias: this.#identity.modelAlias,
      ...(this.#identity.modelId === undefined ? {} : { modelId: this.#identity.modelId }),
      ...(this.#identity.thinking === undefined ? {} : { thinking: this.#identity.thinking }),
      ...(this.#identity.models === undefined ? {} : { models: this.#identity.models }),
      computer: { enabled: cfg?.enabled.computer === true, allowedBundleIds: cfg?.computer?.allowedBundleIds ?? [] },
      ...(this.#identity.identitySource === undefined ? {} : { identitySource: this.#identity.identitySource }),
      entryMode: this.#identity.entryMode ?? "daily",
      threadId: this.#app.threadId,
      temporaryThread: this.#identity.temporaryThread,
      directory: this.#app.directory,
      temporaryDirectory: this.#identity.temporaryDirectory,
      workspaceRoot: this.#app.workspaceRoot ?? null,
      projectDirectory: this.#app.projectDirectory ?? null,
      project: this.#app.project,
      authorizedDirectories: cfg?.authorizedDirectories ?? [],
      tuiMode: this.#app.tuiMode,
      commands: [...new Set([
        ...(this.#app.commands ? [...this.#app.commands.keys()] : []),
        "skills", "hooks", "skill",
      ])].sort(),
      totalTimeoutMs: cfg?.totalTimeoutMs ?? 120_000,
      shellTimeoutMs: cfg?.shellTimeoutMs ?? 30_000,
      memory: { enabled: cfg?.enabled.memory === true && this.#app.memoryStore !== undefined, autoConsolidate },
      workTasks: this.#app.workTasks !== undefined,
    };
  }

  snapshot(): UiSnapshot {
    const s = this.#controller.getSnapshot();
    return { ...s, pendingHerdrSelection: s.pendingHerdrSelection ?? null, shellProgress: this.#shell.snapshot() };
  }
  history() { return this.#controller.getHistory(); }

  async historyPage(input?: HistoryPageInput) {
    const page = historyPage(await this.#controller.getHistory(), this.#app.threadId, input);
    const receipts = await this.#controller.memory.getReceipts();
    return receipts.ok
      ? { ...page, memoryReceipts: receipts.value }
      : { ...page, memoryReceipts: [], memoryReceiptError: receipts.error.message };
  }

  getContextDiagnostics() { return this.#controller.getContextDiagnostics(); }
  getAutomationDiagnostics(): AutomationDiagnostics { return this.#controller.automation.getDiagnostics(); }
  getAutomationOverview() { return this.#controller.automation.getOverview(); }
  scheduleSkill(input: ScheduleSkillInput) { return this.#controller.automation.scheduleSkill(input); }
  changeAutomationSchedule(input: AutomationScheduleAction) { return this.#controller.automation.changeSchedule(input); }
  getDreamingOverview() { return this.#controller.dreaming.getOverview(); }
  dream() { return this.#controller.dreaming.dream(); }
  changeLearnedSkill(input: DreamingChangeInput) { return this.#controller.dreaming.changeLearnedSkill(input); }
  getLearnedSkillReferences() { return this.#controller.dreaming.getLearnedSkillReferences(); }
  runSkill(input: SkillRunInput): Promise<SkillResult<{ runId: string }>> { return this.#controller.automation.runSkill(input); }

  getMemoryLibrary() { return this.#controller.memory.getLibrary(); }
  readMemoryDocument(id: string) { return this.#controller.memory.readDocument(id); }
  changeMemoryLibrary(input: MemoryLibraryAction) { return this.#controller.memory.changeLibrary(input); }
  listMemories(input?: MemoryListInput) {
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      return Promise.resolve(invalidInput("Invalid Memory page"));
    }
    return this.#controller.memory.list(input);
  }
  getMemory(id: string) {
    if (typeof id !== "string" || !id || id.length > 256) return Promise.resolve(invalidInput("Invalid Memory id"));
    return this.#controller.memory.get(id);
  }
  listRecipes() { return this.#controller.recipes.list(); }
  changeRecipe(input: RecipeChange) { return this.#controller.recipes.change(input); }
  updateMemory(input: MemoryEditInput) { return this.#controller.memory.update(input); }
  applyMemoryAction(input: MemoryAction) { return this.#controller.memory.applyAction(input); }
  getMemoryMaintenance() { return this.#controller.memory.getMaintenance(); }
  getMemoryReferences() { return this.#controller.memory.getReferences(); }

  getRssSubscriptions() { return this.#controller.rss.getSubscriptions(); }
  updateRssSubscriptions(input: RssAction) { return this.#controller.rss.updateSubscriptions(input); }
  getRssInbox() { return this.#controller.rss.getInbox(); }
  acknowledgeRssResult(id: string) { return this.#controller.rss.acknowledgeResult(id); }
  getTaskInbox() { return this.#controller.automation.getTaskInbox(); }
  getScheduledTask(id: string) { return this.#controller.automation.getScheduledTask(id); }
  acknowledgeTaskResult(id: string) { return this.#controller.automation.acknowledgeTaskResult(id); }

  async home(): Promise<CommandResponse> {
    this.#output.beginHome();
    try {
      return await this.#controller.command("/home");
    } finally {
      this.#output.endHome();
    }
  }

  async run(text: string, options?: AssistantRunOptions): Promise<RunResponse> {
    const attachments = validateChatAttachments(options?.attachments);
    return this.#runWithOptions(text, {
      ...(options?.memoryConsolidation === "exclude" ? { memoryConsolidation: "exclude" as const } : {}),
      ...(attachments.length ? { attachments } : {}),
      desktopEntry: true,
    });
  }

  telegramAutonomyEnabled() { return this.#app.telegramAutonomyEnabled?.() === true; }
  telegramAutonomyThreadBound() { return this.#app.moduleConfig?.telegramAutonomy?.threadId !== undefined; }
  telegramAutonomyGrants(): readonly TelegramAutonomyGrant[] {
    const cfg = this.#app.moduleConfig;
    if (!cfg || cfg.shellSandbox) return [];
    return [
      ...(cfg.telegramAutonomy ? [cfg.telegramAutonomy] : []),
      ...(cfg.telegramAutonomyBindings ?? []),
    ];
  }

  async runFromChannel(
    text: string,
    options?: { receivedAt?: string; memoryConsolidation?: "exclude"; attachments?: readonly ChatAttachment[] },
  ): Promise<RunResponse> {
    const receivedAt = options?.receivedAt;
    if (receivedAt !== undefined && (!/\+08:00$/.test(receivedAt) || !Number.isFinite(Date.parse(receivedAt)))) {
      throw new Error("消息接收时间无效，未启动执行");
    }
    const attachments = validateChatAttachments(options?.attachments);
    return this.#runWithOptions(text, {
      source: "telegram",
      ...(receivedAt ? { receivedAt } : {}),
      ...(options?.memoryConsolidation === "exclude" ? { memoryConsolidation: "exclude" } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
  }

  async #runWithOptions(text: string, safeOptions?: AssistantRunOptions): Promise<RunResponse> {
    if (text.trim().length === 0 && !safeOptions?.attachments?.length) return { ok: false, reason: "empty" };
    const currentState = this.#controller.getSnapshot().state;
    if (!(currentState.kind === "idle" || (currentState.kind === "running" && currentState.background === true))) {
      return { ok: false, reason: "busy" };
    }
    const origin: "desktop" | "telegram" = safeOptions?.source === "telegram" ? "telegram" : "desktop";
    const acquired = await this.#hooks?.acquireForeground?.(origin);
    if (acquired && !acquired.ok) return { ok: false, reason: "busy" };
    if (acquired?.ok) this.#activeForegroundRelease = acquired.release;
    this.#activeOrigin = origin;
    this.#sawPrimaryRunning = false;
    if (currentState.kind === "idle") this.#shell.clear();
    try {
      const response = await this.#controller.run(text, safeOptions);
      if (!response.ok) this.#releaseForeground();
      return response;
    } catch (error) {
      this.#releaseForeground();
      throw error;
    }
  }

  cancel(): Promise<void> { return this.#controller.cancel(); }

  steer(input: Parameters<AssistantController["steer"]>[0]): ReturnType<AssistantController["steer"]> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return Promise.resolve({ ok: false, reason: "invalid" });
    return this.#controller.steer({ expectedRunId: input.expectedRunId, id: input.id, text: input.text });
  }

  confirm(input: ConfirmInput): ConfirmResponse {
    if (typeof input !== "object" || input === null || typeof input.approvalId !== "string" ||
      (input.decision !== "allow" && input.decision !== "deny") ||
      (input.remember !== undefined && input.remember !== true)) {
      return { accepted: false };
    }
    const snapshot = this.#controller.getSnapshot();
    const request: ConfirmInput = {
      approvalId: input.approvalId, decision: input.decision, ...(input.remember === true ? { remember: true } : {}),
    };
    const accepted = this.#controller.confirm(request);
    this.#send({
      type: "approval-decision", runId: snapshot.state.kind === "running" ? snapshot.state.runId : null,
      input: request, approval: snapshot.pendingApproval?.approvalId === request.approvalId ? snapshot.pendingApproval : null,
      accepted, source: "runtime-bridge", decidedAt: new Date().toISOString(),
    });
    return { accepted };
  }

  selectHerdrTarget(input: SelectHerdrTargetInput): ConfirmResponse {
    if (typeof input !== "object" || input === null || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== "selectionId" && key !== "candidateId") ||
      typeof input.selectionId !== "string" || !(input.candidateId === null || typeof input.candidateId === "string")) {
      return { accepted: false };
    }
    const snapshot = this.#controller.getSnapshot();
    const request = { selectionId: input.selectionId, candidateId: input.candidateId };
    const accepted = this.#controller.selectHerdrTarget(request);
    this.#send({
      type: "herdr-selection-decision", runId: snapshot.state.kind === "running" ? snapshot.state.runId : null,
      input: request, selection: snapshot.pendingHerdrSelection?.selectionId === request.selectionId ? snapshot.pendingHerdrSelection : null,
      accepted, source: "runtime-bridge", decidedAt: new Date().toISOString(),
    });
    return { accepted };
  }

  command(line: string): Promise<CommandResponse> { return this.#controller.command(line); }

  async listRuns(): Promise<ListRunsResponse> {
    const usage = await wrapExecutionQuery(async () => this.#controller.runs.listModelUsage?.());
    if (!usage.ok) return usage;
    return toListRunsResponse(await wrapExecutionQuery((): Promise<ExecutionRunRecord[]> => this.#controller.runs.list()), usage.value);
  }

  async getRun(runId: string): Promise<GetRunResponse> {
    const query = await wrapExecutionQuery((): Promise<ExecutionRunRecord | null> => this.#controller.runs.get(runId));
    if (query.ok) await this.#hooks?.onGetRun?.(runId, query.value);
    return toGetRunResponse(query);
  }

  listWorkTasks(options?: { scope?: "thread" | "workspace" }): Promise<WorkTaskResult<WorkTask[]>> {
    if (options !== undefined) {
      if (typeof options !== "object" || options === null || Array.isArray(options) ||
        (options.scope !== undefined && options.scope !== "thread" && options.scope !== "workspace")) {
        return Promise.resolve({ ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Invalid work task list scope" } });
      }
      if (options.scope === "workspace") {
        if (!this.#app.workTasks) {
          return Promise.resolve({ ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "WorkTask requires a configured workspace" } });
        }
        return this.#app.workTasks.list({ limit: 100 });
      }
    }
    return this.#controller.workTasks.list();
  }

  async threadActivity(thread: DesktopThread) {
    const tasks = await this.#app.workTasks?.list({ threadId: thread.threadId, limit: 100 });
    if (tasks && !tasks.ok) throw new Error(`任务记录读取失败：${tasks.error.message}`);
    let directoryExists = true;
    try {
      await lstat(thread.transcriptDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") directoryExists = false;
      else throw error;
    }
    const runs = directoryExists ? await new ExecutionRecordStore(thread.transcriptDirectory).listRuns(thread.threadId, 50) : [];
    return { tasks: tasks?.value ?? [], runs };
  }

  async getWorkTask(id: string): Promise<WorkTaskResult<WorkTask>> {
    if (typeof id !== "string" || !id.trim()) return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Task id must be non-empty" } };
    return this.#controller.workTasks.get(id);
  }

  async getWorkTaskForChannel(threadId: string, id: string): Promise<WorkTaskResult<WorkTask>> {
    if (typeof threadId !== "string" || !threadId.trim() || typeof id !== "string" || !id.trim()) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Thread id and task id must be non-empty" } };
    }
    const found = await this.#app.workTasks?.get(id);
    if (!found) return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "WorkTask requires a configured workspace" } };
    if (!found.ok) return found;
    if (found.value.threadId !== threadId) return { ok: false, error: { code: "WORK_TASK_NOT_FOUND", message: "Work task not found" } };
    return found;
  }

  async decideWorkTaskFromChannel(input: {
    taskId: string;
    expectedRevision: number;
    action: "accept" | "request_changes";
  }): Promise<WorkTaskResult<WorkTask>> {
    if (
      typeof input !== "object" || input === null ||
      typeof input.taskId !== "string" || !input.taskId.trim() ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      (input.action !== "accept" && input.action !== "request_changes")
    ) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Invalid work task decision input" } };
    }
    if (this.#controller.getSnapshot().state.kind !== "idle") {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Controller busy; task decision was not queued" } };
    }
    const found = await this.#controller.workTasks.get(input.taskId);
    if (!found.ok) return found;
    const task = found.value;
    if (task.threadId !== this.#app.threadId) {
      return { ok: false, error: { code: "WORK_TASK_NOT_FOUND", message: "Work task not found" } };
    }
    if (task.revision !== input.expectedRevision) {
      return { ok: false, error: { code: "WORK_TASK_REVISION_CONFLICT", message: "Task changed before decision" } };
    }
    if (task.effectReviewRequired || workTaskPhase(task) !== "awaiting_acceptance" || !task.delivery) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Task is not awaiting acceptance" } };
    }
    if (input.action === "request_changes") {
      return this.#controller.workTasks.requestChanges({ id: task.id, expectedRevision: task.revision });
    }
    if (task.acceptance.some((c) => c.required && c.method === "automatic" && c.status !== "passed")) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Required automatic criteria have not passed" } };
    }
    // Record optional human criteria before required ones so completing on the last required criterion records all.
    const pendingHuman = task.acceptance
      .filter((c) => c.method === "human" && c.status !== "passed")
      .sort((a, b) => Number(a.required) - Number(b.required));
    if (pendingHuman.length === 0) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "No pending human acceptance criterion" } };
    }
    let current: WorkTaskResult<WorkTask> = { ok: true, value: task };
    for (const criterion of pendingHuman) {
      current = await this.#controller.workTasks.recordHumanAcceptance({
        id: task.id,
        expectedRevision: current.value.revision,
        criterionId: criterion.id,
        decision: "passed",
      });
      if (!current.ok) return current;
      if (workTaskPhase(current.value) !== "awaiting_acceptance") break;
    }
    if (current.value.status !== "completed") {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Task did not pass final verification" } };
    }
    return current;
  }

  async getWorkTaskContinuation(input: WorkTaskReadInput): Promise<WorkTaskResult<WorkTaskContinuation>> {
    if (!validTaskRead(input)) return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Task id and current revision are required" } };
    return this.#controller.workTasks.getContinuation({ id: input.id, expectedRevision: input.expectedRevision });
  }

  async getWorkTaskDeliveryDraft(input: WorkTaskReadInput): Promise<WorkTaskReadResult<WorkTaskDeliveryDraft>> {
    if (!validTaskRead(input)) return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Task id and current revision are required" } };
    return this.#controller.workTasks.getDeliveryDraft({ id: input.id, expectedRevision: input.expectedRevision });
  }

  async getWorkTaskArtifact(input: WorkTaskArtifactInput): Promise<WorkTaskReadResult<WorkTaskArtifactPreview>> {
    if (!validTaskRead(input) || typeof input.path !== "string" || !input.path || input.path.length > 1024) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Task identity and artifact path are required" } };
    }
    return this.#controller.workTasks.getArtifact({ id: input.id, expectedRevision: input.expectedRevision, path: input.path });
  }

  async #writeTask<K extends Exclude<keyof WorkTaskInputs, "runWorkTask">>(operation: K, input: WorkTaskInputs[K]): Promise<WorkTaskResult<WorkTask>> {
    const sanitized = sanitizeWorkTaskInput(operation, input);
    if (!sanitized.ok) return sanitized;
    if (this.#controller.getSnapshot().state.kind !== "idle") {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Controller busy; task change was not queued" } };
    }
    const method = this.#controller.workTasks[WORK_TASK_METHODS[operation]] as (value: WorkTaskInputs[K]) => Promise<WorkTaskResult<WorkTask>>;
    const result = await method(sanitized.value);
    if (result.ok && (operation === "reconcileWorkTask" || operation === "cancelWorkTask")) {
      await this.#hooks?.onTaskReconciled?.(result.value);
    }
    return result;
  }

  createWorkTask(input: WorkTaskInputs["createWorkTask"]) { return this.#writeTask("createWorkTask", input); }
  submitWorkTaskDelivery(input: WorkTaskInputs["submitWorkTaskDelivery"]) { return this.#writeTask("submitWorkTaskDelivery", input); }
  recordHumanAcceptance(input: WorkTaskInputs["recordHumanAcceptance"]) { return this.#writeTask("recordHumanAcceptance", input); }
  reconcileWorkTask(input: WorkTaskInputs["reconcileWorkTask"]) { return this.#writeTask("reconcileWorkTask", input); }
  cancelWorkTask(input: WorkTaskInputs["cancelWorkTask"]) { return this.#writeTask("cancelWorkTask", input); }
  requestWorkTaskChanges(input: WorkTaskInputs["requestWorkTaskChanges"]) { return this.#writeTask("requestWorkTaskChanges", input); }

  runWorkTask(input: WorkTaskInputs["runWorkTask"]): Promise<RunResponse> { return this.#startWorkTask(input); }
  runWorkTaskFromChannel(input: WorkTaskInputs["runWorkTask"]): Promise<RunResponse> { return this.#startWorkTask(input, "telegram"); }

  async #startWorkTask(input: WorkTaskInputs["runWorkTask"], source?: "telegram"): Promise<RunResponse> {
    const sanitized = sanitizeWorkTaskInput("runWorkTask", input);
    if (!sanitized.ok) return { ok: false, reason: "starting" };
    if (this.#controller.getSnapshot().state.kind !== "idle") return { ok: false, reason: "busy" };
    const origin: "desktop" | "telegram" = source === "telegram" ? "telegram" : "desktop";
    const acquired = await this.#hooks?.acquireForeground?.(origin);
    if (acquired && !acquired.ok) return { ok: false, reason: "busy" };
    if (acquired?.ok) this.#activeForegroundRelease = acquired.release;
    this.#activeOrigin = origin;
    this.#sawPrimaryRunning = false;
    try {
      const response = await this.#controller.workTasks.run(
        { ...sanitized.value, ...(source ? { source } : {}) },
        source === "telegram" ? undefined : { desktopEntry: true },
      );
      if (!response.ok) this.#releaseForeground();
      return response;
    } catch (error) {
      this.#releaseForeground();
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.#unsubscribe();
    try {
      await this.#controller.shutdown();
    } finally {
      this.#releaseForeground();
    }
  }
}
