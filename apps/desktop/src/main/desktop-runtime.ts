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
  type AppInfo, type ComputerConnectionInput, type ConfirmInput, type DirectorySettingsInput,
  type HerdrTargetInput, type MainToRenderer, type ModelPresetSelectionInput,
  type TelegramAutonomySettingInput, type TelegramTopicUnbindInput, type UiSnapshot,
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
  removeTelegramAutonomyBinding,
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
import { WorkspaceExecutionCoordinator } from "./workspace-side-effect-mutex.js";

export const MAX_POOLED_BRIDGES = 4;

export type ChannelSend = (message: MainToRenderer, threadId?: string) => void;

interface Options {
  applicationHome: string; cwd: string; env: NodeJS.ProcessEnv; modelAlias: string; modelId?: string;
  model: LanguageModel; modelFetch?: typeof fetch; send: Send;
  taskAutomation?: TaskAutomationHost; pomodoroService?: PomodoroService;
}

interface BridgeSlot {
  identity: DesktopIdentityResolution;
  bridge: RuntimeBridge;
  threadNavigation: DesktopThreadNavigation;
  sourceBarrier: ((record: RunRecord) => Promise<void>) | undefined;
  inUseCount: number;
  lastUsedAt: number;
  evicting: boolean;
}

function emptyIdleSnapshot(canSubmit: boolean): UiSnapshot {
  return {
    state: { kind: "idle" },
    canSubmit,
    canSteer: false,
    steers: [],
    pendingApproval: null,
    pendingHerdrSelection: null,
    recentOutput: "",
    outputTruncated: false,
    toolActivity: [],
    lastPrimaryResult: null,
    resultTextTruncated: false,
    shellProgress: [],
  };
}

export class DesktopRuntime {
  #options: Options;
  #desktopIdentity!: DesktopIdentityResolution;
  #slots = new Map<string, BridgeSlot>();
  #creatingSlots = new Map<string, Promise<BridgeSlot>>();
  #coordinator = new WorkspaceExecutionCoordinator();
  #useSeq = 0;
  #changing = false;
  #transition: Promise<void> | undefined;
  #shutdown: Promise<void> | undefined;
  #available = true;
  #lastInfo!: AppInfo;
  #recoveryError: string | undefined;
  #pomodoroService: PomodoroService;
  #telegram: TelegramGateway | undefined;
  #telegramFailure: string | undefined;
  #channelListeners = new Set<ChannelSend>();

  private constructor(options: Options) {
    this.#options = options;
    this.#pomodoroService = options.pomodoroService ?? createPomodoroService();
  }

  static async create(options: Options): Promise<DesktopRuntime> {
    assertExperimentalDataPaths([options.applicationHome, options.env.RUNLOOM_CONFIG, options.env.RUNLOOM_WORKSPACE, options.env.RUNLOOM_TRANSCRIPTS]);
    const dataDir = join(options.applicationHome, "data");
    await mkdir(dataDir, { recursive: true });
    const host = new DesktopRuntime(options);
    try {
      const config = await resolveDesktopConfig(options);
      const modules = await resolveTuiModuleConfig({ dataDirectory: dataDir, configPath: config.configPath }, { cwd: options.cwd });
      const identity = await resolveDesktopIdentity({ ...options, configPath: modules.configPath!, workspaceRoot: modules.workspaceRoot });
      host.#desktopIdentity = identity;
      const slot = await host.#createSlot(identity);
      host.#slots.set(identity.threadId, slot);
      host.#lastInfo = slot.bridge.info();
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

  #desktopSlot(): BridgeSlot | undefined {
    return this.#slots.get(this.#desktopIdentity.threadId);
  }

  #anySlot(): BridgeSlot | undefined {
    return this.#desktopSlot() ?? this.#slots.values().next().value;
  }

  #broadcast(threadId: string, message: MainToRenderer): void {
    for (const listener of this.#channelListeners) listener(message, threadId);
    if (threadId === this.#desktopIdentity.threadId) {
      this.#options.send(message);
    } else if (message.type === "work-task-updated" || message.type === "memory-updated") {
      this.#options.send(message);
    }
  }

  get current(): RuntimeBridge {
    const slot = this.#desktopSlot();
    if (this.#changing || slot?.threadNavigation.isPreparingSwitch()) throw new Error("正在切换会话，请稍候");
    if (!this.#available || !slot) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    slot.lastUsedAt = ++this.#useSeq;
    return slot.bridge;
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
  channelTelegramAutonomyEnabled() {
    const slot = this.#desktopSlot();
    return this.#available && !!slot && slot.bridge.telegramAutonomyEnabled();
  }
  channelTelegramAutonomyThreadBound() {
    const slot = this.#desktopSlot();
    return this.#available && !!slot && slot.bridge.telegramAutonomyThreadBound();
  }
  channelTelegramAutonomyForBinding(target: {
    botId: number;
    userId: number;
    chatId: number;
    messageThreadId: number | null;
    threadId?: string;
  }): { enabled: boolean; threadBound: boolean } {
    const slot = this.#anySlot();
    if (!this.#available || !slot) return { enabled: false, threadBound: false };
    const directory = slot.bridge.info().projectDirectory;
    if (!directory) return { enabled: false, threadBound: false };
    const targetTopic = target.messageThreadId ?? null;
    const grants = slot.bridge.telegramAutonomyGrants().filter((grant) =>
      grant.directory === directory &&
      grant.botId === target.botId &&
      grant.userId === target.userId &&
      grant.chatId === target.chatId &&
      (grant.messageThreadId ?? null) === targetTopic);
    const matching = grants.filter((grant) => grant.threadId === undefined || grant.threadId === target.threadId);
    return {
      enabled: matching.length > 0,
      threadBound: grants.some((grant) => grant.threadId !== undefined),
    };
  }

  async setTelegramAutonomyEnabled(input: TelegramAutonomySettingInput) {
    let targetBinding: ReturnType<TelegramGateway["autonomyBindingFor"]> = null;
    await this.#replaceConfig(async () => {
      if (!input || typeof input !== "object" || Array.isArray(input) || !input.expectedOwner || typeof input.expectedOwner !== "object" || Array.isArray(input.expectedOwner)) {
        throw new Error("Telegram 绑定已变化或授权参数无效，请刷新后核对");
      }
      targetBinding = this.#telegram?.autonomyBindingFor({
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        ...(input.messageThreadId !== undefined ? { messageThreadId: input.messageThreadId } : {}),
      }) ?? null;
      const slot = this.#desktopSlot();
      if (!slot || !targetBinding || targetBinding.grant.directory !== slot.bridge.info().projectDirectory) {
        throw new Error("请先连接并核对当前工作区的 Telegram 私聊绑定");
      }
      const grantState = targetBinding.isDefaultAccount && (targetBinding.grant.messageThreadId ?? null) === null
        ? slot.bridge.telegramAutonomyEnabled()
        : (this.channelTelegramAutonomyForBinding({
            botId: targetBinding.grant.botId,
            userId: targetBinding.grant.userId,
            chatId: targetBinding.grant.chatId,
            messageThreadId: targetBinding.grant.messageThreadId ?? null,
            threadId: targetBinding.threadId,
          }).enabled && !targetBinding.paused);
      return changeTelegramAutonomySetting({
        configPath: this.#desktopIdentity.configPath,
        input,
        cwd: this.#options.cwd,
        binding: targetBinding.grant,
        isDefaultAccount: targetBinding.isDefaultAccount,
        state: {
          enabled: grantState,
          paused: targetBinding.paused,
          activeThreadId: targetBinding.threadId,
          ownerThreadId: targetBinding.ownerThreadId,
        },
      });
    });
    if (input.enabled && targetBinding) {
      const resolved = targetBinding as NonNullable<ReturnType<TelegramGateway["autonomyBindingFor"]>>;
      await this.#telegram?.clearBindingAutonomyPaused({
        botId: resolved.grant.botId,
        chatId: resolved.grant.chatId,
        messageThreadId: resolved.grant.messageThreadId ?? null,
      });
    }
    return this.telegramStatus();
  }

  async unbindTelegramTopic(input: TelegramTopicUnbindInput) {
    const tg = this.#requireTelegram();
    const { binding } = tg.assertTopicUnbindable(input);
    const grantInfo = this.channelTelegramAutonomyForBinding({
      botId: binding.botId,
      userId: binding.userId,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      threadId: binding.threadId,
    });
    if (grantInfo.enabled || grantInfo.threadBound) {
      const directory = this.#desktopSlot()?.bridge.info().projectDirectory;
      if (!directory) throw new Error("工作区尚未就绪，未解绑话题");
      await this.#replaceConfig(() => removeTelegramAutonomyBinding({
        configPath: this.#desktopIdentity.configPath,
        cwd: this.#options.cwd,
        directory,
        botId: input.botId,
        chatId: input.chatId,
        messageThreadId: input.messageThreadId,
      }));
    }
    await tg.completeTopicUnbind(input);
    return this.telegramStatus();
  }

  setTelegramEnabled(input: boolean | { accountId: string; enabled: boolean }) { return this.#requireTelegram().setEnabled(input); }
  beginTelegramPairing(input?: { accountId?: string }) { return this.#requireTelegram().beginPairing(input); }
  confirmTelegramPairing(input: string | { accountId?: string; code: string }) { return this.#requireTelegram().confirmPairing(input); }
  reviewTelegramInput(input: { key: string; note: string }) { return this.#requireTelegram().reviewInput(input); }
  setTelegramTaskRoute(input: { id: string; kind: "once" | "recurring"; enabled: boolean; botId?: number; messageThreadId?: number | null }) { return this.#requireTelegram().setTaskRoute(input); }
  retryTelegramDelivery(key: string) { return this.#requireTelegram().retryDelivery(key); }
  resolveTelegramDelivery(input: { key: string; action: "cancel" | "review"; note?: string }) { return this.#requireTelegram().resolveDelivery(input); }

  #telegramHasUnknownRun(runId: string): boolean {
    return this.#telegram?.store.snapshot().inputs.some((item) => item.state === "unknown" && item.runId === runId) === true;
  }

  async clearUnknownLockForRun(runId: string): Promise<boolean> {
    const slot = this.#anySlot();
    if (slot) {
      const tasks = await slot.bridge.listWorkTasks({ scope: "workspace" });
      if (tasks.ok) {
        if (tasks.value.some((task) => task.effectReviewRequired && task.runIds.includes(runId))) return false;
      } else if (tasks.error.code !== "WORK_TASK_INVALID_STATE") {
        return false;
      }
    }
    return this.#coordinator.clearUnknownForRun(runId);
  }

  channelSubscribe(listener: ChannelSend) {
    this.#channelListeners.add(listener);
    return () => {
      this.#channelListeners.delete(listener);
    };
  }

  channelCanStartRun(threadId?: string): boolean {
    if (!this.#available || this.#changing) return false;
    return this.#coordinator.canStartForegroundRun(threadId ?? this.#desktopIdentity.threadId);
  }

  isWorkspaceIdle(): boolean {
    if (!this.#available || this.#changing || this.#coordinator.hasActiveForegroundRuns()) return false;
    for (const slot of this.#slots.values()) {
      if (slot.bridge.snapshot().state.kind !== "idle" || slot.threadNavigation.isSwitching()) return false;
    }
    return true;
  }

  channelSnapshot(threadId?: string) {
    const targetId = threadId ?? this.#desktopIdentity.threadId;
    if (targetId === this.#desktopIdentity.threadId) {
      const slot = this.#desktopSlot();
      const snapshot = slot ? slot.bridge.snapshot() : emptyIdleSnapshot(false);
      const switching = this.#changing || slot?.threadNavigation.isSwitching() === true;
      return {
        info: this.info(),
        snapshot: switching ? { ...snapshot, state: { kind: "command" as const, name: "thread-switch" } } : snapshot,
      };
    }
    const pooled = this.#slots.get(targetId);
    if (pooled) {
      pooled.lastUsedAt = ++this.#useSeq;
      const snapshot = pooled.bridge.snapshot();
      const switching = this.#changing || pooled.threadNavigation.isSwitching();
      return {
        info: { ...this.info(), threadId: targetId, directory: pooled.identity.transcriptDirectory },
        snapshot: switching ? { ...snapshot, state: { kind: "command" as const, name: "thread-switch" } } : snapshot,
      };
    }
    return {
      info: { ...this.info(), threadId: targetId },
      snapshot: emptyIdleSnapshot(this.#available && !this.#changing),
    };
  }

  channelConfirm(threadId: string, input: ConfirmInput) {
    const slot = this.#slots.get(threadId);
    if (!slot) return { accepted: false };
    slot.lastUsedAt = ++this.#useSeq;
    return slot.bridge.confirm(input);
  }

  channelCancel(threadId: string): Promise<void> {
    const slot = this.#slots.get(threadId);
    if (!slot) return Promise.resolve();
    slot.lastUsedAt = ++this.#useSeq;
    return slot.bridge.cancel();
  }

  channelSteer(threadId: string, input: Parameters<RuntimeBridge["steer"]>[0]): ReturnType<RuntimeBridge["steer"]> {
    const slot = this.#slots.get(threadId);
    if (!slot) return Promise.resolve({ ok: false, reason: "stale" });
    slot.lastUsedAt = ++this.#useSeq;
    return slot.bridge.steer(input);
  }

  channelSelectHerdrTarget(threadId: string, input: Parameters<RuntimeBridge["selectHerdrTarget"]>[0]) {
    const slot = this.#slots.get(threadId);
    if (!slot) return { accepted: false };
    slot.lastUsedAt = ++this.#useSeq;
    return slot.bridge.selectHerdrTarget(input);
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

  async #resolveRegisteredIdentity(threadId: string): Promise<DesktopIdentityResolution> {
    const thread = (await listDesktopThreads(this.#scope())).find((item) => item.threadId === threadId);
    if (!thread) throw new Error("Telegram 对话未登记到当前工作区");
    return {
      version: 1,
      configPath: this.#desktopIdentity.configPath,
      workspaceRoot: this.#desktopIdentity.workspaceRoot,
      threadId: thread.threadId,
      transcriptDirectory: thread.transcriptDirectory,
      identitySource: "saved",
    };
  }

  async channelSelectThread(threadId: string): Promise<void> {
    const identity = await this.#resolveRegisteredIdentity(threadId);
    const inspected = await this.#inspect(identity);
    if (inspected.error) throw new Error("目标对话记录不可读或损坏");
  }

  async channelCreateAndSelectThread(currentTgThreadId?: string): Promise<string> {
    const candidateId = currentTgThreadId ?? this.#telegram?.status().owner?.threadId;
    if (candidateId) {
      const threads = await listDesktopThreads(this.#scope());
      const existing = threads.find((item) => item.threadId === candidateId);
      if (existing) {
        const identity: DesktopIdentityResolution = {
          version: 1,
          configPath: this.#desktopIdentity.configPath,
          workspaceRoot: this.#desktopIdentity.workspaceRoot,
          ...existing,
          identitySource: "saved",
        };
        if ((await this.#inspect(identity)).emptyVerified && !(await this.#hasSavedDraft(identity))) {
          return identity.threadId;
        }
      }
    }
    const created = await createDesktopThread(this.#scope());
    return created.threadId;
  }

  async channelCreateThread() {
    this.#assertDesktopIdle();
    return createDesktopThread(this.#scope());
  }

  async channelCreateThreadForBinding() {
    if (!this.#available) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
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
    const slot = this.#slots.get(threadId) ?? this.#anySlot();
    if (!this.#available || this.#changing || !slot) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "助手连接未恢复，请稍候" } };
    }
    return slot.bridge.getWorkTaskForChannel(threadId, taskId);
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
    if (!this.#available || this.#changing) {
      return { ok: false, error: { code: "WORK_TASK_INVALID_STATE", message: "助手连接未恢复，请稍候" } };
    }
    const identity = await this.#resolveRegisteredIdentity(threadId);
    return this.#withSlot(identity, (slot) => slot.bridge.decideWorkTaskFromChannel(input));
  }

  async channelResumeWorkTask(
    threadId: string,
    input: { taskId: string; expectedRevision: number; instruction?: string },
    bind: (record: RunRecord, taskId: string) => Promise<void>,
  ) {
    if (!this.#available || this.#changing) return { ok: false as const, reason: "starting" as const };
    const identity = await this.#resolveRegisteredIdentity(threadId);
    return this.#withSlot(identity, (slot) =>
      slot.threadNavigation.withChannelContext({ task: true, forwarded: false }, async () => {
        slot.sourceBarrier = (record) => bind(record, input.taskId);
        try {
          return await slot.bridge.runWorkTaskFromChannel({
            id: input.taskId,
            expectedRevision: input.expectedRevision,
            ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
          });
        } finally {
          slot.sourceBarrier = undefined;
        }
      }));
  }

  async channelRun(
    threadId: string, text: string, task: boolean,
    bind: (record: RunRecord, taskId: string | null) => Promise<void>,
    options?: { receivedAt?: string; memoryConsolidation?: "exclude"; forwarded?: true; attachments?: readonly ChatAttachment[] },
  ) {
    if (!this.#available || this.#changing) return { ok: false as const, reason: "starting" as const };
    const identity = await this.#resolveRegisteredIdentity(threadId);
    return this.#withSlot(identity, (slot) =>
      slot.threadNavigation.withChannelContext({ task, forwarded: options?.forwarded === true }, async () => {
        let taskId: string | null = null;
        slot.sourceBarrier = (record) => bind(record, taskId);
        try {
          if (task) {
            if (options?.attachments?.length) throw new Error("创建工作任务暂不支持附件，请仅发送纯文本目标");
            const created = await slot.bridge.createWorkTask({
              goal: text,
              acceptance: [{ id: "user-quality", description: "用户确认任务结果符合需求", required: true, method: "human", verification: { kind: "human" } }],
            });
            if (!created.ok) throw new Error("工作任务未能保存，未启动执行");
            taskId = created.value.id;
            return await slot.bridge.runWorkTaskFromChannel({ id: taskId, expectedRevision: created.value.revision });
          }
          const attachments = validateChatAttachments(options?.attachments);
          const runOptions = {
            ...(options?.receivedAt ? { receivedAt: options.receivedAt } : {}),
            ...(options?.memoryConsolidation ? { memoryConsolidation: options.memoryConsolidation } : {}),
            ...(attachments.length ? { attachments } : {}),
          };
          return await slot.bridge.runFromChannel(text, runOptions);
        } finally {
          slot.sourceBarrier = undefined;
        }
      }));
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
    const slot = this.#desktopSlot();
    const info = this.#available && slot ? slot.bridge.info() : this.#lastInfo;
    return {
      ...info, attachments: true, pomodoroControls: true, memoryLibrary: true, build: readLoadedBuild(),
      ...(this.#recoveryError ? { runtimeRecovery: { state: "failed" as const, message: this.#recoveryError } } : {}),
    };
  }

  #scope() { return { ...this.#options, configPath: this.#desktopIdentity.configPath, workspaceRoot: this.#desktopIdentity.workspaceRoot }; }

  #assertDesktopIdle() {
    const slot = this.#desktopSlot();
    if (!this.#available || !slot) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    if (this.#changing || slot.threadNavigation.isPreparingSwitch() || slot.bridge.snapshot().state.kind !== "idle") {
      throw new Error("请先等待当前执行或整理结束，再切换会话");
    }
  }

  #assertAllIdle() {
    if (!this.#available || !this.#desktopSlot()) throw new Error(this.#recoveryError ?? "助手连接未恢复，请重新连接");
    if (this.#changing || this.#coordinator.hasActiveForegroundRuns()) {
      throw new Error("请先等待当前执行或整理结束，再切换会话");
    }
    for (const slot of this.#slots.values()) {
      if (slot.threadNavigation.isSwitching() || slot.bridge.snapshot().state.kind !== "idle") {
        throw new Error("请先等待所有对话执行或整理结束，再修改全局设置");
      }
    }
  }

  #isSlotPinned(slot: BridgeSlot): boolean {
    if (slot.identity.threadId === this.#desktopIdentity.threadId) return true;
    if (slot.evicting || slot.inUseCount > 0 || slot.threadNavigation.isSwitching()) return true;
    const snap = slot.bridge.snapshot();
    return snap.state.kind !== "idle" || snap.pendingApproval !== null || snap.pendingHerdrSelection !== null;
  }

  async #evictIfNeeded(): Promise<void> {
    const victims: BridgeSlot[] = [];
    while (this.#slots.size > MAX_POOLED_BRIDGES) {
      let oldest: BridgeSlot | undefined;
      for (const slot of this.#slots.values()) {
        if (this.#isSlotPinned(slot)) continue;
        if (!oldest || slot.lastUsedAt < oldest.lastUsedAt) oldest = slot;
      }
      if (!oldest) break;
      oldest.evicting = true;
      this.#slots.delete(oldest.identity.threadId);
      victims.push(oldest);
    }
    await Promise.allSettled(victims.map((slot) => slot.bridge.shutdown()));
  }

  async #getOrCreateSlot(identity: DesktopIdentityResolution): Promise<BridgeSlot> {
    const existing = this.#slots.get(identity.threadId);
    if (existing) {
      existing.lastUsedAt = ++this.#useSeq;
      return existing;
    }
    const inflight = this.#creatingSlots.get(identity.threadId);
    if (inflight) return inflight;
    const promise = this.#createSlot(identity).then(async (slot) => {
      this.#slots.set(identity.threadId, slot);
      await this.#evictIfNeeded();
      return slot;
    }).finally(() => {
      this.#creatingSlots.delete(identity.threadId);
    });
    this.#creatingSlots.set(identity.threadId, promise);
    return promise;
  }

  async #withSlot<T>(identity: DesktopIdentityResolution, fn: (slot: BridgeSlot) => Promise<T>): Promise<T> {
    const slot = await this.#getOrCreateSlot(identity);
    slot.inUseCount += 1;
    slot.lastUsedAt = ++this.#useSeq;
    try {
      return await fn(slot);
    } finally {
      slot.inUseCount -= 1;
      void this.#evictIfNeeded();
    }
  }

  async #createSlot(identity: DesktopIdentityResolution): Promise<BridgeSlot> {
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

    let slot!: BridgeSlot;
    const sendForSlot: Send = (message) => {
      if (slot) slot.lastUsedAt = ++this.#useSeq;
      if (slot?.threadNavigation.interceptBridgeMessage(message)) return;
      this.#broadcast(identity.threadId, message);
    };
    const threadNavigation = new DesktopThreadNavigation({
      currentIdentity: () => ({ threadId: identity.threadId, transcriptDirectory: identity.transcriptDirectory }),
      currentOrigin: () => slot?.bridge.activeOrigin,
      listThreads: (query) => this.listThreads(query),
      createThreadTarget: () => createDesktopThread(this.#scope()),
      isIdle: () => this.#available && !this.#changing && !!slot && slot.bridge.snapshot().state.kind === "idle",
      preemptBackground: async () => {
        const s = this.#available && slot ? slot.bridge.snapshot().state : undefined;
        if (s?.kind !== "running" || !s.background) return;
        await slot.bridge.cancel();
        const deadline = Date.now() + 5_000;
        while (this.#available && slot.bridge.snapshot().state.kind !== "idle" && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 5));
        }
      },
      beginSwitchState: () => {
        this.#broadcast(identity.threadId, { type: "state", state: { kind: "command", name: "thread-switch" } });
      },
      applySwitch: async (targetThreadId, origin, runId) => {
        if (origin === "telegram") {
          try {
            if (!this.#telegram) throw new Error("Telegram 通道未连接，无法切换对话");
            await this.#telegram.applyNaturalThreadSwitch(identity.threadId, targetThreadId, runId);
          } finally {
            if (this.#available && slot && identity.threadId === this.#desktopIdentity.threadId) {
              this.#broadcast(identity.threadId, { type: "state", state: slot.bridge.snapshot().state });
            }
          }
        } else {
          await this.selectThread(targetThreadId);
        }
      },
      settleWithoutSwitch: (error, runId, origin) => {
        if (origin === "telegram") {
          this.#telegram?.notifyThreadSwitchFailed(runId);
        } else {
          this.#broadcast(identity.threadId, { type: "error", message: error });
        }
        if (this.#available && slot) {
          this.#broadcast(identity.threadId, { type: "state", state: slot.bridge.snapshot().state });
        }
      },
    });

    const output = new TeeOutput(sendForSlot);
    const app = await createRuntimeApp({
      directory: identity.transcriptDirectory,
      assistant: { threadId: identity.threadId, configPath: identity.configPath, dataDirectory },
      modelAlias: selectedModel.modelAlias, model: selectedModel.model,
      ...(selectedModel.backgroundModel ? { backgroundModel: selectedModel.backgroundModel } : {}),
      output, env: this.#options.env, cwd: this.#options.cwd,
      project: await selectProject({ dataDirectory, defaultDirectory: config.configuredProjectDirectory }),
      pomodoroService: this.#pomodoroService, threadNavigation, allowDirectoryTaskReads: true,
      desktopAutonomyHost: { home: this.#options.applicationHome },
      onHomeSnapshot: (snapshot) => output.homeSnapshot(snapshot),
      onModuleNotification: (notification) => output.moduleNotification(notification),
      authorizeTelegramAutonomy: (grant) => this.#telegram?.matchesAutonomyGrant(grant, identity.threadId) === true,
      beforePrimaryRunCreate: async (record) => {
        threadNavigation.onPrimaryRunCreate(record);
        await slot?.sourceBarrier?.(record);
      },
      sideEffectGuard: this.#coordinator,
      wrapBackground: (bg) => this.#coordinator.wrapThreadBackground(identity.threadId, bg),
      onBackgroundSettled: () => this.#coordinator.notifyBackgroundSettled(identity.threadId),
      afterTaskArrangementSaved: (saved) => this.#telegram?.arrangementSaved(saved, identity.threadId) ?? Promise.resolve(),
      taskArrangementDestination: () => this.#telegram?.arrangementDestination(identity.threadId) ?? null,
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
      const bridge = new RuntimeBridge(app, controller, {
        modelAlias: selectedModel.modelAlias,
        ...(selectedModel.modelId === undefined ? {} : { modelId: selectedModel.modelId }),
        ...(selectedModel.thinking !== "off" ? { thinking: selectedModel.thinking } : {}),
        ...(inspectedModels === undefined ? {} : { models: inspectedModels }),
        temporaryThread: false, temporaryDirectory: false, identitySource: identity.identitySource,
        entryMode: this.#options.env.RUNLOOM_DESKTOP_TEST === "1" ? "test" : "daily",
      }, output, sendForSlot, {
        acquireForeground: async () => {
          const acquired = await this.#coordinator.tryAcquireForegroundRun(identity.threadId);
          return acquired.ok ? acquired : { ok: false, reason: "busy" };
        },
        onForegroundEnded: () => {
          void this.#evictIfNeeded();
        },
        onTaskReconciled: (task) => {
          if (task.effectReviewRequired) return;
          for (const runId of task.runIds) {
            if (!this.#telegramHasUnknownRun(runId)) this.#coordinator.clearUnknownForRun(runId);
          }
        },
        onGetRun: (runId, run) => {
          if (
            identity.threadId === this.#desktopIdentity.threadId &&
            run !== null && !run.workTaskId &&
            slot?.bridge.snapshot().state.kind === "idle" &&
            !this.#telegramHasUnknownRun(runId)
          ) {
            this.#coordinator.clearUnknownForRun(runId);
          }
        },
      });
      slot = {
        identity,
        bridge,
        threadNavigation,
        sourceBarrier: undefined,
        inUseCount: 0,
        lastUsedAt: ++this.#useSeq,
        evicting: false,
      };
      return slot;
    } catch (error) {
      await controller.shutdown();
      throw error;
    }
  }

  async #inspect(thread: { threadId: string; transcriptDirectory: string }, query = "") {
    const summary = await inspectThread(thread, query);
    try {
      const slot = this.#slots.get(thread.threadId) ?? this.#anySlot();
      if (!slot) throw new Error("助手连接未恢复");
      const { tasks, runs } = await slot.bridge.threadActivity(thread);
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
    if (!registered.some((t) => t.threadId === this.#desktopIdentity.threadId && t.transcriptDirectory === this.#desktopIdentity.transcriptDirectory)) {
      registered.unshift(this.#desktopIdentity);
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
    this.#assertAllIdle();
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

  async #shutdownNonDesktopSlots(): Promise<void> {
    const victims: BridgeSlot[] = [];
    for (const [id, slot] of this.#slots) {
      if (id === this.#desktopIdentity.threadId) continue;
      slot.evicting = true;
      this.#slots.delete(id);
      victims.push(slot);
    }
    await Promise.allSettled(victims.map((slot) => slot.bridge.shutdown()));
  }

  #replaceConfig(apply: () => Promise<(() => Promise<void>) | undefined>, reason?: "modules" | "context" | "directories" | "models") {
    let undo: (() => Promise<void>) | undefined;
    return this.#replaceGlobal(async () => {
      undo = await apply();
      return this.#desktopIdentity;
    }, { ...(reason ? { reason } : {}), rollback: async () => { await undo?.(); } });
  }

  async #replaceGlobal(
    select: () => Promise<DesktopIdentityResolution>,
    settings: { rollback: () => Promise<void>; reason?: "modules" | "context" | "directories" | "models" },
  ): Promise<void> {
    this.#assertAllIdle();
    this.#changing = true;
    this.#options.send({ type: "state", state: { kind: "command", name: "thread-switch" } });
    const previous = this.#desktopIdentity;
    const prevSlot = this.#desktopSlot()!;
    this.#lastInfo = prevSlot.bridge.info();
    let disposed = false;
    let configurationError: string | undefined;
    const transition = (async () => {
      try {
        await this.#coordinator.pauseAllBackground();
        const next = await select();
        disposed = true;
        this.#available = false;
        await this.#shutdownNonDesktopSlots();
        this.#slots.delete(previous.threadId);
        await prevSlot.bridge.shutdown();
        const nextSlot = await this.#createSlot(next);
        this.#slots.set(next.threadId, nextSlot);
        this.#available = true;
        this.#recoveryError = undefined;
        this.#desktopIdentity = next;
      } catch (error) {
        if (error instanceof ConfigCommitUncertainError) {
          this.#available = false;
          this.#recoveryError = error.message;
          configurationError = error.message;
          if (!disposed) {
            await this.#shutdownNonDesktopSlots();
            this.#slots.delete(previous.threadId);
            await prevSlot.bridge.shutdown();
          }
          throw error;
        }
        configurationError = error instanceof Error ? error.message : String(error);
        let rollbackFailed = false;
        try {
          await settings.rollback();
        } catch {
          rollbackFailed = true;
        }
        if (disposed) {
          try {
            const restored = await this.#createSlot(previous);
            this.#slots.set(previous.threadId, restored);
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
        const active = this.#desktopSlot();
        if (this.#available && active) this.#options.send({ type: "state", state: active.bridge.snapshot().state });
        this.#options.send({
          type: "identity-changed", info: this.info(),
          reason: settings.reason ?? "modules", ...(configurationError ? { configurationError } : {}),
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

  async #selectDesktopThread(select: () => Promise<DesktopIdentityResolution>, reuseUnchanged = false): Promise<void> {
    this.#assertDesktopIdle();
    this.#changing = true;
    this.#options.send({ type: "state", state: { kind: "command", name: "thread-switch" } });
    const previous = this.#desktopIdentity;
    const prevSlot = this.#desktopSlot();
    if (prevSlot) this.#lastInfo = prevSlot.bridge.info();
    let attachedLive = false;
    const transition = (async () => {
      try {
        const next = await select();
        if (reuseUnchanged && next.threadId === previous.threadId && next.transcriptDirectory === previous.transcriptDirectory) {
          return;
        }
        const alreadyPooled = this.#slots.has(next.threadId);
        const nextSlot = await this.#getOrCreateSlot(next);
        this.#desktopIdentity = next;
        this.#available = true;
        this.#recoveryError = undefined;
        nextSlot.lastUsedAt = ++this.#useSeq;
        attachedLive = alreadyPooled;
        await this.#evictIfNeeded();
      } catch (error) {
        try {
          if (previous.identitySource === "saved") await selectDesktopThread(this.#scope(), previous.threadId);
        } catch {
          // Preserve original error; identity remains previous in memory.
        }
        throw error;
      } finally {
        this.#changing = false;
        const active = this.#desktopSlot();
        if (this.#available && active) {
          const snap = active.bridge.snapshot();
          this.#options.send({ type: "state", state: snap.state });
          this.#options.send({ type: "identity-changed", info: this.info() });
          if (attachedLive && snap.pendingApproval) this.#options.send({ type: "approval", approval: snap.pendingApproval });
          if (attachedLive && snap.pendingHerdrSelection) this.#options.send({ type: "herdr-selection", selection: snap.pendingHerdrSelection });
        } else {
          this.#options.send({ type: "identity-changed", info: this.info() });
        }
      }
    })();
    this.#transition = transition;
    try {
      await transition;
    } finally {
      this.#transition = undefined;
    }
  }

  selectThread(threadId: string) { return this.#selectDesktopThread(() => selectDesktopThread(this.#scope(), threadId)); }

  #hasSavedDraft(identity: DesktopIdentityResolution) {
    return new ConversationDraftStore(join(this.#options.applicationHome, "desktop"))
      .hasSavedContent({ workspaceRoot: identity.workspaceRoot, directory: identity.transcriptDirectory, threadId: identity.threadId })
      .catch(() => true);
  }

  createThread(options?: { preserveDraft: boolean; taskDraft?: string; chatDraft?: string }) {
    return this.#selectDesktopThread(async () => {
      if (options !== undefined && (typeof options !== "object" || options === null || typeof options.preserveDraft !== "boolean")) {
        throw new Error("新对话参数无效");
      }
      for (const draft of [options?.taskDraft, options?.chatDraft]) {
        if (draft !== undefined && (typeof draft !== "string" || Buffer.byteLength(draft) > MAX_CONVERSATION_DRAFT_BYTES)) {
          throw new Error("Invalid conversation draft");
        }
      }
      if (options?.taskDraft !== undefined && options?.chatDraft !== undefined) throw new Error("Ambiguous draft target");
      if (options?.taskDraft === undefined && options?.chatDraft === undefined && !options?.preserveDraft &&
        (await this.#inspect(this.#desktopIdentity)).emptyVerified && !(await this.#hasSavedDraft(this.#desktopIdentity))) {
        return this.#desktopIdentity;
      }
      const thread = await createDesktopThread(this.#scope());
      if (options?.taskDraft !== undefined || options?.chatDraft !== undefined) {
        await new ConversationDraftStore(join(this.#options.applicationHome, "desktop")).saveDraft(
          { workspaceRoot: this.#desktopIdentity.workspaceRoot, directory: thread.transcriptDirectory, threadId: thread.threadId },
          { text: options.taskDraft ?? options.chatDraft ?? "", excludeFromMemory: false, ...(options.taskDraft !== undefined ? { createTask: true } : {}) },
        );
      }
      return selectDesktopThread(this.#scope(), thread.threadId);
    }, true);
  }

  enableMemory() { return this.#replaceConfig(() => enableDesktopMemory(this.#desktopIdentity.configPath, this.#options.cwd, this.#dataDir())); }

  selectProject(directory: string | null) {
    const previous = this.info().project?.directory ?? null;
    let changed = false;
    return this.#replaceGlobal(async () => {
      await selectProject({ dataDirectory: this.#dataDir(), directory });
      changed = true;
      return this.#desktopIdentity;
    }, {
      reason: "context",
      rollback: async () => {
        if (changed) await selectProject({ dataDirectory: this.#dataDir(), directory: previous });
      },
    });
  }

  setAuthorizedDirectories(input: DirectorySettingsInput) {
    return this.#replaceConfig(() => changeDirectorySettings(this.#desktopIdentity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }), "directories");
  }

  async setModuleEnabled(input: ModuleSettingInput) {
    await this.#replaceConfig(() => changeModuleSetting(this.#desktopIdentity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }));
    if (input.id === "pomodoro" && !input.enabled) this.#pomodoroService.cancel();
  }

  setModelPreset(input: ModelPresetSelectionInput) {
    return this.#replaceConfig(() => changeModelPresetSetting(this.#desktopIdentity.configPath, input, { cwd: this.#options.cwd, dataDirectory: this.#dataDir() }), "models");
  }

  #computerConnection() {
    const info = this.current.info();
    return new ComputerConnection({
      configPath: this.#desktopIdentity.configPath, cwd: this.#options.cwd, env: this.#options.env,
      directory: info.projectDirectory, authorizedDirectories: info.authorizedDirectories.map((item) => item.path),
      dataDirectory: this.#dataDir(),
    });
  }
  getComputerConnection() { return this.#computerConnection().view(); }
  findComputerDrivers() { return this.#computerConnection().find(); }
  checkComputerConnection(path: string) {
    this.#assertAllIdle();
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
    return this.#replaceConfig(() => targets.bind(this.#desktopIdentity.configPath, input));
  }
  setAutonomyEnabled(input: AutonomySettingInput) {
    return this.#replaceConfig(() => changeAutonomySetting(this.#desktopIdentity.configPath, input, this.#options.cwd, this.#desktopSlot()!.bridge.info().projectDirectory));
  }

  async retryConnection(): Promise<void> {
    if (this.#changing) throw new Error("正在重新连接，请稍候");
    if (this.#available && this.#desktopSlot()) return;
    this.#changing = true;
    this.#options.send({ type: "state", state: { kind: "command", name: "runtime-reconnect" } });
    const transition = (async () => {
      try {
        if (this.#desktopIdentity.identitySource === "saved") await selectDesktopThread(this.#scope(), this.#desktopIdentity.threadId);
        const slot = await this.#createSlot(this.#desktopIdentity);
        this.#slots.set(this.#desktopIdentity.threadId, slot);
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
      this.#coordinator.beginShutdown();
      await this.#telegram?.close();
      await Promise.all([...this.#slots.values()].map((slot) => slot.threadNavigation.settle()));
      await this.#transition?.catch(() => undefined);
      await Promise.all([...this.#creatingSlots.values()].map((p) => p.catch(() => undefined)));
      const slots = [...this.#slots.values()];
      this.#slots.clear();
      try {
        await Promise.allSettled(slots.map((slot) => slot.bridge.shutdown()));
      } finally {
        this.#pomodoroService.dispose();
      }
    })());
  }
}
