import type { AutomationScheduleAction } from "@serika/assistant";
import { reminderWhen } from "@serika/assistant/browser";
import { Clock, Plus } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { formatRecordTime } from "../../../shared/execution-records.js";
import { humanFacingTitle, type AppInfo, type ThreadSummary } from "../../../shared/ui-contract.js";
import { workTaskPhase, type WorkTask } from "../../../shared/work-tasks.js";
import { localWhen, reminderClock, reminderRows, scheduleStatusLabel, type ReminderDisplayRow, type ReminderSpeechClock } from "../reminder-copy.js";
import { taskActions, taskNextAction, taskStatusLabels, taskVerificationSummary } from "../work-tasks.js";
import { EntryCardContent, PageHeader } from "./today.js";

export function visibleThreads(threads: readonly ThreadSummary[], currentId: string, drafts: ReadonlyMap<string, string> = new Map(), showEmpty = false): ThreadSummary[] {
  return [...threads].reverse()
    .filter((thread) => showEmpty || thread.threadId === currentId || drafts.has(thread.threadId) || thread.emptyVerified !== true || !!thread.error)
    .sort((a, b) => {
      if (a.threadId === b.threadId) return 0;
      if (a.threadId === currentId) return -1;
      if (b.threadId === currentId) return 1;
      return (Date.parse(b.activityAt ?? b.savedAt ?? "") || 0) - (Date.parse(a.activityAt ?? a.savedAt ?? "") || 0);
    });
}

export function threadTitle(thread: ThreadSummary, draft?: string): string {
  const draftTitle = thread.emptyVerified && draft ? draft.replace(/\s+/g, " ").trim().slice(0, 48) : "";
  return humanFacingTitle(draftTitle || thread.title, "当前对话");
}

export function ThreadsPanel({ info, busy, onSelect, onChanged, drafts = new Map() }: {
  info: AppInfo; busy: boolean; onSelect?: (id: string) => Promise<void>;
  onCreate?: () => Promise<void>; onChanged?: () => void; drafts?: ReadonlyMap<string, string>;
}) {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [showEmpty, setShowEmpty] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const refresh = async () => {
    setRefreshToken((value) => value + 1);
    onChanged?.();
  };
  useEffect(() => {
    let active = true;
    setLoading(true);
    const timer = setTimeout(() => {
      void window.runloom.listThreads(query)
        .then((result) => {
          if (!active) return;
          setThreads(result);
          setError("");
        })
        .catch((cause) => { if (active) setError(String(cause)); })
        .finally(() => { if (active) setLoading(false); });
    }, query ? 180 : 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, refreshToken]);
  const act = async (operation: () => Promise<void>) => {
    if (busy || working) return;
    setWorking(true);
    setError("");
    try {
      await operation();
      await refresh();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setWorking(false);
    }
  };
  const matched = query.trim()
    ? threads.filter((thread) => thread.matchesQuery || thread.error || drafts.get(thread.threadId)?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    : threads;
  const shown = visibleThreads(matched, info.threadId, drafts, showEmpty);
  return <section className="thread-list">
    <div className="thread-search"><label htmlFor="conversation-search">搜索对话</label><input id="conversation-search" type="search" autoComplete="off" maxLength={200} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="输入聊过的内容或任务关键词" /><button className="ghost" disabled={working || loading} onClick={() => void refresh()}>刷新</button></div>
    {info.identitySource === "explicit" ? <p className="hint">这次启动使用了环境变量指定的会话。移除 RUNLOOM_THREAD / RUNLOOM_TRANSCRIPTS 覆盖后，才按列表里的选择启动。</p> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
    <p className="thread-list-caption">{query ? "搜索当前工作区已登记的完整对话正文和任务目标" : "最近使用的对话"}{busy ? " · 当前处理结束后可切换" : ""}</p>
    {loading ? <p role="status" className="hint">{query ? "正在搜索…" : "正在读取对话…"}</p> : !error && shown.length === 0 ? <p role="status" className="thread-empty">{query ? "没有匹配的对话，试试另一关键词。" : "还没有聊过的内容。回到对话，直接说你想完成什么。"}</p> : null}
    {!loading && !error ? shown.map((thread) => {
      const current = thread.threadId === info.threadId;
      const title = threadTitle(thread, drafts.get(thread.threadId));
      return <article className={`conversation-list-item${current ? " current" : ""}`} key={thread.threadId}>
        <button className="conversation-list-open" disabled={(busy && !(current && onSelect)) || working || !!thread.error} aria-label={`${current ? "回到当前对话" : "打开对话"}：${title}`} onClick={() => current && onSelect ? void onSelect(thread.threadId) : void act(() => onSelect ? onSelect(thread.threadId) : window.runloom.selectThread(thread.threadId))}>
          <span className="conversation-list-heading"><strong>{title}</strong><small>{thread.activityAt || thread.savedAt ? formatRecordTime(thread.activityAt ?? thread.savedAt!) : ""}</small></span>
          <span className="conversation-list-preview">{thread.error ? "记录暂不可读，请查看详情" : drafts.has(thread.threadId) ? `草稿：${drafts.get(thread.threadId)}` : thread.preview || (thread.taskCount ? "已创建工作任务，打开后查看下一步" : thread.runCount ? "有执行记录，打开后查看结果" : "尚未发送消息")}</span>
          <span className="conversation-list-tags">{current ? <span className="conversation-tag current">当前对话</span> : null}{drafts.has(thread.threadId) ? <span className="conversation-tag draft">未发送草稿</span> : null}{thread.taskCount ? <span className="conversation-tag">{thread.taskCount} 项工作任务</span> : null}</span>
        </button>
        <details className="conversation-list-details"><summary aria-label={`记录详情：${thread.title}`}>记录详情</summary><p>{title}</p>{thread.error ? <p role="alert" className="error">{thread.error}</p> : null}<p className="hint">{thread.messageCount ?? "未知"} 条已保存消息 · {thread.runCount ?? "未知"} 条执行记录</p><code>{thread.transcriptDirectory}</code><p className="hint">Thread：{thread.threadId}</p></details>
      </article>;
    }) : null}
    {!query ? <label className="thread-empty-toggle"><input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />显示未使用的对话（不删除记录）</label> : null}
    <details className="history-registration"><summary>工作区与启动配置</summary><p className="hint">只搜索当前工作区已登记的内容，不扫描其他目录。</p><code>{info.workspaceRoot ?? "未配置工作区"}</code><p className="hint">{info.entryMode === "test" ? "隔离测试入口" : "日用入口"}</p></details>
  </section>;
}

const TASK_DAY_BUCKETS = ["今天", "昨天", "近 7 天", "即将", "更早", "时间未定"] as const;
type TaskDayBucket = (typeof TASK_DAY_BUCKETS)[number];

export const TASK_EXAMPLE_PROMPTS = [
  { label: "整理一份说明", prompt: "帮我把这件事整理成一份可核对的说明。先确认材料和要交到哪里。确认之前不要执行。" },
  { label: "把一个问题查清楚", prompt: "帮我把这个问题查清楚，并记下带来源的结论。先确认范围。确认之前不要执行。" },
] as const;

const CONFIRM_BEFORE_SAVE = "先跟我确认时间和内容。确认保存之前，不要说已经设好。";

export const SCHEDULE_TEMPLATES = [
  { id: "morning-brief", title: "每日优先事项简报", blurb: "每天早上从日程、待办和消息里整理最重要的几件事。", prompt: `请帮我设一个每天早上的优先事项简报：从日程、待办和消息里整理最重要的几件事。${CONFIRM_BEFORE_SAVE}` },
  { id: "mail-digest", title: "邮件今日速览", blurb: "把新邮件按需要回复、需要行动、等待结果和仅供了解分类。", prompt: `请帮我设一个邮件今日速览：把新邮件按需要回复、需要行动、等待结果和仅供了解分类。${CONFIRM_BEFORE_SAVE}` },
  { id: "reply-check", title: "待回复事项检查", blurb: "找出邮件和消息里仍需要你回复、确认或补材料的对话。", prompt: `请帮我设一个待回复事项检查：找出邮件和消息里仍需要我回复、确认或补材料的对话。${CONFIRM_BEFORE_SAVE}` },
  { id: "meeting-prep", title: "今日会议准备", blurb: "提前整理今天重要会议的背景、议程和需要确认的问题。", prompt: "请帮我准备今天的重要会议，整理背景、议程和需要确认的问题。先确认是哪一场。确认之前不要把它说成已经完成。" },
  { id: "weekly-status", title: "每周项目进展汇总", blurb: "每周整理重点项目的进展、风险、阻塞和下一步。", prompt: `请帮我设一个每周的项目进展汇总：整理重点项目的进展、风险、阻塞和下一步。${CONFIRM_BEFORE_SAVE}` },
  { id: "deadline-watch", title: "截止事项提前检查", blurb: "提前发现未来两周的重要 Deadline，整理材料、依赖和风险。", prompt: `请帮我设一个截止事项提前提醒：查看未来两周的重要截止日期，整理材料、依赖和风险。${CONFIRM_BEFORE_SAVE}` },
  { id: "open-loops", title: "未完成事项跟进", blurb: "跟进还没做完的事，整理卡在哪里、还差什么。", prompt: "请帮我跟进还没做完的事，整理卡在哪里、还差什么。先确认要跟进哪些。确认之前不要把它说成已经完成。" },
] as const;

export interface TaskComposerHandoff {
  mode: "chat" | "task";
  purpose?: "arrangement";
  taskId: string | null;
  text: string;
  policy: "fill" | "replace";
}

export const planTaskCreateHandoff = (prompt = ""): TaskComposerHandoff => ({ mode: "chat", taskId: null, text: prompt, policy: "fill" });

export function planTaskContinueHandoff(task: WorkTask, draft: string): TaskComposerHandoff {
  const title = humanFacingTitle(task.goal, "这项任务");
  const text = draft.trim() || `我想继续了解「${title}」。请基于已经回来的结果回答。如果结果失败或还不确定，直接说明，不要说已经完成或已经提醒到我。`;
  return taskActions(task).run ? { mode: "task", taskId: task.id, text, policy: "fill" } : { mode: "chat", taskId: null, text, policy: "fill" };
}

export function planScheduleContinueHandoff(row: { title: string; family: "reminder" | "schedule" }, draft: string): TaskComposerHandoff {
  const name = humanFacingTitle(row.title, row.family === "reminder" ? "这项提醒" : "这项安排");
  const fallback = row.family === "reminder"
    ? `我想调整「${name}」。先确认新的时间。确认之前不要说已经改好。`
    : `我想调整「${name}」这项定时安排。先确认要改什么。确认之前不要说已经改好。`;
  return { mode: "chat", taskId: null, text: draft.trim() || fallback, policy: "fill" };
}

export const nextComposerText = (current: string, handoff: TaskComposerHandoff): string => handoff.policy === "fill" && current.trim() ? current : handoff.text;

export function nextTaskInstruction(current: string, handoff: TaskComposerHandoff): string | null {
  const next = nextComposerText(current, handoff);
  return next === current ? null : next;
}

const localMidnight = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export function taskDayBucket(at: string, now: Date): TaskDayBucket {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "时间未定";
  const diff = Math.round((localMidnight(now) - localMidnight(new Date(time))) / 86_400_000);
  return diff < 0 ? "即将" : diff === 0 ? "今天" : diff === 1 ? "昨天" : diff <= 6 ? "近 7 天" : "更早";
}

export function groupTaskRows<T extends { at: string }>(rows: readonly T[], now: Date): { bucket: TaskDayBucket; items: T[] }[] {
  const groups = new Map<TaskDayBucket, T[]>();
  const sorted = [...rows].sort((left, right) => (Number.isFinite(Date.parse(right.at)) ? Date.parse(right.at) : 0) - (Number.isFinite(Date.parse(left.at)) ? Date.parse(left.at) : 0));
  for (const row of sorted) {
    const bucket = taskDayBucket(row.at, now);
    groups.set(bucket, [...(groups.get(bucket) ?? []), row]);
  }
  return TASK_DAY_BUCKETS.flatMap((bucket) => {
    const items = groups.get(bucket);
    return items?.length ? [{ bucket, items }] : [];
  });
}

export const workTaskRows = (tasks: readonly WorkTask[]) => tasks.map((task) => ({
  key: task.id, title: humanFacingTitle(task.goal, "未命名任务"), at: task.updatedAt, status: taskStatusLabels[workTaskPhase(task)],
}));

export function taskWhenLabel(at: string, now: Date, clock: ReminderSpeechClock): string {
  const bucket = taskDayBucket(at, now);
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "时间未记录";
  if (bucket === "今天" || bucket === "昨天") {
    const hm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: clock.timeZone }).format(new Date(time));
    return `${bucket} ${hm}`;
  }
  return localWhen(at, clock);
}

export function taskArtifactCards(task: WorkTask) {
  const paths = [...(task.delivery?.artifactRefs ?? []), ...task.acceptance.flatMap((item) => item.verification.kind === "artifact_exists" ? [item.verification.path] : [])];
  return [...new Set(paths)].map((path) => ({ label: humanFacingTitle(path.split("/").pop() || "产物", "产物"), path }));
}

export function taskProgressLines(task: WorkTask): string[] {
  const lines = [taskStatusLabels[workTaskPhase(task)]];
  const summary = taskVerificationSummary(task);
  if (summary) lines.push(summary);
  lines.push(`下一步：${taskNextAction(task)}`);
  if (task.delivery?.summary.trim()) lines.push(task.delivery.summary.trim());
  if (task.delivery?.unresolved.length) lines.push(`还有没解决的：${task.delivery.unresolved.join("、")}`);
  if (workTaskPhase(task) === "needs_review") lines.push("上次执行的效果还不确定。先核对，不会自动重做，也不会当成已经成功。");
  return lines;
}

export interface ScheduledTaskRow extends ReminderDisplayRow {
  at: string; title: string; family: "reminder" | "schedule"; kindLabel: string; resultText: string | null;
}

const KIND_LABELS: Record<string, string> = { reminder: "提醒", "todoist-brief": "Todoist 日报", "rss-digest": "RSS 资讯", skill: "定时技能" };

export function scheduledTaskRows(input: Parameters<typeof reminderRows>[0], clock: ReminderSpeechClock): { rows: ScheduledTaskRow[]; other: number } {
  const atById = new Map<string, string>();
  const kindByKey = new Map<string, string | undefined>();
  for (const task of input.scheduled) {
    atById.set(task.id, task.runAt);
    kindByKey.set(`once:${task.id}`, task.arrangement?.kind);
  }
  for (const task of input.recurring) {
    if (task.nextRunAt) atById.set(task.id, task.nextRunAt);
    kindByKey.set(`recurring:${task.id}`, task.arrangement?.kind);
  }
  const reminders = reminderRows(input, clock);
  const seen = new Set(reminders.rows.map((row) => `${row.kind}:${row.id}`));
  const extras: ReminderDisplayRow[] = [
    ...input.scheduled.filter((t) => !seen.has(`once:${t.id}`)).map((t) => ({
      id: t.id, subject: t.promptPreview, when: localWhen(t.runAt, clock),
      status: scheduleStatusLabel(t.status, t.runAt, clock.now, t.arrangement?.kind), kind: "once" as const, canCancel: t.status === "pending",
    })),
    ...input.recurring.filter((t) => !seen.has(`recurring:${t.id}`)).map((t) => {
      const phrase = reminderWhen({ recurrence: t.recurrence, clock }).phrase;
      const next = t.nextRunAt === null ? null : localWhen(t.nextRunAt, clock);
      return {
        id: t.id, subject: t.promptPreview, when: next === null ? phrase : `${phrase} · 下次 ${next}`,
        status: scheduleStatusLabel(t.status, t.nextRunAt, clock.now, t.arrangement?.kind), kind: "recurring" as const, canCancel: t.status !== "cancelled",
      };
    }),
  ];
  return {
    other: 0,
    rows: [...reminders.rows, ...extras].map((row) => {
      const arrangementKind = kindByKey.get(`${row.kind}:${row.id}`);
      const family = arrangementKind === "reminder" ? "reminder" : "schedule";
      const kindLabel = (arrangementKind ? KIND_LABELS[arrangementKind] : undefined) ?? "定时安排";
      return { ...row, at: atById.get(row.id) ?? "", title: humanFacingTitle(row.subject, family === "reminder" ? "提醒" : kindLabel), family, kindLabel, resultText: null };
    }),
  };
}

export function settledReminderRows(tasks: readonly {
  id: string; promptPreview: string; resultPreview: string | null; status: string; runAt: string; arrangement?: { kind?: string } | null;
}[], clock: ReminderSpeechClock): ScheduledTaskRow[] {
  return tasks.flatMap((task) => task.arrangement?.kind !== "reminder" || task.status !== "completed" ? [] : [{
    id: task.id, subject: task.promptPreview, when: localWhen(task.runAt, clock),
    status: scheduleStatusLabel(task.status, task.runAt, clock.now, "reminder"), kind: "once" as const, canCancel: false,
    at: task.runAt, title: humanFacingTitle(task.promptPreview, "提醒"), family: "reminder" as const, kindLabel: "提醒", resultText: task.resultPreview,
  }]);
}

export interface TasksPageProps {
  tasksEnabled: boolean; tasks: readonly WorkTask[]; openedTask: WorkTask | null; loading: boolean; error: string | null;
  busy: boolean; acting?: boolean; cancelling?: boolean; now?: Date; opening?: boolean; segment: "tasks" | "scheduled";
  reminders: readonly ScheduledTaskRow[]; reminderOther: number; remindersLoading: boolean; remindersError: string;
  openedReminder: ScheduledTaskRow | null; pendingCancel: ScheduledTaskRow | null;
  onSegment: (segment: "tasks" | "scheduled") => void; onOpenTask: (id: string) => void; onOpenReminder: (id: string) => void;
  onBack: () => void; onCreate: (handoff: TaskComposerHandoff) => void; onContinue: (handoff: TaskComposerHandoff) => void;
  onCancelReminder: (row: ScheduledTaskRow) => void; onConfirmCancel: () => void; onDismissCancel: () => void;
  onOpenArrangements: () => void; advanced: React.ReactNode;
}

export function TasksPage(props: TasksPageProps) {
  const now = props.now ?? new Date();
  const detail = props.segment === "tasks" ? props.openedTask : props.openedReminder;
  if (props.opening && props.segment === "tasks" && !props.openedTask) {
    return <div className="personal-tasks">
      <PageHeader title="任务" back={{ label: "返回任务列表", onBack: props.onBack }} description="正在读取这件任务…" />
      <p className="task-note" role="status">正在读取这件任务…</p>
    </div>;
  }
  return <div className="personal-tasks">
    {props.segment === "tasks" && props.openedTask ? <WorkTaskThread task={props.openedTask} now={now} busy={props.busy} acting={props.acting === true} advanced={props.advanced} onBack={props.onBack} onContinue={props.onContinue} /> : null}
    {props.segment === "scheduled" && props.openedReminder ? <ReminderThread row={props.openedReminder} now={now} busy={props.busy} cancelling={props.cancelling === true} error={props.remindersError} pendingCancel={props.pendingCancel} onBack={props.onBack} onContinue={props.onContinue} onCancel={props.onCancelReminder} onConfirmCancel={props.onConfirmCancel} onDismissCancel={props.onDismissCancel} /> : null}
    {detail ? null : <>
      <header className="task-topbar">
        <h1>任务</h1>
        <button type="button" className="task-create" disabled={props.busy} onClick={() => props.onCreate(planTaskCreateHandoff())}>＋ 创建任务</button>
      </header>
      <div className="task-segments" role="tablist" aria-label="任务类型">
        <button type="button" role="tab" aria-selected={props.segment === "tasks"} disabled={props.acting === true || props.cancelling === true} onClick={() => props.onSegment("tasks")}>任务</button>
        <button type="button" role="tab" aria-selected={props.segment === "scheduled"} disabled={props.acting === true || props.cancelling === true} onClick={() => props.onSegment("scheduled")}><Clock size={15} aria-hidden="true" />定时任务</button>
      </div>
      {props.segment === "tasks" ? <WorkTaskList {...props} now={now} /> : <ScheduledTaskList {...props} now={now} />}
    </>}
  </div>;
}

function WorkTaskList(props: TasksPageProps & { now: Date }) {
  const groups = groupTaskRows(workTaskRows(props.tasks), props.now);
  return <>
    {!props.tasksEnabled ? <p className="task-note">工作任务还没启用。你仍然可以直接说想做什么。</p> : null}
    {props.loading ? <p className="task-note" role="status">正在读取任务…</p> : null}
    {props.error ? <p className="task-warning" role="alert">{props.error}。读取失败不代表没有任务。</p> : null}
    {!props.loading && !props.error && props.tasksEnabled && groups.length === 0 ? <p className="task-note">还没有任务</p> : null}
    {groups.map((group) => <section className="task-group" key={group.bucket} aria-label={group.bucket}>
      <h2>{group.bucket}</h2>
      {group.items.map((item) => <button type="button" className="task-row" key={item.key} disabled={props.acting === true} onClick={() => props.onOpenTask(item.key)}><span>{item.title}</span><small className={item.status === "效果待核对" ? "task-review" : undefined} role={item.status === "效果待核对" ? "status" : undefined}>{item.status}</small></button>)}
    </section>)}
    <div className="task-examples" aria-label="对话式创建示例">
      {TASK_EXAMPLE_PROMPTS.map((ex) => <button type="button" key={ex.label} disabled={props.busy} onClick={() => props.onCreate(planTaskCreateHandoff(ex.prompt))}>{ex.label}</button>)}
    </div>
  </>;
}

function ScheduledTaskList(props: TasksPageProps & { now: Date }) {
  const groups = groupTaskRows(props.reminders, props.now);
  const empty = !props.remindersLoading && !props.remindersError && props.reminders.length === 0;
  return <>
    {props.remindersLoading ? <p className="task-note" role="status">正在读取定时任务…</p> : null}
    {props.remindersError ? <p className="task-warning" role="alert">{props.remindersError}。读取失败不代表没有提醒。</p> : null}
    {groups.map((group) => <section className="task-group" key={group.bucket} aria-label={group.bucket}>
      <h2>{group.bucket}</h2>
      {group.items.map((item) => <button type="button" className="task-row" key={`${item.kind}:${item.id}`} disabled={props.cancelling === true} onClick={() => props.onOpenReminder(item.id)}><span>{item.title}</span><small>{item.family === "schedule" ? `${item.kindLabel} · ${item.when} · ${item.status}` : `${item.when} · ${item.status}`}</small></button>)}
    </section>)}
    {props.reminderOther > 0 ? <p className="task-note">另有 {props.reminderOther} 条其他定时安排。<button type="button" className="ghost" onClick={props.onOpenArrangements}>在「定时安排与订阅」里查看</button></p> : null}
    {empty || props.remindersError ? <section className="task-template-list" aria-label="为你推荐">
      <h2>为你推荐</h2>
      {SCHEDULE_TEMPLATES.map((t) => <div className="task-template" key={t.id}>
        <div className="task-template-copy"><strong>{t.title}</strong><span>{t.blurb}</span></div>
        <button type="button" className="task-template-add" aria-label={`用「${t.title}」开始`} disabled={props.busy} onClick={() => props.onCreate({ ...planTaskCreateHandoff(t.prompt), purpose: "arrangement" })}><Plus size={16} aria-hidden="true" /></button>
      </div>)}
    </section> : null}
  </>;
}

function WorkTaskThread({ task, now, busy, acting, advanced, onBack, onContinue }: {
  task: WorkTask; now: Date; busy: boolean; acting: boolean; advanced: React.ReactNode;
  onBack: () => void; onContinue: (handoff: TaskComposerHandoff) => void;
}) {
  const [draft, setDraft] = useState("");
  const title = humanFacingTitle(task.goal, "未命名任务");
  const lines = taskProgressLines(task);
  const artifacts = taskArtifactCards(task);
  const status = lines[0] ?? "状态待核对";
  const review = status === "效果待核对";
  return <section className="task-thread" aria-label={title}>
    <PageHeader title={title} back={{ label: "返回任务列表", onBack, disabled: acting }} description={<span className={review ? "task-review" : undefined} role={review ? "status" : undefined}>{status} · {taskWhenLabel(task.updatedAt, now, reminderClock(now))}</span>} />
    {advanced}
    {lines.length > 1 || artifacts.length ? <details className="task-record">
      <summary className="personal-entry-card"><EntryCardContent title="任务记录与产物" description={`${lines.length - 1} 条进展 · ${artifacts.length} 个产物`} /></summary>
      <div className="task-thread-log">
        {lines.slice(1).map((line) => <article className="task-bubble" key={line}><p>{line}</p></article>)}
        {artifacts.map((card) => <article className="task-artifact-card" key={card.path}><strong>{card.label}</strong><p><code>{card.path}</code></p></article>)}
      </div>
    </details> : null}
    <form className="task-thread-compose" onSubmit={(e) => {
      e.preventDefault();
      onContinue(planTaskContinueHandoff(task, draft));
    }}>
      <input aria-label="和 Serika 聊这件任务" placeholder="和 Serika 聊这件任务" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" disabled={busy}>继续</button>
    </form>
  </section>;
}

function ReminderThread({ row, now, busy, cancelling, error, pendingCancel, onBack, onContinue, onCancel, onConfirmCancel, onDismissCancel }: {
  row: ScheduledTaskRow; now: Date; busy: boolean; cancelling: boolean; error: string; pendingCancel: ScheduledTaskRow | null;
  onBack: () => void; onContinue: (handoff: TaskComposerHandoff) => void; onCancel: (row: ScheduledTaskRow) => void;
  onConfirmCancel: () => void; onDismissCancel: () => void;
}) {
  const [draft, setDraft] = useState("");
  const isReminder = row.family === "reminder";
  const when = row.at ? taskWhenLabel(row.at, now, reminderClock(now)) : row.when;
  const chatting = isReminder ? "和 Serika 聊这件提醒" : "和 Serika 聊这项安排";
  const notice = isReminder ? "保存或改期之后才会生效，这不代表已经提醒到你。" : "这里查看这项定时安排。确认之前不会把它说成已经改好。";
  const confirming = pendingCancel?.id === row.id ? pendingCancel : null;
  return <section className="task-thread" aria-label={row.title}>
    <PageHeader title={row.title} back={{ label: "返回定时任务", onBack, disabled: cancelling }} description={`${row.family === "schedule" ? `${row.kindLabel} · ` : ""}${when} · ${row.status}`} />
    <article className="task-bubble"><p>{row.when}</p><p>{row.status}。{notice}</p></article>
    {row.resultText ? <article className="task-bubble" aria-label="提醒结果"><p>{row.resultText}</p><p>标为已读不改变这条结果，也不会再执行一次。</p></article> : null}
    {error ? <p className="task-warning" role="alert">{error}请回到列表重新读取并核对这项安排是否还在；不会自动重试。</p> : null}
    {row.canCancel ? <button type="button" className="ghost" disabled={busy} onClick={() => onCancel(row)}>{isReminder ? "取消提醒…" : "取消这项安排…"}</button> : null}
    {confirming ? <div className="task-bubble" role="group" aria-label={confirming.family === "reminder" ? "取消提醒确认" : "取消定时安排确认"}>
      <strong>{confirming.family === "reminder" ? `取消「${confirming.title}」？` : `取消定时安排「${confirming.title}」？`}</strong>
      <p>{confirming.family === "reminder" ? "只停止以后的提醒，不会撤回已经弹出的通知，也不会重做已经发生的结果。" : "只停止以后的执行，不会撤回已经发生的结果，也不会自动重做。"}</p>
      <div className="task-examples">
        <button type="button" disabled={busy} onClick={onConfirmCancel}>确认取消</button>
        <button type="button" disabled={cancelling} onClick={onDismissCancel}>先不要</button>
      </div>
    </div> : null}
    <form className="task-thread-compose" onSubmit={(e) => {
      e.preventDefault();
      onContinue(planScheduleContinueHandoff(row, draft));
    }}>
      <input aria-label={chatting} placeholder={chatting} value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" disabled={busy}>继续</button>
    </form>
  </section>;
}

export function TasksHome({
  tasksEnabled, tasks, selected, loading, error, busy, acting = false, focused, workspaceReady, refreshToken, identity, formRequest,
  onSelect, onCreate, onContinue, onOpenArrangements, advancedForm, advancedDetail,
}: {
  tasksEnabled: boolean; tasks: readonly WorkTask[]; selected: WorkTask | null; loading: boolean; error: string | null;
  busy: boolean; acting?: boolean; focused: boolean; workspaceReady: boolean; refreshToken: number; identity: string;
  formRequest: number; onSelect: (id: string) => void; onCreate: (handoff: TaskComposerHandoff) => void;
  onContinue: (handoff: TaskComposerHandoff) => void; onOpenArrangements: () => void;
  advancedForm: React.ReactNode; advancedDetail: React.ReactNode;
}) {
  const [segment, setSegment] = useState<"tasks" | "scheduled">("tasks");
  const [openedTaskId, setOpenedTaskId] = useState<string | null>(null);
  const [openedReminderId, setOpenedReminderId] = useState<string | null>(null);
  const [reminders, setReminders] = useState<ScheduledTaskRow[]>([]);
  const [reminderOther, setReminderOther] = useState(0);
  const [remindersLoading, setRemindersLoading] = useState(false);
  const [remindersError, setRemindersError] = useState("");
  const [pendingCancel, setPendingCancel] = useState<ScheduledTaskRow | null>(null);
  const [working, setWorking] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const seenForm = useRef(0);
  const generation = useRef(0);
  const context = useRef(identity);
  context.current = identity;
  const focusApplied = useRef(false);

  useEffect(() => {
    if (!focused) {
      focusApplied.current = false;
      return;
    }
    if (!focusApplied.current && selected) {
      focusApplied.current = true;
      setOpenedTaskId(selected.id);
    }
  }, [focused, selected]);

  useEffect(() => {
    if (formRequest <= seenForm.current) return;
    seenForm.current = formRequest;
    setShowForm(true);
  }, [formRequest]);

  const reload = async () => {
    const request = ++generation.current;
    const captured = context.current;
    if (!workspaceReady) {
      setReminders([]);
      setReminderOther(0);
      setRemindersError("");
      setRemindersLoading(false);
      return;
    }
    setRemindersLoading(true);
    setRemindersError("");
    try {
      const result = await window.runloom.getAutomationOverview();
      if (captured !== context.current || request !== generation.current) return;
      if (!result.ok) {
        setReminders([]);
        setReminderOther(0);
        setRemindersError("提醒读取失败，不代表没有提醒。");
        return;
      }
      const clock = reminderClock();
      const inbox = await window.runloom.getTaskInbox();
      if (captured !== context.current || request !== generation.current) return;
      const view = scheduledTaskRows(result.value, clock);
      const settled = inbox.ok ? settledReminderRows(inbox.value.tasks, clock) : [];
      const seen = new Set(view.rows.map((r) => r.id));
      setReminders([...view.rows, ...settled.filter((r) => !seen.has(r.id))]);
      setReminderOther(view.other);
      if (!inbox.ok) setRemindersError("提醒结果读取失败，不代表没有结果。");
    } catch {
      if (captured === context.current && request === generation.current) {
        setReminders([]);
        setReminderOther(0);
        setRemindersError("提醒读取失败，不代表没有提醒。");
      }
    } finally {
      if (captured === context.current && request === generation.current) setRemindersLoading(false);
    }
  };

  useEffect(() => {
    void reload();
    return () => { generation.current += 1; };
  }, [workspaceReady, identity, refreshToken]);

  const confirmCancel = async () => {
    if (!pendingCancel || busy || working) return;
    const action: AutomationScheduleAction = { id: pendingCancel.id, kind: pendingCancel.kind === "once" ? "once" : "recurring", action: "cancel" };
    const captured = context.current;
    setWorking(true);
    setRemindersError("");
    try {
      const result = await window.runloom.changeAutomationSchedule(action);
      if (captured !== context.current) return;
      if (!result.ok) {
        setRemindersError("取消结果未确认，请刷新核对；不会自动重试。");
      } else {
        setPendingCancel(null);
        await reload();
      }
    } catch {
      if (captured === context.current) setRemindersError("取消结果未确认，请刷新核对；不会自动重试。");
    } finally {
      if (captured === context.current) setWorking(false);
    }
  };

  const openedTask = openedTaskId && selected?.id === openedTaskId ? selected : null;
  return showForm ? <div className="personal-tasks">
    <PageHeader title="创建任务" back={{ label: "返回任务列表", onBack: () => setShowForm(false) }} description="填写验收后才会创建，不会直接执行。" />
    {advancedForm}
  </div> : <TasksPage
    tasksEnabled={tasksEnabled} tasks={tasks} openedTask={openedTask} opening={segment === "tasks" && openedTaskId !== null && openedTask === null}
    loading={loading} error={error} busy={busy || working} acting={acting} cancelling={working}
    segment={segment} reminders={reminders} reminderOther={reminderOther} remindersLoading={remindersLoading} remindersError={remindersError}
    openedReminder={reminders.find((r) => r.id === openedReminderId) ?? null} pendingCancel={pendingCancel}
    onSegment={(next) => {
      if (acting || working) return;
      setSegment(next);
      setOpenedTaskId(null);
      setOpenedReminderId(null);
      if (next === "scheduled") void reload();
    }}
    onOpenTask={(id) => {
      if (acting) return;
      setOpenedTaskId(id);
      onSelect(id);
    }}
    onOpenReminder={(id) => { if (!working) setOpenedReminderId(id); }}
    onBack={() => {
      if (acting || working) return;
      setOpenedTaskId(null);
      setOpenedReminderId(null);
      setPendingCancel(null);
    }}
    onCreate={onCreate} onContinue={onContinue}
    onCancelReminder={setPendingCancel} onConfirmCancel={() => void confirmCancel()} onDismissCancel={() => setPendingCancel(null)}
    onOpenArrangements={onOpenArrangements} advanced={openedTask ? advancedDetail : null}
  />;
}
