import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AutomationOverview, CapabilityStatus, ContextDiagnostics, MemoryMaintenance, TaskListV3 } from "@serika/assistant";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo, ThreadSummary } from "../../../shared/ui-contract.js";
import { workTaskPhase, type WorkTask, type WorkTaskPhase } from "../../../shared/work-tasks.js";
import { DashboardPane, PAGE_DESCRIPTIONS, type DashboardPaneProps } from "../app/dashboard-pane.js";
import {
  briefContinueTarget,
  clearBriefContinue,
  planBriefContinue,
  readBriefContinue,
  writeBriefContinue,
} from "../app/runtime-store.js";
import { MemoryPanel, selectMemoryTab } from "../formal-memories.js";
import {
  PersonalTool,
  clipboardImageFiles,
  conversationTurns,
  mergeChatAttachments,
  readAttachment,
  readAttachmentFiles,
  summarizeToolCallTarget,
  turnContainsMessage,
  type ChatAttachment,
} from "../personal/conversation.js";
import { presentReminderConfirmation, presentReminderReply } from "../reminder-copy.js";
import {
  ModelCallLogSummarySection,
  SETTINGS_ROUTES,
  SettingsFrame,
  SettingsGeneral,
  SettingsNotifications,
  matchGlobalShortcut,
  settingsCopy,
  settingsRefreshNeedsRemount,
  settingsRouteForInitial,
  settingsRowStatus,
} from "./settings.js";
import {
  SCHEDULE_TEMPLATES,
  TasksHome,
  TasksPage,
  ThreadsPanel,
  groupTaskRows,
  nextComposerText,
  nextTaskInstruction,
  planScheduleContinueHandoff,
  planTaskContinueHandoff,
  planTaskCreateHandoff,
  scheduledTaskRows,
  settledReminderRows,
  taskDayBucket,
  workTaskRows,
  type TasksPageProps,
} from "./tasks-page.js";
import {
  SEARCH_FILTERS,
  SEARCH_HISTORY_UNAVAILABLE,
  SEARCH_NO_MATCH,
  SEARCH_PARTIAL_FAILURE,
  SearchOverlay,
  SearchResults,
  TodayBriefCard,
  TodayPanel,
  WorkspaceContextStrip,
  backLabel,
  buildTodayBrief,
  dashboardTabForDetail,
  deferredSearchHint,
  filterQuickThreads,
  inboxNotificationNote,
  inspectMessageSearch,
  messageSearchNotice,
  nextBriefSlot,
  nextSearchFilter,
  pageTitle,
  pagesAfterOpen,
  projectInboxFeeds,
  projectReminderFeeds,
  searchKeyAction,
  todayTaskSummary,
  visibleBriefCards,
  type BriefContinueTarget,
  type TodayBriefFeeds,
  type TodayFeedInbox,
  type TodayPanelProps,
} from "./today.js";

const now = new Date(2026, 9, 12, 15, 0, 0);
const at = (day: number, hour = 10, minute = 30) => new Date(2026, 9, day, hour, minute, 0).toISOString();
const noop = () => {};

function mkTask(id: string, goal: string, day: number, phase: WorkTaskPhase = "paused"): WorkTask {
  return {
    id, revision: 1, threadId: "thread_hidden_alpha", goal, constraints: [], acceptance: [], kind: "work",
    status: phase === "running" || phase === "completed" || phase === "cancelled" ? phase : "pending",
    effectReviewRequired: phase === "needs_review", acceptanceOpen: phase === "awaiting_acceptance",
    runIds: phase === "ready" ? [] : ["run_hidden_1"], delivery: null, reconciliations: [],
    createdAt: at(day), updatedAt: at(day),
  };
}

function renderTasksPage(overrides: Partial<TasksPageProps> = {}) {
  return renderToStaticMarkup(createElement(TasksPage, {
    tasksEnabled: true, tasks: [], openedTask: null, loading: false, error: null, busy: false, now,
    segment: "tasks", reminders: [], remindersLoading: false, remindersError: "",
    openedReminder: null, pendingCancel: null, onSegment: noop, onOpenTask: noop, onOpenReminder: noop,
    onBack: noop, onCreate: noop, onContinue: noop, onCancelReminder: noop, onConfirmCancel: noop,
    onDismissCancel: noop, advanced: null, ...overrides,
  }));
}

describe("personal tasks, scheduled items, and composer handoffs", () => {
  it("buckets task dates, hides engineering IDs, gates needs_review/busy actions, and hands off safely", () => {
    assert.equal(taskDayBucket(at(12, 9), now), "今天");
    assert.equal(taskDayBucket(at(11, 23), now), "昨天");
    assert.equal(taskDayBucket(at(9, 8), now), "近 7 天");
    assert.equal(taskDayBucket(at(5, 8), now), "更早");
    assert.equal(taskDayBucket(at(13, 9), now), "即将");
    assert.equal(taskDayBucket("bad", now), "时间未定");
    assert.deepEqual(groupTaskRows([{ title: "早", at: at(5) }, { title: "今", at: at(12, 8) }], now).map((g) => g.bucket), ["今天", "更早"]);

    const review = mkTask("task_hidden_review", "核对这次写入", 12, "needs_review");
    const reviewList = renderTasksPage({ tasks: [review, mkTask("task_hidden_blank", "task_hidden_blank", 11)] });
    assert.match(reviewList, /效果待核对[\s\S]*未命名任务/);
    assert.doesNotMatch(reviewList, /开始执行|开始任务|task_hidden_|thread_hidden_/);
    const reviewOpen = renderTasksPage({ tasks: [review], openedTask: review });
    assert.match(reviewOpen, /返回任务列表[\s\S]*不会自动重做/);

    const tmplHtml = renderTasksPage({ segment: "scheduled" });
    assert.match(tmplHtml, /为你推荐/);
    for (const t of SCHEDULE_TEMPLATES) assert.match(tmplHtml, new RegExp(t.title));

    const clock = { now, timeZone: "Asia/Shanghai" };
    const sched = scheduledTaskRows({
      scheduled: [
        { id: "task_hidden_water", promptPreview: "喝水", status: "pending", runAt: at(12, 20), arrangement: { kind: "reminder" } },
        { id: "task_hidden_digest", promptPreview: "邮件速览", status: "pending", runAt: at(12, 21), arrangement: { kind: "todoist-brief" } },
      ],
      recurring: [{ id: "task_hidden_rss", promptPreview: "订阅摘要", status: "active", nextRunAt: at(13, 8), recurrence: { kind: "daily", time: "08:00", utcOffset: "+08:00" }, arrangement: { kind: "rss-digest" } }],
    }, clock);
    assert.deepEqual(sched.rows.map((r) => r.title), ["喝水", "邮件速览", "订阅摘要"]);
    const detailErr = renderTasksPage({ segment: "scheduled", reminders: sched.rows, openedReminder: sched.rows[0], pendingCancel: sched.rows[0], remindersError: "取消结果未确认" });
    assert.match(detailErr, /取消结果未确认[\s\S]*不会自动重试/);
    assert.doesNotMatch(detailErr, /task_hidden_water/);
    const cancelList = renderTasksPage({ segment: "scheduled", reminders: sched.rows, remindersError: "取消结果未确认，请刷新核对；不会自动重试。" });
    assert.match(cancelList, /<p class="task-warning" role="alert">取消结果未确认，请刷新核对；不会自动重试。<\/p>/);
    assert.doesNotMatch(cancelList, /读取失败不代表没有提醒|。。/);
    const schedReadFail = renderTasksPage({ segment: "scheduled", reminders: [], remindersError: "提醒读取失败，不代表没有提醒。" });
    assert.match(schedReadFail, /<p class="task-warning" role="alert">提醒读取失败，不代表没有提醒。<\/p>/);
    assert.doesNotMatch(schedReadFail, /。。/);
    const taskReadFail = renderTasksPage({ segment: "tasks", error: "任务读取失败，不代表没有任务：文件损坏。" });
    assert.match(taskReadFail, /<p class="task-warning" role="alert">任务读取失败，不代表没有任务：文件损坏。<\/p>/);
    assert.doesNotMatch(taskReadFail, /。。/);

    const settled = settledReminderRows([{ id: "task_hidden_done", promptPreview: "复核", resultPreview: "复核完成", status: "completed", runAt: at(12, 16), arrangement: { kind: "reminder" } }], clock);
    assert.equal(settled[0]?.canCancel, false);
    assert.match(renderTasksPage({ segment: "scheduled", reminders: settled, openedReminder: settled[0] }), /标为已读不改变这条结果/);

    const busyHtml = renderTasksPage({ busy: true, cancelling: false, segment: "scheduled", reminders: [sched.rows[0]!], openedReminder: sched.rows[0], pendingCancel: sched.rows[0] });
    assert.match(busyHtml, /disabled="">确认取消<\/button>/);
    assert.doesNotMatch(busyHtml, /disabled="">先不要<\/button>/);

    for (const blocked of [{ acting: true }, { cancelling: true }]) {
      const blockedHtml = renderTasksPage(blocked);
      assert.match(blockedHtml, /role="tab"[^>]*aria-selected="true"[^>]*disabled=""/);
      assert.match(blockedHtml, /role="tab"[^>]*aria-selected="false"[^>]*disabled=""/);
    }
    const scheduledHomeHtml = renderToStaticMarkup(createElement(TasksHome, {
      tasksEnabled: true, tasks: [], selected: null, loading: false, error: null, busy: false,
      focused: false, workspaceReady: true, refreshToken: 0, identity: "cfg:/ws", formRequest: 0,
      scheduledRequest: 1, scheduledExtras: createElement("section", { "aria-label": "额外安排" }, "INBOX_AND_AUTOMATION"),
      onSelect: noop, onCreate: noop, onContinue: noop, advancedForm: null, advancedDetail: null,
    }));
    assert.match(scheduledHomeHtml, /role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*定时任务<\/button>/);
    assert.match(scheduledHomeHtml, /INBOX_AND_AUTOMATION/);
    assert.doesNotMatch(scheduledHomeHtml, /在「定时安排与订阅」里查看/);

    const createHandoff = planTaskCreateHandoff(SCHEDULE_TEMPLATES[0]!.prompt);
    assert.equal(nextComposerText("保留草稿", createHandoff), "保留草稿");
    assert.equal(nextComposerText("", createHandoff), SCHEDULE_TEMPLATES[0]!.prompt);
    const contTask = planTaskContinueHandoff(mkTask("t1", "起床提醒", 11, "paused"), "");
    assert.equal(contTask.mode, "task");
    assert.equal(nextTaskInstruction("已有指令", contTask), null);
    assert.equal(nextComposerText("草稿还在", planScheduleContinueHandoff({ title: "喝水", family: "reminder" }, "")), "草稿还在");
    assert.equal(workTaskRows([mkTask("task_hidden_1", "起床提醒", 11)])[0]?.title, "起床提醒");
    assert.equal(presentReminderConfirmation({ reminder: { action: "reschedule", time: "10:00", repeat: "不重复", subject: "喝水" } })?.title.startsWith("调整提醒"), true);
    assert.equal(presentReminderReply("已定：喝水", { toolName: "task_write", inputAction: "create", status: "failed" }).primary, "这次提醒没有设成。");
    assert.equal(presentReminderReply("已改到：明天 10:00", { toolName: "task_write", inputAction: "reschedule", status: "failed" }).primary, "这次提醒没有改成。");
  });
});

describe("personal Today brief, settings routes, spotlight search, header controls, and attachments", () => {
  it("renders Today brief streams, routes continuations without starting Runs, and enforces settings route uniqueness", () => {
    const info = {
      threadId: "thread_abc12345",
      workTasks: true,
      workspaceRoot: "/workspace",
      authorizedDirectories: [],
      commands: [],
      memory: { enabled: true, autoConsolidate: true },
      computer: { enabled: true, allowedBundleIds: ["com.example.Editor"] },
      modules: [{ id: "read-file", enabled: true }, { id: "memory", enabled: true }, { id: "web", enabled: false }],
    } as unknown as AppInfo;
    const briefNow = new Date("2026-10-08T01:00:00Z");
    const offFeeds: TodayBriefFeeds = { reminders: [], remindersState: "ready", inbox: [], inboxState: "ready", worker: { ok: true, registered: true, running: true, rssEnabled: true, notifyEnabled: true, notificationRoutingEnabled: true }, workerState: "ready" };
    const renderToday = (overrides: Partial<TodayPanelProps> = {}) =>
      renderToStaticMarkup(createElement(TodayPanel, { info, tasks: [], tasksLoading: false, tasksError: null, feeds: offFeeds, now: briefNow, onContinue: noop, onAutomation: noop, ...overrides }));

    const doneItem = { id: "done", promptPreview: "睡觉", runAt: briefNow.toISOString(), status: "completed", finishedAt: briefNow.toISOString(), resultPreview: "睡", acknowledgedAt: null, error: null };
    assert.deepEqual(projectInboxFeeds({ tasks: [doneItem], truncated: false } as TaskListV3, briefNow, () => true), []);
    const rssArr = { kind: "rss-digest", source: "existing-rss-binding", notification: "new-items", declarationVersion: 1 } as const;
    const projected = projectInboxFeeds({
      tasks: [
        { ...doneItem, id: "rss-silent", resultPreview: "没有新条目", arrangement: rssArr, silentCompletion: true },
        { ...doneItem, id: "rss-fail", status: "pending", error: { code: "RSS_FETCH_FAILED", messagePreview: "down" }, resultPreview: null, arrangement: rssArr },
        doneItem,
      ],
      truncated: false,
    } as TaskListV3, briefNow);
    assert.deepEqual(projected.map((x) => x.subject), ["睡觉", "睡"]);
    assert.deepEqual(projectReminderFeeds({ scheduled: [doneItem], recurring: [] } as unknown as AutomationOverview, briefNow), []);

    const inbox: TodayFeedInbox[] = ["一", "二", "三", "四"].map((s) => ({ eyebrow: "定时结果", subject: s, at: "2026-10-08T00:20:00Z", status: "执行中断", attention: true, notification: "omitted" }));
    const tasks = [mkTask("task_abc-rev", "成本说明", 8, "needs_review"), mkTask("task_abc-p", "分页", 8, "paused")];
    const brief = buildTodayBrief({ now: briefNow, info, tasks, tasksLoading: false, tasksError: null, feeds: { ...offFeeds, inbox } });
    assert.equal(visibleBriefCards(brief.sections[0]!.cards, false).length <= 3, true);
    assert.notEqual(inboxNotificationNote("omitted"), inboxNotificationNote("submitted"));
    const todayHtml = renderToday({ tasks, feeds: { ...offFeeds, inbox } });
    assert.match(todayHtml, /成本说明[\s\S]*没有向系统提交/);
    assert.doesNotMatch(todayHtml, /task_abc|thread_abc12345|run_hidden/);
    assert.deepEqual(nextBriefSlot(new Date("2026-10-08T06:00:00Z")), { when: "今天 20:00", name: "晚间简报" });
    const sum = todayTaskSummary(info, tasks, false, null);
    assert.equal(sum.state === "ready" && workTaskPhase(sum.current!), "needs_review");
    assert.doesNotMatch(renderToday({ info: null }), /today-task-counts/);
    const failedBrief = buildTodayBrief({ now: briefNow, info, tasks: [], tasksLoading: false, tasksError: "WORK_TASK_FILE_INVALID", feeds: offFeeds });
    const failedCard = failedBrief.sections[0]?.cards.find((c) => c.title === "任务暂时读不出来");
    assert.deepEqual(failedCard?.body, { kind: "text", text: "任务读取失败，不代表没有任务。" });
    assert.equal(failedCard?.risk, "不要据此判断没有任务，也不要重复创建。");

    const storeMap = new Map<string, string>();
    const box = { getItem: (k: string) => storeMap.get(k) ?? null, setItem: (k: string, v: string) => { storeMap.set(k, v); }, removeItem: (k: string) => { storeMap.delete(k); } };
    const target: BriefContinueTarget = { kind: "thread", threadId: "thread_abc12345", taskId: null, compose: false, draft: "先核对效果" };
    writeBriefContinue(box, target);
    assert.deepEqual(readBriefContinue(box), target);
    assert.equal(planBriefContinue(target).ordinaryDraft, "先核对效果");
    clearBriefContinue(box);
    assert.equal(readBriefContinue(box), null);
    assert.equal(briefContinueTarget({ kind: "thread", threadId: "t", taskId: null, compose: true, draft: "x" }), null);

    const settingsHtml = renderToStaticMarkup(createElement(SettingsFrame, { route: "general", back: { label: backLabel([]), onBack: noop }, onSelectRoute: noop }, createElement("p", null, "通用详情")));
    assert.match(settingsHtml, /aria-label="回到手札"/);
    assert.match(settingsHtml, /aria-label="设置分类"/);
    for (const label of ["常规", "能力与通道", "诊断与数据"]) {
      assert.match(settingsHtml, new RegExp(`>${label}</button>`));
    }
    assert.match(settingsHtml, /aria-current="page">常规<\/button>/);
    assert.equal(SETTINGS_ROUTES.length, 3);
    const flatStack = pagesAfterOpen({ stack: [], current: { tab: "settings", route: "general" }, next: { tab: "settings", route: "capabilities" }, fresh: false });
    assert.equal(backLabel([]), "回到手札");
    assert.equal(backLabel(flatStack), "回到手札");
    assert.match(
      renderToStaticMarkup(createElement(SettingsFrame, { route: "capabilities", back: { label: backLabel(flatStack), onBack: noop } }, createElement("p", null, "能力详情"))),
      /aria-label="回到手札"/,
    );
    assert.equal(settingsCopy("capabilities").title, "能力与通道");
    assert.equal(dashboardTabForDetail("settings"), "设置");
    assert.equal(settingsRouteForInitial("modules"), "capabilities");
    assert.equal(settingsRouteForInitial("context"), "advanced");
    assert.equal(settingsRouteForInitial("directories"), "general");
    assert.equal(settingsRouteForInitial(false), "general");
    assert.equal(settingsRefreshNeedsRemount({ reason: "modules" }), false);
    assert.equal(settingsRefreshNeedsRemount({ reason: "modules", configurationError: "err" }), true);

    const basePane: DashboardPaneProps = {
      info, busy: false, sending: false, switchingThread: false, detailsOpen: true,
      detailTab: "tasks", settingsRoute: "general", pageStack: [],
      initialSettings: false, initialSettingsError: null, searchOpen: false,
      appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
      memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
      records: { status: "ready", runs: [] }, recordDetail: { status: "idle" }, traceFocusTool: null,
      briefFeeds: offFeeds,
      workTasks: { enabled: true, tasks: [], task: null, loading: false, acting: false, locked: false, error: null, notice: null, creationDraft: null, draftReady: true, draftError: null, reread: noop, retryDrafts: noop, select: noop, create: async () => false } as unknown as DashboardPaneProps["workTasks"],
      taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
      threadDrafts: new Map(), pageTitle: pageTitle({ tab: "tasks", route: "general" }), pageDescription: PAGE_DESCRIPTIONS.tasks,
      inspectorKey: "tasks", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
      runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshAutomation: noop, refreshThreads: noop } as unknown as DashboardPaneProps["runtime"],
      setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop, setInput: noop, inputRef: { current: null },
      openDetails: noop, openSettings: noop, goBack: noop, openTask: noop, openScheduledTasks: noop, composeTask: noop,
      applyTaskHandoff: noop, continueBrief: noop, selectConversation: async () => {}, newConversation: async () => {},
    };
    const tasksPaneHtml = renderToStaticMarkup(createElement(DashboardPane, basePane));
    assert.match(tasksPaneHtml, /aria-current="page">任务<\/button>/);
    assert.doesNotMatch(tasksPaneHtml, /aria-label="设置"[^>]*aria-current="page"/);
    assert.doesNotMatch(tasksPaneHtml, /aria-label="番茄钟"/);
    assert.doesNotMatch(tasksPaneHtml, /打开番茄钟/);
    const pomodoroPaneHtml = renderToStaticMarkup(createElement(DashboardPane, {
      ...basePane,
      info: { ...info, pomodoroControls: true, commands: ["pomodoro"] } as AppInfo,
    }));
    assert.match(pomodoroPaneHtml, /aria-label="番茄钟"/);
    assert.doesNotMatch(pomodoroPaneHtml, /打开番茄钟/);

    const advancedPaneHtml = renderToStaticMarkup(createElement(DashboardPane, {
      ...basePane, detailTab: "settings", settingsRoute: "advanced", pageStack: [],
      pageTitle: pageTitle({ tab: "settings", route: "advanced" }), pageDescription: PAGE_DESCRIPTIONS.settings, inspectorKey: "settings:advanced",
    }));
    assert.match(advancedPaneHtml, /aria-label="设置"[^>]*aria-current="page"/);
    assert.doesNotMatch(advancedPaneHtml, /aria-current="page">(?:手札|任务|记忆)<\/button>/);
    assert.match(advancedPaneHtml, /class="page-back"[^>]*aria-label="回到手札"/);
    assert.match(advancedPaneHtml, /class="context-page"/);
  });

  it("handles spotlight search keyboard/failure states, header quick-thread filtering, and attachment byte validation", async () => {
    assert.deepEqual(SEARCH_FILTERS, ["message", "file", "link", "image", "all"]);
    assert.equal(nextSearchFilter("all", 1), "message");
    assert.equal(nextSearchFilter("message", -1), "all");
    assert.deepEqual(searchKeyAction({ key: "ArrowDown", shiftKey: false, filter: "message", index: -1, count: 2 }), { type: "move", index: 0 });
    assert.equal(searchKeyAction({ key: "Escape", shiftKey: false, filter: "image", index: -1, count: 0 }).type, "close");
    assert.match(deferredSearchHint("file"), /文件还不能在这里搜索/);

    const threads: ThreadSummary[] = [
      { threadId: "t1", transcriptDirectory: "/t", title: "重构状态", messageCount: 2, runCount: 3, preview: "继续 thread_9f3ac0d1e2", matchesQuery: true },
      { threadId: "t2", transcriptDirectory: "/t", title: "坏记录", messageCount: 0, error: "STORAGE_CORRUPT", matchesQuery: false },
      { threadId: "t3", transcriptDirectory: "/t", title: "新对话", messageCount: 0, emptyVerified: true },
      { threadId: "t4", transcriptDirectory: "/t", title: "损坏记录", error: "TRANSCRIPT_TRUNCATED" },
    ];
    const threadsHtml = renderToStaticMarkup(createElement(ThreadsPanel, {
      info: { threadId: "t1", workspaceRoot: "/w", entryMode: "test" } as AppInfo,
      busy: false,
      initialThreads: threads,
    }));
    assert.match(threadsHtml, /2 条已保存消息 · 3 条执行记录/);
    assert.match(threadsHtml, /0 条已保存消息 · 执行记录数未知/);
    assert.match(threadsHtml, /消息数未知 · 执行记录数未知/);
    assert.doesNotMatch(threadsHtml, /未知 条/);
    assert.deepEqual(filterQuickThreads({ threads, currentThreadId: "t1", drafts: new Map([["t3", "部署脚本"]]), query: "部署" }).map((t) => t.threadId), ["t3"]);
    const stripHtml = renderToStaticMarkup(createElement(WorkspaceContextStrip, {
      info: { project: { id: "p", name: "serika-v2", directory: "/w", createdAt: "", updatedAt: "" }, autonomy: { enabled: true, directory: "/w" } } as unknown as AppInfo,
      onOpenProject: noop, onOpenAutonomy: noop,
    }));
    assert.match(stripHtml, /项目 · serika-v2[\s\S]*自主沙箱/);

    const partial = inspectMessageSearch(threads, "继续", new Map());
    assert.equal(messageSearchNotice(partial), "partial");
    const partialHtml = renderToStaticMarkup(createElement(SearchResults, { hits: partial.hits, notice: "partial", index: 0, filter: "message" }));
    assert.match(partialHtml, new RegExp(SEARCH_PARTIAL_FAILURE));
    assert.doesNotMatch(partialHtml, /STORAGE_CORRUPT|thread_9f3ac0d1e2/);

    const unavail = inspectMessageSearch([{ threadId: "b", transcriptDirectory: "/t", title: "甲", error: "STORAGE_CORRUPT" }], "水", new Map());
    assert.equal(messageSearchNotice(unavail), "unavailable");
    const unavailHtml = renderToStaticMarkup(createElement(SearchResults, { hits: [], notice: "unavailable", index: -1, filter: "message" }));
    assert.match(unavailHtml, new RegExp(SEARCH_HISTORY_UNAVAILABLE));
    assert.doesNotMatch(unavailHtml, new RegExp(SEARCH_NO_MATCH.replace("。", "")));
    const searchHtml = renderToStaticMarkup(createElement(SearchOverlay, { drafts: new Map(), onClose: noop, onOpenThread: noop }));
    assert.doesNotMatch(searchHtml, /thread_|task_/);
    assert.match(searchHtml, /class="personal-search-close"[^>]*aria-label="关闭搜索"/);

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const jpgBytes = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
    assert.equal((await readAttachment(new File([pngBytes], "s.png"))).mediaType, "image/png");
    assert.equal((await readAttachment(new File([jpgBytes], "p.JPEG"))).mediaType, "image/jpeg");
    assert.equal((await readAttachment(new File(["# Hi"], "n.md"))).mediaType, "text/markdown");
    await assert.rejects(readAttachment(new File(["fake"], "bad.png")), /PNG 图片已损坏/);
    await assert.rejects(readAttachment(new File([pngBytes], "wrong.jpeg")), /JPG 图片已损坏/);
    await assert.rejects(readAttachment(new File([], "empty.txt")), /附件为空或过大/);
    await assert.rejects(readAttachment(new File([new Uint8Array([0x61, 0x00])], "bin.txt")), /二进制内容/);
    await assert.rejects(readAttachment(new File([new Uint8Array([0xff, 0xfe])], "bad.md")), /UTF-8 编码/);
    await assert.rejects(readAttachment(new File([pngBytes], "vector.svg")), /PNG、JPG、TXT 或 MD/);
    await assert.rejects(readAttachment(new File([pngBytes], "../secret.txt")), /路径或控制字符/);
    const fourMib = new Uint8Array(4 * 1024 * 1024);
    fourMib.set(pngBytes, 0);
    await assert.rejects(readAttachmentFiles([new File([fourMib], "1.png"), new File([fourMib], "2.png"), new File([fourMib], "3.png")]), /总大小不超过 10 MiB/);
    const sampleAtt: ChatAttachment = { name: "a.txt", mediaType: "text/plain", data: "YQ==" };
    assert.equal(mergeChatAttachments([sampleAtt, sampleAtt, sampleAtt], [sampleAtt, sampleAtt]).ok, false);
    const clip = clipboardImageFiles({ items: [{ kind: "file", type: "image/png", getAsFile: () => new File([pngBytes], "image", { type: "image/png" }) }] } as unknown as DataTransfer, () => Date.UTC(2026, 11, 2, 8, 30, 0));
    assert.equal(clip[0]?.name, "pasted-2026-12-02T08-30-00-1.png");
  });

  it("consolidates settings into three short routes, keeps shortcuts folded in General, merges background services, embeds MemorySetup in Memory, and inlines capabilities without duplicate cards", () => {
    assert.deepEqual(SETTINGS_ROUTES, ["general", "capabilities", "advanced"]);
    for (const removed of ["home", "memory", "connectors", "devices", "shell", "skills", "channels", "files", "notifications", "context", "shortcuts", "about"]) {
      assert.equal((SETTINGS_ROUTES as readonly string[]).includes(removed), false);
    }
    assert.equal(settingsCopy("general").description, "外观、模型、工作区目录与后台服务。");
    assert.equal(settingsCopy("capabilities").description, "Telegram 通道、模块能力开关与按需扩展配置。");
    assert.equal(settingsCopy("advanced").description, "上下文用量、执行记录、版本与数据备份。");

    const generalHtml = renderToStaticMarkup(
      createElement(SettingsGeneral, { info: null, appearance: "light", busy: false, onAppearance: noop }),
    );
    assert.match(generalHtml, /<details class="setting-block setting-fold"><summary>键盘快捷键速查<\/summary>[\s\S]*aria-label="快捷键"/);
    for (const item of ["⌘K 或 Ctrl+K", "Shift + Enter", "⌥Space", "返回上一级", "收起/展开侧栏", "⌘/Ctrl+B", "新建对话（空闲时）", "⌘/Ctrl+N", "打开设置", "⌘/Ctrl+,"]) {
      assert.equal(generalHtml.includes(item), true);
    }
    assert.equal(generalHtml.includes("未配置快捷键"), false);

    const unifiedServicesHtml = renderToStaticMarkup(createElement(SettingsNotifications, { enabled: true, busy: false }));
    assert.equal((unifiedServicesHtml.match(/aria-label="后台与通知"/g) ?? []).length, 1);
    assert.equal((unifiedServicesHtml.match(/>刷新状态<\/button>/g) ?? []).length, 1);
    for (const rowTitle of ["系统通知", "后台到期提醒", "常驻助手"]) {
      assert.equal(unifiedServicesHtml.includes(`<strong>${rowTitle}</strong>`), true);
    }
    assert.doesNotMatch(unifiedServicesHtml, /aria-label="系统通知"|aria-label="后台提醒"|aria-label="退出桌面后继续工作"/);

    const baseInfo: AppInfo = {
      threadId: "thread_settings_check",
      directory: "/transcripts",
      temporaryThread: false,
      temporaryDirectory: false,
      workspaceRoot: "/workspace",
      projectDirectory: "/workspace",
      authorizedDirectories: [{ path: "/workspace", access: "readwrite" }],
      modelAlias: "mock",
      tuiMode: true,
      commands: ["skills"],
      totalTimeoutMs: 120_000,
      shellTimeoutMs: 30_000,
      memory: { enabled: true, autoConsolidate: false },
      workTasks: true,
      computer: { enabled: false, allowedBundleIds: [] },
      modules: [
        { id: "todoist", enabled: false },
        { id: "computer", enabled: false },
      ],
    };
    const offFeeds: TodayBriefFeeds = {
      reminders: [], remindersState: "ready", inbox: [], inboxState: "ready",
      worker: { ok: true, registered: false, running: false, rssEnabled: false }, workerState: "ready",
    };
    const advancedHtml = renderToStaticMarkup(createElement(DashboardPane, {
      info: baseInfo, busy: false, sending: false, switchingThread: false, detailsOpen: true, detailTab: "settings",
      settingsRoute: "advanced", pageStack: [], initialSettings: false, initialSettingsError: null, searchOpen: false,
      appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
      memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
      records: { status: "idle" }, recordDetail: { status: "idle" }, traceFocusTool: null,
      briefFeeds: offFeeds,
      workTasks: { tasks: [], task: null, loading: false, error: null, acting: false, select: noop } as never,
      taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
      threadDrafts: new Map(), pageTitle: "诊断与数据", pageDescription: settingsCopy("advanced").description,
      inspectorKey: "settings:advanced", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
      runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshThreads: noop, refreshAutomation: noop } as never,
      setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop,
      setInput: noop, inputRef: { current: null }, openDetails: noop, openSettings: noop, goBack: noop,
      openTask: noop, openScheduledTasks: noop, composeTask: noop, applyTaskHandoff: noop, continueBrief: noop,
      selectConversation: async () => {}, newConversation: async () => {},
    }));
    assert.match(advancedHtml, /上下文用量、执行记录、版本与数据备份。/);
    assert.match(advancedHtml, /<h2 class="settings-section">版本与备份<\/h2>[\s\S]*aria-label="当前版本"[\s\S]*aria-label="数据备份与恢复"/);
    assert.match(advancedHtml, /<details class="setting-block setting-fold"><summary>本地数据与配置路径<\/summary>/);
    assert.doesNotMatch(advancedHtml, /<strong>全部对话<\/strong>|命令与诊断|\/skills|aria-label="数据与配置位置"/);

    // Null/loading and non-connection routes
    assert.equal(settingsRowStatus("connectors", null), null);
    assert.equal(settingsRowStatus("devices", undefined), null);
    assert.equal(settingsRowStatus("files", baseInfo), null);
    assert.equal(settingsRowStatus("general", baseInfo), null);

    // Unrecovered runtime must never claim stale config is currently active or disabled
    const recoveringInfo: AppInfo = {
      ...baseInfo,
      runtimeRecovery: { state: "failed", message: "宿主连接断开" },
      computer: { enabled: true, allowedBundleIds: ["com.apple.TextEdit"] },
      modules: [{ id: "todoist", enabled: true }, { id: "computer", enabled: true }],
    };
    assert.equal(settingsRowStatus("connectors", recoveringInfo), "连接未恢复，当前状态未确认");
    assert.equal(settingsRowStatus("devices", recoveringInfo), "连接未恢复，当前状态未确认");

    // Normal connectors combinations (Todoist x MCP) without fabricating external service health or leaking raw errors
    const withMcp = (todoistEnabled: boolean | null, mcp?: CapabilityStatus["mcp"]): AppInfo => ({
      ...baseInfo,
      ...(todoistEnabled === null ? { modules: undefined } : { modules: [{ id: "todoist", enabled: todoistEnabled }] }),
      ...(mcp ? { capabilities: { mcp } as CapabilityStatus } : {}),
    });
    assert.equal(
      settingsRowStatus("connectors", withMcp(false, { state: "unsupported_dynamic_registration", note: "static" })),
      "Todoist 未开启 · MCP 未配置",
    );
    assert.equal(
      settingsRowStatus("connectors", withMcp(true, { state: "disabled", note: "stdio", servers: [] })),
      "Todoist 已开启 · MCP 未配置",
    );
    assert.equal(
      settingsRowStatus("connectors", withMcp(false, {
        state: "disabled",
        note: "stdio",
        servers: [
          { id: "docs", enabled: false, configuredAllowlist: null, registeredTools: [], state: "disabled" },
          { id: "off-fail", enabled: false, configuredAllowlist: null, registeredTools: [], state: "failed", error: "TOKEN=LEAK_0" },
        ],
      })),
      "Todoist 未开启 · MCP 全部未启用",
    );
    const healthyConfigStatus = settingsRowStatus("connectors", withMcp(true, {
      state: "static_allowlist",
      note: "stdio",
      servers: [
        { id: "docs", enabled: true, configuredAllowlist: ["search"], registeredTools: ["mcp_docs__search"], state: "registered" },
        { id: "notes", enabled: false, configuredAllowlist: null, registeredTools: [], state: "disabled" },
      ],
    }));
    assert.equal(healthyConfigStatus, "Todoist 已开启 · MCP 已启用 1/2");
    assert.doesNotMatch(healthyConfigStatus ?? "", /健康|正常运行|已连接/);

    const failedMcpStatus = settingsRowStatus("connectors", withMcp(true, {
      state: "static_allowlist",
      note: "stdio",
      servers: [
        { id: "docs", enabled: true, configuredAllowlist: ["search"], registeredTools: ["mcp_docs__search"], state: "registered" },
        { id: "broken", enabled: true, configuredAllowlist: ["sync"], registeredTools: [], state: "failed", error: 'RPC error: {"apiKey":"SECRET_MCP_99"}' },
        { id: "off", enabled: false, configuredAllowlist: null, registeredTools: [], state: "failed", error: "SHOULD_NOT_COUNT" },
      ],
    }));
    assert.equal(failedMcpStatus, "Todoist 已开启 · MCP 已启用 2/3（1 个启动失败）");
    assert.doesNotMatch(failedMcpStatus ?? "", /SECRET_MCP_99|RPC error/);

    // Adversarial/boundary connectors inputs: unread/missing/malformed modules & MCP must NOT pretend "未开启" / "已关闭" / "未配置"
    assert.equal(settingsRowStatus("connectors", withMcp(null, undefined)), "Todoist 未确认 · MCP 未就绪");
    assert.equal(
      settingsRowStatus("connectors", {
        ...baseInfo,
        modules: [null as never, { id: "todoist", enabled: "yes" as unknown as boolean }],
      }, { state: "static_allowlist", servers: null } as unknown as CapabilityStatus["mcp"]),
      "Todoist 未确认 · MCP 未就绪",
    );
    assert.equal(
      settingsRowStatus("connectors", {
        ...baseInfo,
        modules: "corrupt" as unknown as AppInfo["modules"],
      }, {
        state: "static_allowlist",
        note: "stdio",
        servers: [
          null as never,
          { id: "inconsistent", enabled: true, configuredAllowlist: null, registeredTools: [], state: "disabled" },
        ],
      }),
      "Todoist 未确认 · MCP 全部未启用",
    );

    // Normal and adversarial/boundary devices (Computer Use) inputs
    assert.equal(settingsRowStatus("devices", baseInfo), "未启用");
    assert.equal(
      settingsRowStatus("devices", { ...baseInfo, computer: { enabled: false, allowedBundleIds: ["com.apple.Finder"] }, modules: [{ id: "computer", enabled: true }] }),
      "未启用",
    );
    assert.equal(
      settingsRowStatus("devices", {
        ...baseInfo,
        computer: { enabled: true, allowedBundleIds: ["com.apple.TextEdit", "   ", "com.apple.Notes"] },
        modules: [{ id: "computer", enabled: true }],
      }),
      "已启用 · 允许控制 2 个应用",
    );
    assert.equal(
      settingsRowStatus("devices", {
        ...baseInfo,
        computer: { enabled: true, allowedBundleIds: [] },
        modules: [{ id: "computer", enabled: true }],
      }),
      "已启用 · 未配置允许应用",
    );
    assert.equal(
      settingsRowStatus("devices", {
        ...baseInfo,
        computer: { enabled: true, allowedBundleIds: ["", "  ", 42 as unknown as string] },
        modules: undefined,
      }),
      "已启用 · 未配置允许应用",
    );
    assert.equal(
      settingsRowStatus("devices", {
        ...baseInfo,
        computer: { enabled: true, allowedBundleIds: null as unknown as string[] },
        modules: [{ id: "computer", enabled: false }],
      }),
      "连接已设置 · 未配置允许应用 · 能力已关闭",
    );
    assert.equal(
      settingsRowStatus("devices", {
        ...baseInfo,
        computer: { enabled: true, allowedBundleIds: ["com.apple.TextEdit"] },
        modules: [{ id: "computer", enabled: false }],
      }),
      "连接已设置 · 允许控制 1 个应用 · 能力已关闭",
    );
    assert.equal(
      settingsRowStatus("devices", { ...baseInfo, computer: undefined as unknown as AppInfo["computer"] }),
      "状态未确认",
    );
    assert.equal(
      settingsRowStatus("devices", { ...baseInfo, computer: { enabled: "true" as unknown as boolean, allowedBundleIds: ["a.b"] } }),
      "状态未确认",
    );

    // Capabilities route orders Telegram first, removes duplicate summary card, and inlines configured MCP & enabled computer only
    const capabilitiesInfo: AppInfo = {
      ...baseInfo,
      capabilities: {
        modules: [],
        mcp: {
          state: "static_allowlist",
          note: "stdio",
          servers: [{ id: "docs", enabled: true, configuredAllowlist: ["search"], registeredTools: ["mcp_docs__search"], state: "registered" }],
        },
        shell: { warning: "" },
      } as unknown as CapabilityStatus,
      computer: { enabled: true, allowedBundleIds: ["com.apple.TextEdit", "com.apple.Notes"] },
      modules: [{ id: "todoist", enabled: true }, { id: "computer", enabled: true }],
    };
    const disabledCapabilitiesInfo: AppInfo = {
      ...baseInfo,
      capabilities: {
        modules: [],
        mcp: { state: "unsupported_dynamic_registration", note: "static" },
        shell: { warning: "" },
      } as unknown as CapabilityStatus,
      computer: { enabled: false, allowedBundleIds: [] },
      modules: [{ id: "todoist", enabled: false }, { id: "computer", enabled: false }],
    };
    const renderCapPane = (targetInfo: AppInfo) => renderToStaticMarkup(createElement(DashboardPane, {
      info: targetInfo, busy: false, sending: false, switchingThread: false, detailsOpen: true, detailTab: "settings",
      settingsRoute: "capabilities", pageStack: [], initialSettings: false, initialSettingsError: null, searchOpen: false,
      appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
      memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
      records: { status: "idle" }, recordDetail: { status: "idle" }, traceFocusTool: null,
      briefFeeds: offFeeds,
      workTasks: { tasks: [], task: null, loading: false, error: null, acting: false, select: noop } as never,
      taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
      threadDrafts: new Map(), pageTitle: "能力与通道", pageDescription: settingsCopy("capabilities").description,
      inspectorKey: "settings:capabilities", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
      runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshThreads: noop, refreshAutomation: noop } as never,
      setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop,
      setInput: noop, inputRef: { current: null }, openDetails: noop, openSettings: noop, goBack: noop,
      openTask: noop, openScheduledTasks: noop, composeTask: noop, applyTaskHandoff: noop, continueBrief: noop,
      selectConversation: async () => {}, newConversation: async () => {},
    }));
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const forbid = async () => { throw new Error("render must not invoke IPC"); };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        runloom: {
          telegramStatus: forbid,
          getComputerConnection: forbid,
          findComputerDrivers: forbid,
          checkComputerConnection: forbid,
          saveComputerConnection: forbid,
        },
      },
    });
    let capabilitiesHtml: string;
    let disabledCapabilitiesHtml: string;
    try {
      capabilitiesHtml = renderCapPane(capabilitiesInfo);
      disabledCapabilitiesHtml = renderCapPane(disabledCapabilitiesInfo);
    } finally {
      if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
      else Reflect.deleteProperty(globalThis, "window");
    }
    assert.doesNotMatch(capabilitiesHtml, /aria-label="连接状态摘要"/);
    const capStart = capabilitiesHtml.indexOf('<section class="capability-page" aria-label="能力开关">');
    const capEnd = capabilitiesHtml.indexOf('<details class="setting-block setting-fold">', capStart);
    assert.ok(capStart >= 0 && capEnd > capStart);
    const capSection = capabilitiesHtml.slice(capStart, capEnd);
    assert.doesNotMatch(capSection, /capability-technical/);
    assert.ok(capabilitiesHtml.indexOf('aria-label="Telegram 私聊入口"') >= 0);
    assert.ok(capabilitiesHtml.indexOf('aria-label="Telegram 私聊入口"') < capabilitiesHtml.indexOf('aria-label="能力开关"'));
    assert.match(capabilitiesHtml, /aria-label="静态 MCP 扩展"[\s\S]*mcp_docs__search/);
    assert.match(capabilitiesHtml, /aria-label="电脑控制连接"/);
    assert.match(capabilitiesHtml, /<details class="setting-block setting-fold"><summary>技能、命令配方与经验方法<\/summary>/);
    assert.doesNotMatch(disabledCapabilitiesHtml, /aria-label="连接状态摘要"|aria-label="电脑控制连接"|aria-label="静态 MCP 扩展"/);
    assert.match(disabledCapabilitiesHtml, /静态 MCP 扩展[\s\S]*未配置（由外部可信配置只读加载）/);
    assert.doesNotMatch(disabledCapabilitiesHtml, /class="capability-status"/);

    // SettingsGeneral renders compact 主对话模型 row with ModelPresetBadge when info has presets
    const generalWithModelHtml = renderToStaticMarkup(createElement(SettingsGeneral, {
      info: {
        ...baseInfo,
        models: {
          activePreset: "cc",
          presets: [{ id: "cc", label: "主力", provider: "command-code", modelId: "secret-model-id", contextWindowTokens: 128_000, thinking: "high", credential: "present" }],
        },
      },
      appearance: "dark",
      busy: false,
      onAppearance: noop,
    }));
    assert.match(generalWithModelHtml, /<strong>主对话模型<\/strong>[\s\S]*128K 窗口 · 思考：高[\s\S]*aria-label="主对话模型预设"/);
    assert.equal(generalWithModelHtml.includes("secret-model-id"), false);

    // MemoryPanel embeds MemorySetup only when memorySetupNeeded(info) is true
    const setupNeededHtml = renderToStaticMarkup(createElement(MemoryPanel, {
      info: { ...baseInfo, configPath: "/config/serika.json", memory: { enabled: true, autoConsolidate: false } },
      busy: false, memory: { enabled: true, autoConsolidate: false }, temporaryThread: false,
      libraryAvailable: true, controllerIdle: true, refreshToken: 0,
    }));
    assert.match(setupNeededHtml, /aria-label="日用记忆设置"/);
    const setupDoneHtml = renderToStaticMarkup(createElement(MemoryPanel, {
      info: { ...baseInfo, configPath: "/config/serika.json", memory: { enabled: true, autoConsolidate: true } },
      busy: false, memory: { enabled: true, autoConsolidate: true }, temporaryThread: false,
      libraryAvailable: true, controllerIdle: true, refreshToken: 0,
    }));
    assert.doesNotMatch(setupDoneHtml, /aria-label="日用记忆设置"/);
  });

  it("mounts a single unified CapabilitiesPanel on the capabilities settings route and handles module boundary cases", () => {
    const taskModules = [
      { id: "task", enabled: true },
      { id: "todoist", enabled: false },
      { id: "memory", enabled: true },
    ];

    const offFeeds: TodayBriefFeeds = {
      reminders: [], remindersState: "ready", inbox: [], inboxState: "ready",
      worker: { ok: true, registered: false, running: false, rssEnabled: false }, workerState: "ready",
    };
    const renderCapabilities = (info: AppInfo | null, busy = false) =>
      renderToStaticMarkup(createElement(DashboardPane, {
        info, busy, sending: false, switchingThread: false, detailsOpen: true, detailTab: "settings",
        settingsRoute: "capabilities", pageStack: [], initialSettings: false, initialSettingsError: null, searchOpen: false,
        appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
        memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
        records: { status: "idle" }, recordDetail: { status: "idle" }, traceFocusTool: null,
        briefFeeds: offFeeds,
        workTasks: { tasks: [], task: null, loading: false, error: null, acting: false, select: noop } as never,
        taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
        threadDrafts: new Map(), pageTitle: "能力与通道", pageDescription: settingsCopy("capabilities").description,
        inspectorKey: "settings:capabilities", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
        runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshThreads: noop, refreshAutomation: noop } as never,
        setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop,
        setInput: noop, inputRef: { current: null }, openDetails: noop, openSettings: noop, goBack: noop,
        openTask: noop, openScheduledTasks: noop, composeTask: noop, applyTaskHandoff: noop, continueBrief: noop,
        selectConversation: async () => {}, newConversation: async () => {},
      }));

    const baseInfo = {
      threadId: "thread_notif_check",
      directory: "/transcripts",
      configPath: "/config/serika.json",
      temporaryThread: false,
      temporaryDirectory: false,
      workspaceRoot: "/workspace",
      projectDirectory: "/workspace",
      authorizedDirectories: [{ path: "/workspace", access: "readwrite" }],
      modelAlias: "mock",
      tuiMode: true,
      commands: [],
      totalTimeoutMs: 120_000,
      shellTimeoutMs: 30_000,
      memory: { enabled: true, autoConsolidate: false },
      workTasks: true,
      computer: { enabled: false, allowedBundleIds: [] },
      modules: taskModules,
    } as AppInfo;

    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { runloom: { setModuleEnabled: async () => {} } },
    });
    try {
      const idleHtml = renderCapabilities(baseInfo, false);
      assert.equal(idleHtml.match(/aria-label="能力开关"/g)?.length, 1);
      assert.match(idleHtml, /aria-label="能力开关"[\s\S]*定时任务/);
      assert.match(idleHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="关闭定时任务"[^>]*>/);
      assert.doesNotMatch(idleHtml, /aria-label="关闭定时任务"[^>]*disabled=""/);

      const busyHtml = renderCapabilities(baseInfo, true);
      assert.match(busyHtml, /aria-label="能力开关"[\s\S]*当前正在处理，结束后才能更改能力/);
      assert.match(busyHtml, /aria-label="关闭定时任务"[^>]*disabled=""/);

      const missingModulesHtml = renderCapabilities({ ...baseInfo, modules: undefined }, false);
      assert.match(missingModulesHtml, /aria-label="能力开关"[\s\S]*未收到模块配置，请重新连接。/);

      const noInfoHtml = renderCapabilities(null, false);
      assert.doesNotMatch(noInfoHtml, /aria-label="能力开关"/);
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  it("summarizes tool call targets safely for settled headers and rejects malformed or sensitive inputs", () => {
    assert.equal(summarizeToolCallTarget("read_file", { path: "src/app.ts" }), "src/app.ts");
    assert.equal(summarizeToolCallTarget("write_file", { path: "docs/note.md" }), "docs/note.md");
    assert.equal(summarizeToolCallTarget("edit_file", { path: "apps/desktop/src/main.ts" }), "apps/desktop/src/main.ts");
    assert.equal(summarizeToolCallTarget("list_directory", { path: "." }), ".");
    assert.equal(summarizeToolCallTarget("search_files", { pattern: "TODO:" }), "TODO:");
    assert.equal(summarizeToolCallTarget("shell_exec", { command: "pnpm test\necho done" }), "pnpm test");
    assert.equal(summarizeToolCallTarget("shell_exec", { command: `${"😀".repeat(80)}` }), `${"😀".repeat(72)}…`);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "https://example.com/docs/guide?token=secret#top" }), "example.com/docs/guide");
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "http://example.com" }), "example.com/");
    assert.equal(summarizeToolCallTarget("web_search", { query: "Serika desktop UX" }), "Serika desktop UX");

    // Malformed / adversarial inputs must fail closed to null
    assert.equal(summarizeToolCallTarget("read_file", null), null);
    assert.equal(summarizeToolCallTarget("read_file", undefined), null);
    assert.equal(summarizeToolCallTarget("read_file", "src/app.ts"), null);
    assert.equal(summarizeToolCallTarget("read_file", ["src/app.ts"]), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: { nested: "src/app.ts" } }), null);
    assert.equal(summarizeToolCallTarget("search_files", { pattern: 42 }), null);
    assert.equal(summarizeToolCallTarget("shell_exec", { command: ["ls"] }), null);
    assert.equal(summarizeToolCallTarget("web_search", { query: "   " }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "src/a\u0000b.ts" }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "src/a\nb.ts" }), null);
    assert.equal(summarizeToolCallTarget("shell_exec", { command: "echo ok\u0000hidden" }), null);
    assert.equal(summarizeToolCallTarget("shell_exec", { command: "echo ok\rspoof" }), null);
    assert.equal(summarizeToolCallTarget("shell_exec", { command: "echo \u001b[31mhi" }), null);
    assert.equal(summarizeToolCallTarget("search_files", { pattern: "a".repeat(4_001) }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "/etc/passwd" }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "C:\\Windows\\win.ini" }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "../../secret.txt" }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "file:///etc/passwd" }), null);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "not-a-url" }), null);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "javascript:alert(1)" }), null);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "file:///etc/passwd" }), null);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "https://user:pass@example.com/private" }), null);
    assert.equal(summarizeToolCallTarget("read_file", { path: "docs/12345678-1234-1234-1234-123456789abc.md" }), null);
    assert.equal(summarizeToolCallTarget("shell_exec", { command: "cat revision 3" }), null);
    assert.equal(summarizeToolCallTarget("web_fetch", { url: "https://example.com/items/12345678-1234-1234-1234-123456789abc" }), null);
    assert.equal(summarizeToolCallTarget("unknown_tool", { path: "src/app.ts" }), null);

    // PersonalTool header renders safe settled target and omits unsafe settled targets
    const safeShellHtml = renderToStaticMarkup(createElement(PersonalTool, {
      row: { kind: "tool", key: "k1", toolCallId: "c1", toolName: "shell_exec", status: "ok", exitCode: 0, inputCommand: "pnpm build\necho after" },
    }));
    const safeSummary = safeShellHtml.split("</summary>")[0] ?? "";
    assert.match(safeSummary, /pnpm build/);
    assert.doesNotMatch(safeSummary, /echo after/);

    const unsafeShellHtml = renderToStaticMarkup(createElement(PersonalTool, {
      row: { kind: "tool", key: "k2", toolCallId: "c2", toolName: "shell_exec", status: "ok", exitCode: 0, inputCommand: "cat 12345678-1234-1234-1234-123456789abc" },
    }));
    const unsafeShellSummary = unsafeShellHtml.split("</summary>")[0] ?? "";
    assert.doesNotMatch(unsafeShellSummary, /12345678-1234-1234-1234-123456789abc|personal-tool-command/);

    const unsafeReadHtml = renderToStaticMarkup(createElement(PersonalTool, {
      row: { kind: "tool", key: "k3", toolCallId: "c3", toolName: "read_file", status: "failed", errorCode: "DENIED", inputPath: "/etc/passwd" },
    }));
    const unsafeReadSummary = unsafeReadHtml.split("</summary>")[0] ?? "";
    assert.doesNotMatch(unsafeReadSummary, /\/etc\/passwd|personal-tool-path/);
  });

  it("renders 30-day model call log summary safely across normal, missing-cache, and malformed inputs", () => {
    const populated: NonNullable<ContextDiagnostics["modelCallLogSummary"]> = {
      windowDays: 30,
      corruptFiles: 1,
      corruptLines: 2,
      totalCalls: 12,
      completedCalls: 10,
      failedCalls: 1,
      cancelledCalls: 1,
      inFlightCalls: 0,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 6_250,
      cacheWriteTokens: 500,
      cacheHitRatio: 0.625,
      byPurpose: {},
      prefixComparisons: 5,
      fullPrefixMatches: 3,
      firstChangedSegmentCounts: { "0:tools": 4, "1:system": 2, "2:user": 1, "3:assistant": 1 },
      firstOutputMs: { count: 10, p50: 420, p95: 1250 },
      firstVisibleTextMs: { count: 10, p50: 680, p95: 2100 },
    };
    const html = renderToStaticMarkup(createElement(ModelCallLogSummarySection, { summary: populated }));
    assert.match(html, /12 次/);
    assert.match(html, /完成 10 · 失败 1 · 取消 1/);
    assert.match(html, /62\.5%/);
    assert.match(html, /3 \/ 5 次完全一致（60\.0%）/);
    assert.match(html, /工具定义（第 1 段） 4 次/);
    assert.match(html, /系统提示（第 2 段） 2 次/);
    assert.match(html, /用户消息（第 3 段） 1 次/);
    assert.doesNotMatch(html, /0:tools|1:system|2:user|3:assistant/);
    assert.match(html, /P50 420 ms \/ P95 1\.25 s/);
    assert.match(html, /P50 680 ms \/ P95 2\.10 s/);
    assert.match(html, /检测到 1 个异常文件、2 条损坏调用记录，统计可能不完整。/);

    const noCacheHtml = renderToStaticMarkup(createElement(ModelCallLogSummarySection, {
      summary: { ...populated, corruptFiles: 0, corruptLines: 0, cacheHitRatio: null },
    }));
    assert.match(noCacheHtml, /暂无供应商缓存计数/);
    assert.doesNotMatch(noCacheHtml, /62\.5%|损坏调用记录|异常文件/);

    // Missing / null / malformed / NaN inputs must never crash or leak NaN
    for (const bad of [
      undefined,
      null,
      "corrupt",
      [],
      { totalCalls: Number.NaN },
      { totalCalls: Number.POSITIVE_INFINITY },
      { totalCalls: -3 },
    ]) {
      const badHtml = renderToStaticMarkup(createElement(ModelCallLogSummarySection, {
        summary: bad as ContextDiagnostics["modelCallLogSummary"],
      }));
      assert.doesNotMatch(badHtml, /NaN|Infinity|undefined|损坏调用记录/);
      assert.match(badHtml, /暂无近 30 天调用记录|调用统计格式异常/);
    }

    const nanFieldsHtml = renderToStaticMarkup(createElement(ModelCallLogSummarySection, {
      summary: {
        windowDays: Number.POSITIVE_INFINITY,
        corruptFiles: -1,
        corruptLines: Number.POSITIVE_INFINITY,
        totalCalls: 4,
        completedCalls: Number.NaN,
        failedCalls: -2,
        cancelledCalls: 0,
        inFlightCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRatio: 1.5,
        byPurpose: {},
        prefixComparisons: -1,
        fullPrefixMatches: Number.NaN,
        firstChangedSegmentCounts: { "0:tools": Number.NaN, "1:weird_key": -5 },
        firstOutputMs: { count: 1, p50: Number.POSITIVE_INFINITY, p95: -1 },
        firstVisibleTextMs: null,
      } as unknown as ContextDiagnostics["modelCallLogSummary"],
    }));
    assert.match(nanFieldsHtml, /4 次/);
    assert.match(nanFieldsHtml, /暂无供应商缓存计数/);
    assert.match(nanFieldsHtml, /暂无前缀对比记录/);
    assert.match(nanFieldsHtml, /暂无数据/);
    assert.doesNotMatch(nanFieldsHtml, /NaN|Infinity|损坏调用记录|常见变动段/);

    const protoKeysHtml = renderToStaticMarkup(createElement(ModelCallLogSummarySection, {
      summary: {
        ...populated,
        corruptFiles: 0,
        corruptLines: 0,
        cacheHitRatio: Number.POSITIVE_INFINITY,
        firstChangedSegmentCounts: { "0:constructor": 3, toString: 2 },
      },
    }));
    assert.match(protoKeysHtml, /暂无供应商缓存计数/);
    assert.match(protoKeysHtml, /其他片段（第 1 段） 3 次/);
    assert.match(protoKeysHtml, /其他片段 2 次/);
    assert.doesNotMatch(protoKeysHtml, /function|native code|constructor|toString|Infinity/);
  });

  it("shows the 文档库 / 正式记忆 switcher only when !managementOnly && libraryAvailable and preserves visited tab panels", () => {
    const baseProps = {
      memory: { enabled: true, autoConsolidate: true },
      temporaryThread: false,
      controllerIdle: true,
      refreshToken: 0,
    };
    const bothHtml = renderToStaticMarkup(createElement(MemoryPanel, { ...baseProps, libraryAvailable: true }));
    assert.match(bothHtml, /role="tablist"[^>]*aria-label="记忆视图"/);
    assert.match(bothHtml, /role="tab"[^>]*aria-selected="true"[^>]*aria-controls="[^"]*-library-panel"[^>]*>文档库<\/button>/);
    assert.match(bothHtml, /role="tab"[^>]*aria-selected="false"[^>]*aria-controls="[^"]*-formal-panel"[^>]*>正式记忆<\/button>/);
    assert.match(bothHtml, /role="tabpanel"[^>]*aria-labelledby="[^"]*-library-tab"[^>]*><div class="memory-library"/);
    assert.doesNotMatch(bothHtml, /hidden=""[^>]*><div class="memory-library"/);
    assert.doesNotMatch(bothHtml, /aria-labelledby="[^"]*-formal-tab"|class="formal-memories"/);

    const initialTabState = { tab: "library" as const, visitedLibrary: true, visitedFormal: false };
    const openedFormal = selectMemoryTab(initialTabState, "formal");
    assert.deepEqual(openedFormal, { tab: "formal", visitedLibrary: true, visitedFormal: true });
    const backToLibrary = selectMemoryTab(openedFormal, "library");
    assert.deepEqual(backToLibrary, { tab: "library", visitedLibrary: true, visitedFormal: true });

    const maintWithFailure: MemoryMaintenance = {
      stored: 3,
      disabled: 0,
      capacity: { entries: 512, bytes: 1024 * 1024 },
      consolidation: { enabled: true, state: "idle" },
      failures: [{
        version: 1,
        stage: "validate",
        code: "MEMORY_SOURCE_INVALID",
        message: "抽取来源越界",
        threadId: "t-1",
        projectId: "p-1",
        at: "2026-10-25T00:00:00Z",
      }],
    };
    const formalHtml = renderToStaticMarkup(createElement(MemoryPanel, {
      ...baseProps,
      libraryAvailable: true,
      initialTab: "formal",
      initialMaintenance: maintWithFailure,
    }));
    assert.match(formalHtml, /role="tab"[^>]*aria-selected="true"[^>]*aria-controls="[^"]*-formal-panel"[^>]*>正式记忆<\/button>/);
    assert.match(formalHtml, /class="formal-memories"/);
    assert.doesNotMatch(formalHtml, /class="memory-library"/);
    assert.equal((formalHtml.match(/class="memory-extraction-failures"/g) ?? []).length, 1);

    const disabledFormalHtml = renderToStaticMarkup(createElement(MemoryPanel, {
      ...baseProps,
      memory: { enabled: false, autoConsolidate: false },
      libraryAvailable: true,
      initialTab: "formal",
      initialMaintenance: maintWithFailure,
    }));
    assert.doesNotMatch(disabledFormalHtml, /memory-extraction-failures/);

    const mgmtHtml = renderToStaticMarkup(createElement(MemoryPanel, {
      ...baseProps,
      libraryAvailable: true,
      managementOnly: true,
      initialMaintenance: maintWithFailure,
    }));
    assert.doesNotMatch(mgmtHtml, /role="tablist"|记忆视图|文档库/);
    assert.match(mgmtHtml, /class="formal-memories"/);
    assert.equal((mgmtHtml.match(/class="memory-extraction-failures"/g) ?? []).length, 1);

    const unavailableHtml = renderToStaticMarkup(createElement(MemoryPanel, { ...baseProps, libraryAvailable: false }));
    assert.doesNotMatch(unavailableHtml, /role="tablist"|记忆视图|文档库/);
    assert.match(unavailableHtml, /需要更新 Serika 后才能使用记忆文件夹/);
  });

  it("ignores Ctrl+B and Ctrl+N inside editable fields while keeping Cmd shortcuts active", () => {
    const base = { altKey: false, shiftKey: false, metaKey: false, ctrlKey: false };
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "textarea" },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: "b", target }), null);
      assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: "N", target }), null);
      assert.equal(matchGlobalShortcut({ ...base, metaKey: true, key: "b", target }), "toggle-sidebar");
      assert.equal(matchGlobalShortcut({ ...base, metaKey: true, key: "n", target }), "new-chat");
      assert.equal(matchGlobalShortcut({ ...base, metaKey: true, key: ",", target }), "open-settings");
      assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: ",", target }), "open-settings");
    }
    const nonEditable = { tagName: "DIV", isContentEditable: false };
    assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: "b", target: nonEditable }), "toggle-sidebar");
    assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: "n", target: nonEditable }), "new-chat");
    assert.equal(matchGlobalShortcut({ ...base, ctrlKey: true, key: "b", target: null }), "toggle-sidebar");
  });

  it("opens a WorkTask card via onOpenTask without exposing raw UUIDs", () => {
    const uuid = "9f1c2a90-7b34-41d2-9abc-0d11e22f3344";
    const info = {
      threadId: "thread_hidden_today",
      workTasks: true,
      workspaceRoot: "/workspace",
      memory: { enabled: true, autoConsolidate: true },
      computer: { enabled: false, allowedBundleIds: [] },
      modules: [],
    } as unknown as AppInfo;
    const offFeeds: TodayBriefFeeds = {
      reminders: [], remindersState: "ready", inbox: [], inboxState: "ready",
      worker: { ok: true, registered: true, running: true, rssEnabled: false }, workerState: "ready",
    };
    const task = { ...mkTask(uuid, "验收报告", 8, "awaiting_acceptance"), threadId: "thread_hidden_today" };
    const brief = buildTodayBrief({ now: new Date("2026-10-08T01:00:00Z"), info, tasks: [task], tasksLoading: false, tasksError: null, feeds: offFeeds });
    const summaryCard = brief.sections[0]?.cards.find((item) => item.eyebrow === "当前任务");
    const directedCard = brief.sections[0]?.cards.find((item) => item.eyebrow === "待确认");
    assert.equal(summaryCard?.taskId, uuid);
    assert.equal(directedCard?.taskId, uuid);
    const card = directedCard;

    const selectedTaskIds: string[] = [];
    let openedDetail = 0;
    let openedScheduled = 0;
    const paneTree = DashboardPane({
      info, busy: false, sending: false, switchingThread: false, detailsOpen: false, detailTab: "tasks",
      settingsRoute: "general", pageStack: [], initialSettings: false, initialSettingsError: null, searchOpen: false,
      appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
      memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
      records: { status: "idle" }, recordDetail: { status: "idle" }, traceFocusTool: null,
      briefFeeds: offFeeds,
      workTasks: { tasks: [task], task: null, loading: false, error: null, acting: false, select: (id: string) => selectedTaskIds.push(id) } as never,
      taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
      threadDrafts: new Map(), pageTitle: "", pageDescription: "",
      inspectorKey: "tasks", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
      runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshThreads: noop, refreshAutomation: noop } as never,
      setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop,
      setInput: noop, inputRef: { current: null }, openDetails: noop, openSettings: noop, goBack: noop,
      openTask: () => { openedDetail += 1; }, openScheduledTasks: () => { openedScheduled += 1; }, composeTask: noop, applyTaskHandoff: noop, continueBrief: noop,
      selectConversation: async () => {}, newConversation: async () => {},
    });
    const findTodayPanel = (node: ReactNode): { props: TodayPanelProps } | null => {
      if (!isValidElement(node)) return null;
      if (node.type === TodayPanel) return { props: node.props as TodayPanelProps };
      const children = (node.props as { children?: ReactNode }).children;
      for (const child of Array.isArray(children) ? children : [children]) {
        const hit = findTodayPanel(child);
        if (hit) return hit;
      }
      return null;
    };
    const todayNode = findTodayPanel(paneTree);
    assert.equal(typeof todayNode?.props.onOpenTask, "function");
    todayNode!.props.onOpenTask!(uuid);
    assert.deepEqual(selectedTaskIds, [uuid]);
    assert.equal(openedDetail, 1);
    todayNode!.props.onAutomation();
    assert.equal(openedScheduled, 1);

    const todayHtml = renderToStaticMarkup(createElement(TodayPanel, {
      info, tasks: [task], tasksLoading: false, tasksError: null, feeds: offFeeds,
      now: new Date("2026-10-08T01:00:00Z"), onContinue: noop, onAutomation: noop, onOpenTask: noop,
    }));
    assert.match(todayHtml, /class="today-card-open"[^>]*><span>验收报告<\/span>/);
    assert.equal(todayHtml.includes(uuid), false);
    assert.equal(todayHtml.includes("thread_hidden_today"), false);

    const opened: string[] = [];
    const tree = TodayBriefCard({
      card: card!,
      continueDisabled: false,
      onContinue: noop,
      onOpenTask: (taskId) => opened.push(taskId),
    });
    const findOpenButton = (node: ReactNode): { props: { onClick?: () => void } } | null => {
      if (!isValidElement(node)) return null;
      const props = node.props as { className?: string; onClick?: () => void; children?: ReactNode };
      if (node.type === "button" && props.className === "today-card-open") return { props };
      const children = Array.isArray(props.children) ? props.children : [props.children];
      for (const child of children) {
        const hit = findOpenButton(child);
        if (hit) return hit;
      }
      return null;
    };
    const openBtn = findOpenButton(tree);
    assert.equal(typeof openBtn?.props.onClick, "function");
    openBtn!.props.onClick!();
    assert.deepEqual(opened, [uuid]);

    // Without onOpenTask, the card renders plain heading and no open button
    const readonlyTree = TodayBriefCard({ card: card!, continueDisabled: false, onContinue: noop });
    assert.equal(findOpenButton(readonlyTree), null);
  });

  it("summarizes cross-thread tasks in TodayPanel without leaking IDs and validates openTask target", () => {
    const threadA = "11111111-1111-4111-8111-111111111111";
    const threadB = "22222222-2222-4222-8222-222222222222";
    const taskB1 = "33333333-3333-4333-8333-333333333333";
    const taskB2 = "44444444-4444-4444-8444-444444444444";
    const info = {
      threadId: threadA, workTasks: true, workspaceRoot: "/workspace",
      memory: { enabled: true, autoConsolidate: true }, computer: { enabled: false, allowedBundleIds: [] }, modules: [],
    } as unknown as AppInfo;
    const offFeeds: TodayBriefFeeds = {
      reminders: [], remindersState: "ready", inbox: [], inboxState: "ready",
      worker: { ok: true, registered: true, running: true, rssEnabled: false }, workerState: "ready",
    };
    const tasks: WorkTask[] = [
      { ...mkTask(taskB1, "核对账单", 8, "needs_review"), threadId: threadB },
      { ...mkTask(taskB2, "确认交付", 8, "awaiting_acceptance"), threadId: threadB },
    ];
    const brief = buildTodayBrief({ now: new Date("2026-10-08T01:00:00Z"), info, tasks, tasksLoading: false, tasksError: null, feeds: offFeeds });
    const kpiCard = brief.sections[0]?.cards.find((c) => c.body.kind === "kpis");
    assert.ok(kpiCard && kpiCard.body.kind === "kpis");
    assert.equal(kpiCard.body.notes.includes("含其他对话中的 2 项待处理任务。"), true);
    assert.equal(kpiCard.body.notes.some((n) => n.includes("仅当前会话")), false);
    const otherCards = brief.sections[0]?.cards.filter((c) => c.eyebrow === "待确认 · 其他对话") ?? [];
    assert.equal(otherCards.length, 2);
    assert.equal(otherCards.every((c) => c.actions.every((a) => a.target.threadId === threadB)), true);

    const sameOnly = buildTodayBrief({
      now: new Date("2026-10-08T01:00:00Z"), info,
      tasks: [{ ...mkTask(taskB1, "当前对话任务", 8, "paused"), threadId: threadA }],
      tasksLoading: false, tasksError: null, feeds: offFeeds,
    });
    const sameKpi = sameOnly.sections[0]?.cards.find((c) => c.body.kind === "kpis");
    assert.ok(sameKpi && sameKpi.body.kind === "kpis");
    assert.equal(sameKpi.body.notes.includes("已汇总当前工作区全部对话的任务。"), true);

    const todayHtml = renderToStaticMarkup(createElement(TodayPanel, {
      info, tasks, tasksLoading: false, tasksError: null, feeds: offFeeds,
      now: new Date("2026-10-08T01:00:00Z"), onContinue: noop, onAutomation: noop, onOpenTask: noop,
    }));
    assert.match(todayHtml, /待确认 · 其他对话/);
    for (const rawId of [threadA, threadB, taskB1, taskB2]) assert.equal(todayHtml.includes(rawId), false);

    const continued: BriefContinueTarget[] = [];
    const paneTree = DashboardPane({
      info, busy: false, sending: false, switchingThread: false, detailsOpen: false, detailTab: "tasks",
      settingsRoute: "general", pageStack: [], initialSettings: false, initialSettingsError: null, searchOpen: false,
      appearance: "light", onAppearance: noop, output: "", showOutput: false, setShowOutput: noop,
      memoryRefresh: 0, contextRefresh: 0, automationRefresh: 0,
      records: { status: "idle" }, recordDetail: { status: "idle" }, traceFocusTool: null,
      briefFeeds: offFeeds,
      workTasks: { tasks, task: null, loading: false, error: null, acting: false, select: noop } as never,
      taskDraft: "", taskFocused: false, setTaskFocused: noop, createTaskRequest: 0, scheduledRequest: 0, taskResultFocus: null,
      threadDrafts: new Map(), pageTitle: "", pageDescription: "",
      inspectorKey: "tasks", inspectorScroll: { current: null }, inspectorPositions: { current: new Map() },
      runtime: { openRecord: async () => {}, closeRecord: noop, reloadOpenRecords: async () => {}, refreshThreads: noop, refreshAutomation: noop } as never,
      setDetailsOpen: noop, setMobileDashboard: noop, setSearchOpen: noop, setError: noop,
      setInput: noop, inputRef: { current: null }, openDetails: noop, openSettings: noop, goBack: noop,
      openTask: noop, openScheduledTasks: noop, composeTask: noop, applyTaskHandoff: noop,
      continueBrief: (target) => continued.push(target),
      selectConversation: async () => {}, newConversation: async () => {},
    });
    const findTodayPanel = (node: ReactNode): { props: TodayPanelProps } | null => {
      if (!isValidElement(node)) return null;
      if (node.type === TodayPanel) return { props: node.props as TodayPanelProps };
      const children = (node.props as { children?: ReactNode }).children;
      for (const child of Array.isArray(children) ? children : [children]) {
        const hit = findTodayPanel(child);
        if (hit) return hit;
      }
      return null;
    };
    findTodayPanel(paneTree)!.props.onOpenTask!(taskB1);
    assert.deepEqual(continued, [{ kind: "task", threadId: threadB, taskId: taskB1, compose: false, draft: "", openTask: true }]);

    assert.deepEqual(
      briefContinueTarget({ kind: "task", threadId: threadB, taskId: taskB1, compose: false, draft: "", openTask: true }),
      { kind: "task", threadId: threadB, taskId: taskB1, compose: false, draft: "", openTask: true },
    );
    assert.equal(briefContinueTarget({ kind: "task", threadId: threadB, taskId: taskB1, compose: false, draft: "", openTask: "yes" }), null);
    assert.equal(planBriefContinue({ kind: "task", threadId: threadB, taskId: taskB1, compose: false, draft: "", openTask: true }).selectTaskId, taskB1);
  });

  it("propagates matchedMessageId only for message hits and matches turns without prefix collision", () => {
    const msgId = "msg-target-1";
    const inspected = inspectMessageSearch([
      { threadId: "t-msg", transcriptDirectory: "/t", title: "甲", messageCount: 2, preview: "找到目标", matchesQuery: true, matchedMessageId: msgId },
      { threadId: "t-draft", transcriptDirectory: "/t", title: "乙", messageCount: 1, matchesQuery: false, matchedMessageId: "should-not-pass" },
      { threadId: "t-empty-id", transcriptDirectory: "/t", title: "丙", messageCount: 1, preview: "找到目标", matchesQuery: true, matchedMessageId: "" },
    ], "目标", new Map([["t-draft", "目标草稿"]]));
    assert.deepEqual(inspected.hits.map((h) => h.messageId), [msgId, undefined, undefined]);
    const html = renderToStaticMarkup(createElement(SearchResults, { hits: inspected.hits, notice: "none", index: 0, filter: "message" }));
    assert.equal(html.includes(msgId), false);

    const turns = conversationTurns([
      { kind: "text", key: "h:msg-10:text:0", role: "user", text: "collision", committed: true },
      { kind: "tool", key: "h:msg-1:call-1", toolCallId: "call-1", runId: "r1", toolName: "read_file", status: "ok" },
      { kind: "text", key: "h:msg-2:text:0", role: "assistant", text: "final", committed: true },
      { kind: "text", key: "h:msg-3:text:0", role: "user", text: "next", committed: true },
    ], false);
    assert.equal(turnContainsMessage(turns[0]!, "msg-1"), true);
    assert.equal(turnContainsMessage(turns[0]!, "msg-10"), true);
    assert.equal(turnContainsMessage(turns[1]!, "msg-1"), false);
    assert.equal(turnContainsMessage(turns[1]!, "msg-3"), true);
    assert.equal(turnContainsMessage(turns[0]!, ""), false);
    assert.equal(turnContainsMessage(turns[0]!, undefined as never), false);
    const onlyTen = conversationTurns([{ kind: "text", key: "h:msg-10:text:0", role: "user", text: "ten", committed: true }], false);
    assert.equal(turnContainsMessage(onlyTen[0]!, "msg-1"), false);
    assert.equal(turnContainsMessage(onlyTen[0]!, "msg-10"), true);
  });
});
