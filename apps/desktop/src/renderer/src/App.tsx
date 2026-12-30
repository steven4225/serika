import { ArrowUp, Search, Settings2, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { userWaitLabel } from "@serika/assistant/browser";
import {
  canSteerComposer, canSubmitComposer, draftScope,
  humanFacingTitle, shouldSubmitComposer, steerFailureLabel,
} from "../../shared/ui-contract.js";
import { workTaskPhase } from "../../shared/work-tasks.js";
import { DashboardPane, PAGE_DESCRIPTIONS } from "./app/dashboard-pane.js";
import {
  attentionKind, commandError, createRuntimeStore, headerStatus,
  isMockModel, settingsRefreshNeedsRemount, steerReview, UncertainSteerNotice,
  useApproval, useBriefContinue, useConversationDraftPersistence, useConversationDraftState,
  useRuntime, writeBriefContinue, type BriefContinueTarget,
} from "./app/runtime-store.js";
import { ApprovalCard } from "./approval.js";
import { canReuseReceiptHistory, overlayExecutionReceipts, withSteerRecords, type ConversationRow } from "./conversation.js";
import { createAndStartTask } from "./create-task.js";
import { MemoryConsolidationNotice, MemoryReferences } from "./formal-memories.js";
import { Icon, SerikaPersona } from "./icons.js";
import {
  backFrom, bindTaskComposer, draftKey, pageTitle as personalPageTitle, pagesAfterOpen,
  type ConversationDraft, type DetailTab, type PersonalPage,
} from "./navigation.js";
import {
  AttachmentChooser, AttachmentPreview, clipboardImageFiles, ErrorBanner, mergeChatAttachments,
  PersonalBackToBottom, PersonalConversation, PersonalPromptEditor, PersonalPromptOptions,
  readAttachmentFiles, useChatAttachments, type MessageFocusTarget,
} from "./personal/conversation.js";
import { HerdrSelectionCard, matchGlobalShortcut, ModelPresetBadge, settingsRouteForInitial, type GlobalShortcutAction, type SettingsRoute } from "./personal/settings.js";
export { matchGlobalShortcut } from "./personal/settings.js";
import { nextComposerText, nextTaskInstruction, type TaskComposerHandoff } from "./personal/tasks-page.js";
import {
  clampChatFraction, ConversationSwitcher,
  SearchOverlay, useSplitLayout, useTodayBriefFeeds, useWorkspaceWorkTasks, WorkspaceContextStrip,
} from "./personal/today.js";
import { type DesktopLayout } from "./ui-kit/layout.js";
import { CurrentTask, SavedTaskNotice, taskActions, taskSelectionKey, unreconciledRuns, useWorkTasks } from "./work-tasks.js";
import "./styles.css";

export function App(_props: { initialLayout?: DesktopLayout } = {}) {
  const [identityGeneration, setIdentityGeneration] = useState(0);
  const [initialSettings, setInitialSettings] = useState<false | "modules" | "context" | "directories" | "models">(false);
  const [initialSettingsError, setInitialSettingsError] = useState<string | null>(null);
  const drafts = useRef(new Map<string, ConversationDraft>());
  const [focusTarget, setFocusTarget] = useState<MessageFocusTarget | null>(null);
  const [appearance, setAppearance] = useState<"dark" | "light">(
    () => localStorage.getItem("serika:personal-appearance") === "dark" ? "dark" : "light",
  );
  const toggleAppearance = () => setAppearance((value) => {
    const next = value === "dark" ? "light" : "dark";
    localStorage.setItem("serika:personal-appearance", next);
    return next;
  });
  useEffect(() => window.runloom.onMessage((message) => {
    if (message.type !== "identity-changed") return;
    setInitialSettings(message.reason ?? false);
    setInitialSettingsError(message.configurationError ?? null);
    if (settingsRefreshNeedsRemount(message)) setIdentityGeneration((value) => value + 1);
  }), []);
  return <div className={`serika-personal-shell personal-theme-${appearance}`}>
    <div data-desktop-window-frame="true">
      <div style={{ position: "relative", flex: 1, minHeight: 0, width: "100%" }}>
        <AssistantPage key={identityGeneration} drafts={drafts.current} initialSettings={initialSettings} initialSettingsError={initialSettingsError} appearance={appearance} onAppearance={toggleAppearance} focusTarget={focusTarget} setFocusTarget={setFocusTarget} />
      </div>
    </div>
  </div>;
}

function AssistantPage({ drafts, initialSettings = false, initialSettingsError = null, appearance, onAppearance, focusTarget, setFocusTarget }: {
  drafts: Map<string, ConversationDraft>; initialSettings?: false | "modules" | "context" | "directories" | "models"; initialSettingsError?: string | null;
  appearance: "dark" | "light"; onAppearance: () => void; focusTarget: MessageFocusTarget | null; setFocusTarget: (v: MessageFocusTarget | null | ((p: MessageFocusTarget | null) => MessageFocusTarget | null)) => void;
}) {
  const [runtime] = useState(() => createRuntimeStore({ bridge: () => window.runloom }));
  const {
    error, info, state, initializing, output, history: storedHistory,
    historyBefore, historyLoading, reconnecting, herdrSelection, live, lastResult,
    canSteer, finalRecord, steers, uncertainSteer, memoryRefresh, contextRefresh,
    taskRefresh, automationRefresh, records, recordDetail, traceFocusTool,
    conversationTitle, threads, threadsRefresh,
  } = useRuntime(runtime, (s) => s);
  const { setError, mergeSteer, setUncertainSteer, reloadOpenRecords, openRecord, retryConnection } = runtime;

  const busy = initializing || state.kind !== "idle";
  const history = storedHistory.rows;
  const [mobileDashboard, setMobileDashboard] = useState(!!initialSettings);
  const { windowWidth, sidebarOpen, splitRoot, compact, dashboardOpen, actualFraction, saveSplit, rememberSidebar } = useSplitLayout(mobileDashboard);
  const [taskResultFocus, setTaskResultFocus] = useState<{ taskId: string; workspaceRoot: string; sequence: number } | null>(null);
  const conversationDraft = useConversationDraftState();
  const { draftReady, setDraftReady, draftError, setDraftError, draftSaving, draftSave, input, setInput, excludeFromMemory, setExcludeFromMemory } = conversationDraft;
  const { approval, decidingId, decide } = useApproval(runtime, setMobileDashboard, setError);
  const waitLabel = userWaitLabel({
    herdr: herdrSelection !== null,
    toolName: herdrSelection ? undefined : approval?.toolName,
    toolInput: herdrSelection ? undefined : approval?.input,
  });
  useEffect(() => {
    if (herdrSelection) setMobileDashboard(false);
  }, [herdrSelection?.selectionId]);

  const [submittedInput, setSubmittedInput] = useState<string | null>(null);
  const { attachments, setAttachments, sentAttachments, recoverableAttachments, setRecoverableAttachments, settleSentAttachments } = useChatAttachments(info, setError);
  const [showOutput, setShowOutput] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  const [createTaskRequest, setCreateTaskRequest] = useState(0);
  const [scheduledRequest, setScheduledRequest] = useState(0);
  const [taskDraft, setTaskDraft] = useState("");
  const [taskFocused, setTaskFocused] = useState(false);
  const [switchingThread, setSwitchingThread] = useState(false);
  const threadSwitchInFlight = useRef(false);
  const [detailsOpen, setDetailsOpen] = useState(!!initialSettings);
  const [detailTab, setDetailTab] = useState<DetailTab>(initialSettings ? "settings" : "tasks");
  const [settingsRoute, setSettingsRoute] = useState<SettingsRoute>(settingsRouteForInitial(initialSettings));
  const [pageStack, setPageStack] = useState<PersonalPage[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const briefFeeds = useTodayBriefFeeds(info?.workspaceRoot != null, automationRefresh, info?.workspaceRoot);
  const workspaceTasks = useWorkspaceWorkTasks(info?.workTasks === true && !!info.workspaceRoot, taskRefresh, info?.workspaceRoot);
  const [sending, setSending] = useState(false);
  const sendInFlight = useRef(false);
  const conversationEnd = useRef<HTMLDivElement | null>(null);
  const conversationScroll = useRef<HTMLDivElement | null>(null);
  const inspectorScroll = useRef<HTMLDivElement | null>(null);
  const inspectorPositions = useRef(new Map<string, number>());
  const followConversation = useRef(!focusTarget);
  const clearFocusTarget = useCallback(() => setFocusTarget(null), [setFocusTarget]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [unreadOutput, setUnreadOutput] = useState(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  runtime.setTraceVisible(detailsOpen && detailTab === "records");

  const taskRunStarted = useCallback((text: string) => {
    setSubmittedInput(text);
    followConversation.current = true;
    setDetailsOpen(false);
    setMobileDashboard(false);
  }, []);
  const workTasks = useWorkTasks(info?.workTasks === true, busy, taskRefresh, taskRunStarted, taskSelectionKey(info), info ? draftScope(info) : null);
  const { composerTaskId: taskComposerId, setComposerTaskId: setTaskComposerId } = workTasks;
  const composerBinding = bindTaskComposer(taskComposerId, workTasks.task);
  const composingTask = composerBinding.kind === "task";
  const composerTask = composerBinding.kind === "task" ? composerBinding.task : null;
  const composerText = composingTask ? (composerTask ? workTasks.instruction : "") : input;
  const composerFinishedRun = useRef<string | null>(null);
  useEffect(() => {
    if (!lastResult || composerFinishedRun.current === lastResult.key) return;
    composerFinishedRun.current = lastResult.key;
    if (taskComposerId) setTaskComposerId(null);
  }, [lastResult, taskComposerId, setTaskComposerId]);

  const inspectorKey = detailTab === "tasks" ? `tasks:${workTasks.task?.id ?? "none"}:${taskFocused}` : detailTab === "settings" ? `settings:${settingsRoute}` : detailTab;
  useLayoutEffect(() => {
    if (detailsOpen && inspectorScroll.current) inspectorScroll.current.scrollTop = inspectorPositions.current.get(inspectorKey) ?? 0;
  }, [detailsOpen, inspectorKey]);

  const loadOlderHistory = () => runtime.loadOlderHistory(() => {
    const area = conversationScroll.current;
    const height = area?.scrollHeight ?? 0;
    const top = area?.scrollTop ?? 0;
    return {
      beforeShow: () => { followConversation.current = false; },
      afterShow: () => requestAnimationFrame(() => {
        if (area) area.scrollTop = top + area.scrollHeight - height;
      }),
    };
  });

  useEffect(() => {
    runtime.start({
      applyDraft: (nextInfo, saved) => {
        drafts.set(draftKey(nextInfo), saved.draft);
        setInput(saved.draft.text || (!saved.uncertainSteer?.taskId ? saved.uncertainSteer?.text : "") || "");
        setExcludeFromMemory(saved.draft.excludeFromMemory);
        setCreatingTask(saved.draft.createTask === true);
        setUncertainSteer(saved.uncertainSteer);
        setDraftReady(true);
        if (saved.draft.createTask) requestAnimationFrame(() => inputRef.current?.focus());
      },
      draftUnreadable: (nextInfo) => {
        setInput(drafts.get(draftKey(nextInfo))?.text ?? "");
        setDraftError("保存的草稿无法读取，未覆盖原文件。修复保存位置后重新加载；当前不会发送。");
      },
      openTaskResult: (route) => {
        setTaskResultFocus((previous) => ({ ...route, sequence: (previous?.sequence ?? 0) + 1 }));
        setTaskFocused(false); setScheduledRequest((v) => v + 1);
        setDetailTab("tasks"); setPageStack([]); setDetailsOpen(true); setMobileDashboard(true);
      },
      settleSentAttachments,
    });
    return () => runtime.dispose();
  }, [runtime, drafts, settleSentAttachments]);

  useEffect(() => {
    if (detailsOpen && detailTab === "records") void reloadOpenRecords().catch(() => setError("执行追踪读取失败"));
  }, [detailsOpen, detailTab, reloadOpenRecords]);

  useConversationDraftPersistence(conversationDraft, info, drafts, creatingTask);
  const { briefHold, setBriefNonce } = useBriefContinue({
    info, draftReady: draftReady && !initializing, workTasks, uncertainSteer,
    setError, setDetailsOpen, setMobileDashboard, setTaskComposerId, setInput, inputRef, onOpenTask: () => { setTaskFocused(true); openDetails("tasks"); },
  });

  useEffect(() => info ? runtime.readThreads(info, state.kind === "idle") : undefined, [runtime, info, state.kind, threadsRefresh]);

  useLayoutEffect(() => {
    const area = conversationScroll.current;
    if (!area) return;
    if (!followConversation.current) {
      setUnreadOutput(true);
      return;
    }
    area.scrollTop = area.scrollHeight;
    setUnreadOutput(false);
    setAwayFromLatest(false);
  }, [history, live, lastResult, submittedInput, approval, herdrSelection, detailsOpen, composerText]);

  useLayoutEffect(() => {
    const area = conversationScroll.current;
    if (!area) return;
    const observer = new ResizeObserver(() => {
      if (followConversation.current && area.clientHeight > 0) area.scrollTop = area.scrollHeight;
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  const onShortcut = useRef<(action: GlobalShortcutAction) => void>(() => {});
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
        return;
      }
      const shortcut = matchGlobalShortcut(event);
      if (shortcut) {
        event.preventDefault();
        onShortcut.current(shortcut);
        return;
      }
      if (searchOpen || event.key !== "Escape" || event.defaultPrevented) return;
      if (detailsOpen) goBack();
      else if (mobileDashboard) setMobileDashboard(false);
      else void window.runloom.hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailsOpen, mobileDashboard, searchOpen, pageStack]);

  const submit = useCallback(async () => {
    const line = composerText.trim();
    if (initializing || (!composingTask && line.length === 0 && !attachments.length) || sendInFlight.current || threadSwitchInFlight.current) return;
    setError(null);
    if (!info || !draftReady || draftError || info.runtimeRecovery) {
      setError("请先恢复连接和草稿保存，再发送。");
      return;
    }
    if (uncertainSteer !== null) {
      setError("上次补充的接收结果未知，请先核对；不会重复发送。");
      return;
    }
    if (attachments.length && (composingTask || creatingTask || line.startsWith("/") || (state.kind !== "idle" && !(state.kind === "running" && state.background)))) {
      setError("请先以普通消息发送附件，再创建任务或补充要求。");
      return;
    }
    if (canSteerComposer(state, canSteer)) {
      if (!line) return;
      if (line.startsWith("/")) {
        setError("运行中只接收补充要求，命令请等本轮结束再执行。草稿已保留。");
        return;
      }
      const request = { expectedRunId: state.runId, id: crypto.randomUUID(), text: line, scope: draftScope(info), ...(composingTask && composerTask ? { taskId: composerTask.id } : {}) };
      sendInFlight.current = true;
      setSending(true);
      let invokedSteer = false;
      try {
        await draftSave.current;
        if (composingTask) await workTasks.flushDrafts();
        invokedSteer = true;
        const response = await window.runloom.steer(request);
        if (!response.ok) {
          if (response.reason === "failed") {
            setUncertainSteer({ id: request.id, runId: request.expectedRunId, text: line, ...(request.taskId ? { taskId: request.taskId } : {}) });
            setError("补充要求的持久接收凭证尚未确认。请核对状态；草稿保留，不会自动重发。");
          } else if (response.reason === "storage") {
            setError("草稿存储不可用，补充未发送。请恢复保存位置后重试。");
          } else if (response.reason === "unresolved") {
            setUncertainSteer((await window.runloom.loadConversationDraft(draftScope(info))).uncertainSteer);
            setError("上一条补充仍待核对，不会发送新补充。");
          } else {
            setError(steerFailureLabel(response.reason));
          }
          return;
        }
        mergeSteer(response.steer);
        const receipt = await window.runloom.acknowledgeSteer(draftScope(info), request.id);
        if (!receipt) throw new Error("接收凭证尚未确认");
        if (receipt.status !== "not_applied") {
          if (request.taskId) workTasks.clearInstruction(request.taskId, line);
          else setInput((current) => current.trim() === line ? "" : current);
        }
      } catch {
        if (!invokedSteer) {
          setDraftError("草稿未保存，补充未发送。请先重试保存。");
          return;
        }
        setUncertainSteer({ id: request.id, runId: request.expectedRunId, text: line, ...(request.taskId ? { taskId: request.taskId } : {}) });
        setError("补充要求的接收结果未收到。请核对状态；草稿保留，不会自动重发。");
      } finally {
        sendInFlight.current = false;
        setSending(false);
      }
      return;
    }
    if (approval !== null) {
      setError("请先处理上方确认");
      return;
    }
    if (!canSubmitComposer(state, composingTask ? "task" : line.startsWith("/") ? "command" : "chat")) {
      setError("当前忙，输入未排队");
      return;
    }
    sendInFlight.current = true;
    setSending(true);
    try {
      await draftSave.current;
      if (composingTask) {
        if (!composerTask || !taskActions(composerTask).run || workTasks.locked) {
          setError("当前任务不能开始下一轮，请先核对任务状态。");
          return;
        }
        await workTasks.run(line);
        return;
      }
      if (creatingTask) {
        await workTasks.flushDrafts();
        const result = await createAndStartTask(window.runloom, window.localStorage, draftScope(info), line, (id) => {
          setCreatingTask(false);
          setInput("");
          setTaskComposerId(id);
          workTasks.select(id);
        });
        workTasks.reread();
        if (result.kind === "started") setSubmittedInput(line);
        else setError(result.kind === "saved" ? "任务已创建，尚未开始。请从任务中核对后显式开始。" : result.kind === "start_unknown" ? "任务已创建，启动结果未知。请查看执行记录，不会自动重试。" : result.message ?? "创建失败，请核对任务记录。");
        return;
      }
      if (line.startsWith("/")) {
        const response = await window.runloom.command(line);
        if (!response.ok) setError(commandError(response));
        else setInput("");
        return;
      }
      sentAttachments.current = attachments.length ? { runId: null, files: attachments, text: line } : null;
      setRecoverableAttachments(null);
      const response = await window.runloom.run(line, { ...(excludeFromMemory ? { memoryConsolidation: "exclude" as const } : {}), ...(attachments.length ? { attachments } : {}) });
      if (!response.ok) {
        setError(response.reason === "empty" ? "输入为空" : response.reason === "busy" ? "本条消息未接收、未排队；请在当前处理结束后重发。草稿已保留。" : "未能开始处理，草稿和附件已保留。请核对错误后重试。");
        return;
      }
      if (sentAttachments.current) sentAttachments.current.runId = response.runId;
      setSubmittedInput(line || "请查看附件。");
      setInput("");
      setAttachments([]);
      setExcludeFromMemory(false);
    } catch {
      setError(creatingTask ? "任务保存或启动结果未确认。请查看任务列表核对，不会自动重试。" : "未收到启动结果。请核对当前状态，不会自动重发。");
    } finally {
      sendInFlight.current = false;
      setSending(false);
    }
  }, [attachments, composerText, composingTask, composerTask, creatingTask, workTasks, approval, state, excludeFromMemory, canSteer, uncertainSteer, info, draftReady, draftError, initializing]);

  const steering = canSteerComposer(state, canSteer);
  const composerReady = !initializing && draftReady && draftError === null
    && (!composingTask || (workTasks.draftReady && !workTasks.draftError))
    && !info?.runtimeRecovery && uncertainSteer === null
    && (steering || canSubmitComposer(state, composingTask ? "task" : composerText.trim().startsWith("/") ? "command" : "chat"));
  const activePrimary = state.kind === "running" && state.phase === "primary";
  const { recheckSteer, releaseSteer } = steerReview({
    info, busy, uncertainSteer, setUncertainSteer, mergeSteer, workTasks, setInput, setTaskComposerId, setError, draftSave,
  });
  const visibleRows: ConversationRow[] = withSteerRecords([
    ...history,
    ...(activePrimary ? [
      ...(submittedInput ? [{ kind: "text" as const, key: "submitted-input", role: "user" as const, text: submittedInput, committed: false }] : []),
      ...live.rows,
    ] : []),
  ], steers);
  const rows = [
    ...(!activePrimary && finalRecord ? overlayExecutionReceipts(visibleRows, finalRecord.tools, { reuseHistory: canReuseReceiptHistory(finalRecord, storedHistory.runId), runId: finalRecord.runId }) : visibleRows),
    ...(!activePrimary && lastResult ? [lastResult] : []),
  ];
  const unknownRuns = records.status === "ready" ? unreconciledRuns(records.runs, workTasks.tasks) : [];
  const reviewTask = workTasks.tasks.find((task) => workTaskPhase(task) === "needs_review");
  const reviewInCurrentTask = reviewTask !== undefined && workTasks.task?.id === reviewTask.id && workTasks.error === null;

  const showPage = (next: PersonalPage, fresh: boolean) => {
    setPageStack((stack) => pagesAfterOpen({ stack, current: detailsOpen ? { tab: detailTab, route: settingsRoute } : null, next, fresh }));
    setDetailTab(next.tab);
    setSettingsRoute(next.route);
    setDetailsOpen(true);
    setMobileDashboard(true);
    if (!compact) rememberSidebar(true);
  };
  const openDetails = (tab: DetailTab, fresh = false) => showPage({ tab, route: settingsRoute }, fresh);
  const openSettings = (route: SettingsRoute, fresh = false) => showPage({ tab: "settings", route }, fresh);
  function goBack() {
    const { page, stack } = backFrom(pageStack);
    setPageStack(stack);
    if (!page) {
      setDetailsOpen(false);
      setMobileDashboard(false);
      return;
    }
    setDetailTab(page.tab);
    setSettingsRoute(page.route);
  }
  const toggleSidebar = () => {
    if (compact) setMobileDashboard((v) => !v);
    else rememberSidebar(!sidebarOpen);
  };
  const applyTaskHandoff = (handoff: TaskComposerHandoff) => {
    if (!info || sending || switchingThread) return;
    if (uncertainSteer) {
      setError("还有一条补充没核对完，草稿先不动。");
      return;
    }
    if (handoff.mode === "task" && handoff.taskId) {
      workTasks.select(handoff.taskId);
      setTaskComposerId(handoff.taskId);
      if (workTasks.task?.id === handoff.taskId) {
        const next = nextTaskInstruction(workTasks.instruction, handoff);
        if (next !== null) workTasks.setInstruction(next);
      }
    } else {
      setTaskComposerId(null);
      setInput((current) => nextComposerText(current, handoff));
    }
    if (compact) setMobileDashboard(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const openCreateTask = async (text = "") => {
    if (!info?.workTasks || busy || sending || threadSwitchInFlight.current) return;
    threadSwitchInFlight.current = true;
    setSwitchingThread(true);
    try {
      await draftSave.current;
      await workTasks.flushDrafts();
      await window.runloom.createThread({ preserveDraft: true, taskDraft: text });
      setDetailsOpen(false);
      setMobileDashboard(false);
    } catch {
      setError("创建任务的对话未打开，请核对当前对话；草稿保留，不会自动重试。");
    } finally {
      threadSwitchInFlight.current = false;
      setSwitchingThread(false);
    }
  };
  const openTask = () => {
    setTaskFocused(true);
    openDetails("tasks");
  };
  const openScheduledTasks = () => { setTaskFocused(false); setScheduledRequest((v) => v + 1); openDetails("tasks"); };
  const composeTask = () => {
    if (!workTasks.task || !taskActions(workTasks.task).run || workTasks.locked) return;
    setTaskComposerId(workTasks.task.id);
    setDetailsOpen(false);
    setMobileDashboard(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const attention = attentionKind({ approval: approval !== null || herdrSelection !== null, unknownRuns: unknownRuns.length || (reviewTask ? 1 : 0), pendingMemory: 0, idle: !busy });
  const status = headerStatus(state, attention);
  const stageLabel = info?.runtimeRecovery ? "连接已停止" : initializing ? "正在连接" : info ? status.label : error ? "连接失败" : "正在连接";
  const threadDrafts = new Map(threads.flatMap((thread) => {
    const draft = drafts.get(draftKey({ workspaceRoot: info?.workspaceRoot ?? null, directory: thread.transcriptDirectory, threadId: thread.threadId }));
    return draft?.text ? [[thread.threadId, draft.text] as const] : [];
  }));
  const pageTitle = !detailsOpen ? conversationTitle : personalPageTitle({ tab: detailTab, route: settingsRoute });
  const pageDescription = PAGE_DESCRIPTIONS[detailTab];

  const newConversation = async (chatDraft?: string) => {
    if (busy || sending || threadSwitchInFlight.current || !info) return;
    threadSwitchInFlight.current = true;
    setSwitchingThread(true);
    try {
      await draftSave.current;
      await workTasks.flushDrafts();
      if (input.length) drafts.set(draftKey(info), { text: input, excludeFromMemory, ...(creatingTask ? { createTask: true as const } : {}) });
      await window.runloom.createThread({ preserveDraft: input.length > 0, ...(chatDraft !== undefined ? { chatDraft } : {}) });
      setDetailsOpen(false);
      setMobileDashboard(false);
      if (chatDraft !== undefined) requestAnimationFrame(() => inputRef.current?.focus());
    } catch {
      setError("新对话未打开，请查看当前会话；不会自动重试。");
    } finally {
      threadSwitchInFlight.current = false;
      setSwitchingThread(false);
    }
  };
  const selectConversation = async (id: string) => {
    if (!info || threadSwitchInFlight.current) return;
    if (id === info.threadId) {
      setDetailsOpen(false);
      setMobileDashboard(false);
      return;
    }
    if (busy || sending) return;
    threadSwitchInFlight.current = true;
    setSwitchingThread(true);
    try {
      await draftSave.current;
      await workTasks.flushDrafts();
      await window.runloom.selectThread(id);
    } catch {
      setError("对话切换未确认，请核对当前会话；不会自动重试。");
    } finally {
      threadSwitchInFlight.current = false;
      setSwitchingThread(false);
    }
  };
  onShortcut.current = (action) => {
    if (action === "toggle-sidebar") toggleSidebar();
    else if (action === "open-settings") openSettings("general", true);
    else if (!busy && !sending && !switchingThread && info) void newConversation();
  };

  const continueBrief = (target: BriefContinueTarget) => {
    if (!info || sending || switchingThread) return;
    if (target.threadId !== info.threadId && (busy || threadSwitchInFlight.current)) return;
    briefHold.current = target;
    try {
      writeBriefContinue(sessionStorage, target);
    } catch { /* in-memory hold still applies */ }
    if (target.threadId !== info.threadId) {
      void selectConversation(target.threadId);
      return;
    }
    setBriefNonce((value) => value + 1);
  };
  const scrollToLatest = () => {
    followConversation.current = true;
    if (conversationScroll.current) conversationScroll.current.scrollTop = conversationScroll.current.scrollHeight;
    setUnreadOutput(false);
  };
  const restoreSteer = (text: string) => {
    setTaskComposerId(null);
    setInput((current) => current ? `${current}\n${text}` : text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const attachmentsLocked = busy || sending || composingTask || creatingTask || info?.attachments !== true;
  const addAttachments = (picked: Parameters<typeof mergeChatAttachments>[1]) => {
    setAttachments((current) => {
      const merged = mergeChatAttachments(current, picked);
      if (!merged.ok) {
        setError(merged.message);
        return current;
      }
      return merged.attachments;
    });
  };
  const handleDroppedOrPastedFiles = (files: File[]) => {
    if (!files.length) return;
    if (attachmentsLocked) {
      setError("请先在空闲的普通对话中添加附件。");
      return;
    }
    void readAttachmentFiles(files).then(addAttachments).catch((cause) => setError(cause instanceof Error ? cause.message : "附件读取失败，请重新选择"));
  };

  return <div ref={splitRoot} className={`app personal-layout${compact ? " is-compact" : ""}${compact && mobileDashboard ? " show-dashboard" : ""}${!compact && !sidebarOpen ? " sidebar-collapsed" : ""}`} style={{ "--chat-fraction": actualFraction } as CSSProperties}>
    <div className="main-shell">
      <header className="header">
        <span className="personal-name"><SerikaPersona size={42} /></span>
        <ConversationSwitcher title={conversationTitle} currentThreadId={info?.threadId} threads={threads} drafts={threadDrafts} busy={busy || sending || switchingThread} onSelect={(id) => void selectConversation(id)} onNew={() => void newConversation()} onOpenAll={() => openDetails("threads", true)} />
        <span className={`run-state ${status.tone}`} role="status"><span className={`state-dot ${status.tone}`} />{stageLabel}</span>
        <span className="spacer" />
        <button className="personal-mobile-today" type="button" onClick={() => setMobileDashboard(true)}>手札<Icon name="chevron" size={14} /></button>
        {info?.workTasks && !creatingTask && !(detailsOpen && detailTab === "tasks") ? <button className="personal-create-task" type="button" disabled={busy || sending || switchingThread} title={busy ? "本轮结束后可创建新任务" : "在新对话中创建任务"} onClick={() => void openCreateTask()}><Icon name="new-chat" size={15} />创建任务</button> : null}
        {!dashboardOpen ? <button className="personal-sidebar-toggle" type="button" aria-label="搜索" title="搜索" onClick={() => setSearchOpen(true)}><Search size={16} /></button> : null}
        {!dashboardOpen ? <button className="personal-sidebar-toggle" type="button" aria-label="设置" title="设置" onClick={() => openSettings("general", true)}><Settings2 size={16} /></button> : null}
        <button className="personal-sidebar-toggle" type="button" aria-pressed={dashboardOpen} aria-label={dashboardOpen ? "收起侧栏" : "展开侧栏"} title={dashboardOpen ? "收起侧栏，对话占满窗口" : "展开侧栏"} onClick={toggleSidebar}><Icon name="panel" size={16} /></button>
        <button className="icon-button personal-new-chat" type="button" aria-label="新对话" title="新对话；保留当前草稿" disabled={busy || sending || switchingThread || !info} onClick={() => void newConversation()}><Icon name="new-chat" /></button>
      </header>
      <WorkspaceContextStrip info={info} onOpenProject={() => openSettings("general", true)} onOpenAutonomy={() => openSettings("capabilities", true)} />
      {isMockModel(info?.modelAlias) || info?.entryMode === "test" ? <div className="model-mode-notice" role="status">{info?.entryMode === "test" ? "隔离测试 · 会话和记忆不属于日用工作区。" : ""}{isMockModel(info?.modelAlias) ? "模拟模型，不会调用真实模型。" : ""}</div> : null}
      {info ? <SavedTaskNotice key={`${info.configPath}:${info.workspaceRoot}`} enabled={!!info.workspaceRoot} workspaceRoot={info.workspaceRoot ?? ""} refreshSequence={automationRefresh} onDismiss={() => runtime.refreshAutomation()} onOpen={(taskId) => {
        const workspaceRoot = info.workspaceRoot;
        if (!workspaceRoot) return;
        setTaskResultFocus((previous) => ({ taskId, workspaceRoot, sequence: (previous?.sequence ?? 0) + 1 }));
        openScheduledTasks();
      }} /> : null}
      {info && attention === "none" ? <MemoryConsolidationNotice key={`${info.workspaceRoot}:${info.threadId}`} enabled={info.memory.enabled} busy={busy} quiet={true} running={state.kind === "running" && state.phase === "consolidation"} refreshToken={memoryRefresh} onOpen={() => openDetails("memory")} /> : null}
      <div className="attention-region" hidden={attention === "none"}>
        {attention === "unknown" && !reviewInCurrentTask ? <div className="review-notice execution-review" role="status"><Icon name="shield" size={16} /><span>执行效果待核对 · 不会自动重做</span><button className="ghost" onClick={() => {
          if (reviewTask) {
            workTasks.select(reviewTask.id);
            openTask();
            return;
          }
          openDetails("records");
          const run = unknownRuns[0];
          if (run) void openRecord(run.runId);
        }}>{reviewTask ? "核对工作任务" : "查看回执"}<Icon name="chevron" size={14} /></button></div> : null}
        {(attention === "approval" || reviewInCurrentTask) && unknownRuns.length > 0 ? <div className="attention-summary"><button className="ghost" onClick={() => openDetails("records")}>另有执行效果待核对</button></div> : null}
      </div>
      <div className="workbench">
        <main className="workspace-pane">
          <section className="conversation" aria-label="对话">
            <CurrentTask view={workTasks} onOpen={openTask} onCompose={composeTask} compact={busy} />
            <div className="rows" ref={conversationScroll} onScroll={() => {
              const area = conversationScroll.current;
              if (!area) return;
              followConversation.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
              setAwayFromLatest(!followConversation.current);
              if (followConversation.current) setUnreadOutput(false);
            }}>
              {rows.length === 0 && !live.streaming && !workTasks.task ? <div className="conversation-empty"><SerikaPersona size={72} /><h1>你想完成什么？</h1></div> : null}
              <div className="conversation-thread">
                {historyBefore ? <button className="btn-secondary" disabled={historyLoading} onClick={() => void loadOlderHistory()}>{historyLoading ? "正在读取…" : "查看更早的对话"}</button> : null}
                <PersonalConversation
                  rows={rows} onRestoreSteer={restoreSteer} workspaceRoot={info?.workspaceRoot ?? undefined}
                  running={activePrimary} streaming={live.streaming} waitingForApproval={approval !== null || herdrSelection !== null}
                  waitLabel={waitLabel} focusTarget={focusTarget} currentThreadId={info?.threadId} switchingThread={switchingThread || initializing}
                  historyBefore={historyBefore} historyLoading={historyLoading} onLoadOlder={loadOlderHistory} onTargetSettled={clearFocusTarget} onTrace={(runId, toolCallId) => {
                    openDetails("records");
                    void openRecord(runId, toolCallId).catch(() => setError("执行追踪读取失败"));
                  }}
                />
                {info?.memory.enabled ? <MemoryReferences hideEmpty={true} refreshToken={contextRefresh} runId={state.kind === "running" && state.phase === "primary" ? state.runId : runtime.latestPrimaryId()} starting={state.kind === "running" && state.phase === "primary" && state.runId === null} /> : null}
                <div ref={conversationEnd} />
              </div>
            </div>
            {awayFromLatest ? <PersonalBackToBottom unread={unreadOutput} onClick={() => {
              scrollToLatest();
              setAwayFromLatest(false);
            }} /> : null}
            {showOutput ? <div className="system-output"><div><Icon name="terminal" size={16} /><span>系统输出 · 仅供诊断</span><button className="icon-button" aria-label="关闭系统输出" onClick={() => setShowOutput(false)}><Icon name="close" size={16} /></button></div><pre className="output">{output || "暂无输出"}</pre></div> : null}
          </section>
        </main>
      </div>
      <div className="action-dock">
        {info?.runtimeRecovery ? <div className="error error-banner" role="alert"><span>助手连接已停止：{info.runtimeRecovery.message}。修正配置后重新连接，不会重做旧任务。</span><button type="button" className="ghost" disabled={reconnecting} onClick={() => void retryConnection()}>{reconnecting ? "正在连接…" : "重新连接"}</button></div> : null}
        {draftError ? <div className="error error-banner" role="alert"><span>{draftError}</span><button type="button" className="ghost" onClick={() => {
          if (!info) return;
          if (!draftReady) {
            window.location.reload();
            return;
          }
          const save = window.runloom.saveConversationDraft(draftScope(info), { text: input, excludeFromMemory, ...(creatingTask ? { createTask: true as const } : {}) });
          draftSave.current = save;
          void save.then(() => setDraftError(null)).catch(() => setDraftError("草稿仍未保存，内容保留，请检查保存位置。"));
        }}>重试保存</button></div> : null}
        {error ? (info ? <ErrorBanner message={error} onClose={() => setError(null)} /> : <ErrorBanner message={error} />) : null}
        {workTasks.draftError ? <div className="error error-banner" role="alert"><span>{workTasks.draftError}</span><button className="ghost" type="button" onClick={workTasks.retryDrafts}>重试任务草稿保存</button></div> : null}
        {uncertainSteer ? <UncertainSteerNotice steer={uncertainSteer} busy={busy} onRecheck={() => void recheckSteer()} onRelease={() => void releaseSteer()} /> : null}
        {herdrSelection ? <HerdrSelectionCard selection={herdrSelection} onError={setError} /> : null}
        {approval && !herdrSelection ? <ApprovalCard approval={approval} deciding={decidingId === approval.approvalId} onDecision={(decision, remember) => void decide(decision, remember === true)} /> : null}
        <PersonalPromptEditor
          inputRef={inputRef} value={composerText} aria-label={composingTask ? "本轮任务指令" : "消息输入"}
          notice={composingTask ? (!composerTask ? "任务已切换，原草稿仍保留。重新选择任务，或切回普通对话。" : !busy && !taskActions(composerTask).run ? "本轮已结束，请从任务卡查看结果，或切回普通对话。" : null) : null}
          topContent={<>
            {recoverableAttachments ? <div className="serika-draft-setting"><span>上次未完成消息的附件仍可恢复。</span><button type="button" className="ghost" disabled={busy || sending || !!attachments.length || !!input.trim()} onClick={() => {
              setAttachments(recoverableAttachments.files);
              setInput(recoverableAttachments.text);
              setRecoverableAttachments(null);
            }}>恢复到草稿</button></div> : null}
            <AttachmentPreview attachments={attachments} setAttachments={setAttachments} disabled={sending} />
            {creatingTask ? <div className="composer-create-mode"><strong>新任务</strong><button type="button" className="ghost" disabled={busy || sending} onClick={() => setCreatingTask(false)}>返回普通对话</button></div> : null}
            {workTasks.task || composingTask ? <div className="composer-target" role="group" aria-label="发送方式"><button className={!composingTask ? "selected" : ""} type="button" aria-pressed={!composingTask} onClick={() => setTaskComposerId(null)}>普通对话</button><button className={composingTask ? "selected" : ""} type="button" aria-pressed={composingTask} disabled={!workTasks.task || (!taskActions(workTasks.task).run && !composingTask)} onClick={composeTask}>补充当前任务</button>{composingTask ? <span>{composerTask ? humanFacingTitle(composerTask.goal, "当前任务") : "当前任务暂不可用"}</span> : null}</div> : null}
            {excludeFromMemory && !composingTask ? <div className="serika-draft-setting"><Icon name="memory" size={13} /><span>本条不存入记忆</span><button type="button" className="icon-button" aria-label="恢复本条记忆整理" onClick={() => setExcludeFromMemory(false)}><Icon name="close" size={12} /></button></div> : null}
          </>}
          disabled={initializing || sending || switchingThread || info === null || !draftReady || !!info.runtimeRecovery || (composingTask && !composerTask)}
          placeholder={initializing ? "正在连接…" : creatingTask ? "想让 Serika 完成什么？" : composingTask && !composerTask ? "重新选择任务，或切回对话…" : approval && !steering ? "先确认上方操作，再发送…" : !composerReady ? "可以先写，结束后再发送…" : "和 Serika 聊天"}
          onChange={(e) => {
            if (!composingTask) setInput(e.target.value);
            else if (composerTask) workTasks.setInstruction(e.target.value);
          }}
          onPaste={(e) => {
            const pastedImages = clipboardImageFiles(e.clipboardData);
            if (!pastedImages.length) return;
            e.preventDefault();
            handleDroppedOrPastedFiles(pastedImages);
          }}
          onDropFiles={handleDroppedOrPastedFiles}
          onKeyDown={(e) => {
            if (!composerReady || !shouldSubmitComposer({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) return;
            e.preventDefault();
            followConversation.current = true;
            void submit();
          }}
          leadingActions={<PersonalPromptOptions>
            <AttachmentChooser key={`${info?.workspaceRoot}:${info?.threadId}`} disabled={attachmentsLocked} onError={setError} onPicked={addAttachments} />
            {info?.memory.enabled && !composingTask && !creatingTask ? <label className="memory-exclusion" title="这条消息不进入现在或以后的记忆整理；不会删除对话记录。已有记忆仍通过固定快照和按需读取提供。"><input type="checkbox" checked={excludeFromMemory} disabled={sending} onChange={(e) => setExcludeFromMemory(e.target.checked)} />本条不存入记忆</label> : null}
            {info?.workTasks && !composingTask && !creatingTask ? <button type="button" className="ghost" disabled={busy || workTasks.acting || sending} onClick={(e) => {
              e.currentTarget.closest("details")?.removeAttribute("open");
              setTaskDraft(input.trim());
              setTaskFocused(true);
              openDetails("tasks");
              setCreateTaskRequest((v) => v + 1);
            }}><Icon name="activity" size={15} />{input.trim() ? "作为工作任务…" : "创建工作任务"}</button> : null}
          </PersonalPromptOptions>}
          submitControl={<>
            {!composingTask && input ? <span className="hint" role="status">{draftError ? "草稿未保存" : draftSaving ? "保存草稿…" : "草稿已保存"}</span> : null}
            {composingTask ? <span className="hint" role="status">{workTasks.draftError ? "任务草稿未保存" : workTasks.draftSaving ? "保存任务草稿…" : workTasks.draftReady ? "任务草稿已保存" : "正在恢复任务草稿…"}</span> : null}
            <ModelPresetBadge info={info} busy={busy || sending || switchingThread} onError={setError} />
            {!initializing && state.kind !== "idle" ? <button type="button" className="serika-stop-button" aria-label={state.kind === "compacting" ? "停止上下文压缩" : state.kind === "running" && state.phase === "consolidation" ? "停止记忆整理" : "停止本轮"} title={state.kind === "compacting" ? "停止上下文压缩" : state.kind === "running" && state.phase === "consolidation" ? "停止记忆整理" : "停止本轮；已执行的操作不会撤回"} onClick={() => void window.runloom.cancel().catch(() => setError("取消结果未收到，请核对当前状态。"))}><Square size={12} /></button> : null}
            {composerReady ? <button
              type="button"
              className={`send-button${(creatingTask || composingTask) && !steering ? " task-send" : ""}`}
              aria-label={creatingTask ? "创建并开始" : composingTask && !steering ? (composerTask && workTaskPhase(composerTask) === "ready" ? "开始任务" : "继续此任务") : "发送消息"}
              title={steering ? "发送到当前这轮，等待正在执行的步骤结束后处理" : composingTask ? "显式开始下一次任务处理；工具仍需确认" : "发送（Enter）· 换行（Shift + Enter）"}
              disabled={!composerReady || sending || switchingThread || !info || (steering ? !composerText.trim() : composingTask ? workTasks.locked || !composerTask || !taskActions(composerTask).run : !input.trim() && !attachments.length)}
              onClick={() => {
                followConversation.current = true;
                void submit();
              }}
            >
              {creatingTask ? "创建并开始" : composingTask && !steering ? (composerTask && workTaskPhase(composerTask) === "ready" ? "开始任务" : "继续此任务") : <ArrowUp size={18} />}
            </button> : <button type="button" className="send-button" disabled aria-label="暂时不可发送" title={approval && !steering ? "请先处理上方确认" : "当前处理中，结束后可发送"}><ArrowUp size={18} /></button>}
          </>}
        />
      </div>
    </div>
    <div className="personal-divider" role="separator" aria-label="调整对话栏宽度" aria-orientation="vertical"
      aria-valuemin={Math.round(clampChatFraction(windowWidth, 0.3) * 100)} aria-valuemax={Math.round(clampChatFraction(windowWidth, 0.7) * 100)} aria-valuenow={Math.round(actualFraction * 100)} tabIndex={compact || !sidebarOpen ? -1 : 0}
      onDoubleClick={() => saveSplit(0.5)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); saveSplit(actualFraction + (e.key === "ArrowLeft" ? -0.02 : 0.02)); }
        else if (e.key === "Home") { e.preventDefault(); saveSplit(0.5); }
      }}
      onPointerDown={(e) => { if (!compact) e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const bounds = splitRoot.current?.getBoundingClientRect();
        if (bounds) saveSplit((e.clientX - bounds.left) / (bounds.width - 6));
      }}
      onPointerUp={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} />
    <DashboardPane {...{
      info, busy, sending, switchingThread, detailsOpen, detailTab, settingsRoute, pageStack,
      initialSettings, initialSettingsError, searchOpen, appearance, onAppearance,
      output, showOutput, setShowOutput, memoryRefresh, contextRefresh, workspaceTasks, automationRefresh,
      records, recordDetail, traceFocusTool, briefFeeds, workTasks,
      taskDraft, taskFocused, setTaskFocused, createTaskRequest, scheduledRequest, taskResultFocus,
      threadDrafts, pageTitle, pageDescription, inspectorKey, inspectorScroll, inspectorPositions,
      runtime, setDetailsOpen, setMobileDashboard, setSearchOpen, setError,
      setInput, inputRef, openDetails, openSettings, goBack, openTask, openScheduledTasks,
      composeTask, applyTaskHandoff, continueBrief, selectConversation, newConversation,
    }} />
    {searchOpen ? <SearchOverlay drafts={threadDrafts} busy={busy || switchingThread} currentThreadId={info?.threadId} onClose={() => setSearchOpen(false)} onOpenThread={(id, messageId) => {
      setSearchOpen(false);
      if (messageId) { followConversation.current = false; setDetailsOpen(false); setMobileDashboard(false); setFocusTarget((p) => ({ threadId: id, messageId, sequence: (p?.sequence ?? 0) + 1 })); }
      void selectConversation(id);
    }} /> : null}
  </div>;
}
