import { Search, Settings2 } from "lucide-react";
import type { MutableRefObject, RefObject } from "react";
import { createTaskNoticeDismissals, type AppInfo } from "../../../shared/ui-contract.js";
import { commandError, HomeBody, Identity, type BriefContinueTarget, type RuntimeStore } from "./runtime-store.js";
import { MemoryPanel, MemorySetup } from "../formal-memories.js";
import type { homeView as toHomeView } from "../home-view.js";
import { Icon } from "../icons.js";
import {
  AutonomySetting, CapabilitiesPanel, ComputerConnectionSetting, ContextPanel, DirectorySettings,
  HerdrTargetSetting, McpStatusPanel, modulesForSettingsRoute, NavigationRow, ProjectSelection,
  RowGroup, SettingsAbout, SettingsFrame, SettingsGeneral, SettingsHome, SettingsNotifications,
  SettingsShortcuts, TelegramPanel, type SettingsListTarget, type SettingsRoute,
} from "../personal/settings.js";
import { TasksHome, ThreadsPanel, type TaskComposerHandoff } from "../personal/tasks-page.js";
import { dashboardTabForDetail, detailBackTarget, PageHeader, TodayPanel, type TodayBriefFeeds } from "../personal/today.js";
import { RecordsPanel, type RecordDetailState, type RecordsState } from "../records.js";
import { AutomationPanel, PomodoroPanel, RssPanel, SkillsPanel } from "../skills-panel.js";
import { RemindersPanel, TaskInbox, WorkTasksPanel, type useWorkTasks } from "../work-tasks.js";

export const PAGE_TITLES = {
  threads: "全部对话", tasks: "任务", reminders: "提醒", arrangements: "定时安排与订阅",
  home: "工作区", records: "执行记录", memory: "记忆", pomodoro: "番茄钟", settings: "设置",
} as const;

export const PAGE_DESCRIPTIONS = {
  threads: "继续之前的对话，或开始一段新对话。",
  tasks: "把需要执行和验收的事放在这里；普通聊天不用创建任务。",
  reminders: "查看已经设好的提醒，以及刚刚触发的结果。",
  arrangements: "按时间执行的安排和订阅来源；排期不等于已经执行。",
  home: "查看保存的进度、订阅和当前配置。提醒列表在「提醒」。",
  records: "核对每次执行的工具结果，区分完成、失败和未知效果。",
  memory: "已经记住的偏好、项目和工作。",
  pomodoro: "专注计时，直接操作，不必发消息。",
  settings: "外观、偏好和应用信息",
} as const;

export type DetailTab = keyof typeof PAGE_TITLES;

export interface DashboardPaneProps {
  readonly info: AppInfo | null;
  readonly busy: boolean;
  readonly sending: boolean;
  readonly switchingThread: boolean;
  readonly detailsOpen: boolean;
  readonly detailTab: DetailTab;
  readonly settingsRoute: SettingsRoute;
  readonly initialSettings: false | "modules" | "context" | "directories" | "models";
  readonly initialSettingsError: string | null;
  readonly searchOpen: boolean;
  readonly appearance: "dark" | "light";
  readonly onAppearance: () => void;
  readonly output: string;
  readonly showOutput: boolean;
  readonly setShowOutput: (fn: (v: boolean) => boolean) => void;
  readonly memoryRefresh: number;
  readonly contextRefresh: number;
  readonly automationRefresh: number;
  readonly records: RecordsState;
  readonly recordDetail: RecordDetailState;
  readonly traceFocusTool: string | null;
  readonly homeView: ReturnType<typeof toHomeView>;
  readonly briefFeeds: TodayBriefFeeds;
  readonly workTasks: ReturnType<typeof useWorkTasks>;
  readonly taskDraft: string;
  readonly taskFocused: boolean;
  readonly setTaskFocused: (v: boolean) => void;
  readonly createTaskRequest: number;
  readonly taskResultFocus: { taskId: string; workspaceRoot: string; sequence: number } | null;
  readonly threadDrafts: Map<string, string>;
  readonly pageTitle: string;
  readonly pageDescription: string;
  readonly inspectorKey: string;
  readonly inspectorScroll: RefObject<HTMLDivElement | null>;
  readonly inspectorPositions: MutableRefObject<Map<string, number>>;
  readonly runtime: RuntimeStore;
  readonly setDetailsOpen: (v: boolean) => void;
  readonly setDetailTab: (tab: DetailTab) => void;
  readonly setMobileDashboard: (v: boolean) => void;
  readonly setSearchOpen: (v: boolean) => void;
  readonly setError: (message: string | null) => void;
  readonly setInput: (text: string) => void;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly openDetails: (tab: DetailTab) => void;
  readonly openSettings: (route: SettingsListTarget) => void;
  readonly backSettings: () => void;
  readonly openMemory: () => void;
  readonly openTask: () => void;
  readonly composeTask: () => void;
  readonly applyTaskHandoff: (handoff: TaskComposerHandoff) => void;
  readonly continueBrief: (target: BriefContinueTarget) => void;
  readonly selectConversation: (id: string) => Promise<void>;
  readonly newConversation: (chatDraft?: string) => Promise<void>;
}

export function DashboardPane(p: DashboardPaneProps) {
  const { info, busy, sending, switchingThread, detailsOpen, detailTab, settingsRoute, workTasks, runtime, setError, recordDetail } = p;
  const openRun = (runId: string, errText?: string) => {
    p.openDetails("records");
    const promise = runtime.openRecord(runId);
    if (errText) void promise.catch(() => setError(errText));
    else void promise;
  };
  return <section className="personal-dashboard" aria-label="手札与个人助手">
    <header className="personal-dashboard-header">
      <button className="personal-mobile-back" type="button" onClick={() => p.setMobileDashboard(false)}><Icon name="chevron" size={14} style={{ transform: "rotate(180deg)" }} />对话</button>
      <nav className="personal-segments" aria-label="个人助手页面">
        {(["手札", "任务", "记忆"] as const).map((tab) => <button type="button" key={tab} aria-current={(detailsOpen ? dashboardTabForDetail(detailTab) : "手札") === tab ? "page" : undefined} onClick={() => {
          if (tab === "手札") {
            p.setDetailsOpen(false);
            p.setMobileDashboard(true);
          } else if (tab === "任务") {
            p.setTaskFocused(false);
            p.openDetails("tasks");
          } else {
            p.openMemory();
          }
        }}>{tab}</button>)}
      </nav>
      <div className="personal-dashboard-actions">
        <button type="button" className="personal-circle" aria-label="搜索" title="搜索" aria-expanded={p.searchOpen} onClick={() => p.setSearchOpen(true)}><Search size={18} /></button>
        <button type="button" className="personal-circle" aria-label="设置" title="设置" aria-current={detailsOpen && dashboardTabForDetail(detailTab) === "设置" ? "page" : undefined} onClick={() => p.openSettings("home")}><Settings2 size={18} /></button>
      </div>
    </header>
    <div className="personal-today-scroll" hidden={detailsOpen}>
      <TodayPanel
        info={info} tasks={workTasks.tasks} tasksLoading={workTasks.loading} tasksError={workTasks.error}
        feeds={p.briefFeeds} continueDisabled={sending || switchingThread || info === null}
        onContinue={p.continueBrief} onBackgroundSettings={() => p.openSettings("notifications")}
        onPomodoro={() => p.openDetails("pomodoro")} onAutomation={() => p.openDetails("reminders")}
      />
    </div>
    <section className="inspector" hidden={!detailsOpen} aria-label={p.pageTitle}>
      {detailTab === "tasks" || detailTab === "settings" || detailTab === "memory" ? null : <PageHeader title={p.pageTitle} description={p.pageDescription} back={detailBackTarget(detailTab) === "reminders"
        ? { label: "返回提醒", onBack: () => p.setDetailTab("reminders") }
        : { label: "回到手札", onBack: () => {
          p.setDetailsOpen(false);
          p.setMobileDashboard(false);
        } }} />}
      <div className="inspector-pane" ref={p.inspectorScroll} onScroll={() => {
        if (p.inspectorScroll.current) p.inspectorPositions.current.set(p.inspectorKey, p.inspectorScroll.current.scrollTop);
      }}>
        {detailTab === "threads" && info ? <ThreadsPanel info={info} drafts={p.threadDrafts} busy={busy || switchingThread} onSelect={p.selectConversation} onCreate={() => p.newConversation()} onChanged={runtime.refreshThreads} /> : null}
        <div hidden={detailTab !== "tasks"}>
          <TasksHome
            tasksEnabled={info?.workTasks === true} tasks={workTasks.tasks} selected={workTasks.task} loading={workTasks.loading} error={workTasks.error}
            busy={busy || sending || switchingThread || workTasks.acting} acting={workTasks.acting} focused={p.taskFocused} workspaceReady={!!info?.workspaceRoot}
            refreshToken={p.automationRefresh} identity={`${info?.configPath ?? ""}:${info?.workspaceRoot ?? ""}`} formRequest={p.createTaskRequest}
            onSelect={workTasks.select} onCreate={(handoff) => {
              if (handoff.purpose === "arrangement" || handoff.mode === "chat") void p.newConversation(handoff.text);
            }} onContinue={p.applyTaskHandoff} onOpenArrangements={() => p.openDetails("arrangements")}
            advancedForm={<WorkTasksPanel view={workTasks} createRequest={p.createTaskRequest} initialGoal={p.taskDraft} focused={false} onCompose={p.composeTask} onCreated={() => {
              p.setDetailsOpen(false);
              p.setMobileDashboard(false);
              p.setTaskFocused(true);
            }} onRun={(runId) => openRun(runId, "执行回执读取失败")} />}
            advancedDetail={<WorkTasksPanel view={workTasks} focused={true} onCompose={p.composeTask} onRun={(runId) => openRun(runId, "执行回执读取失败")} />}
          />
        </div>
        <div hidden={detailTab !== "arrangements"}>
          {detailTab === "arrangements" && info ? <>
            <AutomationPanel busy={busy} identity={`${info.workspaceRoot}:${info.threadId}`} refreshSequence={p.automationRefresh} onRun={(runId) => openRun(runId)} />
            <RssPanel key={info.workspaceRoot ?? "no-workspace"} showInbox={false} enabled={!!info.workspaceRoot && info.modules?.some((m) => m.id === "task" && m.enabled) === true} busy={busy} />
          </> : null}
        </div>
        <div hidden={detailTab !== "reminders"}>
          <RemindersPanel enabled={!!info?.workspaceRoot} busy={busy} identity={`${info?.configPath ?? ""}:${info?.workspaceRoot ?? ""}`} refreshSequence={p.automationRefresh} />
          {info ? <RowGroup><NavigationRow title="定时安排与订阅" description="按时间执行的安排、订阅来源和后台登记状态。" onOpen={() => p.openDetails("arrangements")} /></RowGroup> : null}
          <TaskInbox key={`${info?.configPath}:${info?.workspaceRoot}`} enabled={!!info?.workspaceRoot} canAcknowledge={info?.modules?.some((m) => m.id === "task" && m.enabled) === true} busy={busy} onResultsRead={() => runtime.refreshAutomation()} onResultOpened={(task) => {
            if (info?.workspaceRoot) createTaskNoticeDismissals(window.localStorage, info.workspaceRoot).dismiss(task);
          }} focus={p.taskResultFocus?.workspaceRoot === info?.workspaceRoot ? p.taskResultFocus : null} />
        </div>
        <div hidden={detailTab !== "settings"}>
          <SettingsFrame route={settingsRoute} onBack={p.backSettings}>
            {settingsRoute === "home" ? <SettingsHome info={info} busy={busy} onOpen={p.openSettings} /> : null}
            {settingsRoute === "connectors" && info ? <><CapabilitiesPanel info={info} modules={modulesForSettingsRoute("connectors", info.modules)} busy={busy} /><McpStatusPanel info={info} /></> : null}
            {settingsRoute === "files" && info ? <><DirectorySettings key={JSON.stringify(info.authorizedDirectories)} info={info} busy={busy} /><CapabilitiesPanel info={info} modules={modulesForSettingsRoute("files", info.modules)} busy={busy} initialError={p.initialSettings === "directories" ? p.initialSettingsError : null} /></> : null}
            {settingsRoute === "devices" && info ? <><ComputerConnectionSetting info={info} busy={busy} /><CapabilitiesPanel info={info} modules={modulesForSettingsRoute("devices", info.modules)} busy={busy} /></> : null}
            {settingsRoute === "shell" && info ? <><AutonomySetting info={info} busy={busy} />{info.modules?.some((m) => m.id === "terminal" && m.enabled) ? <HerdrTargetSetting key={JSON.stringify(info.terminalTarget ?? null)} info={info} busy={busy} /> : null}<CapabilitiesPanel info={info} modules={modulesForSettingsRoute("shell", info.modules)} busy={busy} /></> : null}
            {settingsRoute === "skills" && info ? <SkillsPanel busy={busy} identity={`${info.workspaceRoot}:${info.threadId}`} refreshSequence={p.automationRefresh} onUseRecipe={(text) => void p.newConversation(text)} /> : null}
            {settingsRoute === "channels" ? <TelegramPanel busy={busy} /> : null}
            {settingsRoute === "memory" && info ? <><MemorySetup info={info} busy={busy} /><CapabilitiesPanel info={info} modules={modulesForSettingsRoute("memory", info.modules)} busy={busy} /><details className="card"><summary>管理记录</summary><MemoryPanel key={`management:${info.workspaceRoot}:${info.threadId}`} managementOnly memory={info.memory} temporaryThread={info.temporaryThread} threadId={info.threadId} controllerIdle={!busy} refreshToken={p.memoryRefresh} /></details></> : null}
            {settingsRoute === "advanced" && info ? <>
              <ProjectSelection key={info.project?.id ?? "none"} info={info} busy={busy} />
              <CapabilitiesPanel info={info} modules={modulesForSettingsRoute("advanced", info.modules)} busy={busy} initialError={p.initialSettings === "modules" ? p.initialSettingsError : null} />
              <RowGroup>
                <NavigationRow title="上下文与压缩" description="查看长对话预算和压缩状态。" onOpen={() => p.openSettings("context")} />
                <NavigationRow title="执行记录与用量" description="核对工具回执、未知效果和模型调用。" onOpen={() => p.openSettings("records")} />
                <NavigationRow title="对话与历史" description="查找、登记或恢复当前工作区的旧对话。" onOpen={() => p.openDetails("threads")} />
              </RowGroup>
              <details className="card"><summary>命令与诊断</summary><div className="serika-command-list">{info.commands.map((name) => <button type="button" className="ghost" key={name} disabled={busy} onClick={() => {
                p.setInput(`/${name} `);
                p.inputRef.current?.focus();
              }}>/{name}</button>)}</div><button type="button" className="ghost" onClick={() => p.setShowOutput((v) => !v)}>{p.showOutput ? "隐藏系统输出" : "查看系统输出"}</button></details>
              <section className="setting-block" aria-label="数据与配置位置">
                <strong>数据与配置位置</strong>
                <Identity info={info} />
                <dl className="session-facts"><dt>配置</dt><dd>{info.configPath ?? "未指定"}</dd><dt>工作区</dt><dd>{info.workspaceRoot ?? "未配置"}</dd><dt>对话记录</dt><dd>{info.directory}</dd></dl>
              </section>
              <details className="card"><summary>已保存的项目进度</summary><button className="btn-secondary" disabled={busy} onClick={() => void window.runloom.home().then((res) => {
                if (!res.ok) setError(commandError(res));
              }).catch(() => setError("概览读取失败"))}>刷新</button><HomeBody view={p.homeView} /></details>
            </> : null}
            {settingsRoute === "general" ? <SettingsGeneral info={info} appearance={p.appearance} busy={busy} onAppearance={p.onAppearance} /> : null}
            {settingsRoute === "notifications" ? <SettingsNotifications enabled={info?.modules?.some((m) => m.id === "task" && m.enabled) === true} busy={busy} /> : null}
            {settingsRoute === "shortcuts" ? <SettingsShortcuts /> : null}
            {settingsRoute === "about" && info ? <SettingsAbout info={info} busy={busy} /> : null}
            {settingsRoute === "context" && info ? <ContextPanel controllerIdle={!busy} refreshToken={p.contextRefresh} initialError={p.initialSettings === "context" ? p.initialSettingsError : null} /> : null}
          </SettingsFrame>
        </div>
        <div hidden={detailTab !== "records"}>
          {recordDetail.status === "ready" && recordDetail.run.workTaskId && workTasks.tasks.some((t) => t.id === recordDetail.run.workTaskId) ? <button className="ghost" onClick={() => {
            if (recordDetail.run.workTaskId) workTasks.select(recordDetail.run.workTaskId);
            p.openTask();
          }}>回到工作任务</button> : null}
          <RecordsPanel records={p.records} detail={p.recordDetail} focusTool={p.traceFocusTool} onBack={runtime.closeRecord} onRefresh={() => void runtime.reloadOpenRecords().catch(() => setError("执行记录读取失败"))} onOpen={(runId) => void runtime.openRecord(runId).catch(() => setError("执行回执读取失败"))} />
        </div>
        <div hidden={detailTab !== "memory"}>
          {info ? <MemoryPanel key={`${info.workspaceRoot}:${info.threadId}`} memory={info.memory} temporaryThread={info.temporaryThread} libraryAvailable={info.memoryLibrary === true} onManage={() => p.openSettings("memory")} threadId={info.threadId} controllerIdle={!busy} refreshToken={p.memoryRefresh} /> : null}
        </div>
        <div hidden={detailTab !== "pomodoro"}>{info ? (info.pomodoroControls === true ? <PomodoroPanel enabled={info.commands.includes("pomodoro")} busy={busy} output={p.output} /> : <p role="status">当前助手宿主仍是旧版本，请加载新版本后使用番茄钟。</p>) : null}</div>
      </div>
    </section>
  </section>;
}
