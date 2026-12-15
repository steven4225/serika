import { AttachmentChooser, AttachmentPreview, clipboardImageFiles, mergeChatAttachments, readAttachmentFiles } from "./chat-attachments.js";
import { SkillsPanel } from "./skills-panel.js";
import { AutomationPanel } from "./automation-panel.js";
import { commandError } from "./app/command-error.js";
import { Row } from "./app/conversation-row.js";
import { Identity } from "./app/identity.js";
import { HomeBody } from "./app/home-body.js";
import { useSplitLayout } from "./app/use-split-layout.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import {
  withSteerRecords,
  overlayExecutionReceipts,
  canReuseReceiptHistory,
  type ConversationRow,
} from "./conversation.js";
import { homeView as toHomeView } from "./home-view.js";
import { MemoryPanel } from "./memory.js";
import { MemoryConsolidationNotice } from "./memory-consolidation.js";
import { ThreadsPanel } from "./threads.js";
import { MemoryReferences } from "./memory-references.js";
import { ContextPanel } from "./context.js";
import { RecordsPanel } from "./records.js";
import { steerReview, UncertainSteerNotice } from "./app/steers.js";
import { useChatAttachments } from "./app/use-chat-attachments.js";
import { useConversationDraftPersistence, useConversationDraftState } from "./app/use-conversation-draft.js";
import { useBriefContinue } from "./app/use-brief-continue.js";
import { HerdrSelectionCard } from "./herdr-selection.js";
import { userWaitLabel } from "@serika/assistant/browser";
import { ApprovalCard } from "./approval.js";
import { useApproval } from "./app/use-approval.js";
import { createRuntimeStore, useRuntime } from "./app/runtime-store.js";
import { shouldSubmitComposer, canSubmitComposer, canSteerComposer } from "../../shared/composer.js";
import { steerFailureLabel } from "../../shared/steer.js";
import { Icon, SerikaMark, SerikaPersona } from "./icons.js";
import { MessageContent } from "./markdown.js";
import { CapabilitiesPanel } from "./capabilities.js";
import { McpStatusPanel } from "./mcp-status-panel.js";
import { ProjectSelection } from "./project-setting.js";
import { DirectorySettings } from "./directory-authorization.js";
import { AutonomySetting } from "./autonomy-setting.js";
import { ComputerConnectionSetting } from "./computer-connection-setting.js";
import { HerdrTargetSetting } from "./herdr-target-setting.js";
import { TelegramPanel } from "./telegram-panel.js";
import { PomodoroPanel } from "./pomodoro.js";
import { attentionKind, headerStatus, deliveredReplyKeys, isMockModel } from "./attention.js";
import { CurrentTask, useWorkTasks, WorkTasksPanel } from "./work-tasks.js";
import { RssPanel } from "./rss.js";
import { TaskInbox } from "./task-inbox.js";
import { SavedTaskNotice } from "./saved-task-notice.js";
import { createTaskNoticeDismissals } from "../../shared/saved-task-result.js";
import { unreconciledRuns, taskSelectionKey, taskActions } from "./work-task-data.js";
import { workTaskPhase } from "../../shared/work-tasks.js";
import { bindTaskComposer, draftKey, type ConversationDraft } from "./navigation.js";
import { MemorySetup } from "./daily-setup-panel.js";
import { desktopLayout, type DesktopLayout } from "./ui-kit/layout.js";
import { PersonalConversation, PersonalBackToBottom } from "./personal/conversation.js";
import { PersonalPromptEditor, PersonalPromptOptions } from "./personal/composer.js";
import { ConversationSwitcher, WorkspaceContextStrip } from "./personal/header-controls.js";
import { TodayPanel } from "./personal/today.js";
import { TasksHome } from "./personal/tasks-page.js";
import { nextComposerText, nextTaskInstruction, type TaskComposerHandoff } from "./personal/tasks-model.js";
import { useTodayBriefFeeds } from "./personal/today-feeds.js";
import { writeBriefContinue, type BriefContinueTarget } from "./personal/today-continue.js";
import { createAndStartTask } from "./create-task.js";
import { SearchOverlay } from "./personal/search-overlay.js";
import { PageHeader } from "./personal/page-header.js";
import { NavigationRow, NavigationRows, RowGroup } from "./personal/settings-rows.js";
import { SettingsAbout, SettingsFrame, SettingsGeneral, SettingsHome, SettingsNotifications, SettingsShortcuts } from "./personal/settings.js";
import { ModelPresetBadge } from "./model-preset-picker.js";
import { modulesForSettingsRoute, settingsRefreshNeedsRemount, settingsRouteForInitial, type SettingsRoute } from "./personal/settings-model.js";
import { backFrom, backLabel, clampChatFraction, dashboardTabForDetail, pageTitle as personalPageTitle, pagesAfterOpen, type DetailTab, type PersonalPage } from "./personal/layout.js";
import { humanFacingTitle } from "../../shared/human-title.js";
import { RemindersPanel } from "./reminders.js";
import { DesktopWindowFrame } from "./ui-kit/upstream/desktop-window-frame.js";
import { Button } from "./ui-kit/upstream/button.js";
import { ArrowUp, Square, Search, Settings2 } from "lucide-react";
import { draftScope } from "../../shared/conversation-drafts.js";
import { ErrorBanner } from "./failure-notice.js";
import "./ui-kit/theme.css";
import "./personal/shell.css";
import "./personal/today.css";
import "./personal/tasks.css";
import "./personal/memory.css";
import "./personal/settings.css";
import "./personal/conversation.css";

export function App({ initialLayout }: { initialLayout?: DesktopLayout } = {}) {
  const layout = initialLayout ?? desktopLayout(window.location.search);
  const [identityGeneration, setIdentityGeneration] = useState(0);
  const [initialSettings, setInitialSettings] = useState<false | "modules" | "context" | "directories" | "models">(false);
  const [initialSettingsError, setInitialSettingsError] = useState<string | null>(null);
  const drafts = useRef(new Map<string, ConversationDraft>());
  const [appearance, setAppearance] = useState<"dark" | "light">(() => localStorage.getItem("serika:personal-appearance") === "dark" ? "dark" : "light");
  const toggleAppearance = () => setAppearance(value => {
    const next = value === "dark" ? "light" : "dark";
    localStorage.setItem("serika:personal-appearance", next);
    return next;
  });
  useEffect(() => window.runloom.onMessage(message => {
    if (message.type === "identity-changed") {
      setInitialSettings(message.reason ?? false); setInitialSettingsError(message.configurationError ?? null);
      if (settingsRefreshNeedsRemount(message)) setIdentityGeneration(value => value + 1);
    }
  }), []);
  // Reset evidence/previews when the thread or workspace changes; drafts also recover from main-process storage.
  const page = <AssistantPage key={identityGeneration} drafts={drafts.current} layout={layout} initialSettings={initialSettings} initialSettingsError={initialSettingsError} appearance={appearance} onAppearance={toggleAppearance} />;
  return <div className={`serika-personal-shell personal-theme-${appearance}`}><DesktopWindowFrame title="Serika" isDesktop={true} isMacDesktop={document.documentElement.dataset.nativeWindowControls === "macos"}>{page}</DesktopWindowFrame></div>;
}

function AssistantPage({ drafts, layout, initialSettings = false, initialSettingsError = null, appearance, onAppearance }: { drafts: Map<string, ConversationDraft>; layout: DesktopLayout; initialSettings?: false | "modules" | "context" | "directories" | "models"; initialSettingsError?: string | null; appearance: "dark" | "light"; onAppearance: () => void }) {
  const [runtime] = useState(() => createRuntimeStore({ bridge: () => window.runloom }));
  const error = useRuntime(runtime, runtimeState => runtimeState.error);
  const { setError } = runtime;
  const info = useRuntime(runtime, runtimeState => runtimeState.info);
  const [mobileDashboard, setMobileDashboard] = useState(!!initialSettings);
  const { windowWidth, sidebarOpen, splitRoot, compact, dashboardOpen, actualFraction, saveSplit, rememberSidebar } = useSplitLayout(mobileDashboard);
  const [taskResultFocus, setTaskResultFocus] = useState<{ taskId: string; workspaceRoot: string; sequence: number } | null>(null);
  const state = useRuntime(runtime, runtimeState => runtimeState.state);
  const initializing = useRuntime(runtime, runtimeState => runtimeState.initializing);
  const busy = initializing || state.kind !== "idle";
  const homeSnapshot = useRuntime(runtime, runtimeState => runtimeState.homeSnapshot);
  const output = useRuntime(runtime, runtimeState => runtimeState.output);
  const storedHistory = useRuntime(runtime, runtimeState => runtimeState.history);
  const history = storedHistory.rows;
  const historyBefore = useRuntime(runtime, runtimeState => runtimeState.historyBefore);
  const historyLoading = useRuntime(runtime, runtimeState => runtimeState.historyLoading);
  const conversationDraft = useConversationDraftState();
  const { draftReady, setDraftReady, draftError, setDraftError, draftSaving, draftSave, input, setInput, excludeFromMemory, setExcludeFromMemory } = conversationDraft;
  const reconnecting = useRuntime(runtime, runtimeState => runtimeState.reconnecting);
  const { approval, decidingId, decide } = useApproval(runtime, setMobileDashboard, setError);
  const herdrSelection = useRuntime(runtime, runtimeState => runtimeState.herdrSelection);
  const waitLabel = userWaitLabel({ herdr: herdrSelection !== null, toolName: herdrSelection ? undefined : approval?.toolName });
  useEffect(() => { if (herdrSelection) setMobileDashboard(false); }, [herdrSelection?.selectionId]);
  const live = useRuntime(runtime, runtimeState => runtimeState.live);
  const lastResult = useRuntime(runtime, runtimeState => runtimeState.lastResult);
  const canSteer = useRuntime(runtime, runtimeState => runtimeState.canSteer);
  const finalRecord = useRuntime(runtime, runtimeState => runtimeState.finalRecord);
  const steers = useRuntime(runtime, runtimeState => runtimeState.steers);
  const uncertainSteer = useRuntime(runtime, runtimeState => runtimeState.uncertainSteer);
  const { mergeSteer, setUncertainSteer } = runtime;
  const [submittedInput, setSubmittedInput] = useState<string | null>(null);
  const { attachments, setAttachments, sentAttachments, recoverableAttachments, setRecoverableAttachments, settleSentAttachments } = useChatAttachments(info, setError);
  const [showOutput, setShowOutput] = useState(false);
  const memoryRefresh = useRuntime(runtime, runtimeState => runtimeState.memoryRefresh);
  const contextRefresh = useRuntime(runtime, runtimeState => runtimeState.contextRefresh);
  const taskRefresh = useRuntime(runtime, runtimeState => runtimeState.taskRefresh);
  const automationRefresh = useRuntime(runtime, runtimeState => runtimeState.automationRefresh);
  const [creatingTask, setCreatingTask] = useState(false);
  const [createTaskRequest, setCreateTaskRequest] = useState(0);
  const [taskDraft, setTaskDraft] = useState("");
  const [taskFocused, setTaskFocused] = useState(false);
  const [switchingThread, setSwitchingThread] = useState(false);
  const threadSwitchInFlight = useRef(false);
  const [detailsOpen, setDetailsOpen] = useState(!!initialSettings);
  const [detailTab, setDetailTab] = useState<DetailTab>(initialSettings ? "settings" : "home");
  const [settingsRoute, setSettingsRoute] = useState<SettingsRoute>(settingsRouteForInitial(initialSettings));
  const [pageStack, setPageStack] = useState<PersonalPage[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const briefFeeds = useTodayBriefFeeds(info?.workspaceRoot != null, automationRefresh, info?.workspaceRoot);
  const [sending, setSending] = useState(false);
  const sendInFlight = useRef(false);
  const conversationEnd = useRef<HTMLDivElement | null>(null);
  const conversationScroll = useRef<HTMLDivElement | null>(null);
  const inspectorScroll = useRef<HTMLDivElement | null>(null);
  const inspectorPositions = useRef(new Map<string, number>());
  const followConversation = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [unreadOutput, setUnreadOutput] = useState(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const records = useRuntime(runtime, runtimeState => runtimeState.records);
  const recordDetail = useRuntime(runtime, runtimeState => runtimeState.recordDetail);
  const traceFocusTool = useRuntime(runtime, runtimeState => runtimeState.traceFocusTool);
  runtime.setTraceVisible(detailsOpen && detailTab === "records");
  const { reloadOpenRecords, openRecord, closeRecord } = runtime;
  const taskRunStarted = useCallback((text: string) => { setSubmittedInput(text); followConversation.current = true; setDetailsOpen(false); setMobileDashboard(false); }, []);
  const workTasks = useWorkTasks(info?.workTasks === true, busy, taskRefresh, taskRunStarted, taskSelectionKey(info), info ? draftScope(info) : null);
  const { composerTaskId: taskComposerId, setComposerTaskId: setTaskComposerId } = workTasks;
  const composerBinding = bindTaskComposer(taskComposerId, workTasks.task);
  const composingTask = composerBinding.kind === "task";
  const composerTask = composerBinding.kind === "task" ? composerBinding.task : null;
  const composerText = composingTask ? composerTask ? workTasks.instruction : "" : input;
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
    const area = conversationScroll.current, height = area?.scrollHeight ?? 0, top = area?.scrollTop ?? 0;
    return {
      beforeShow: () => { followConversation.current = false; },
      afterShow: () => { requestAnimationFrame(() => { if (area) area.scrollTop = top + area.scrollHeight - height; }); },
    };
  });

  useEffect(() => {
    // Messages and the startup reads live in the store; App only does its own interface part.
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
      draftUnreadable: nextInfo => {
        const cached = drafts.get(draftKey(nextInfo));
        setInput(cached?.text ?? "");
        setDraftError("保存的草稿无法读取，未覆盖原文件。修复保存位置后重新加载；当前不会发送。");
      },
      openTaskResult: route => {
        setTaskResultFocus(previous => ({ ...route, sequence: (previous?.sequence ?? 0) + 1 }));
        setDetailTab("reminders"); setPageStack([]); setDetailsOpen(true); setMobileDashboard(true);
      },
      settleSentAttachments,
    });
    return () => runtime.dispose();
  }, [runtime, drafts, settleSentAttachments]);

  useEffect(() => {
    if (detailsOpen && detailTab === "records") void reloadOpenRecords().catch(() => setError("执行追踪读取失败"));
  }, [detailsOpen, detailTab, reloadOpenRecords]);

  useConversationDraftPersistence(conversationDraft, info, drafts, creatingTask);

  const { briefHold, setBriefNonce } = useBriefContinue({ info, draftReady: draftReady && !initializing, workTasks, uncertainSteer, setError, setDetailsOpen, setMobileDashboard, setTaskComposerId, setInput, inputRef });

  const conversationTitle = useRuntime(runtime, runtimeState => runtimeState.conversationTitle);
  const threads = useRuntime(runtime, runtimeState => runtimeState.threads);
  const threadsRefresh = useRuntime(runtime, runtimeState => runtimeState.threadsRefresh);
  const { refreshThreads } = runtime;
  // The thread-list read keeps its place among App's effects (it was useThreadList's only effect).
  useEffect(() => {
    if (!info) return;
    return runtime.readThreads(info, state.kind === "idle");
  }, [runtime, info, state.kind, threadsRefresh]);

  useLayoutEffect(() => {
    const area = conversationScroll.current;
    if (!area) return;
    if (followConversation.current) { area.scrollTop = area.scrollHeight; setUnreadOutput(false); setAwayFromLatest(false); }
    else setUnreadOutput(true);
  }, [history, live, lastResult, submittedInput, approval, herdrSelection, detailsOpen, composerText]);

  useLayoutEffect(() => {
    const area = conversationScroll.current;
    if (!area) return;
    // Window/composer resizing must keep the latest message anchored, but must
    // not pull someone away from the history they deliberately scrolled to.
    const observer = new ResizeObserver(() => {
      if (followConversation.current && area.clientHeight > 0) area.scrollTop = area.scrollHeight;
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(open => !open);
        return;
      }
      // Let an inner disclosure or dialog consume Escape first.
      if (searchOpen) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        if (detailsOpen) goBack();
        else if (mobileDashboard) setMobileDashboard(false);
        else void window.runloom.hide();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detailsOpen, mobileDashboard, searchOpen, pageStack]);

  const submit = useCallback(async () => {
    const line = composerText.trim();
    if (initializing || (!composingTask && line.length === 0 && !attachments.length) || sendInFlight.current || threadSwitchInFlight.current) return;
    setError(null);
    if (!info || !draftReady || draftError || info.runtimeRecovery) { setError("请先恢复连接和草稿保存，再发送。"); return; }
    if (uncertainSteer !== null) { setError("上次补充的接收结果未知，请先核对；不会重复发送。"); return; }
    if (attachments.length && (composingTask || creatingTask || line.startsWith("/") || (state.kind !== "idle" && !(state.kind === "running" && state.background)))) { setError("请先以普通消息发送附件，再创建任务或补充要求。"); return; }
    if (canSteerComposer(state, canSteer)) {
      if (line.length === 0) return;
      if (line.startsWith("/")) { setError("运行中只接收补充要求，命令请等本轮结束再执行。草稿已保留。"); return; }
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
            const saved = await window.runloom.loadConversationDraft(draftScope(info));
            setUncertainSteer(saved.uncertainSteer);
            setError("上一条补充仍待核对，不会发送新补充。");
          } else setError(steerFailureLabel(response.reason));
          return;
        }
        mergeSteer(response.steer);
        const receipt = await window.runloom.acknowledgeSteer(draftScope(info), request.id);
        if (!receipt) throw new Error("接收凭证尚未确认");
        if (receipt.status !== "not_applied") {
          if (request.taskId) workTasks.clearInstruction(request.taskId, line);
          else setInput(current => current.trim() === line ? "" : current);
        }
      } catch {
        if (!invokedSteer) { setDraftError("草稿未保存，补充未发送。请先重试保存。"); return; }
        // An IPC failure is not proof that the controller did not accept it.
        setUncertainSteer({ id: request.id, runId: request.expectedRunId, text: line, ...(request.taskId ? { taskId: request.taskId } : {}) });
        setError("补充要求的接收结果未收到。请核对状态；草稿保留，不会自动重发。");
      } finally { sendInFlight.current = false; setSending(false); }
      return;
    }
    if (approval !== null) {
      setError("请先处理上方确认");
      return;
    }
    if (!canSubmitComposer(state, composingTask ? "task" : line.startsWith("/") ? "command" : "chat")) { setError("当前忙，输入未排队"); return; }
    sendInFlight.current = true;
    setSending(true);
    try {
      await draftSave.current;
      if (composingTask) {
        if (!composerTask || !taskActions(composerTask).run || workTasks.locked) {
          setError("当前任务不能开始下一轮，请先核对任务状态。"); return;
        }
        await workTasks.run(line);
        return;
      }
      if (creatingTask) {
        await workTasks.flushDrafts();
        const result = await createAndStartTask(window.runloom, window.localStorage, draftScope(info), line, id => {
          setCreatingTask(false); setInput(""); setTaskComposerId(id); workTasks.select(id);
        });
        workTasks.reread();
        if (result.kind === "started") setSubmittedInput(line);
        else setError(result.kind === "saved" ? "任务已创建，尚未开始。请从任务中核对后显式开始。" : result.kind === "start_unknown" ? "任务已创建，启动结果未知。请查看执行记录，不会自动重试。" : result.message ?? "创建失败，请核对任务记录。");
        return;
      }
      if (line.startsWith("/")) {
        const response = await window.runloom.command(line);
        if (!response.ok) { setError(commandError(response)); return; }
        setInput("");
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
    } catch { setError(creatingTask ? "任务保存或启动结果未确认。请查看任务列表核对，不会自动重试。" : "未收到启动结果。请核对当前状态，不会自动重发。"); }
    finally { sendInFlight.current = false; setSending(false); }
  }, [attachments, composerText, composingTask, composerTask, creatingTask, workTasks, approval, state, excludeFromMemory, canSteer, uncertainSteer, info, draftReady, draftError, initializing]);

  const steering = canSteerComposer(state, canSteer);
  const composerReady = !initializing && draftReady && draftError === null && (!composingTask || (workTasks.draftReady && !workTasks.draftError)) && !info?.runtimeRecovery && uncertainSteer === null && (steering || canSubmitComposer(state, composingTask ? "task" : composerText.trim().startsWith("/") ? "command" : "chat"));
  const running = state.kind === "running";
  const activePrimary = running && state.phase === "primary";
  const { recheckSteer, releaseSteer } = steerReview({ info, busy, uncertainSteer, setUncertainSteer, mergeSteer, workTasks, setInput, setTaskComposerId, setError, draftSave });
  const { retryConnection } = runtime;
  const visibleRows: ConversationRow[] = withSteerRecords([...history, ...(activePrimary ? [
    ...(submittedInput ? [{ kind: "text" as const, key: "submitted-input", role: "user" as const, text: submittedInput, committed: false }] : []),
    ...live.rows,
  ] : [])], steers);
  const rows = [...(!activePrimary && finalRecord ? overlayExecutionReceipts(visibleRows, finalRecord.tools, { reuseHistory: canReuseReceiptHistory(finalRecord, storedHistory.runId), runId: finalRecord.runId }) : visibleRows),
    ...(!activePrimary && lastResult ? [lastResult] : [])];
  const delivered = deliveredReplyKeys(rows);
  const homeView = toHomeView(homeSnapshot);
  const unknownRuns = records.status === "ready" ? unreconciledRuns(records.runs, workTasks.tasks) : [];
  const reviewTask = workTasks.tasks.find(task => workTaskPhase(task) === "needs_review");
  // The current-task card above the conversation is already that task's entry; a banner would be the second.
  const reviewInCurrentTask = reviewTask !== undefined && workTasks.task?.id === reviewTask.id && workTasks.error === null;
  // `fresh` marks top-level entries (pills, header, conversation chips): back from them closes the pane.
  const showPage = (next: PersonalPage, fresh: boolean) => {
    setPageStack(stack => pagesAfterOpen({ stack, current: detailsOpen ? { tab: detailTab, route: settingsRoute } : null, next, fresh }));
    setDetailTab(next.tab); setSettingsRoute(next.route); setDetailsOpen(true); setMobileDashboard(true);
    if (!compact) rememberSidebar(true);
  };
  const openDetails = (tab: DetailTab, fresh = false) => showPage({ tab, route: settingsRoute }, fresh);
  const openSettings = (route: SettingsRoute, fresh = false) => showPage({ tab: "settings", route }, fresh);
  function goBack() {
    const { page, stack } = backFrom(pageStack);
    setPageStack(stack);
    if (!page) { setDetailsOpen(false); setMobileDashboard(false); return; }
    setDetailTab(page.tab); setSettingsRoute(page.route);
  }
  const toggleSidebar = () => {
    if (compact) { setMobileDashboard(value => !value); return; }
    rememberSidebar(!sidebarOpen);
  };
  const applyTaskHandoff = (handoff: TaskComposerHandoff) => {
    if (!info || sending || switchingThread) return;
    if (uncertainSteer) { setError("还有一条补充没核对完，草稿先不动。"); return; }
    if (handoff.mode === "task" && handoff.taskId) {
      workTasks.select(handoff.taskId);
      setTaskComposerId(handoff.taskId);
      if (workTasks.task?.id === handoff.taskId) {
        const next = nextTaskInstruction(workTasks.instruction, handoff);
        if (next !== null) workTasks.setInstruction(next);
      }
    } else {
      setTaskComposerId(null);
      setInput(current => nextComposerText(current, handoff));
    }
    if (compact) setMobileDashboard(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const openCreateTask = async (text = "") => {
    if (!info?.workTasks || busy || sending || threadSwitchInFlight.current) return;
    threadSwitchInFlight.current = true; setSwitchingThread(true);
    try {
      await draftSave.current; await workTasks.flushDrafts();
      await window.runloom.createThread({ preserveDraft: true, taskDraft: text });
      setDetailsOpen(false); setMobileDashboard(false);
    } catch { setError("创建任务的对话未打开，请核对当前对话；草稿保留，不会自动重试。"); }
    finally { threadSwitchInFlight.current = false; setSwitchingThread(false); }
  };
  const openMemory = () => { openDetails("memory"); };
  const openTask = () => { setTaskFocused(true); openDetails("tasks"); };
  const composeTask = () => {
    if (!workTasks.task || !taskActions(workTasks.task).run || workTasks.locked) return;
    setTaskComposerId(workTasks.task.id); setDetailsOpen(false); setMobileDashboard(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const attention = attentionKind({ approval: approval !== null || herdrSelection !== null, unknownRuns: unknownRuns.length || (reviewTask ? 1 : 0), pendingMemory: 0, idle: !busy });
  const status = headerStatus(state, attention);
  const stageLabel = info?.runtimeRecovery ? "连接已停止" : initializing ? "正在连接" : info ? status.label : error ? "连接失败" : "正在连接";
  const threadDrafts = new Map(threads.flatMap(thread => {
    const draft = drafts.get(draftKey({ workspaceRoot: info?.workspaceRoot ?? null, directory: thread.transcriptDirectory, threadId: thread.threadId }));
    return draft?.text ? [[thread.threadId, draft.text] as const] : [];
  }));
  const pageTitle = !detailsOpen ? conversationTitle : personalPageTitle({ tab: detailTab, route: settingsRoute });
  const pageDescription = ({ threads: "继续之前的对话，或开始一段新对话。", tasks: "把需要执行和验收的事放在这里；普通聊天不用创建任务。", reminders: "查看已经设好的提醒，以及刚刚触发的结果。", arrangements: "按时间执行的安排和订阅来源；排期不等于已经执行。", home: "查看保存的进度、订阅和当前配置。提醒列表在「提醒」。", records: "核对每次执行的工具结果，区分完成、失败和未知效果。", memory: "已经记住的偏好、项目和工作。", pomodoro: "专注计时，直接操作，不必发消息。", settings: "外观、偏好和应用信息" })[detailTab];
  const newConversation = async (chatDraft?: string) => {
    if (busy || sending || threadSwitchInFlight.current || !info) return;
    threadSwitchInFlight.current = true;
    setSwitchingThread(true);
    try {
      await draftSave.current;
      await workTasks.flushDrafts();
      if (input.length) drafts.set(draftKey(info), { text: input, excludeFromMemory, ...(creatingTask ? { createTask: true as const } : {}) });
      await window.runloom.createThread({ preserveDraft: input.length > 0, ...(chatDraft !== undefined ? { chatDraft } : {}) });
      setDetailsOpen(false); setMobileDashboard(false);
    }
    catch { setError("新对话未打开，请查看当前会话；不会自动重试。"); }
    finally { threadSwitchInFlight.current = false; setSwitchingThread(false); }
  };
  const selectConversation = async (id: string) => {
    if (!info || threadSwitchInFlight.current) return;
    if (id === info.threadId) { setDetailsOpen(false); setMobileDashboard(false); return; }
    if (busy || sending) return;
    threadSwitchInFlight.current = true;
    setSwitchingThread(true);
    try { await draftSave.current; await workTasks.flushDrafts(); await window.runloom.selectThread(id); }
    catch { setError("对话切换未确认，请核对当前会话；不会自动重试。"); }
    finally { threadSwitchInFlight.current = false; setSwitchingThread(false); }
  };
  const prepareInput = (text: string) => { setInput(text); inputRef.current?.focus(); };
  const continueBrief = (target: BriefContinueTarget) => {
    if (!info || sending || switchingThread) return;
    if (target.threadId !== info.threadId && (busy || threadSwitchInFlight.current)) return;
    briefHold.current = target;
    try { writeBriefContinue(sessionStorage, target); } catch { /* The in-memory hold still applies in this page. */ }
    if (target.threadId !== info.threadId) { void selectConversation(target.threadId); return; }
    setBriefNonce(value => value + 1);
  };
  const scrollToLatest = () => {
    followConversation.current = true;
    if (conversationScroll.current) conversationScroll.current.scrollTop = conversationScroll.current.scrollHeight;
    setUnreadOutput(false);
  };
  const restoreSteer = (text: string) => {
    setTaskComposerId(null);
    setInput(current => current ? `${current}\n${text}` : text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const attachmentsLocked = busy || sending || composingTask || creatingTask || info?.attachments !== true;
  const addAttachments = (picked: Parameters<typeof mergeChatAttachments>[1]) => {
    setAttachments(current => {
      const merged = mergeChatAttachments(current, picked);
      if (!merged.ok) { setError(merged.message); return current; }
      return merged.attachments;
    });
  };
  const handleDroppedOrPastedFiles = (files: File[]) => {
    if (!files.length) return;
    if (attachmentsLocked) { setError("请先在空闲的普通对话中添加附件。"); return; }
    void readAttachmentFiles(files).then(addAttachments).catch(cause => setError(cause instanceof Error ? cause.message : "附件读取失败，请重新选择"));
  };

  return (
    <div ref={splitRoot} className={`app personal-layout${compact ? " is-compact" : ""}${compact && mobileDashboard ? " show-dashboard" : ""}${!compact && !sidebarOpen ? " sidebar-collapsed" : ""}`} style={{ "--chat-fraction": actualFraction } as CSSProperties}>
      <div className="main-shell">
        <header className="header">
          <span className="personal-name"><SerikaPersona size={42} /></span>
          <ConversationSwitcher
            title={conversationTitle}
            currentThreadId={info?.threadId}
            threads={threads}
            drafts={threadDrafts}
            busy={busy || sending || switchingThread}
            onSelect={id => void selectConversation(id)}
            onNew={() => void newConversation()}
            onOpenAll={() => openDetails("threads", true)}
          />
          <span className={`run-state ${status.tone}`} role="status"><span className={`state-dot ${status.tone}`} />{stageLabel}</span>
          <span className="spacer" />
          <button className="personal-mobile-today" type="button" onClick={() => setMobileDashboard(true)}>手札<Icon name="chevron" size={14} /></button>
          {info?.workTasks && !creatingTask && !(detailsOpen && detailTab === "tasks") ? <button className="personal-create-task" type="button" disabled={busy || sending || switchingThread} title={busy ? "本轮结束后可创建新任务" : "在新对话中创建任务"} onClick={() => void openCreateTask()}><Icon name="new-chat" size={15} />创建任务</button> : null}
          {!dashboardOpen ? <button className="personal-sidebar-toggle" type="button" aria-label="搜索" title="搜索" onClick={() => setSearchOpen(true)}><Search size={16} /></button> : null}
          {!dashboardOpen ? <button className="personal-sidebar-toggle" type="button" aria-label="设置" title="设置" onClick={() => openSettings("home", true)}><Settings2 size={16} /></button> : null}
          <button className="personal-sidebar-toggle" type="button" aria-pressed={dashboardOpen} aria-label={dashboardOpen ? "收起侧栏" : "展开侧栏"} title={dashboardOpen ? "收起侧栏，对话占满窗口" : "展开侧栏"} onClick={toggleSidebar}><Icon name="panel" size={16} /></button>
          <button className="icon-button personal-new-chat" type="button" aria-label="新对话" title="新对话；保留当前草稿" disabled={busy || sending || switchingThread || !info} onClick={() => void newConversation()}><Icon name="new-chat" /></button>
        </header>
        <WorkspaceContextStrip info={info} onOpenProject={() => openSettings("advanced", true)} onOpenAutonomy={() => openSettings("shell", true)} />
        {isMockModel(info?.modelAlias) || info?.entryMode === "test" ? <div className="model-mode-notice" role="status">{info?.entryMode === "test" ? "隔离测试 · 会话和记忆不属于日用工作区。" : ""}{isMockModel(info?.modelAlias) ? "模拟模型，不会调用真实模型。" : ""}</div> : null}
        {info ? <SavedTaskNotice key={`${info.configPath}:${info.workspaceRoot}`} enabled={!!info.workspaceRoot} workspaceRoot={info.workspaceRoot ?? ""} refreshSequence={automationRefresh} onDismiss={() => runtime.refreshAutomation()} onOpen={taskId => {
          const workspaceRoot = info.workspaceRoot;
          if (!workspaceRoot) return;
          setTaskResultFocus(previous => ({ taskId, workspaceRoot, sequence: (previous?.sequence ?? 0) + 1 }));
          openDetails("reminders");
        }} /> : null}
        {info && attention === "none" ? <MemoryConsolidationNotice key={`${info.workspaceRoot}:${info.threadId}`} enabled={info.memory.enabled} busy={busy} quiet={true} running={state.kind === "running" && state.phase === "consolidation"} refreshToken={memoryRefresh} onOpen={() => openMemory()} /> : null}
        <div className="attention-region" hidden={attention === "none"}>
          {attention === "unknown" && !reviewInCurrentTask ? <div className="review-notice execution-review" role="status"><Icon name="shield" size={16} /><span>执行效果待核对 · 不会自动重做</span><button className="ghost" onClick={() => { if (reviewTask) { workTasks.select(reviewTask.id); openTask(); } else { openDetails("records"); const run = unknownRuns[0]; if (run) void openRecord(run.runId); } }}>{reviewTask ? "核对工作任务" : "查看回执"}<Icon name="chevron" size={14} /></button></div> : null}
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
                {rows.length === 0 && !live.streaming && !workTasks.task ? <div className="conversation-empty">
                  <SerikaPersona size={72} />
                  <h1>你想完成什么？</h1>
                </div> : null}
                <div className="conversation-thread">
                  {historyBefore ? <button className="secondary" disabled={historyLoading} onClick={() => void loadOlderHistory()}>{historyLoading ? "正在读取…" : "查看更早的对话"}</button> : null}
                  {layout === "serika" ? <PersonalConversation rows={rows} onRestoreSteer={restoreSteer} workspaceRoot={info?.workspaceRoot ?? undefined} running={activePrimary} streaming={live.streaming} waitingForApproval={approval !== null || herdrSelection !== null} waitLabel={waitLabel} onTrace={(runId, toolCallId) => { openDetails("records"); void openRecord(runId, toolCallId).catch(() => setError("执行追踪读取失败")); }} /> : rows.map(row => <Row key={row.key} row={row} onRestoreSteer={restoreSteer} delivered={delivered.has(row.key)} />)}
                  {info?.memory.enabled ? <MemoryReferences hideEmpty={layout === "serika"} refreshToken={contextRefresh} runId={state.kind === "running" && state.phase === "primary" ? state.runId : runtime.latestPrimaryId()} starting={state.kind === "running" && state.phase === "primary" && state.runId === null} /> : null}
                  {layout !== "serika" && activePrimary && live.streaming ? <div className="row row-text role-assistant live">
                    <span className="role"><SerikaMark size={20} /> Serika <span className="streaming-label">正在回复</span></span>
                    <MessageContent text={live.streaming} />
                  </div> : null}
                  {layout !== "serika" && activePrimary && !live.streaming ? <div className="working-indicator" role="status"><span /><span /><span /><small>{waitLabel ?? "正在处理"}</small></div> : null}
                  <div ref={conversationEnd} />
                </div>
              </div>
              {layout === "serika" && awayFromLatest ? <PersonalBackToBottom unread={unreadOutput} onClick={() => { scrollToLatest(); setAwayFromLatest(false); }} /> : layout !== "serika" && unreadOutput ? <button className="latest-button" onClick={scrollToLatest}><Icon name="arrow" size={14} style={{ transform: "rotate(180deg)" }} />最新消息</button> : null}
              {showOutput ? <div className="system-output"><div><Icon name="terminal" size={16} /><span>系统输出 · 仅供诊断</span><button className="icon-button" aria-label="关闭系统输出" onClick={() => setShowOutput(false)}><Icon name="close" size={16} /></button></div><pre className="output">{output || "暂无输出"}</pre></div> : null}
            </section>
          </main>
        </div>
        <div className="action-dock">
          {info?.runtimeRecovery ? <div className="error error-banner" role="alert"><span>助手连接已停止：{info.runtimeRecovery.message}。修正配置后重新连接，不会重做旧任务。</span><button type="button" className="ghost" disabled={reconnecting} onClick={() => void retryConnection()}>{reconnecting ? "正在连接…" : "重新连接"}</button></div> : null}
          {draftError ? <div className="error error-banner" role="alert"><span>{draftError}</span><button type="button" className="ghost" onClick={() => {
            if (!info) return;
            if (!draftReady) { window.location.reload(); return; }
            const save = window.runloom.saveConversationDraft(draftScope(info), { text: input, excludeFromMemory, ...(creatingTask ? { createTask: true as const } : {}) });
            draftSave.current = save;
            void save.then(() => setDraftError(null)).catch(() => setDraftError("草稿仍未保存，内容保留，请检查保存位置。"));
          }}>重试保存</button></div> : null}
          {error ? info ? <ErrorBanner message={error} onClose={() => setError(null)} /> : <ErrorBanner message={error} /> : null}
          {workTasks.draftError ? <div className="error error-banner" role="alert"><span>{workTasks.draftError}</span><button className="ghost" type="button" onClick={workTasks.retryDrafts}>重试任务草稿保存</button></div> : null}
          {uncertainSteer ? <UncertainSteerNotice steer={uncertainSteer} busy={busy} onRecheck={() => void recheckSteer()} onRelease={() => void releaseSteer()} /> : null}
          {herdrSelection ? <HerdrSelectionCard selection={herdrSelection} onError={setError} /> : null}
          {approval && !herdrSelection ? <ApprovalCard approval={approval} deciding={decidingId === approval.approvalId} onDecision={(decision, remember) => void decide(decision, remember === true)} /> : null}
          <PersonalPromptEditor inputRef={inputRef} value={composerText} aria-label={composingTask ? "本轮任务指令" : "消息输入"}
              notice={composingTask ? !composerTask ? "任务已切换，原草稿仍保留。重新选择任务，或切回普通对话。" : !busy && !taskActions(composerTask).run ? "本轮已结束，请从任务卡查看结果，或切回普通对话。" : null : null}
              topContent={<>{recoverableAttachments ? <div className="serika-draft-setting"><span>上次未完成消息的附件仍可恢复。</span><button type="button" className="ghost" disabled={busy || sending || !!attachments.length || !!input.trim()} onClick={() => { setAttachments(recoverableAttachments.files); setInput(recoverableAttachments.text); setRecoverableAttachments(null); }}>恢复到草稿</button></div> : null}<AttachmentPreview attachments={attachments} setAttachments={setAttachments} disabled={sending} />{creatingTask ? <div className="composer-create-mode"><strong>新任务</strong><button type="button" className="ghost" disabled={busy || sending} onClick={() => setCreatingTask(false)}>返回普通对话</button></div> : null}{workTasks.task || composingTask ? <div className="composer-target" role="group" aria-label="发送方式"><button className={!composingTask ? "selected" : ""} type="button" aria-pressed={!composingTask} onClick={() => setTaskComposerId(null)}>普通对话</button><button className={composingTask ? "selected" : ""} type="button" aria-pressed={composingTask} disabled={!workTasks.task || (!taskActions(workTasks.task).run && !composingTask)} onClick={composeTask}>补充当前任务</button>{composingTask ? <span>{composerTask ? humanFacingTitle(composerTask.goal, "当前任务") : "当前任务暂不可用"}</span> : null}</div> : null}{excludeFromMemory && !composingTask ? <div className="serika-draft-setting"><Icon name="memory" size={13} /><span>本条不存入记忆</span><button type="button" className="icon-button" aria-label="恢复本条记忆整理" onClick={() => setExcludeFromMemory(false)}><Icon name="close" size={12} /></button></div> : null}</>}
              disabled={initializing || sending || switchingThread || info === null || !draftReady || !!info.runtimeRecovery || (composingTask && !composerTask)}
              placeholder={initializing ? "正在连接…" : creatingTask ? "想让 Serika 完成什么？" : composingTask && !composerTask ? "重新选择任务，或切回对话…" : approval && !steering ? "先确认上方操作，再发送…" : !composerReady ? "可以先写，结束后再发送…" : "和 Serika 聊天"}
              onChange={event => { if (!composingTask) setInput(event.target.value); else if (composerTask) workTasks.setInstruction(event.target.value); }}
              onPaste={event => {
                const pastedImages = clipboardImageFiles(event.clipboardData);
                if (!pastedImages.length) return;
                event.preventDefault();
                handleDroppedOrPastedFiles(pastedImages);
              }}
              onDropFiles={handleDroppedOrPastedFiles}
              onKeyDown={event => {
                if (composerReady && shouldSubmitComposer({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing })) {
                  event.preventDefault(); followConversation.current = true; void submit();
                }
              }}
              leadingActions={<PersonalPromptOptions>
                <AttachmentChooser key={`${info?.workspaceRoot}:${info?.threadId}`} disabled={attachmentsLocked} onError={setError} onPicked={addAttachments} />
                {info?.memory.enabled && !composingTask && !creatingTask ? <label className="memory-exclusion" title="这条消息不进入现在或以后的记忆整理；不会删除对话记录。已有记忆仍通过固定快照和按需读取提供。"><input type="checkbox" checked={excludeFromMemory} disabled={sending} onChange={event => setExcludeFromMemory(event.target.checked)} />本条不存入记忆</label> : null}
                {info?.workTasks && !composingTask && !creatingTask ? <button type="button" className="ghost" disabled={busy || workTasks.acting || sending} onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); setTaskDraft(input.trim()); setTaskFocused(true); openDetails("tasks"); setCreateTaskRequest(value => value + 1); }}><Icon name="activity" size={15} />{input.trim() ? "作为工作任务…" : "创建工作任务"}</button> : null}

              </PersonalPromptOptions>}
              submitControl={<>
                {!composingTask && input ? <span className="hint" role="status">{draftError ? "草稿未保存" : draftSaving ? "保存草稿…" : "草稿已保存"}</span> : null}
                {composingTask ? <span className="hint" role="status">{workTasks.draftError ? "任务草稿未保存" : workTasks.draftSaving ? "保存任务草稿…" : workTasks.draftReady ? "任务草稿已保存" : "正在恢复任务草稿…"}</span> : null}
                <ModelPresetBadge info={info} busy={busy || sending || switchingThread} onError={setError} />
                {!initializing && state.kind !== "idle" ? <Button type="button" variant="outline" size="icon" className="serika-stop-button" aria-label={state.kind === "compacting" ? "停止上下文压缩" : state.kind === "running" && state.phase === "consolidation" ? "停止记忆整理" : "停止本轮"} title={state.kind === "compacting" ? "停止上下文压缩" : state.kind === "running" && state.phase === "consolidation" ? "停止记忆整理" : "停止本轮；已执行的操作不会撤回"} onClick={() => void window.runloom.cancel().catch(() => setError("取消结果未收到，请核对当前状态。"))}><Square size={12} /></Button> : null}
                {composerReady ? <Button type="button" size={(creatingTask || composingTask) && !steering ? "default" : "icon"} className={`send-button${(creatingTask || composingTask) && !steering ? " task-send" : ""}`}
                  aria-label={creatingTask ? "创建并开始" : composingTask && !steering ? composerTask && workTaskPhase(composerTask) === "ready" ? "开始任务" : "继续此任务" : "发送消息"}
                  title={steering ? "发送到当前这轮，等待正在执行的步骤结束后处理" : composingTask ? "显式开始下一次任务处理；工具仍需确认" : "发送（Enter）· 换行（Shift + Enter）"}
                  disabled={!composerReady || sending || switchingThread || !info || (steering ? !composerText.trim() : composingTask ? workTasks.locked || !composerTask || !taskActions(composerTask).run : !input.trim() && !attachments.length)}
                  onClick={() => { followConversation.current = true; void submit(); }}>
                  {creatingTask ? "创建并开始" : composingTask && !steering ? composerTask && workTaskPhase(composerTask) === "ready" ? "开始任务" : "继续此任务" : <ArrowUp size={18} />}
                </Button> : <Button type="button" size="icon" className="send-button" disabled
                  aria-label="暂时不可发送"
                  title={approval && !steering ? "请先处理上方确认" : "当前处理中，结束后可发送"}>
                  <ArrowUp size={18} />
                </Button>}
              </>}
          />
        </div>
      </div>
      <div className="personal-divider" role="separator" aria-label="调整对话栏宽度" aria-orientation="vertical"
        aria-valuemin={Math.round(clampChatFraction(windowWidth, 0.3) * 100)} aria-valuemax={Math.round(clampChatFraction(windowWidth, 0.7) * 100)} aria-valuenow={Math.round(actualFraction * 100)} tabIndex={compact || !sidebarOpen ? -1 : 0}
        onDoubleClick={() => saveSplit(0.5)}
        onKeyDown={event => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); saveSplit(actualFraction + (event.key === "ArrowLeft" ? -0.02 : 0.02)); } if (event.key === "Home") { event.preventDefault(); saveSplit(0.5); } }}
        onPointerDown={event => { if (!compact) event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) { const bounds = splitRoot.current?.getBoundingClientRect(); if (bounds) saveSplit((event.clientX - bounds.left) / (bounds.width - 6)); } }}
        onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} />
      <section className="personal-dashboard" aria-label="手札与个人助手">
        <header className="personal-dashboard-header">
          <button className="personal-mobile-back" type="button" onClick={() => setMobileDashboard(false)}><Icon name="chevron" size={14} style={{ transform: "rotate(180deg)" }} />对话</button>
          <nav className="personal-segments" aria-label="个人助手页面">
            {(["手札", "任务", "记忆"] as const).map(tab => <button type="button" key={tab}
              aria-current={(detailsOpen ? dashboardTabForDetail(detailTab) : "手札") === tab ? "page" : undefined}
              onClick={() => { if (tab === "手札") { setDetailsOpen(false); setMobileDashboard(true); } else if (tab === "任务") { setTaskFocused(false); openDetails("tasks", true); } else openDetails("memory", true); }}>{tab}</button>)}
          </nav>
          <div className="personal-dashboard-actions">
            <button type="button" className="personal-circle" aria-label="搜索" title="搜索" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}><Search size={18} /></button>
            <button type="button" className="personal-circle" aria-label="设置" title="设置" aria-current={detailsOpen && dashboardTabForDetail(detailTab) === "设置" ? "page" : undefined} onClick={() => openSettings("home", true)}><Settings2 size={18} /></button>
          </div>
        </header>
        <div className="personal-today-scroll" hidden={detailsOpen}>
          <TodayPanel info={info} tasks={workTasks.tasks} tasksLoading={workTasks.loading} tasksError={workTasks.error}
            feeds={briefFeeds}
            continueDisabled={sending || switchingThread || info === null}
            onContinue={continueBrief}
            onBackgroundSettings={() => openSettings("notifications")}
            onPomodoro={() => openDetails("pomodoro")} onAutomation={() => openDetails("reminders")} />
        </div>
          <section className="inspector" hidden={!detailsOpen} aria-label={pageTitle}>
            {detailTab === "tasks" || detailTab === "settings" || detailTab === "memory" ? null : <PageHeader title={pageTitle} description={pageDescription}
              back={{ label: backLabel(pageStack), onBack: goBack }} />}
            <div className="inspector-pane" ref={inspectorScroll} onScroll={() => { if (inspectorScroll.current) inspectorPositions.current.set(inspectorKey, inspectorScroll.current.scrollTop); }}>
              {detailTab === "threads" && info ? <ThreadsPanel info={info} drafts={threadDrafts} busy={busy || switchingThread} onSelect={selectConversation} onCreate={() => newConversation()} onChanged={refreshThreads} /> : null}
              <div hidden={detailTab !== "tasks"}>
                <TasksHome
                  tasksEnabled={info?.workTasks === true} tasks={workTasks.tasks} selected={workTasks.task} loading={workTasks.loading} error={workTasks.error}
                  busy={busy || sending || switchingThread || workTasks.acting} acting={workTasks.acting} focused={taskFocused} workspaceReady={!!info?.workspaceRoot}
                  refreshToken={automationRefresh} identity={`${info?.configPath ?? ""}:${info?.workspaceRoot ?? ""}`} formRequest={createTaskRequest}
                  onSelect={workTasks.select} onCreate={handoff => { if (handoff.purpose === "arrangement" || handoff.mode === "chat") void newConversation(handoff.text); }} onContinue={applyTaskHandoff} onOpenArrangements={() => openDetails("arrangements")}
                  advancedForm={<WorkTasksPanel view={workTasks} createRequest={createTaskRequest} initialGoal={taskDraft} focused={false} onCompose={composeTask} onCreated={() => { setDetailsOpen(false); setMobileDashboard(false); setTaskFocused(true); }} onRun={runId => { openDetails("records"); void openRecord(runId).catch(() => setError("执行回执读取失败")); }} />}
                  advancedDetail={<WorkTasksPanel view={workTasks} focused={true} onCompose={composeTask} onRun={runId => { openDetails("records"); void openRecord(runId).catch(() => setError("执行回执读取失败")); }} />}
                />
              </div>
              <div hidden={detailTab !== "arrangements"}>
                {detailTab === "arrangements" && info ? <>
                  <AutomationPanel busy={busy} identity={`${info.workspaceRoot}:${info.threadId}`} refreshSequence={automationRefresh} onRun={runId => { openDetails("records"); void openRecord(runId); }} />
                  <RssPanel key={info.workspaceRoot ?? "no-workspace"} showInbox={false} enabled={!!info.workspaceRoot && info.modules?.some(module => module.id === "task" && module.enabled) === true} busy={busy} />
                </> : null}
              </div>
              <div hidden={detailTab !== "reminders"}>
                <RemindersPanel enabled={!!info?.workspaceRoot} busy={busy} identity={`${info?.configPath ?? ""}:${info?.workspaceRoot ?? ""}`} refreshSequence={automationRefresh} />
                {info ? <RowGroup><NavigationRow title="定时安排与订阅" description="按时间执行的安排、订阅来源和后台登记状态。" onOpen={() => openDetails("arrangements")} /></RowGroup> : null}
                <TaskInbox key={`${info?.configPath}:${info?.workspaceRoot}`} enabled={!!info?.workspaceRoot} canAcknowledge={info?.modules?.some(m => m.id === "task" && m.enabled) === true} busy={busy} onResultsRead={() => runtime.refreshAutomation()} onResultOpened={task => {
                  if (info?.workspaceRoot) createTaskNoticeDismissals(window.localStorage, info.workspaceRoot).dismiss(task);
                }} focus={taskResultFocus?.workspaceRoot === info?.workspaceRoot ? taskResultFocus : null} />
              </div>
              <div hidden={detailTab !== "settings"}>
                <SettingsFrame route={settingsRoute} back={{ label: backLabel(pageStack), onBack: goBack }}>
                  {settingsRoute === "home" ? <SettingsHome info={info} busy={busy} onOpen={openSettings} /> : null}
                  {settingsRoute === "connectors" && info ? <>
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("connectors", info.modules)} busy={busy} />
                    <McpStatusPanel info={info} />
                  </> : null}
                  {settingsRoute === "files" && info ? <>
                    <DirectorySettings key={JSON.stringify(info.authorizedDirectories)} info={info} busy={busy} />
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("files", info.modules)} busy={busy} initialError={initialSettings === "directories" ? initialSettingsError : null} />
                  </> : null}
                  {settingsRoute === "devices" && info ? <>
                    <ComputerConnectionSetting info={info} busy={busy} />
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("devices", info.modules)} busy={busy} />
                  </> : null}
                  {settingsRoute === "shell" && info ? <>
                    <AutonomySetting info={info} busy={busy} />
                    {info.modules?.some(module => module.id === "terminal" && module.enabled) ? <HerdrTargetSetting key={JSON.stringify(info.terminalTarget ?? null)} info={info} busy={busy} /> : null}
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("shell", info.modules)} busy={busy} />
                  </> : null}
                  {settingsRoute === "skills" && info ? <SkillsPanel busy={busy} identity={`${info.workspaceRoot}:${info.threadId}`} refreshSequence={automationRefresh} onUseRecipe={text => void newConversation(text)} /> : null}
                  {settingsRoute === "channels" ? <TelegramPanel busy={busy} /> : null}
                  {settingsRoute === "memory" && info ? <>
                    <MemorySetup info={info} busy={busy} />
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("memory", info.modules)} busy={busy} />
                    <details className="card"><summary>管理记录</summary><MemoryPanel key={`management:${info.workspaceRoot}:${info.threadId}`} managementOnly memory={info.memory} temporaryThread={info.temporaryThread} threadId={info.threadId} controllerIdle={!busy} refreshToken={memoryRefresh} /></details>
                  </> : null}
                  {settingsRoute === "advanced" && info ? <>
                    <ProjectSelection key={info.project?.id ?? "none"} info={info} busy={busy} />
                    <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("advanced", info.modules)} busy={busy} initialError={initialSettings === "modules" ? initialSettingsError : null} />
                    <RowGroup>
                      <NavigationRow title="上下文与压缩" description="查看长对话预算和压缩状态。" onOpen={() => openSettings("context")} />
                      <NavigationRow title="执行记录与用量" description="核对工具回执、未知效果和模型调用。" onOpen={() => openDetails("records")} />
                      <NavigationRow title="对话与历史" description="查找、登记或恢复当前工作区的旧对话。" onOpen={() => openDetails("threads")} />
                    </RowGroup>
                    <details className="card"><summary>命令与诊断</summary><div className="serika-command-list">{info.commands.map(name => <button type="button" className="ghost" key={name} disabled={busy} onClick={() => prepareInput(`/${name} `)}>/{name}</button>)}</div><button type="button" className="ghost" onClick={() => setShowOutput(value => !value)}>{showOutput ? "隐藏系统输出" : "查看系统输出"}</button></details>
                    <section className="setting-block" aria-label="数据与配置位置">
                      <strong>数据与配置位置</strong>
                      <Identity info={info} />
                      <dl className="session-facts"><dt>配置</dt><dd>{info.configPath ?? "未指定"}</dd><dt>工作区</dt><dd>{info.workspaceRoot ?? "未配置"}</dd><dt>对话记录</dt><dd>{info.directory}</dd></dl>
                    </section>
                    <details className="card"><summary>已保存的项目进度</summary><button className="ghost" disabled={busy} onClick={() => void window.runloom.home().then(response => { if (!response.ok) setError(commandError(response)); }).catch(() => setError("概览读取失败"))}>刷新</button><HomeBody view={homeView} /></details>
                  </> : null}
                  {settingsRoute === "general" ? <SettingsGeneral info={info} appearance={appearance} busy={busy} onAppearance={onAppearance} /> : null}
                  {settingsRoute === "notifications" ? <SettingsNotifications enabled={info?.modules?.some(module => module.id === "task" && module.enabled) === true} busy={busy} /> : null}
                  {settingsRoute === "shortcuts" ? <SettingsShortcuts /> : null}
                  {settingsRoute === "about" && info ? <SettingsAbout info={info} busy={busy} /> : null}
                  {settingsRoute === "context" && info ? <ContextPanel controllerIdle={!busy} refreshToken={contextRefresh} initialError={initialSettings === "context" ? initialSettingsError : null} /> : null}
                </SettingsFrame>
              </div>
              <div hidden={detailTab !== "records"}>
                {recordDetail.status === "ready" && recordDetail.run.workTaskId && workTasks.tasks.some(task => task.id === recordDetail.run.workTaskId) ? <button className="ghost" onClick={() => { if (recordDetail.run.workTaskId) workTasks.select(recordDetail.run.workTaskId); openTask(); }}>回到工作任务</button> : null}
                <RecordsPanel records={records} detail={recordDetail} focusTool={traceFocusTool}
                onBack={closeRecord}
                onRefresh={() => void reloadOpenRecords().catch(() => setError("执行记录读取失败"))}
                onOpen={runId => void openRecord(runId).catch(() => setError("执行回执读取失败"))} /></div>
              <div hidden={detailTab !== "memory"}>
                {info ? <MemoryPanel key={`${info.workspaceRoot}:${info.threadId}`} memory={info.memory} temporaryThread={info.temporaryThread}
                  libraryAvailable={info.memoryLibrary === true} onManage={() => openSettings("memory")} threadId={info.threadId} controllerIdle={!busy} refreshToken={memoryRefresh} /> : null}
              </div>
              <div hidden={detailTab !== "pomodoro"}>{info ? info.pomodoroControls === true ? <PomodoroPanel enabled={info.commands.includes("pomodoro")} busy={busy} output={output} /> : <p role="status">当前助手宿主仍是旧版本，请加载新版本后使用番茄钟。</p> : null}</div>
            </div>
          </section>
      </section>
      {searchOpen ? <SearchOverlay drafts={threadDrafts} busy={busy || switchingThread} currentThreadId={info?.threadId} onClose={() => setSearchOpen(false)} onOpenThread={id => { setSearchOpen(false); void selectConversation(id); }} /> : null}
    </div>
  );
}
