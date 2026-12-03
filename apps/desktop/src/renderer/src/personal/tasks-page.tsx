import React, { useEffect, useRef, useState } from "react";
import type { AutomationScheduleAction } from "@serika/assistant";
import type { WorkTask } from "../../../shared/work-tasks.js";
import { humanFacingTitle } from "../../../shared/human-title.js";
import { reminderClock, type ReminderDisplayRow } from "../reminder-copy.js";
import { Clock, Plus } from "lucide-react";
import { EntryCardContent } from "./entry-card.js";
import { PageHeader } from "./page-header.js";
import {
  SCHEDULE_TEMPLATES,
  TASK_EXAMPLE_PROMPTS,
  groupTaskRows,
  planScheduleContinueHandoff,
  planTaskContinueHandoff,
  planTaskCreateHandoff,
  scheduledTaskRows,
  settledReminderRows,
  taskArtifactCards,
  taskProgressLines,
  taskWhenLabel,
  workTaskRows,
  type ScheduledTaskRow,
  type TaskComposerHandoff,
} from "./tasks-model.js";

export interface TasksPageProps {
  tasksEnabled: boolean;
  tasks: readonly WorkTask[];
  openedTask: WorkTask | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  acting?: boolean;
  cancelling?: boolean;
  now?: Date;
  opening?: boolean;
  segment: "tasks" | "scheduled";
  reminders: readonly ScheduledTaskRow[];
  reminderOther: number;
  remindersLoading: boolean;
  remindersError: string;
  openedReminder: ScheduledTaskRow | null;
  pendingCancel: ScheduledTaskRow | null;
  onSegment: (segment: "tasks" | "scheduled") => void;
  onOpenTask: (id: string) => void;
  onOpenReminder: (id: string) => void;
  onBack: () => void;
  onCreate: (handoff: TaskComposerHandoff) => void;
  onContinue: (handoff: TaskComposerHandoff) => void;
  onCancelReminder: (row: ScheduledTaskRow) => void;
  onConfirmCancel: () => void;
  onDismissCancel: () => void;
  onOpenArrangements: () => void;
  advanced: React.ReactNode;
}

export function TasksPage(props: TasksPageProps) {
  const now = props.now ?? new Date();
  const clock = reminderClock(now);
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
      {props.segment === "tasks" ? <WorkTaskList {...props} now={now} /> : <ScheduledTaskList {...props} now={now} clock={clock} />}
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
    {groups.map(group => <section className="task-group" key={group.bucket} aria-label={group.bucket}>
      <h2>{group.bucket}</h2>
      {group.items.map(item => <button type="button" className="task-row" key={item.key} disabled={props.acting === true} onClick={() => props.onOpenTask(item.key)}><span>{item.title}</span><small className={item.status === "效果待核对" ? "task-review" : undefined} role={item.status === "效果待核对" ? "status" : undefined}>{item.status}</small></button>)}
    </section>)}
    <div className="task-examples" aria-label="对话式创建示例">
      {TASK_EXAMPLE_PROMPTS.map(example => <button type="button" key={example.label} disabled={props.busy} onClick={() => props.onCreate(planTaskCreateHandoff(example.prompt))}>{example.label}</button>)}
    </div>
  </>;
}

function ScheduledTaskList(props: TasksPageProps & { now: Date; clock: ReturnType<typeof reminderClock> }) {
  const groups = groupTaskRows(props.reminders, props.now);
  const empty = !props.remindersLoading && !props.remindersError && props.reminders.length === 0;
  return <>
    {props.remindersLoading ? <p className="task-note" role="status">正在读取定时任务…</p> : null}
    {props.remindersError ? <p className="task-warning" role="alert">{props.remindersError}。读取失败不代表没有提醒。</p> : null}
    {groups.map(group => <section className="task-group" key={group.bucket} aria-label={group.bucket}>
      <h2>{group.bucket}</h2>
      {group.items.map(item => <button type="button" className="task-row" key={`${item.kind}:${item.id}`} disabled={props.cancelling === true} onClick={() => props.onOpenReminder(item.id)}><span>{item.title}</span><small>{scheduleRowMeta(item)}</small></button>)}
    </section>)}
    {props.reminderOther > 0 ? <p className="task-note">另有 {props.reminderOther} 条其他定时安排。<button type="button" className="ghost" onClick={props.onOpenArrangements}>在「定时安排与订阅」里查看</button></p> : null}
    {empty || props.remindersError ? <section className="task-template-list" aria-label="为你推荐">
      <h2>为你推荐</h2>
      {SCHEDULE_TEMPLATES.map(template => <div className="task-template" key={template.id}>
        <div className="task-template-copy"><strong>{template.title}</strong><span>{template.blurb}</span></div>
        <button type="button" className="task-template-add" aria-label={`用「${template.title}」开始`} disabled={props.busy} onClick={() => props.onCreate({ ...planTaskCreateHandoff(template.prompt), purpose: "arrangement" })}><Plus size={16} aria-hidden="true" /></button>
      </div>)}
    </section> : null}
  </>;
}

function WorkTaskThread({ task, now, busy, acting, advanced, onBack, onContinue }: {
  task: WorkTask;
  now: Date;
  busy: boolean;
  acting: boolean;
  advanced: React.ReactNode;
  onBack: () => void;
  onContinue: (handoff: TaskComposerHandoff) => void;
}) {
  const [draft, setDraft] = useState("");
  const title = humanFacingTitle(task.goal, "未命名任务");
  const clock = reminderClock(now);
  const lines = taskProgressLines(task);
  const artifacts = taskArtifactCards(task);
  const status = lines[0] ?? "状态待核对";
  const review = status === "效果待核对";
  return <section className="task-thread" aria-label={title}>
    <PageHeader title={title} back={{ label: "返回任务列表", onBack, disabled: acting }}
      description={<span className={review ? "task-review" : undefined} role={review ? "status" : undefined}>{status} · {taskWhenLabel(task.updatedAt, now, clock)}</span>} />
    {advanced}
    {lines.length > 1 || artifacts.length ? <details className="task-record">
      <summary className="personal-entry-card"><EntryCardContent title="任务记录与产物" description={`${lines.length - 1} 条进展 · ${artifacts.length} 个产物`} /></summary>
      <div className="task-thread-log">
        {lines.slice(1).map(line => <article className="task-bubble" key={line}><p>{line}</p></article>)}
        {artifacts.map(card => <article className="task-artifact-card" key={card.path}><strong>{card.label}</strong><p><code>{card.path}</code></p></article>)}
      </div>
    </details> : null}
    <form className="task-thread-compose" onSubmit={event => { event.preventDefault(); onContinue(planTaskContinueHandoff(task, draft)); }}>
      <input aria-label="和 Serika 聊这件任务" placeholder="和 Serika 聊这件任务" value={draft} onChange={event => setDraft(event.target.value)} />
      <button type="submit" disabled={busy}>继续</button>
    </form>
  </section>;
}

function scheduleRowMeta(row: ScheduledTaskRow): string {
  const when = `${row.when} · ${row.status}`;
  return row.family === "schedule" ? `${row.kindLabel} · ${when}` : when;
}

function scheduleNotice(family: ScheduledTaskRow["family"]): string {
  switch (family) {
    case "reminder":
      return "保存或改期之后才会生效，这不代表已经提醒到你。";
    case "schedule":
      return "这里查看这项定时安排。确认之前不会把它说成已经改好。";
    default: {
      const unreachable: never = family;
      return unreachable;
    }
  }
}

function scheduleCancelLabel(family: ScheduledTaskRow["family"]): string {
  switch (family) {
    case "reminder":
      return "取消提醒…";
    case "schedule":
      return "取消这项安排…";
    default: {
      const unreachable: never = family;
      return unreachable;
    }
  }
}

function scheduleChatLabel(family: ScheduledTaskRow["family"]): string {
  switch (family) {
    case "reminder":
      return "和 Serika 聊这件提醒";
    case "schedule":
      return "和 Serika 聊这项安排";
    default: {
      const unreachable: never = family;
      return unreachable;
    }
  }
}

function scheduleConfirmCopy(row: ScheduledTaskRow): { title: string; body: string; label: string } {
  switch (row.family) {
    case "reminder":
      return {
        title: `取消「${row.title}」？`,
        body: "只停止以后的提醒，不会撤回已经弹出的通知，也不会重做已经发生的结果。",
        label: "取消提醒确认",
      };
    case "schedule":
      return {
        title: `取消定时安排「${row.title}」？`,
        body: "只停止以后的执行，不会撤回已经发生的结果，也不会自动重做。",
        label: "取消定时安排确认",
      };
    default: {
      const unreachable: never = row.family;
      return unreachable;
    }
  }
}

function ReminderThread({ row, now, busy, cancelling, error, pendingCancel, onBack, onContinue, onCancel, onConfirmCancel, onDismissCancel }: {
  row: ScheduledTaskRow;
  now: Date;
  busy: boolean;
  cancelling: boolean;
  error: string;
  pendingCancel: ScheduledTaskRow | null;
  onBack: () => void;
  onContinue: (handoff: TaskComposerHandoff) => void;
  onCancel: (row: ScheduledTaskRow) => void;
  onConfirmCancel: () => void;
  onDismissCancel: () => void;
}) {
  const [draft, setDraft] = useState("");
  const clock = reminderClock(now);
  const when = row.at ? taskWhenLabel(row.at, now, clock) : row.when;
  const chatting = scheduleChatLabel(row.family);
  const confirming = pendingCancel && pendingCancel.id === row.id ? pendingCancel : null;
  const confirmCopy = confirming ? scheduleConfirmCopy(confirming) : null;
  return <section className="task-thread" aria-label={row.title}>
    <PageHeader title={row.title} back={{ label: "返回定时任务", onBack, disabled: cancelling }}
      description={`${row.family === "schedule" ? `${row.kindLabel} · ` : ""}${when} · ${row.status}`} />
    <article className="task-bubble"><p>{row.when}</p><p>{row.status}。{scheduleNotice(row.family)}</p></article>
    {row.resultText ? <article className="task-bubble" aria-label="提醒结果"><p>{row.resultText}</p><p>标为已读不改变这条结果，也不会再执行一次。</p></article> : null}
    {error ? <p className="task-warning" role="alert">{error}请回到列表重新读取并核对这项安排是否还在；不会自动重试。</p> : null}
    {row.canCancel ? <button type="button" className="ghost" disabled={busy} onClick={() => onCancel(row)}>{scheduleCancelLabel(row.family)}</button> : null}
    {confirmCopy ? <div className="task-bubble" role="group" aria-label={confirmCopy.label}>
      <strong>{confirmCopy.title}</strong>
      <p>{confirmCopy.body}</p>
      <div className="task-examples">
        <button type="button" disabled={busy} onClick={onConfirmCancel}>确认取消</button>
        <button type="button" disabled={cancelling} onClick={onDismissCancel}>先不要</button>
      </div>
    </div> : null}
    <form className="task-thread-compose" onSubmit={event => { event.preventDefault(); onContinue(planScheduleContinueHandoff(row, draft)); }}>
      <input aria-label={chatting} placeholder={chatting} value={draft} onChange={event => setDraft(event.target.value)} />
      <button type="submit" disabled={busy}>继续</button>
    </form>
  </section>;
}

export function TasksHome({
  tasksEnabled, tasks, selected, loading, error, busy, acting = false, focused, workspaceReady, refreshToken, identity, formRequest,
  onSelect, onCreate, onContinue, onOpenArrangements, advancedForm, advancedDetail,
}: {
  tasksEnabled: boolean;
  tasks: readonly WorkTask[];
  selected: WorkTask | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  acting?: boolean;
  focused: boolean;
  workspaceReady: boolean;
  refreshToken: number;
  identity: string;
  formRequest: number;
  onSelect: (id: string) => void;
  onCreate: (handoff: TaskComposerHandoff) => void;
  onContinue: (handoff: TaskComposerHandoff) => void;
  onOpenArrangements: () => void;
  advancedForm: React.ReactNode;
  advancedDetail: React.ReactNode;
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
    if (!focused) { focusApplied.current = false; return; }
    if (!focusApplied.current && selected) { focusApplied.current = true; setOpenedTaskId(selected.id); }
  }, [focused, selected]);
  useEffect(() => {
    if (formRequest > seenForm.current) { seenForm.current = formRequest; setShowForm(true); }
  }, [formRequest]);
  const reload = async () => {
    const request = ++generation.current;
    const captured = context.current;
    if (!workspaceReady) { setReminders([]); setReminderOther(0); setRemindersError(""); setRemindersLoading(false); return; }
    setRemindersLoading(true);
    setRemindersError("");
    try {
      const result = await window.runloom.getAutomationOverview();
      if (captured !== context.current || request !== generation.current) return;
      if (!result.ok) { setReminders([]); setReminderOther(0); setRemindersError("提醒读取失败，不代表没有提醒。"); return; }
      const clock = reminderClock();
      const inbox = await window.runloom.getTaskInbox();
      if (captured !== context.current || request !== generation.current) return;
      const view = scheduledTaskRows(result.value, clock);
      const settled = inbox.ok ? settledReminderRows(inbox.value.tasks, clock) : [];
      const seen = new Set(view.rows.map(row => row.id));
      setReminders([...view.rows, ...settled.filter(row => !seen.has(row.id))]);
      setReminderOther(view.other);
      if (!inbox.ok) setRemindersError("提醒结果读取失败，不代表没有结果。");
    } catch {
      if (captured === context.current && request === generation.current) { setReminders([]); setReminderOther(0); setRemindersError("提醒读取失败，不代表没有提醒。"); }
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
      if (!result.ok) setRemindersError("取消结果未确认，请刷新核对；不会自动重试。");
      else { setPendingCancel(null); await reload(); }
    } catch {
      if (captured === context.current) setRemindersError("取消结果未确认，请刷新核对；不会自动重试。");
    } finally {
      if (captured === context.current) setWorking(false);
    }
  };
  const openedTask = openedTaskId && selected?.id === openedTaskId ? selected : null;
  const openingTask = segment === "tasks" && openedTaskId !== null && openedTask === null;
  return showForm ? <div className="personal-tasks">
    <PageHeader title="创建任务" back={{ label: "返回任务列表", onBack: () => setShowForm(false) }} description="填写验收后才会创建，不会直接执行。" />
    {advancedForm}
  </div> : <TasksPage
    tasksEnabled={tasksEnabled} tasks={tasks} openedTask={openedTask} opening={openingTask} loading={loading} error={error} busy={busy || working} acting={acting} cancelling={working}
    segment={segment} reminders={reminders} reminderOther={reminderOther} remindersLoading={remindersLoading} remindersError={remindersError}
    openedReminder={reminders.find(row => row.id === openedReminderId) ?? null} pendingCancel={pendingCancel}
    onSegment={next => { if (acting || working) return; setSegment(next); setOpenedTaskId(null); setOpenedReminderId(null); if (next === "scheduled") void reload(); }}
    onOpenTask={id => { if (acting) return; setOpenedTaskId(id); onSelect(id); }}
    onOpenReminder={id => { if (!working) setOpenedReminderId(id); }}
    onBack={() => { if (acting || working) return; setOpenedTaskId(null); setOpenedReminderId(null); setPendingCancel(null); }}
    onCreate={onCreate} onContinue={onContinue}
    onCancelReminder={setPendingCancel} onConfirmCancel={() => void confirmCancel()} onDismissCancel={() => setPendingCancel(null)}
    onOpenArrangements={onOpenArrangements}
    advanced={openedTask ? advancedDetail : null}
  />;
}
