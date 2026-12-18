import type { HomeSnapshot } from "@serika/assistant/browser";
import type { UIMessage } from "ai";
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { ShellProgressBuffer } from "../../../shared/execution-records.js";
import {
  conversationDraftError, draftScope, humanFacingTitle, mergeSteerRecords,
  type AppInfo, type AssistantSteerRecord, type CommandResponse, type ConversationDraftState,
  type ExecutionRunRecord, type MainToRenderer, type PendingApproval, type PendingHerdrSelection,
  type RendererApi, type ThreadSummary, type UiSnapshot, type UiState, type UncertainSteer,
} from "../../../shared/ui-contract.js";
import {
  annotateHistoryTools, annotateMemoryReceipts, applyEvent, applyShellProgress, applySteerRecord,
  emptyLiveRun, finishRun, overlayShellProgress, resultRow, rowsFromHistory, rowsFromToolActivity,
  type ConversationRow, type LiveRun,
} from "../conversation.js";
import type { HomeView } from "../home-view.js";
import { draftKey, type ConversationDraft } from "../navigation.js";
import type { BriefContinueTarget } from "../personal/today.js";
import type { RecordDetailState, RecordsState } from "../records.js";
import { presentHomeTaskItem, reminderClock } from "../reminder-copy.js";
import type { WorkTaskView } from "../work-tasks.js";

export type { BriefContinueTarget };

export const OUTPUT_MAX_CHARS = 64 * 1024;

export type AttentionKind = "approval" | "unknown" | "memory" | "none";

export function isMockModel(alias: string | undefined): boolean {
  return alias === "mock" || alias?.startsWith("mock/") === true;
}

export function attentionKind(input: { approval: boolean; unknownRuns: number; pendingMemory: number; idle: boolean; memoryDeferred?: boolean }): AttentionKind {
  if (input.approval) return "approval";
  if (input.unknownRuns > 0) return "unknown";
  if (input.idle && input.pendingMemory > 0 && !input.memoryDeferred) return "memory";
  return "none";
}

export function headerStatus(state: UiState, attention: AttentionKind): { label: string; tone: "idle" | "active" | "awaiting" | "review" } {
  if (attention === "approval") return { label: "等待确认", tone: "awaiting" };
  switch (state.kind) {
    case "running":
      return {
        label: state.source === "telegram" ? "正在处理 Telegram 消息"
          : state.phase === "skill" && state.background === true ? "后台 Skill，可继续聊天"
          : state.phase === "consolidation" && state.background === true ? "后台整理记忆，可继续聊天"
          : state.runId === null ? "正在启动"
          : state.phase === "skill" ? "正在运行 Skill"
          : state.phase === "consolidation" ? "正在整理记忆" : "正在处理",
        tone: "active",
      };
    case "compacting": return { label: "正在压缩上下文", tone: "active" };
    case "resuming": return { label: "正在核对工作区", tone: "active" };
    case "command": return { label: "正在执行命令", tone: "active" };
    case "idle":
      return attention === "unknown" ? { label: "有效果待核对", tone: "review" }
        : attention === "memory" ? { label: "有记忆待审", tone: "review" }
        : { label: "空闲", tone: "idle" };
  }
}

export function commandError(response: CommandResponse): string {
  if (response.ok) return "";
  switch (response.reason) {
    case "failed": return response.message;
    case "cancelled": return "命令已取消";
    case "busy": return "当前忙，未排队";
    case "unknown": return "未知命令";
    case "empty": return "命令为空";
  }
}

export function settingsRefreshNeedsRemount(message: { reason?: string; configurationError?: string; info?: { runtimeRecovery?: unknown } }): boolean {
  if (message.reason === "models" && !message.info?.runtimeRecovery) return false;
  return message.reason === undefined || message.configurationError !== undefined;
}

type EventMessage = Extract<MainToRenderer, { type: "event" }>;
type ResultMessage = Extract<MainToRenderer, { type: "result" }>;
type RunResult = ResultMessage["result"];
type ShellProgressMessage = Extract<MainToRenderer, { type: "shell-progress" }>;

export type RuntimeBridge = Pick<
  RendererApi,
  "snapshot" | "getRun" | "historyPage" | "listRuns" | "info" | "listThreads" |
  "onMessage" | "loadConversationDraft" | "takeTaskResultOpen" | "home" | "retryConnection"
>;

export interface StoredHistory { readonly rows: ConversationRow[]; readonly runId: string | null }

export interface RuntimeHost {
  readonly applyDraft: (info: AppInfo, saved: ConversationDraftState) => void;
  readonly draftUnreadable: (info: AppInfo) => void;
  readonly openTaskResult: (route: { taskId: string; workspaceRoot: string }) => void;
  readonly settleSentAttachments: (result: RunResult) => void;
}

export interface OlderHistoryView { readonly beforeShow: () => void; readonly afterShow: () => void }

export interface RuntimeState {
  readonly info: AppInfo | null;
  readonly initializing: boolean;
  readonly state: UiState;
  readonly output: string;
  readonly approval: PendingApproval | null;
  readonly herdrSelection: PendingHerdrSelection | null;
  readonly homeSnapshot: HomeSnapshot | null;
  readonly memoryRefresh: number;
  readonly contextRefresh: number;
  readonly taskRefresh: number;
  readonly live: LiveRun;
  readonly lastResult: ConversationRow | null;
  readonly canSteer: boolean;
  readonly finalRecord: ExecutionRunRecord | null;
  readonly steers: readonly AssistantSteerRecord[];
  readonly uncertainSteer: UncertainSteer | null;
  readonly history: StoredHistory;
  readonly historyBefore: string | null;
  readonly historyLoading: boolean;
  readonly records: RecordsState;
  readonly recordDetail: RecordDetailState;
  readonly traceFocusTool: string | null;
  readonly conversationTitle: string;
  readonly threads: ThreadSummary[];
  readonly threadsRefresh: number;
  readonly error: string | null;
  readonly reconnecting: boolean;
  readonly automationRefresh: number;
}

export interface RuntimeStore {
  getState(): RuntimeState;
  subscribe(listener: () => void): () => void;
  receive(message: MainToRenderer): void;
  start(host: RuntimeHost): void;
  dispose(): void;
  applySnapshot(snapshot: UiSnapshot): void;
  setInfo(info: AppInfo): void;
  latestPrimaryId(): string | null;
  latestCompletedPrimaryId(): string | null;
  shellBuffer(): ShellProgressBuffer;
  onRunState(state: UiState, cancelled: () => boolean): boolean;
  onRunSteer(steer: AssistantSteerRecord): void;
  onRunEvent(message: EventMessage): void;
  isCurrentPrimaryResult(message: ResultMessage): boolean;
  finishPrimaryRun(result: RunResult): void;
  onRunShellProgress(message: ShellProgressMessage): void;
  loadFinalRun(runId: string): Promise<void>;
  setCanSteer(canSteer: boolean): void;
  replaceSteers(records: readonly AssistantSteerRecord[]): void;
  mergeSteer(steer: AssistantSteerRecord): boolean;
  setUncertainSteer(steer: UncertainSteer | null): void;
  reloadHistory(): Promise<void>;
  loadOlderHistory(view: () => OlderHistoryView): Promise<void>;
  invalidateHistory(): void;
  loadRecords(selectedRunId?: string): Promise<void>;
  reloadOpenRecords(): Promise<void>;
  openRecord(runId: string, toolCallId?: string): Promise<void>;
  closeRecord(): void;
  setTraceVisible(visible: boolean): void;
  refreshOpenTrace(): void;
  invalidateRecords(): void;
  readThreads(info: AppInfo, idle: boolean): () => void;
  refreshThreads(): void;
  setError(message: string | null): void;
  retryConnection(): Promise<void>;
  refreshAutomation(): void;
}

export interface RuntimeStoreOptions { readonly bridge: () => RuntimeBridge }

export const initialRuntimeState: RuntimeState = {
  info: null, initializing: true, state: { kind: "idle" }, output: "", approval: null, herdrSelection: null,
  homeSnapshot: null, memoryRefresh: 0, contextRefresh: 0, taskRefresh: 0, live: emptyLiveRun, lastResult: null,
  canSteer: false, finalRecord: null, steers: [], uncertainSteer: null, history: { rows: [], runId: null },
  historyBefore: null, historyLoading: false, records: { status: "loading" }, recordDetail: { status: "idle" },
  traceFocusTool: null, conversationTitle: "当前对话", threads: [], threadsRefresh: 0, error: null,
  reconnecting: false, automationRefresh: 0,
};

export function receiveMessage(current: RuntimeState, message: MainToRenderer): RuntimeState {
  switch (message.type) {
    case "state":
      return message.state.kind === "idle"
        ? { ...current, state: message.state, memoryRefresh: current.memoryRefresh + 1, contextRefresh: current.contextRefresh + 1, taskRefresh: current.taskRefresh + 1 }
        : { ...current, state: message.state };
    case "output": return { ...current, output: (current.output + message.text).slice(-OUTPUT_MAX_CHARS) };
    case "home": return { ...current, homeSnapshot: message.snapshot };
    case "approval": return { ...current, approval: message.approval };
    case "approval-cleared": return current.approval?.approvalId === message.approvalId ? { ...current, approval: null } : current;
    case "herdr-selection": return { ...current, herdrSelection: message.selection };
    case "herdr-selection-cleared": return current.herdrSelection?.selectionId === message.selectionId ? { ...current, herdrSelection: null } : current;
    case "result":
    case "memory-references-changed": return { ...current, contextRefresh: current.contextRefresh + 1 };
    case "memory-updated": return { ...current, memoryRefresh: current.memoryRefresh + 1 };
    case "work-task-updated": return { ...current, taskRefresh: current.taskRefresh + 1 };
    default: return current;
  }
}

export function createRuntimeStore({ bridge }: RuntimeStoreOptions, initial: RuntimeState = initialRuntimeState): RuntimeStore {
  let current = initial;
  let latestPrimaryId: string | null = null;
  let latestCompletedPrimaryId: string | null = null;
  const shellBuffer = new ShellProgressBuffer();
  let historyMessages: UIMessage[] = [];
  let historyRequest = 0;
  let selectedRecordId: string | null = null;
  let recordListRequest = 0;
  let recordDetailRequest = 0;
  let recordRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let traceVisible = false;
  let session = 0;
  let stopMessages = (): void => undefined;
  const listeners = new Set<() => void>();
  const update = (next: RuntimeState): void => {
    if (next === current) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };
  const patch = (fields: Partial<RuntimeState>): void => update({ ...current, ...fields });
  const onError = (message: string): void => patch({ error: message });

  const loadFinalRun = async (runId: string): Promise<void> => {
    const response = await bridge().getRun(runId);
    if (latestPrimaryId !== runId) return;
    if (!response.ok) {
      onError(`最终执行回执不可用：${response.message}`);
      return;
    }
    if (response.run === null) {
      onError("最终执行回执缺失，不能据此确认动作结果");
      return;
    }
    patch({ finalRecord: response.run, steers: response.run.steers ?? [] });
  };

  const mergeSteer = (steer: AssistantSteerRecord): boolean => {
    const records = mergeSteerRecords(current.steers, steer, latestPrimaryId);
    if (records === current.steers) return false;
    patch({ steers: records });
    return true;
  };

  const reloadHistory = async (): Promise<void> => {
    const request = ++historyRequest;
    const primaryId = latestPrimaryId;
    const completedId = latestCompletedPrimaryId;
    const [page, receipts, identity] = await Promise.all([bridge().historyPage(), bridge().listRuns().catch(() => null), bridge().info()]);
    if (request !== historyRequest || primaryId !== latestPrimaryId || completedId !== latestCompletedPrimaryId || page.threadId !== identity.threadId) return;
    if (page.memoryReceiptError) onError(page.memoryReceiptError);
    historyMessages = page.messages;
    const rows = receipts?.ok ? annotateHistoryTools(rowsFromHistory(page.messages), receipts.runs, identity.threadId) : rowsFromHistory(page.messages);
    const withMemory = annotateMemoryReceipts(rows, page.memoryReceipts ?? [], identity.threadId);
    patch({ historyBefore: page.beforeId, history: { rows: completedId === null ? withMemory : overlayShellProgress(withMemory, shellBuffer), runId: completedId } });
  };

  const loadOlderHistory = async (capture: () => OlderHistoryView): Promise<void> => {
    const before = current.historyBefore;
    if (!before || current.historyLoading) return;
    const request = ++historyRequest;
    const view = capture();
    patch({ historyLoading: true });
    try {
      const [page, identity, receipts] = await Promise.all([bridge().historyPage({ beforeId: before }), bridge().info(), bridge().listRuns().catch(() => null)]);
      if (request !== historyRequest || page.threadId !== identity.threadId) return;
      if (page.memoryReceiptError) onError(page.memoryReceiptError);
      const messages = [...page.messages, ...historyMessages];
      historyMessages = messages;
      patch({ historyBefore: page.beforeId });
      const rows = receipts?.ok ? annotateHistoryTools(rowsFromHistory(messages), receipts.runs, identity.threadId) : rowsFromHistory(messages);
      view.beforeShow();
      patch({ history: { ...current.history, rows: annotateMemoryReceipts(rows, page.memoryReceipts ?? [], identity.threadId) } });
      view.afterShow();
    } catch {
      onError("更早的对话读取失败；当前内容仍保留，可以重试");
    } finally {
      patch({ historyLoading: false });
    }
  };

  const readRecord = async (runId: string): Promise<void> => {
    const request = ++recordDetailRequest;
    const opened = await bridge().getRun(runId);
    if (request !== recordDetailRequest || selectedRecordId !== runId) return;
    if (!opened.ok) patch({ recordDetail: { status: "unavailable", runId, message: opened.message } });
    else if (opened.run === null) patch({ recordDetail: { status: "missing", runId } });
    else patch({ recordDetail: { status: "ready", run: opened.run } });
  };

  const loadRecords = async (selectedRunId?: string): Promise<void> => {
    const request = ++recordListRequest;
    const listed = await bridge().listRuns();
    if (request !== recordListRequest) return;
    if (!listed.ok) {
      patch({ records: { status: "unavailable", message: listed.message } });
      return;
    }
    patch({ records: { status: "ready", runs: listed.runs, ...(listed.modelUsage ? { modelUsage: listed.modelUsage } : {}) } });
    if (selectedRunId !== undefined && selectedRecordId === selectedRunId) await readRecord(selectedRunId);
  };

  const store: RuntimeStore = {
    getState: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    receive: (message) => update(receiveMessage(current, message)),
    applySnapshot(snapshot) {
      const sameRun = snapshot.state.kind === "running" && snapshot.state.phase === "primary" && snapshot.state.runId !== null && snapshot.state.runId === latestPrimaryId;
      shellBuffer.clear();
      for (const chunk of snapshot.shellProgress) shellBuffer.apply(chunk);
      const activePrimary = snapshot.state.kind === "running" && snapshot.state.phase === "primary" ? snapshot.state : null;
      latestPrimaryId = activePrimary ? activePrimary.runId : snapshot.lastPrimaryResult?.runId ?? null;
      latestCompletedPrimaryId = !activePrimary && snapshot.lastPrimaryResult?.status === "completed" ? snapshot.lastPrimaryResult.runId : null;
      const recoveredRows = rowsFromToolActivity(snapshot.toolActivity, latestPrimaryId ?? undefined);
      const recoveredTools = new Map(recoveredRows.filter((r) => r.kind === "tool").map((r) => [r.toolCallId, r]));
      const rows = sameRun ? current.live.rows.map((row) => {
        if (row.kind !== "tool" || row.runId !== latestPrimaryId) return row;
        const recovered = recoveredTools.get(row.toolCallId);
        recoveredTools.delete(row.toolCallId);
        return recovered && row.outcomeSource !== "full" ? { ...row, ...recovered } : row;
      }) : recoveredRows;
      patch({
        state: snapshot.state, approval: snapshot.pendingApproval, herdrSelection: snapshot.pendingHerdrSelection ?? null,
        output: snapshot.recentOutput, canSteer: snapshot.canSteer, steers: snapshot.steers,
        lastResult: !activePrimary && snapshot.lastPrimaryResult ? resultRow(snapshot.lastPrimaryResult) : null,
        live: !activePrimary ? emptyLiveRun : {
          rows: overlayShellProgress(sameRun ? [...rows, ...recoveredTools.values()] : rows, shellBuffer),
          streaming: sameRun ? current.live.streaming : "",
        },
      });
    },
    setInfo: (info) => patch({ info }),
    latestPrimaryId: () => latestPrimaryId,
    latestCompletedPrimaryId: () => latestCompletedPrimaryId,
    shellBuffer: () => shellBuffer,
    onRunState(state, cancelled) {
      const admitted = state.kind === "running" && state.runId === null && state.phase === "primary";
      if (admitted) {
        shellBuffer.clear();
        latestPrimaryId = null;
        latestCompletedPrimaryId = null;
        historyRequest += 1;
        patch({ canSteer: false, live: emptyLiveRun, lastResult: null, finalRecord: null, steers: [] });
      } else {
        patch({ canSteer: false });
      }
      if (state.kind === "running" && state.phase === "primary" && state.runId !== null) {
        latestPrimaryId = state.runId;
        const expectedRunId = state.runId;
        void bridge().snapshot().then((snapshot) => {
          if (cancelled() || latestPrimaryId !== expectedRunId || snapshot.state.kind !== "running" || snapshot.state.runId !== expectedRunId) return;
          patch({ canSteer: snapshot.canSteer });
        }).catch(() => {});
      }
      return admitted;
    },
    onRunSteer(steer) {
      if (mergeSteer(steer)) patch({ live: applySteerRecord(current.live, steer) });
    },
    onRunEvent(message) {
      if (message.phase !== "primary" || (latestPrimaryId !== null && message.event.runId !== latestPrimaryId)) return;
      patch({ live: applyEvent(current.live, message.event) });
    },
    isCurrentPrimaryResult: (message) => message.phase === "primary" && (latestPrimaryId === null || message.result.runId === latestPrimaryId),
    finishPrimaryRun(result) {
      latestPrimaryId = result.runId;
      latestCompletedPrimaryId = result.status === "completed" ? result.runId : null;
      void loadFinalRun(result.runId).catch((cause: unknown) => onError(String(cause)));
      const rows = finishRun(emptyLiveRun, result);
      patch({ lastResult: rows.find((row) => row.kind === "result") ?? null, live: { rows: finishRun(current.live, result), streaming: "" } });
    },
    onRunShellProgress(message) {
      if (message.phase !== "primary" || message.runId !== latestPrimaryId) return;
      shellBuffer.apply(message.progress);
      patch({ live: applyShellProgress(current.live, message.progress.toolCallId, shellBuffer) });
    },
    loadFinalRun,
    setCanSteer: (canSteer) => patch({ canSteer }),
    replaceSteers: (records) => patch({ steers: records }),
    mergeSteer,
    setUncertainSteer: (uncertainSteer) => patch({ uncertainSteer }),
    reloadHistory,
    loadOlderHistory,
    invalidateHistory: () => { historyRequest += 1; },
    loadRecords,
    reloadOpenRecords: () => loadRecords(selectedRecordId ?? undefined),
    async openRecord(runId, toolCallId) {
      selectedRecordId = runId;
      patch({ traceFocusTool: toolCallId ?? null, recordDetail: { status: "loading", runId } });
      await readRecord(runId);
    },
    closeRecord() {
      selectedRecordId = null;
      recordDetailRequest += 1;
      patch({ traceFocusTool: null, recordDetail: { status: "idle" } });
    },
    setTraceVisible: (visible) => { traceVisible = visible; },
    refreshOpenTrace() {
      if (!traceVisible || recordRefreshTimer !== null) return;
      recordRefreshTimer = setTimeout(() => {
        recordRefreshTimer = null;
        if (traceVisible) void loadRecords(selectedRecordId ?? undefined).catch(() => onError("执行追踪读取失败"));
      }, 250);
    },
    invalidateRecords() {
      recordListRequest += 1;
      recordDetailRequest += 1;
      if (recordRefreshTimer !== null) clearTimeout(recordRefreshTimer);
      recordRefreshTimer = null;
    },
    readThreads(info, idle) {
      let active = true;
      void bridge().listThreads().then((threads) => {
        if (!active) return;
        patch({ conversationTitle: humanFacingTitle(threads.find((t) => t.threadId === info.threadId)?.title, "当前对话"), ...(idle ? { threads } : {}) });
      }).catch(() => {});
      return () => { active = false; };
    },
    refreshThreads: () => patch({ threadsRefresh: current.threadsRefresh + 1 }),
    setError: (error) => patch({ error }),
    async retryConnection() {
      if (current.reconnecting) return;
      patch({ reconnecting: true });
      try {
        await bridge().retryConnection();
      } catch {
        onError("连接恢复失败。请修正配置后重试；不会重放之前的任务。");
      } finally {
        patch({ reconnecting: false });
      }
    },
    refreshAutomation: () => patch({ automationRefresh: current.automationRefresh + 1 }),

    start(host) {
      const mine = ++session;
      patch({ initializing: true });
      const cancelled = () => mine !== session;
      stopMessages = () => undefined;
      const openNotificationResult = async () => {
        const route = await bridge().takeTaskResultOpen?.();
        if (route && !cancelled()) host.openTaskResult(route);
      };
      let generation = 0;
      let lifecycleGeneration = 0;
      const lifecycleKey = (state: UiState) => state.kind === "running" ? `running:${state.phase}:${state.runId}:${state.background === true}` : state.kind;
      let lifecycle = lifecycleKey(current.state);
      const observeLifecycle = (next: string) => {
        if (next === lifecycle) return;
        lifecycle = next;
        lifecycleGeneration += 1;
      };
      let readyToRefresh = false;
      let pending: Promise<UiSnapshot | null> | undefined;
      const refreshSnapshot = (recover = false): Promise<UiSnapshot | null> => {
        if (pending) return pending;
        const expected = generation;
        pending = (async () => {
          const snapshot = await bridge().snapshot();
          if (cancelled() || generation !== expected) return null;
          const recoveredIdle = recover && snapshot.state.kind === "idle"
            && (current.state.kind !== "idle" || snapshot.lastPrimaryResult?.runId !== (latestPrimaryId ?? undefined));
          observeLifecycle(lifecycleKey(snapshot.state));
          store.applySnapshot(snapshot);
          if (recoveredIdle) {
            patch({ memoryRefresh: current.memoryRefresh + 1, contextRefresh: current.contextRefresh + 1, taskRefresh: current.taskRefresh + 1 });
            await Promise.all([store.reloadHistory(), store.reloadOpenRecords(), ...(snapshot.lastPrimaryResult ? [store.loadFinalRun(snapshot.lastPrimaryResult.runId)] : [])]);
          }
          return snapshot;
        })().finally(() => { pending = undefined; });
        return pending;
      };
      const refreshVisible = () => {
        if (readyToRefresh && document.visibilityState === "visible") {
          void refreshSnapshot(true).catch((cause) => { if (!cancelled()) onError(`助手状态同步失败：${String(cause)}`); });
        }
      };
      if (typeof window !== "undefined") {
        window.addEventListener("focus", refreshVisible);
        document.addEventListener("visibilitychange", refreshVisible);
      }
      const refreshTimer = typeof window === "undefined" ? undefined : setInterval(() => {
        if (current.state.kind !== "idle" && !(current.state.kind === "command" && current.state.name === "thread-switch")) refreshVisible();
      }, 1000);
      const onMessage = (message: MainToRenderer): void => {
        generation += 1;
        store.receive(message);
        switch (message.type) {
          case "task-result-available":
            void openNotificationResult().catch((cause) => { if (!cancelled()) onError(String(cause)); });
            return;
          case "identity-changed":
            observeLifecycle("identity-changed");
            if (!settingsRefreshNeedsRemount(message)) store.setInfo(message.info);
            return;
          case "state": {
            observeLifecycle(lifecycleKey(message.state));
            const observed = lifecycleGeneration;
            store.onRunState(message.state, () => cancelled() || lifecycleGeneration !== observed);
            if (message.state.kind === "idle") {
              void store.reloadHistory().catch((cause: unknown) => onError(String(cause)));
              void store.reloadOpenRecords().catch((cause: unknown) => onError(String(cause)));
            }
            return;
          }
          case "approval":
            store.refreshOpenTrace();
            return;
          case "steer":
            store.onRunSteer(message.steer);
            return;
          case "event":
            if (message.event.type !== "message.delta" && message.event.type !== "usage.updated") store.refreshOpenTrace();
            store.onRunEvent(message);
            return;
          case "result":
            if (!store.isCurrentPrimaryResult(message)) return;
            observeLifecycle(`result:${message.result.runId}:${message.result.status}`);
            store.setCanSteer(false);
            host.settleSentAttachments(message.result);
            store.finishPrimaryRun(message.result);
            return;
          case "shell-progress":
            store.onRunShellProgress(message);
            return;
          case "memory-updated":
            void store.reloadHistory().catch((cause: unknown) => onError(String(cause)));
            return;
          case "error":
            onError(message.message);
            return;
          default:
            return;
        }
      };

      void (async () => {
        try {
          const unsubscribe = bridge().onMessage(onMessage);
          stopMessages = () => {
            unsubscribe();
            if (refreshTimer !== undefined) clearInterval(refreshTimer);
            if (typeof window !== "undefined") {
              window.removeEventListener("focus", refreshVisible);
              document.removeEventListener("visibilitychange", refreshVisible);
            }
          };
          const nextInfo = await bridge().info();
          if (cancelled()) return;
          store.setInfo(nextInfo);
          try {
            const saved = await bridge().loadConversationDraft(draftScope(nextInfo));
            if (cancelled()) return;
            host.applyDraft(nextInfo, saved);
          } catch {
            if (cancelled()) return;
            host.draftUnreadable(nextInfo);
          }
          if (nextInfo.runtimeRecovery) {
            onError(nextInfo.runtimeRecovery.message);
            return;
          }
          await openNotificationResult();
          readyToRefresh = true;
          await refreshSnapshot();
          if (cancelled()) return;
          const second = await refreshSnapshot();
          if (cancelled()) return;
          if (second?.lastPrimaryResult && !(second.state.kind === "running" && second.state.phase === "primary")) {
            await store.loadFinalRun(second.lastPrimaryResult.runId);
          }
          await store.reloadHistory();
          await refreshSnapshot();
          if (cancelled()) return;
          await store.loadRecords();
          if (cancelled()) return;
          const homeResult = await bridge().home();
          if (!homeResult.ok && homeResult.reason !== "busy" && !cancelled()) onError(commandError(homeResult));
        } catch (cause: unknown) {
          if (!cancelled()) onError(String(cause));
        } finally {
          if (!cancelled()) patch({ initializing: false });
        }
      })();
    },
    dispose() {
      session += 1;
      store.invalidateHistory();
      store.invalidateRecords();
      stopMessages();
    },
  };
  return store;
}

export function useRuntime<T>(store: RuntimeStore, select: (state: RuntimeState) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

export function useApproval(runtime: RuntimeStore, setMobileDashboard: (open: boolean) => void, setError: (message: string | null) => void) {
  const approval = useRuntime(runtime, (s) => s.approval);
  useEffect(() => {
    if (approval) setMobileDashboard(false);
  }, [approval?.approvalId]);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const decisionInFlight = useRef<string | null>(null);
  const decide = useCallback(async (decision: "allow" | "deny", remember = false) => {
    if (approval === null || decisionInFlight.current === approval.approvalId) return;
    const id = approval.approvalId;
    decisionInFlight.current = id;
    setDecidingId(id);
    setError(null);
    try {
      const { accepted } = await window.runloom.confirm({ approvalId: id, decision, ...(remember && decision === "allow" ? { remember: true as const } : {}) });
      if (!accepted) setError("确认已失效，本次点击未执行。请重新核对当前调用，不会自动批准新调用。");
    } catch {
      setError("确认结果未收到。请查看当前状态，不会自动重试。");
    } finally {
      if (decisionInFlight.current === id) decisionInFlight.current = null;
      setDecidingId((current) => current === id ? null : current);
    }
  }, [approval]);
  return { approval, decidingId, decide };
}

export function useConversationDraftState() {
  const [draftReady, setDraftReady] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);
  const draftSave = useRef<Promise<void>>(Promise.resolve());
  const draftSaveSequence = useRef(0);
  const [input, setInput] = useState("");
  const [excludeFromMemory, setExcludeFromMemory] = useState(false);
  return { draftReady, setDraftReady, draftError, setDraftError, draftSaving, setDraftSaving, draftSave, draftSaveSequence, input, setInput, excludeFromMemory, setExcludeFromMemory };
}

export function useConversationDraftPersistence(
  { draftReady, setDraftError, setDraftSaving, draftSave, draftSaveSequence, input, excludeFromMemory }: ReturnType<typeof useConversationDraftState>,
  info: AppInfo | null, drafts: Map<string, ConversationDraft>, creatingTask: boolean,
) {
  useEffect(() => {
    if (!info || !draftReady) return;
    const key = draftKey(info);
    const payload: ConversationDraft = { text: input, excludeFromMemory, ...(creatingTask ? { createTask: true as const } : {}) };
    if (input.length) drafts.set(key, payload);
    else drafts.delete(key);
    const sequence = ++draftSaveSequence.current;
    setDraftSaving(true);
    const save = window.runloom.saveConversationDraft(draftScope(info), payload);
    draftSave.current = save;
    void save.then(() => {
      if (draftSaveSequence.current !== sequence) return;
      setDraftError(null);
      setDraftSaving(false);
    }).catch(() => {
      if (draftSaveSequence.current !== sequence) return;
      setDraftError(conversationDraftError(input));
      setDraftSaving(false);
    });
  }, [info, input, excludeFromMemory, creatingTask, drafts, draftReady]);
}

export interface SteerReviewContext {
  readonly info: AppInfo | null;
  readonly busy: boolean;
  readonly uncertainSteer: UncertainSteer | null;
  readonly setUncertainSteer: (steer: UncertainSteer | null) => void;
  readonly mergeSteer: (steer: AssistantSteerRecord) => boolean;
  readonly workTasks: WorkTaskView;
  readonly setInput: (update: (current: string) => string) => void;
  readonly setTaskComposerId: (taskId: string | null) => void;
  readonly setError: (message: string | null) => void;
  readonly draftSave: MutableRefObject<Promise<void>>;
}

export function steerReview({ info, busy, uncertainSteer, setUncertainSteer, mergeSteer, workTasks, setInput, setTaskComposerId, setError, draftSave }: SteerReviewContext) {
  const recheckSteer = async () => {
    if (!uncertainSteer || !info) return;
    try {
      const receipt = await window.runloom.acknowledgeSteer(draftScope(info), uncertainSteer.id);
      if (!receipt) {
        setError("尚未查到这次补充的接收凭证，不能据此断言未发送；不会自动重发。");
        return;
      }
      mergeSteer(receipt);
      setUncertainSteer(null);
      if (receipt.status !== "not_applied") {
        if (uncertainSteer.taskId) workTasks.clearInstruction(uncertainSteer.taskId, uncertainSteer.text);
        else setInput((current) => current.trim() === uncertainSteer.text ? "" : current);
      }
      setError(receipt.status === "not_applied" && uncertainSteer.taskId ? "这次工作任务补充未应用，原文与任务目标已保留；核对任务后可显式继续，不会自动续做。" : null);
    } catch {
      setError("核对失败，草稿保持锁定，不会重发。");
    }
  };
  const releaseSteer = async () => {
    if (!info || !uncertainSteer || busy) return;
    try {
      await draftSave.current;
      if (uncertainSteer.taskId) await workTasks.flushDrafts();
      if (!await window.runloom.releaseSteer(draftScope(info), uncertainSteer.id)) {
        setError("待核对记录已变化，请重新加载。");
        return;
      }
      if (uncertainSteer.taskId) {
        setTaskComposerId(uncertainSteer.taskId);
        workTasks.select(uncertainSteer.taskId);
        if (workTasks.task?.id === uncertainSteer.taskId && !workTasks.instruction) workTasks.setInstruction(uncertainSteer.text);
      } else {
        setTaskComposerId(null);
        setInput((current) => current || uncertainSteer.text);
      }
      setUncertainSteer(null);
      setError(uncertainSteer.taskId ? "原任务补充的接收结果仍未确认，原文保留在该任务；不会转成普通对话或自动重发。" : "原补充的接收结果仍未确认。草稿不会自动发送；如再次发送，将开启新一轮。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "未解除待核对状态，草稿仍锁定；不会重发。");
    }
  };
  return { recheckSteer, releaseSteer };
}

export function UncertainSteerNotice({ steer, busy, onRecheck, onRelease }: { steer: UncertainSteer; busy: boolean; onRecheck: () => void; onRelease: () => void }) {
  return <div className="attention-summary" role="status">
    <span>补充要求的接收凭证待核对，草稿不会重发。{steer.taskId ? "原补充属于工作任务；核对前不会作为普通对话发送。" : ""}</span>
    <details><summary>查看这次补充</summary><pre>{steer.text}</pre></details>
    <button type="button" className="ghost" onClick={onRecheck}>核对接收状态</button>
    {!busy ? <button type="button" className="ghost" onClick={onRelease}>保留草稿，结束本次核对</button> : null}
  </div>;
}

const BRIEF_STORAGE_KEY = "serika:today-brief-continue";

export function planBriefContinue(target: BriefContinueTarget) {
  const selectTaskId = target.kind === "task" ? target.taskId : null;
  if (target.compose && selectTaskId) {
    return { threadId: target.threadId, selectTaskId, composerTaskId: selectTaskId as string | null | undefined, ordinaryDraft: null, taskDraft: target.draft.length > 0 ? target.draft : null, closeDashboard: true as const };
  }
  if (target.draft.length > 0) {
    return { threadId: target.threadId, selectTaskId, composerTaskId: null as string | null | undefined, ordinaryDraft: target.draft, taskDraft: null, closeDashboard: true as const };
  }
  return { threadId: target.threadId, selectTaskId, composerTaskId: undefined as string | null | undefined, ordinaryDraft: null, taskDraft: null, closeDashboard: true as const };
}

export function briefContinueTarget(value: unknown): BriefContinueTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if ((record.kind !== "task" && record.kind !== "thread") || typeof record.threadId !== "string" || !record.threadId.length || record.threadId.length > 256) return null;
  if (record.taskId !== null && (typeof record.taskId !== "string" || !record.taskId.length || record.taskId.length > 256)) return null;
  if (typeof record.compose !== "boolean" || typeof record.draft !== "string" || record.draft.length > 2000) return null;
  if (record.kind === "thread" && (record.compose || record.taskId !== null)) return null;
  if (record.compose && (record.kind !== "task" || record.taskId === null)) return null;
  return { kind: record.kind, threadId: record.threadId, taskId: record.taskId, compose: record.compose, draft: record.draft };
}

export function writeBriefContinue(storage: Pick<Storage, "setItem">, target: BriefContinueTarget): void {
  storage.setItem(BRIEF_STORAGE_KEY, JSON.stringify(target));
}

export function readBriefContinue(storage: Pick<Storage, "getItem">): BriefContinueTarget | null {
  const raw = storage.getItem(BRIEF_STORAGE_KEY);
  if (!raw) return null;
  try {
    return briefContinueTarget(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function clearBriefContinue(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(BRIEF_STORAGE_KEY);
}

export function useBriefContinue({
  info, draftReady, workTasks, uncertainSteer, setError, setDetailsOpen, setMobileDashboard, setTaskComposerId, setInput, inputRef,
}: {
  readonly info: AppInfo | null; readonly draftReady: boolean; readonly workTasks: WorkTaskView; readonly uncertainSteer: UncertainSteer | null;
  readonly setError: (message: string | null) => void; readonly setDetailsOpen: (open: boolean) => void; readonly setMobileDashboard: (open: boolean) => void;
  readonly setTaskComposerId: (taskId: string | null) => void; readonly setInput: (text: string) => void; readonly inputRef: MutableRefObject<HTMLTextAreaElement | null>;
}) {
  const [briefNonce, setBriefNonce] = useState(0);
  const briefHold = useRef<BriefContinueTarget | null>(null);
  const briefAttempt = useRef<string | null>(null);
  useEffect(() => {
    if (!info || !draftReady || !workTasks.draftReady) return;
    const pending = readBriefContinue(sessionStorage) ?? briefHold.current;
    if (!pending || pending.threadId !== info.threadId) return;
    if (uncertainSteer) {
      briefHold.current = null;
      clearBriefContinue(sessionStorage);
      setError("还有一条补充没核对完，草稿先不动。核对之后再从今天继续。");
      setDetailsOpen(false);
      setMobileDashboard(false);
      return;
    }
    const plan = planBriefContinue(pending);
    if (plan.selectTaskId && workTasks.task?.id !== plan.selectTaskId) {
      const known = workTasks.tasks.some((task) => task.id === plan.selectTaskId);
      if (workTasks.loading || (known && briefAttempt.current !== plan.selectTaskId)) {
        if (briefAttempt.current !== plan.selectTaskId) {
          briefAttempt.current = plan.selectTaskId;
          workTasks.select(plan.selectTaskId);
        }
        return;
      }
    }
    if (plan.composerTaskId !== undefined) setTaskComposerId(plan.composerTaskId);
    if (plan.taskDraft && workTasks.task && (!plan.selectTaskId || workTasks.task.id === plan.selectTaskId)) workTasks.setInstruction(plan.taskDraft);
    if (plan.ordinaryDraft) setInput(plan.ordinaryDraft);
    briefHold.current = null;
    briefAttempt.current = null;
    clearBriefContinue(sessionStorage);
    setDetailsOpen(false);
    setMobileDashboard(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [info, draftReady, workTasks.draftReady, workTasks.task, workTasks.loading, workTasks.tasks, briefNonce, uncertainSteer]);
  return { briefHold, setBriefNonce };
}

export function Identity({ info }: { info: AppInfo }) {
  const [copied, setCopied] = useState(false);
  const trimmed = (info.workspaceRoot ?? "").replace(/[\\/]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const workspace = info.workspaceRoot ? (slash === -1 ? trimmed : trimmed.slice(slash + 1)) : "无 workspace";
  return <div className="identity" aria-label="当前会话配置">
    <span className="pill" title={`模型：${info.modelAlias}\n${info.modelId ?? ""}（配置值，不代表已联网验证）`}>{info.modelAlias}</span>
    <span className="pill" title={info.workspaceRoot ?? "未设置 workspace；文件、记忆、checkpoint、任务模块都不可用"}>{workspace}</span>
    <span className="pill" title={`处理时限 ${info.totalTimeoutMs / 1000} 秒（确认等待不计时）\n命令时限 ${info.shellTimeoutMs / 1000} 秒\n长任务需要两项时限都足够`}>
      {Math.round(info.totalTimeoutMs / 1000)}s / {Math.round(info.shellTimeoutMs / 1000)}s
    </span>
    <button className="pill mono" title={`Thread ${info.threadId}\nTranscript ${info.directory}\n点击复制 thread id`} onClick={() => {
      void navigator.clipboard.writeText(info.threadId).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      });
    }}>{copied ? "已复制" : info.threadId.length > 12 ? `${info.threadId.slice(0, 8)}…` : info.threadId}</button>
    {info.temporaryThread || info.temporaryDirectory ? <span className="pill warn" title={[
      info.temporaryThread ? "Thread ID 为本次临时生成；重启不会自动回到这段对话。" : null,
      info.temporaryDirectory ? "transcript 目录为本次临时生成；重启不会自动回到这里。" : null,
    ].filter(Boolean).join("\n")}>临时</span> : info.identitySource ? <span className="pill" title={info.identitySource === "saved" ? "已保存启动身份；重启会回到同一 Thread 和 transcript 目录。" : "本次使用环境变量显式覆盖；以相同覆盖配置重启可回到同一对话，不会改写默认身份。"}>
      {info.identitySource === "saved" ? "固定身份" : "显式身份"}
    </span> : null}
  </div>;
}

export function HomeBody({ view }: { view: HomeView }) {
  if (view.sections.length === 0) return <div className="muted">正在读取…</div>;
  const clock = reminderClock();
  return <div className="home-body">
    {view.sections.map((section) => <div className="home-section" key={section.title}>
      <div className="home-title">
        <span>{section.title === "本地任务" ? "提醒与定时结果" : section.title}</span>
        {section.summary ? <span className="home-summary">{section.summary}</span> : null}
      </div>
      {section.items.length > 0 ? <ul className="home-items">
        {section.items.map((item, index) => {
          const shown = section.title === "本地任务" ? presentHomeTaskItem(item, clock) : { primary: item.text, detail: null };
          return <li key={index} className={item.kind}>{shown.primary}{shown.detail ? <small>{shown.detail}</small> : null}</li>;
        })}
      </ul> : null}
    </div>)}
  </div>;
}
