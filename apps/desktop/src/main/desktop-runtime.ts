import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ExecutionRecordStore, MAX_THREAD_SEARCH_QUERY_CHARS, assertExperimentalDataPaths, assistantDataPaths,
  createAssistantController, createPomodoroService, createRuntimeApp, createTaskStore, inspectModelPresets,
  resolveAssistantModel, resolveTuiModuleConfig, selectProject, validateChatAttachments,
  type ChatAttachment, type PomodoroService, type TaskAutomationHost, type TaskListInput, type WorkTask, type WorkTaskResult,
} from "@serika/assistant";
import type { RunRecord } from "@serika/core";
import type { LanguageModel } from "ai";
import {
  MAX_CONVERSATION_DRAFT_BYTES, telegramUnavailable,
  type AppInfo, type ComputerConnectionInput, type DirectorySettingsInput,
  type HerdrTargetInput, type ModelPresetSelectionInput, type TelegramAutonomySettingInput,
} from "../shared/ui-contract.js";
import { exportBackup } from "./backup.js";
import { readLoadedBuild } from "./build-identity.js";
import { ConversationDraftStore } from "./conversation-draft-store.js";
import {
  ComputerConnection,
  ConfigCommitUncertainError,
  HerdrTargets,
  changeAutonomySetting,
  changeDirectorySettings,
  changeModelPresetSetting,
  changeModuleSetting,
  changeTelegramAutonomySetting,
  enableDesktopMemory,
  isDesktopTestMock,
  resolveDesktopConfig,
  type AutonomySettingInput,
  type ModuleSettingInput,
} from "./desktop-config.js";
import {
  createDesktopThread,
  inspectThread,
  listDesktopThreads,
  resolveDesktopIdentity,
  selectDesktopThread,
  type DesktopIdentityResolution,
} from "./desktop-identity.js";
import { RuntimeBridge, TeeOutput, type Send } from "./runtime-bridge.js";
import { DesktopThreadNavigation } from "./desktop-thread-navigation.js";
import type { TelegramGateway } from "./telegram-gateway.js";

interface Options {
  applicationHome: string; cwd: string; env: NodeJS.ProcessEnv; modelAlias: string; modelId?: string;
  model: LanguageModel; modelFetch?: typeof fetch; send: Send;
  taskAutomation?: TaskAutomationHost; pomodoroService?: PomodoroService;
}

export class DesktopRuntime {
  #options: Options;
  #identity!: DesktopIdentityResolution;
  #bridge!: RuntimeBridge;
  #changing = false;
  #transition: Promise<void> | undefined;
  #shutdown: Promise<void> | undefined;
  #available = true;
  #lastInfo!: AppInfo;
  #recoveryError: string | undefined;
  #pomodoroService: PomodoroService;
  #telegram: TelegramGateway | undefined;
  #telegramFailure: string | undefined;
  #sourceBarrier: ((record: RunRecord) => Promise<void>) | undefined;
  #threadNavigation: DesktopThreadNavigation;
  #channelListeners = new Set<Send>();
  #send: Send = (message) => {
    if (this.#threadNavigation.interceptBridgeMessage(message)) return;
    this.#broadcast(message);
  };
  #broadcast: Send = (message) => {
    for (const listener of this.#channelListeners) listener(message);
    this.#options.send(message);
  };

  private constructor(options: Options) {
    this.#options = options;
    this.#pomodoroService = options.pomodoroService ?? createPomodoroService();
    this.#threadNavigation = new DesktopThreadNavigation({
      currentIdentity: () => ({ threadId: this.#identity.threadId, transcriptDirectory: this.#identity.transcriptDirectory }),
      listThreads: (query) => this.listThreads(query),
      createThreadTarget: () => createDesktopThread(this.#scope()),
      isIdle: () => this.#available && !this.#changing && this.#bridge.snapshot().state.kind === "idle",
      preemptBackground: async () => {
        const s = this.#available ? this.#bridge.snapshot().state : undefined;
        if (s?.kind !== "running" || !s.background) return;
        await this.#bridge.cancel();
        const deadline = Date.now() + 5_000;
        while (this.#available && this.#bridge.snapshot().state.kind !== "idle" && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 5));
        }
      },
      beginSwitchState: () => {
        this.#broadcast({ type: "state", state: { kind: "command", name: "thread-switch" } });
      },
      applySwitch: (threadId) => this.selectThread(threadId),
      settleWithoutSwitch: (error, runId) => {
        this.#broadcast({ type: "error", message: error });
        this.#telegram?.notifyThreadSwitchFailed(runId);
        if (this.#available) this.#broadcast({ type: "state", state: this.#bridge.snapshot().state });
      },
    });
  }

  static async create(options: Options): Promise<DesktopRuntime> {
    assertExperimentalDataPaths([options.applicationHome, options.env.RUNLOOM_CONFIG, options.env.RUNLOOM_WORKSPACE, options.env.RUNLOOM_TRANSCRIPTS]);
    const dataDir = join(options.applicationHome, "data");
    await mkdir(dataDir, { recursive: true });
    const host = new DesktopRuntime(options);
    try {
      const config = await resolveDesktopConfig(options);
      const modules = await resolveTuiModuleConfig({ dataDirectory: dataDir, configPath: config.configPath }, { cwd: options.cwd });
      host.#identity = await resolveDesktopIdentity({ ...options, configPath: modules.configPath!, workspaceRoot: modules.workspaceRoot });
      host.#bridge = await host.#make(host.#identity);
      host.#lastInfo = host.#bridge.info();
      return host;
    } catch (error) {
      host.#pomodoroService.dispose();
      throw error;
    }
  }

  #dataDir() { return join(this.#options.applicationHome, "data"); }
  #requireTelegram(): TelegramGateway {
    if (!this.#telegram) throw new Error("请先启用常驻助手");
    return this.#telegram;
  }

  get current(): RuntimeBridge {
    if (this.#changing || this.#threadNavigation.isPreparingSwitch()) throw new Error("正在切换会话，请稍候");
    if (!this.#available) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    return this.#bridge;
  }

  get recoveryError() { return this.#recoveryError; }
  attachTelegram(gateway: TelegramGateway) {
    if (this.#telegram) throw new Error("Telegram already attached");
    this.#telegram = gateway;
  }
  async telegramStatus() {
    if (this.#telegramFailure) {
      return { ...telegramUnavailable(), available: true, connection: "failed" as const, lastError: this.#telegramFailure };
    }
    if (this.#telegram && this.#available && !this.#changing) await this.#telegram.refreshThreadTitles().catch(() => undefined);
    return this.#telegram?.status() ?? telegramUnavailable();
  }
  telegramFailed() {
    this.#telegramFailure = "Telegram 配置或记录无法读取，未接收消息。桌面助手仍可使用；请检查可信环境文件和通道状态文件后重启。不会重建绑定或重做执行。";
  }
  channelTelegramAutonomyEnabled() { return this.#available && this.#bridge.telegramAutonomyEnabled(); }
  channelTelegramAutonomyThreadBound() { return this.#available && this.#bridge.telegramAutonomyThreadBound(); }

  async setTelegramAutonomyEnabled(input: TelegramAutonomySettingInput) {
    await this.#replaceConfig(async () => {
      const binding = this.#telegram?.autonomyBinding();
      if (!binding || binding.directory !== this.#bridge.info().projectDirectory) throw new Error("请先连接并核对当前工作区的 Telegram 私聊绑定");
      return changeTelegramAutonomySetting({
        configPath: this.#identity.configPath, input, cwd: this.#options.cwd, binding,
        state: {
          enabled: this.#bridge.telegramAutonomyEnabled(),
          paused: this.#telegram?.autonomyPaused === true,
          activeThreadId: this.#identity.threadId,
          ownerThreadId: this.#telegram?.status().owner?.threadId,
        },
      });
    });
    if (input.enabled) await this.#telegram?.setAutonomyPaused(false);
    return this.telegramStatus();
  }

  setTelegramEnabled(enabled: boolean) { return this.#requireTelegram().setEnabled(enabled); }
  beginTelegramPairing() { return this.#requireTelegram().beginPairing(); }
  confirmTelegramPairing(code: string) { return this.#requireTelegram().confirmPairing(code); }
  reviewTelegramInput(input: { key: string; note: string }) { return this.#requireTelegram().reviewInput(input); }
  setTelegramTaskRoute(input: { id: string; kind: "once" | "recurring"; enabled: boolean }) { return this.#requireTelegram().setTaskRoute(input); }
  retryTelegramDelivery(key: string) { return this.#requireTelegram().retryDelivery(key); }
  resolveTelegramDelivery(input: { key: string; action: "cancel" | "review"; note?: string }) { return this.#requireTelegram().resolveDelivery(input); }

  channelSubscribe(listener: Send) {
    this.#channelListeners.add(listener);
    return () => {
      this.#channelListeners.delete(listener);
    };
  }
  channelSnapshot() {
    const snapshot = this.#bridge.snapshot();
    const switching = this.#changing || this.#threadNavigation.isSwitching();
    return {
      info: this.info(),
      snapshot: switching ? { ...snapshot, state: { kind: "command" as const, name: "thread-switch" } } : snapshot,
    };
  }
  #channelTaskStore() { return createTaskStore(assistantDataPaths(this.#dataDir()).tasks); }
  channelScheduledTask(id: string) { return this.#channelTaskStore().get(id); }
  async channelRecurringTask(id: string) {
    const result = await this.#channelTaskStore().getRecurring(id);
    return result.ok ? { ok: true as const, value: result.value?.recurringTask ?? null } : result;
  }
  channelScheduledTasks(input: TaskListInput) { return this.#channelTaskStore().list(input); }
  channelListThreads() {
    if (!this.#available) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    return this.listThreads();
  }
  channelSelectThread(threadId: string) { return this.selectThread(threadId); }
  async channelCreateAndSelectThread() { await this.createThread(); return this.info().threadId; }
  async channelCreateThread() {
    this.#assertIdle();
    return createDesktopThread(this.#scope());
  }
  async channelReceipt(threadId: string, runId: string) {
    const thread = (await listDesktopThreads(this.#scope())).find((item) => item.threadId === threadId);
    if (!thread) throw new Error("Telegram 对话未登记到当前工作区");
    return new ExecutionRecordStore(thread.transcriptDirectory).getRun(threadId, runId);
  }
  async channelWorkTask(threadId: string, taskId: string): Promise<WorkTaskResult<WorkTask>> {
    const thread = (await listDesktopThreads(this.#scope())).find((item) => item.threadId === threadId);
    if (!thread) throw new Error("Telegram 对话未登记到当前工作区");
    if (!this.#available || this.#changing) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "助手连接未恢复，请稍候" } };
    }
    return this.#bridge.getWorkTaskForChannel(threadId, taskId);
  }
  async channelWorkTaskDecision(
    threadId: string,
    input: { taskId: string; expectedRevision: number; action: "accept" | "request_changes" },
  ): Promise<WorkTaskResult<WorkTask>> {
    if (
      typeof threadId !== "string" || !threadId.trim() ||
      typeof input !== "object" || input === null ||
      typeof input.taskId !== "string" || !input.taskId.trim() ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      (input.action !== "accept" && input.action !== "request_changes")
    ) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_INPUT", message: "Invalid work task decision input" } };
    }
    let result: WorkTaskResult<WorkTask> = { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "Work task decision did not run" } };
    await this.#replace(() => selectDesktopThread(this.#scope(), threadId), true, undefined, async () => {
      result = await this.#bridge.decideWorkTaskFromChannel(input);
    });
    return result;
  }
  async channelResumeWorkTask(
    threadId: string,
    input: { taskId: string; expectedRevision: number; instruction?: string },
    bind: (record: RunRecord, taskId: string) => Promise<void>,
  ) {
    let response: Awaited<ReturnType<RuntimeBridge["run"]>> = { ok: false, reason: "starting" };
    await this.#replace(() => selectDesktopThread(this.#scope(), threadId), true, undefined, async () => {
      await this.#threadNavigation.withChannelContext({ task: true, forwarded: false }, async () => {
        this.#sourceBarrier = (record) => bind(record, input.taskId);
        try {
          response = await this.#bridge.runWorkTaskFromChannel({
            id: input.taskId,
            expectedRevision: input.expectedRevision,
            ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
          });
        } finally {
          this.#sourceBarrier = undefined;
        }
      });
    });
    return response;
  }
  async channelRun(
    threadId: string, text: string, task: boolean,
    bind: (record: RunRecord, taskId: string | null) => Promise<void>,
    options?: { receivedAt?: string; memoryConsolidation?: "exclude"; forwarded?: true; attachments?: readonly ChatAttachment[] },
  ) {
    let response: Awaited<ReturnType<RuntimeBridge["run"]>> = { ok: false, reason: "starting" };
    await this.#replace(() => selectDesktopThread(this.#scope(), threadId), true, undefined, async () => {
      await this.#threadNavigation.withChannelContext({ task, forwarded: options?.forwarded === true }, async () => {
        let taskId: string | null = null;
        this.#sourceBarrier = (record) => bind(record, taskId);
        try {
          if (task) {
            if (options?.attachments?.length) throw new Error("创建工作任务暂不支持附件，请仅发送纯文本目标");
            const created = await this.#bridge.createWorkTask({
              goal: text,
              acceptance: [{ id: "user-quality", description: "用户确认任务结果符合需求", required: true, method: "human", verification: { kind: "human" } }],
            });
            if (!created.ok) throw new Error("工作任务未能保存，未启动执行");
            taskId = created.value.id;
            response = await this.#bridge.runWorkTaskFromChannel({ id: taskId, expectedRevision: created.value.revision });
          } else {
            const attachments = validateChatAttachments(options?.attachments);
            const runOptions = {
              ...(options?.receivedAt ? { receivedAt: options.receivedAt } : {}),
              ...(options?.memoryConsolidation ? { memoryConsolidation: options.memoryConsolidation } : {}),
              ...(attachments.length ? { attachments } : {}),
            };
            response = await this.#bridge.runFromChannel(text, runOptions);
          }
        } finally {
          this.#sourceBarrier = undefined;
        }
      });
    });
    return response;
  }

  pomodoro(action: unknown, minutes?: unknown) {
    if (!this.#available || this.#changing || !this.info().commands.includes("pomodoro")) throw new Error("番茄钟尚未就绪，请稍后重试");
    if (action !== "status" && action !== "start" && action !== "cancel") throw new Error("番茄钟操作无效");
    if (action === "status") return this.#pomodoroService.status();
    if (action === "cancel") return this.#pomodoroService.cancel();
    if (action === "start" && typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 180) {
      return this.#pomodoroService.start(minutes);
    }
    throw new Error("请选择 1–180 分钟的专注时长");
  }

  getLifecycleStatus() { return { pomodoroRunning: this.#pomodoroService.status().status.state === "running" }; }
  info(): AppInfo {
    const info = this.#available ? this.#bridge.info() : this.#lastInfo;
    return {
      ...info, attachments: true, pomodoroControls: true, memoryLibrary: true, build: readLoadedBuild(),
      ...(this.#recoveryError ? { runtimeRecovery: { state: "failed" as const, message: this.#recoveryError } } : {}),
    };
  }

  #scope() { return { ...this.#options, configPath: this.#identity.configPath, workspaceRoot: this.#identity.workspaceRoot }; }
  #assertIdle() {
    if (!this.#available) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    if (this.#changing || this.#bridge.snapshot().state.kind !== "idle") throw new Error("请先等待当前执行或整理结束，再切换会话");
  }

  async #make(identity: DesktopIdentityResolution): Promise<RuntimeBridge> {
    const dataDirectory = this.#dataDir();
    const config = await resolveTuiModuleConfig({ dataDirectory, configPath: identity.configPath }, { cwd: this.#options.cwd });
    if (config.workspaceRoot !== identity.workspaceRoot) throw new Error("配置工作区已变化，请恢复原工作区配置后重新连接；不会混入其他工作区");
    const useMock = isDesktopTestMock(this.#options.env);
    const selectedModel = config.models !== undefined && !useMock && (config.models.activePreset != null || this.#options.env.RUNLOOM_MODEL !== undefined)
      ? resolveAssistantModel(() => this.#options.model, this.#options.env, {
          models: config.models, ...(this.#options.modelFetch ? { fetch: this.#options.modelFetch } : {}),
        })
      : { modelAlias: this.#options.modelAlias, modelId: this.#options.modelId, model: this.#options.model, backgroundModel: undefined as LanguageModel | undefined, thinking: "off" as const };
    const inspectedModels = inspectModelPresets(config.models, this.#options.env);
    const output = new TeeOutput(this.#send);
    const app = await createRuntimeApp({
      directory: identity.transcriptDirectory,
      assistant: { threadId: identity.threadId, configPath: identity.configPath, dataDirectory },
      modelAlias: selectedModel.modelAlias, model: selectedModel.model,
      ...(selectedModel.backgroundModel ? { backgroundModel: selectedModel.backgroundModel } : {}),
      output, env: this.#options.env, cwd: this.#options.cwd,
      project: await selectProject({ dataDirectory, defaultDirectory: config.configuredProjectDirectory }),
      pomodoroService: this.#pomodoroService, threadNavigation: this.#threadNavigation, allowDirectoryTaskReads: true,
      desktopAutonomyHost: { home: this.#options.applicationHome },
      onHomeSnapshot: (snapshot) => output.homeSnapshot(snapshot),
      onModuleNotification: (notification) => output.moduleNotification(notification),
      authorizeTelegramAutonomy: (grant) => this.#telegram?.matchesAutonomyGrant(grant) === true,
      beforePrimaryRunCreate: async (record) => {
        this.#threadNavigation.onPrimaryRunCreate(record);
        await this.#sourceBarrier?.(record);
      },
      afterTaskArrangementSaved: (saved) => this.#telegram?.arrangementSaved(saved) ?? Promise.resolve(),
      taskArrangementDestination: () => this.#telegram?.arrangementDestination() ?? null,
      ...(this.#options.taskAutomation ? { taskAutomation: this.#options.taskAutomation } : {}),
    });
    if ((app.workspaceRoot ?? null) !== identity.workspaceRoot || app.moduleConfig?.configPath !== identity.configPath) {
      app.dispose();
      throw new Error("配置工作区或入口在连接期间变化，请核对原配置后重新连接；不会混入其他工作区");
    }
    const controller = createAssistantController(app);
    output.attach(controller);
    try {
      await controller.runs.list();
      return new RuntimeBridge(app, controller, {
        modelAlias: selectedModel.modelAlias,
        ...(selectedModel.modelId === undefined ? {} : { modelId: selectedModel.modelId }),
        ...(selectedModel.thinking !== "off" ? { thinking: selectedModel.thinking } : {}),
        ...(inspectedModels === undefined ? {} : { models: inspectedModels }),
        temporaryThread: false, temporaryDirectory: false, identitySource: identity.identitySource,
        entryMode: this.#options.env.RUNLOOM_DESKTOP_TEST === "1" ? "test" : "daily",
      }, output, this.#send);
    } catch (error) {
      await controller.shutdown();
      throw error;
    }
  }

  async #inspect(thread: { threadId: string; transcriptDirectory: string }, query = "") {
    const summary = await inspectThread(thread, query);
    try {
      const { tasks, runs } = await this.#bridge.threadActivity(thread);
      const latestTask = tasks.find((task) => !["completed", "cancelled"].includes(task.status)) ?? tasks[0];
      if (summary.title === "新对话" && latestTask) summary.title = latestTask.goal.replace(/\s+/g, " ").slice(0, 48);
      summary.taskCount = tasks.length;
      summary.runCount = runs.length;
      const activityAt = [summary.savedAt, ...tasks.map((t) => t.updatedAt), ...runs.map((r) => r.finishedAt ?? r.startedAt)]
        .filter((time): time is string => !!time).sort().at(-1);
      if (activityAt) summary.activityAt = activityAt;
      summary.emptyVerified = !summary.error && summary.messageCount === 0 && tasks.length === 0 && runs.length === 0;
      summary.matchesQuery = summary.matchesQuery === true || !query || tasks.some((t) => t.goal.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    } catch {
      summary.emptyVerified = false;
      summary.error = [summary.error, "任务或执行记录无法读取；该对话未隐藏，请核对保存位置。"].filter(Boolean).join(" ");
    }
    return summary;
  }

  async #registeredThreads() {
    const registered = await listDesktopThreads(this.#scope());
    if (!registered.some((t) => t.threadId === this.#identity.threadId && t.transcriptDirectory === this.#identity.transcriptDirectory)) {
      registered.unshift(this.#identity);
    }
    return registered;
  }

  async listThreads(query?: string) {
    if (query !== undefined && (typeof query !== "string" || query.length > MAX_THREAD_SEARCH_QUERY_CHARS)) {
      throw new Error(`搜索词请保持在 ${MAX_THREAD_SEARCH_QUERY_CHARS} 字以内`);
    }
    const search = query?.trim() ?? "";
    const summaries = [];
    for (const thread of await this.#registeredThreads()) summaries.push(await this.#inspect(thread, search));
    return summaries;
  }

  async exportBackup(destination: string) {
    this.#assertIdle();
    this.#changing = true;
    try {
      return await exportBackup({
        home: this.#options.applicationHome,
        threads: await this.#registeredThreads(),
        destination,
        knownSecrets: Object.entries(this.#options.env)
          .filter(([key]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)/i.test(key))
          .flatMap(([, value]) => (value ? [value] : [])),
      });
    } finally {
      this.#changing = false;
    }
  }

  #replaceConfig(apply: () => Promise<(() => Promise<void>) | undefined>, reason?: "modules" | "context" | "directories" | "models") {
    let undo: (() => Promise<void>) | undefined;
    return this.#replace(async () => {
      undo = await apply();
      return this.#identity;
    }, false, { ...(reason ? { reason } : {}), rollback: async () => { await undo?.(); } });
  }

  async #replace(
    select: () => Promise<DesktopIdentityResolution>,
    reuseUnchanged = false,
    settings?: { rollback: () => Promise<void>; reason?: "modules" | "context" | "directories" | "models" },
    activate?: () => Promise<void>,
  ): Promise<void> {
    this.#assertIdle();
    this.#changing = true;
    this.#options.send({ type: "state", state: { kind: "command", name: "thread-switch" } });
    const previous = this.#identity;
    this.#lastInfo = this.#bridge.info();
    let disposed = false;
    let configurationError: string | undefined;
    const transition = (async () => {
      try {
        const next = await select();
        if (reuseUnchanged && next.threadId === previous.threadId && next.transcriptDirectory === previous.transcriptDirectory) {
          await activate?.();
          return;
        }
        disposed = true;
        this.#available = false;
        await this.#bridge.shutdown();
        this.#bridge = await this.#make(next);
        this.#available = true;
        this.#recoveryError = undefined;
        this.#identity = next;
        await activate?.();
      } catch (error) {
        if (error instanceof ConfigCommitUncertainError) {
          this.#available = false;
          this.#recoveryError = error.message;
          configurationError = error.message;
          if (!disposed) await this.#bridge.shutdown();
          throw error;
        }
        if (settings) configurationError = error instanceof Error ? error.message : String(error);
        let rollbackFailed = false;
        try {
          await settings?.rollback();
        } catch {
          rollbackFailed = true;
        }
        if (disposed) {
          try {
            this.#bridge = await this.#make(previous);
            this.#available = true;
            this.#recoveryError = undefined;
          } catch {
            this.#available = false;
            this.#recoveryError = "助手连接未恢复。请核对配置或关闭占用该会话的其他实例，再点击重新连接；不会自动重做任务。";
          }
        }
        try {
          if (previous.identitySource === "saved") await selectDesktopThread(this.#scope(), previous.threadId);
        } catch {
          configurationError = "原会话选择未能保存，请核对保存目录；不会自动改选其他会话。";
        }
        if (rollbackFailed) {
          configurationError = "配置回滚未完成（可能已被其他程序修改），未覆盖其他修改。" +
            (this.#available ? " 已重新连接当前磁盘配置，请重新核对模块开关。" : " 请核对配置后重新连接。");
        }
        if (!this.#available) throw new Error(this.#recoveryError);
        if (rollbackFailed) throw new Error(configurationError);
        throw error;
      } finally {
        this.#changing = false;
        if (this.#available) this.#options.send({ type: "state", state: this.#bridge.snapshot().state });
        this.#options.send({
          type: "identity-changed", info: this.info(),
          ...(settings ? { reason: settings.reason ?? "modules", ...(configurationError ? { configurationError } : {}) } : {}),
        });
      }
    })();
    this.#transition = transition;
    try {
      await transition;
    } finally {
      this.#transition = undefined;
    }
  }

  selectThread(threadId: string) { return this.#replace(() => selectDesktopThread(this.#scope(), threadId)); }

  #hasSavedDraft(identity: DesktopIdentityResolution) {
    return new ConversationDraftStore(join(this.#options.applicationHome, "desktop"))
      .hasSavedContent({ workspaceRoot: identity.workspaceRoot, directory: identity.transcriptDirectory, threadId: identity.threadId })
      .catch(() => true);
  }

  createThread(options?: { preserveDraft: boolean; taskDraft?: string; chatDraft?: string }) {
    return this.#replace(async () => {
      if (options !== undefined && (typeof options !== "object" || options === null || typeof options.preserveDraft !== "boolean")) {
        throw new Error("新对话参数无效");
      }
      for (const draft of [options?.taskDraft, options?.chatDraft]) {
        if (draft !== undefined && (typeof draft !== "string" || Buffer.byteLength(draft) > MAX_CONVERSATION_DRAFT_BYTES)) {
          throw new Error("Invalid conversation draft");
        }
      }
      if (options?.taskDraft !== undefined && options.chatDraft !== undefined) throw new Error("Ambiguous draft target");
      if (options?.taskDraft === undefined && options?.chatDraft === undefined && !options?.preserveDraft &&
        (await this.#inspect(this.#identity)).emptyVerified && !(await this.#hasSavedDraft(this.#identity))) {
        return this.#identity;
      }
      const thread = await createDesktopThread(this.#scope());
      if (options?.taskDraft !== undefined || options?.chatDraft !== undefined) {
        await new ConversationDraftStore(join(this.#options.applicationHome, "desktop")).saveDraft(
          { workspaceRoot: this.#identity.workspaceRoot, directory: thread.transcriptDirectory, threadId: thread.threadId },
          { text: options.taskDraft ?? options.chatDraft ?? "", excludeFromMemory: false, ...(options.taskDraft !== undefined ? { createTask: true } : {}) },
        );
      }
      return selectDesktopThread(this.#scope(), thread.threadId);
    }, true);
  }

  enableMemory() { return this.#replaceConfig(() => enableDesktopMemory(this.#identity.configPath, this.#options.cwd, this.#dataDir())); }

  selectProject(directory: string | null) {
    const previous = this.info().project?.directory ?? null;
    let changed = false;
    return this.#replace(async () => {
      await selectProject({ dataDirectory: this.#dataDir(), directory });
      changed = true;
      return this.#identity;
    }, false, {
      reason: "context",
      rollback: async () => {
        if (changed) await selectProject({ dataDirectory: this.#dataDir(), directory: previous });
      },
    });
  }

  setAuthorizedDirectories(input: DirectorySettingsInput) {
    return this.#replaceConfig(() => changeDirectorySettings(this.#identity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }), "directories");
  }

  async setModuleEnabled(input: ModuleSettingInput) {
    await this.#replaceConfig(() => changeModuleSetting(this.#identity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }));
    if (input.id === "pomodoro" && !input.enabled) this.#pomodoroService.cancel();
  }

  setModelPreset(input: ModelPresetSelectionInput) {
    return this.#replaceConfig(() => changeModelPresetSetting(this.#identity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }), "models");
  }

  #computerConnection() {
    const info = this.current.info();
    return new ComputerConnection({
      configPath: this.#identity.configPath, cwd: this.#options.cwd, env: this.#options.env,
      directory: info.projectDirectory, authorizedDirectories: info.authorizedDirectories.map((item) => item.path),
      dataDirectory: this.#dataDir(),
    });
  }
  getComputerConnection() { return this.#computerConnection().view(); }
  findComputerDrivers() { return this.#computerConnection().find(); }
  checkComputerConnection(path: string) {
    this.#assertIdle();
    return this.#computerConnection().check(path);
  }
  saveComputerConnection(input: ComputerConnectionInput) {
    const connection = this.#computerConnection();
    return this.#replaceConfig(() => connection.save(input));
  }

  #herdrTargets() {
    const info = this.current.info();
    return new HerdrTargets({
      env: this.#options.env, cwd: this.#options.cwd,
      authorizedDirectory: info.projectDirectory, authorizedDirectories: info.authorizedDirectories.map((item) => item.path),
    });
  }
  listHerdrSessions() { return this.#herdrTargets().sessions(); }
  listHerdrPanes(session: string) { return this.#herdrTargets().panes(session); }
  setHerdrTarget(input: HerdrTargetInput) {
    const targets = this.#herdrTargets();
    return this.#replaceConfig(() => targets.bind(this.#identity.configPath, input));
  }
  setAutonomyEnabled(input: AutonomySettingInput) {
    return this.#replaceConfig(() => changeAutonomySetting(this.#identity.configPath, input, this.#options.cwd, this.#bridge.info().projectDirectory));
  }

  async retryConnection(): Promise<void> {
    if (this.#changing) throw new Error("正在重新连接，请稍候");
    if (this.#available) return;
    this.#changing = true;
    this.#options.send({ type: "state", state: { kind: "command", name: "runtime-reconnect" } });
    const transition = (async () => {
      try {
        if (this.#identity.identitySource === "saved") await selectDesktopThread(this.#scope(), this.#identity.threadId);
        this.#bridge = await this.#make(this.#identity);
        this.#available = true;
        this.#recoveryError = undefined;
      } catch {
        this.#recoveryError = "助手仍未连接。请核对配置或关闭占用该会话的其他实例后重试；不会自动重做任务。";
        throw new Error(this.#recoveryError);
      } finally {
        this.#changing = false;
        this.#options.send({ type: "identity-changed", info: this.info(), reason: "modules" });
      }
    })();
    this.#transition = transition;
    try {
      await transition;
    } finally {
      this.#transition = undefined;
    }
  }

  shutdown(): Promise<void> {
    return (this.#shutdown ??= (async () => {
      await this.#telegram?.close();
      await this.#threadNavigation.settle();
      await this.#transition?.catch(() => undefined);
      try {
        if (this.#available) await this.#bridge.shutdown();
      } finally {
        this.#pomodoroService.dispose();
      }
    })());
  }
}
