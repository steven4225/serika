import { tool } from "ai";
import { z } from "zod";
import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import type { BeforeToolExecuteInput } from "@serika/core";
import type { SkillResult } from "../automation-execution.js";
import { toolCommitResult } from "../commit-outcome.js";
import type { TodoistPlanningFact } from "../module-facts.js";
import type { AgentModule, ToolConfirmationCard } from "../module-host.js";
import type { Recurrence } from "../recurrence.js";
import { readRecurrence, reminderConfirmation, reminderReadback, type ReminderSpeechAction } from "../reminder-speech.js";
import { arrangementNeedsAttention } from "../task-lifecycle.js";
import type {
  CreateRecurringTaskInput, CreateTaskInput, RecurringTaskDetail, RecurringTaskList,
  RecurringTaskRecord, TaskArrangement, TaskError, TaskListStatusFilter, TaskListV3,
  TaskRecordV3, TaskStore, TaskStoreResult,
} from "../task-store.js";
import { createWorkTaskCreateTool, WORK_TASK_CREATE_INSTRUCTIONS, workTaskCreateConfirmation, type WorkTaskCreateHost } from "../work-task-create.js";
import { throwIfAborted } from "../workspace-path.js";

export type { TaskError, TaskStore };

export type SavedTaskArrangement =
  | { kind: "once"; task: TaskRecordV3 }
  | { kind: "recurring"; task: RecurringTaskRecord };

const taskStatusSchema = z.enum(["pending", "running", "completed", "cancelled"]);
const recurrenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("daily"), time: z.string(), utcOffset: z.string() }),
  z.object({ kind: z.literal("weekly"), weekday: z.number().int().min(1).max(7), time: z.string(), utcOffset: z.string() }),
]);
const recurringTaskStatusSchema = z.enum(["active", "paused", "cancelled"]);
const taskListStatusSchema = z.enum(["pending", "running", "completed", "cancelled", "attention"]);
const taskErrorSchema = z.object({ code: z.string(), message: z.string() });

const reminderArrangementSchema = z.object({ kind: z.literal("reminder"), source: z.literal("none"), notification: z.literal("always"), declarationVersion: z.literal(1) }).strict();
const todoistArrangementSchema = z.object({ kind: z.literal("todoist-brief"), source: z.literal("todoist-planning"), notification: z.literal("always"), declarationVersion: z.literal(1) }).strict();
const skillArrangementSchema = z.object({
  kind: z.literal("skill"), source: z.literal("none"), notification: z.literal("always"), declarationVersion: z.literal(1),
  skillId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), skillHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const inputArrangementSchema = z.discriminatedUnion("kind", [reminderArrangementSchema, todoistArrangementSchema, skillArrangementSchema]);
const arrangementSchema = z.discriminatedUnion("kind", [
  reminderArrangementSchema, todoistArrangementSchema, skillArrangementSchema,
  z.object({ kind: z.literal("rss-digest"), source: z.literal("existing-rss-binding"), notification: z.literal("new-items"), declarationVersion: z.literal(1) }).strict(),
]);
const serviceSchema = z.object({ enabled: z.boolean(), ready: z.boolean().optional(), message: z.string().optional() }).strict();

export interface TaskAutomationStatus {
  available: boolean;
  registered: boolean;
  running: boolean;
  ready?: boolean;
  todoistPlanningAvailable: boolean;
  message?: string;
}

export interface TaskModuleOptions {
  checkSkillArrangement?: (arrangement: Extract<TaskArrangement, { kind: "skill" }>, prompt: string) => Promise<SkillResult<null>>;
  todoistPlanning?: TodoistPlanningFact;
  afterArrangementSaved?: (saved: SavedTaskArrangement) => Promise<{ enabled: boolean; ready?: boolean; message?: string }>;
  backgroundStatus?: () => Promise<{ ready: boolean; message?: string }>;
  now?: () => Date;
  timeZone?: string;
  automationStatus?: () => Promise<TaskAutomationStatus>;
  arrangementDestination?: () => string | null;
  schedulableSkills?: readonly { id: string; hash: string; description: string }[];
  workTaskCreate?: WorkTaskCreateHost;
}

const TASK_INSTRUCTIONS = " For a user-requested reminder, call task_write with action \"create\" (once) or \"repeat_create\" (daily or weekly), with arrangement {kind:\"reminder\",source:\"none\",notification:\"always\",declarationVersion:1}. Put the reminder subject in prompt. If the clock is incomplete, choose the default from the task instructions and call the tool so the confirmation card shows time, repeat, and text; do not ask「你想几点」 first. After success, the user-visible reply is exactly the tool result readback, such as「已定：明天 9:00 提醒开会」, with no task id or JSON. A daily or weekly Todoist briefing still uses todoist-brief and asks when the source is missing; never invent a Todoist source. The tool preview is the one arrangement confirmation including background activation where wired. Do not create arbitrary scheduled shell/file/computer jobs. RSS uses its existing bound subscription setup, never an arbitrary task prompt. A saved arrangement is not proof the worker ran or that a notification was delivered; report service.enabled false honestly when present. ";

const skillScheduleInstructions = (skills: readonly { id: string; hash: string; description: string }[]): string =>
  ` For an explicitly requested registered Skill schedule, the arrangement is {kind:"skill",source:"none",notification:"always",declarationVersion:1,skillId,skillHash}. Use the exact registered hash and the user-provided input as prompt (at most 4 KiB). Never schedule memory consolidation, infer a new Skill, grant tools or include private conversation/Memory as input without an explicit user instruction. These text Skills receive only their declared input, not current/news/workspace data. Available schedule Skills: ${JSON.stringify(skills.map(s => ({ id: s.id, hash: s.hash, description: s.description.slice(0, 80) })))}`;

type TaskToolResult<T> = SkillResult<T> & {
  service?: { enabled: boolean; ready?: boolean; message?: string };
  taskSaved?: boolean;
  backgroundReady?: boolean;
  readback?: string;
};

const taskRecordSchema = z.object({
  id: z.string(), prompt: z.string(), runAt: z.string(), status: taskStatusSchema, createdAt: z.string(),
  startedAt: z.string().nullable(), finishedAt: z.string().nullable(), threadId: z.string().nullable(),
  runId: z.string().nullable(), resultText: z.string().nullable(), error: taskErrorSchema.nullable(),
  acknowledgedAt: z.string().nullable(), recurringTaskId: z.string().nullable().optional(),
  arrangement: arrangementSchema.optional(), execution: z.literal("deterministic").optional(),
});
const recurringTaskRecordSchema = z.object({
  id: z.string(), prompt: z.string(), recurrence: recurrenceSchema, status: recurringTaskStatusSchema,
  createdAt: z.string(), nextRunAt: z.string().nullable(), arrangement: arrangementSchema.optional(),
});
const taskSummarySchema = z.object({
  id: z.string(), promptPreview: z.string(), runAt: z.string(), status: taskStatusSchema,
  finishedAt: z.string().nullable(), resultPreview: z.string().nullable(),
  error: z.object({ code: z.string(), messagePreview: z.string() }).nullable(),
  acknowledgedAt: z.string().nullable(), recurringTaskId: z.string().nullable().optional(),
  arrangement: arrangementSchema.optional(),
});
const recurringTaskSummarySchema = z.object({
  id: z.string(), promptPreview: z.string(), recurrence: recurrenceSchema, status: recurringTaskStatusSchema,
  nextRunAt: z.string().nullable(), arrangement: arrangementSchema.optional(),
});
const taskFailureSchema = z.object({ ok: z.literal(false), error: taskErrorSchema });

const taskReadInputSchema = z.object({
  action: z.enum(["list", "get", "repeat_list", "repeat_get"]),
  id: z.string().min(1).optional(),
  status: z.enum(["pending", "running", "completed", "cancelled", "attention", "active", "paused"]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  recurringTaskId: z.string().min(1).optional(),
  inbox: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (val.action === "get" || val.action === "repeat_get") {
    if (!val.id) issue(`${val.action} requires id`);
    if (val.status !== undefined || val.limit !== undefined || val.recurringTaskId !== undefined || val.inbox !== undefined) {
      issue(`${val.action} forbids status, limit, recurringTaskId and inbox`);
    }
    return;
  }
  if (val.id !== undefined) issue(`${val.action} forbids id`);
  if (val.action === "list") {
    if (val.status === "active" || val.status === "paused") issue("list status must be pending, running, completed, cancelled or attention");
    return;
  }
  if (val.recurringTaskId !== undefined || val.inbox !== undefined) issue("repeat_list forbids recurringTaskId and inbox");
  if (val.status === "pending" || val.status === "running" || val.status === "completed" || val.status === "attention") {
    issue("repeat_list status must be active, paused or cancelled");
  }
});

const taskWriteInputSchema = z.object({
  action: z.enum(["create", "cancel", "reschedule", "ack", "repeat_create", "repeat_pause", "repeat_resume", "repeat_cancel"]),
  id: z.string().min(1).optional(),
  prompt: z.string().optional(),
  runAt: z.string().optional(),
  recurrence: recurrenceSchema.optional(),
  arrangement: inputArrangementSchema.optional(),
}).strict().superRefine((val, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (val.action === "create") {
    if (val.prompt === undefined || val.runAt === undefined) issue("create requires prompt and runAt");
    if (val.id !== undefined || val.recurrence !== undefined) issue("create forbids id and recurrence");
    return;
  }
  if (val.action === "repeat_create") {
    if (val.prompt === undefined || val.recurrence === undefined) issue("repeat_create requires prompt and recurrence");
    if (val.id !== undefined || val.runAt !== undefined) issue("repeat_create forbids id and runAt");
    return;
  }
  if (val.id === undefined) issue(`${val.action} requires id`);
  if (val.action === "reschedule") {
    if (val.runAt === undefined) issue("reschedule requires runAt");
    if (val.prompt !== undefined || val.recurrence !== undefined || val.arrangement !== undefined) {
      issue("reschedule forbids prompt, recurrence and arrangement");
    }
    return;
  }
  if (val.prompt !== undefined || val.runAt !== undefined || val.recurrence !== undefined || val.arrangement !== undefined) {
    issue(`${val.action} forbids prompt, runAt, recurrence and arrangement`);
  }
});

const withExtras = <T extends z.ZodTypeAny>(valueSchema: T) => z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: valueSchema, service: serviceSchema.optional(), taskSaved: z.boolean().optional(), backgroundReady: z.boolean().optional(), readback: z.string().optional() }),
  taskFailureSchema,
]);
const plainOutput = <T extends z.ZodTypeAny>(valueSchema: T) => z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: valueSchema }),
  taskFailureSchema,
]);

const taskRecordOutputSchema = withExtras(taskRecordSchema);
const recurringTaskRecordOutputSchema = withExtras(recurringTaskRecordSchema);
const taskListOutputSchema = plainOutput(z.object({ tasks: z.array(taskSummarySchema), truncated: z.boolean() }));
const recurringTaskListOutputSchema = plainOutput(z.object({ recurringTasks: z.array(recurringTaskSummarySchema), truncated: z.boolean() }));
const recurringTaskDetailOutputSchema = plainOutput(z.object({ recurringTask: recurringTaskRecordSchema, latestTask: taskRecordSchema.nullable() }));
const taskReadOutputSchema = z.union([taskListOutputSchema, taskRecordOutputSchema, recurringTaskListOutputSchema, recurringTaskDetailOutputSchema]);
const taskWriteOutputSchema = z.union([taskRecordOutputSchema, recurringTaskRecordOutputSchema]);

const meta = (name: string, risk: "read" | "write", idempotent = true, timeoutMs = 1_000): RegisteredTool["metadata"] =>
  ({ name, version: "1", risk, timeoutMs, idempotent });

export const TASK_COMMAND_USAGE =
  "Usage: /task create <ISO-time-with-timezone> <prompt> | list [pending|attention|status] | inbox | show <id> | ack <id> | cancel <id> | reschedule <id> <ISO-time-with-timezone>";
export const TASK_REPEAT_COMMAND_USAGE =
  "Usage: /task repeat create daily <HH:mm> <+/-HH:mm> <prompt> | create weekly <1-7> <HH:mm> <+/-HH:mm> <prompt> | list [active|paused|cancelled] | show <id> | pause <id> | resume <id> | cancel <id>";

const neverAborted = new AbortController().signal;
const dash = (v: string | null): string => v ?? "—";
const renderRecurrence = (r: Recurrence): string => r.kind === "daily" ? `daily ${r.time} ${r.utcOffset}` : `weekly ${r.weekday} ${r.time} ${r.utcOffset}`;

export function formatTaskRescheduleConfirmation(input: { id?: unknown; runAt?: unknown }, current: TaskStoreResult<TaskRecordV3>): string {
  const previousRunAt = current.ok ? current.value.runAt : `unavailable (${current.error.code}: ${current.error.message})`;
  return `\nTool: task_write (reschedule)\nID: ${JSON.stringify(input.id)}\nCurrent runAt (preview): ${JSON.stringify(previousRunAt)}\nRequested runAt: ${JSON.stringify(input.runAt)}\nThe store rechecks task status under its lock; this preview does not reserve the task.\nAllow this call? [y/n] `;
}

function runCommand<T>(ctx: { notify(message: string): void }, operation: () => Promise<TaskStoreResult<T>>, onSuccess: (value: T) => string): Promise<void> {
  return Promise.resolve().then(operation).then(
    result => ctx.notify(result.ok ? onSuccess(result.value) : `${result.error.code}: ${result.error.message}`),
    (error: unknown) => ctx.notify(`Task operation failed: ${error instanceof Error ? error.message : String(error)}`),
  );
}

function renderList(list: TaskListV3): string {
  if (list.tasks.length === 0) return "Tasks: 0";
  const lines = [`Tasks: ${list.tasks.length}${list.truncated ? " (more available)" : ""}`];
  for (const task of list.tasks) {
    lines.push("", `ID: ${task.id}`, `Status: ${task.status}`, `Run at: ${task.runAt}`, `Finished at: ${dash(task.finishedAt)}`, `Acknowledged at: ${dash(task.acknowledgedAt)}`, `Prompt: ${task.promptPreview}`);
    if (task.status === "completed" && task.resultPreview !== null) lines.push(`Result: ${task.resultPreview || "任务完成，无文本输出"}`);
    if (arrangementNeedsAttention(task) && task.error !== null) lines.push(`Error: ${task.error.code}: ${task.error.messagePreview}`);
  }
  return lines.join("\n");
}

function renderDetail(record: TaskRecordV3): string {
  const lines = [
    `Task: ${record.id}`, `Status: ${record.status}`, `Prompt: ${record.prompt}`, `Run at: ${record.runAt}`,
    `Created at: ${record.createdAt}`, `Started at: ${dash(record.startedAt)}`, `Finished at: ${dash(record.finishedAt)}`,
    `Acknowledged at: ${dash(record.acknowledgedAt)}`, `Thread ID: ${dash(record.threadId)}`, `Run ID: ${dash(record.runId)}`,
  ];
  if (record.status === "completed") lines.push(`Result: ${record.resultText || "任务完成，无文本输出"}`);
  if (arrangementNeedsAttention(record) && record.error !== null) lines.push(`Error: ${record.error.code}: ${record.error.message}`);
  return lines.join("\n");
}

function renderRecurringList(list: RecurringTaskList): string {
  if (list.recurringTasks.length === 0) return "Recurring tasks: 0";
  const lines = [`Recurring tasks: ${list.recurringTasks.length}${list.truncated ? " (more available)" : ""}`];
  for (const t of list.recurringTasks) lines.push("", `ID: ${t.id}`, `Status: ${t.status}`, `Recurrence: ${renderRecurrence(t.recurrence)}`, `Next run at: ${dash(t.nextRunAt)}`, `Prompt: ${t.promptPreview}`);
  return lines.join("\n");
}

function renderRecurringDetail({ recurringTask, latestTask }: RecurringTaskDetail): string {
  const lines = [
    `Recurring task: ${recurringTask.id}`, `Status: ${recurringTask.status}`, `Prompt: ${recurringTask.prompt}`,
    `Recurrence: ${renderRecurrence(recurringTask.recurrence)}`, `Created at: ${recurringTask.createdAt}`, `Next run at: ${dash(recurringTask.nextRunAt)}`,
  ];
  if (!latestTask) lines.push("Latest task: none");
  else {
    lines.push(`Latest task: ${latestTask.id}`, `Latest task status: ${latestTask.status}`, `Latest task run at: ${latestTask.runAt}`, `Latest task finished at: ${dash(latestTask.finishedAt)}`);
    if (latestTask.status === "completed") lines.push(`Latest result: ${latestTask.resultText || "任务完成，无文本输出"}`);
    if (arrangementNeedsAttention(latestTask) && latestTask.error !== null) lines.push(`Latest error: ${latestTask.error.code}: ${latestTask.error.message}`);
  }
  return lines.join("\n");
}

function parseCommandArgs(args: string): { action?: string; rest: string } {
  const trimmed = args.trim();
  if (!trimmed) return { rest: "" };
  const ws = trimmed.search(/\s/);
  return ws === -1 ? { action: trimmed, rest: "" } : { action: trimmed.slice(0, ws), rest: trimmed.slice(ws).trimStart() };
}

const singleToken = (rest: string): string | undefined => { const id = rest.trim(); return id && !/\s/.test(id) ? id : undefined; };

function parseRecurringCreate(rest: string): CreateRecurringTaskInput | undefined {
  const trimmed = rest.trim();
  const daily = /^daily\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(trimmed);
  if (daily) {
    const prompt = daily[3]!.trim();
    return prompt ? { prompt, recurrence: { kind: "daily", time: daily[1]!, utcOffset: daily[2]! } } : undefined;
  }
  const weekly = /^weekly\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(trimmed);
  if (!weekly) return undefined;
  const weekday = Number(weekly[1]), prompt = weekly[4]!.trim();
  return Number.isInteger(weekday) && prompt ? { prompt, recurrence: { kind: "weekly", weekday, time: weekly[2]!, utcOffset: weekly[3]! } } : undefined;
}

export function createTaskModule(store: TaskStore, options: TaskModuleOptions = {}): AgentModule {
  const executionReadback = (readback: string, ready: boolean | undefined): string =>
    ready === true ? readback : `${readback.replace(/^已定：/, "已记下：")}。但后台当前不可用或尚未就绪，到点不能保证执行；请在后台提醒中核对并启用服务，不要重复创建。`;

  const speechClock = () => ({
    now: options.now?.() ?? new Date(),
    timeZone: options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  function confirmation(input: BeforeToolExecuteInput): ToolConfirmationCard | Promise<ToolConfirmationCard | undefined> | undefined {
    if (input.toolName === "work_task_create") return workTaskCreateConfirmation(input.input);
    if (input.toolName !== "task_write") return undefined;
    const req = typeof input.input === "object" && input.input !== null ? input.input as Record<string, unknown> : {};
    const action = req.action;
    if ((action === "create" || action === "repeat_create") && req.arrangement !== undefined) {
      const arr = typeof req.arrangement === "object" && req.arrangement !== null ? req.arrangement as Record<string, unknown> : {};
      const render = (status?: TaskAutomationStatus) => {
        const destination = options.arrangementDestination?.();
        const delivery = destination ? `结果投递目的地：${destination.slice(0, 256)}。任务保存与投递登记并非原子；失败时不要重复创建，回桌面核对。` : "";
        if (arr.kind === "reminder") {
          const recurrence = readRecurrence(req.recurrence);
          const service = status === undefined
            ? "本入口只保存提醒；需要自行运行 worker，到期才会提交通知。通知提交不等于已经送达。"
            : `${status.registered ? status.running ? "后台已注册且正在运行" : "后台已注册，当前未运行" : "后台尚未注册"}。确认后保存这条提醒，并按需启用该工作区后台服务；启用失败时提醒仍保存。到期通知只提交一次，这次确认不代表已经送达。${status.message ? ` ${status.message}` : ""}`;
          return reminderConfirmation({
            action: "save", prompt: typeof req.prompt === "string" ? req.prompt : "",
            ...(typeof req.runAt === "string" ? { runAt: req.runAt } : {}),
            ...(recurrence === undefined ? {} : { recurrence }),
            clock: speechClock(), footnote: delivery ? `${service} ${delivery}` : service,
          });
        }
        return (
          `\n自动安排确认\n内容：${JSON.stringify(req.prompt)}\n时间：${JSON.stringify(req.runAt ?? req.recurrence)}\n` +
          `用途：${JSON.stringify(arr.kind)}；来源：${JSON.stringify(arr.source)}\n` +
          (arr.kind === "skill" ? `Skill：${JSON.stringify(arr.skillId)}；固定版本：${JSON.stringify(arr.skillHash)}\n仅处理本次输入；不读取对话、记忆或工作区文件。版本变化时拒绝执行，不自动换新版本。输入将发送给后台配置的模型服务，可能产生费用。\n` : "") +
          "周期采用固定 UTC offset，不自动跟随夏令时；休眠/离线不保证准点，恢复后仅处理最近一期。\n" +
          "提醒不用模型；Todoist 只读查询；本安排不授权 Shell、文件、电脑操作或工作区记忆读取。\n" +
          (destination ? `${delivery}\n` : "") +
          (arr.kind === "todoist-brief" ? "Todoist 查询结果会发送给后台环境文件配置的模型服务，该服务可能不同于当前桌面模型。\n" : "") +
          (status ? `后台：${status.registered ? status.running ? "已注册且正在运行" : "已注册，当前未运行" : "尚未注册"}。${status.message ?? ""}\n确认将保存这条安排，并按需启用该工作区后台服务；启用失败时安排仍保存，结果会明确说明。\n` : "本入口没有后台服务接线；只保存安排，需要自行运行 worker 才会执行。\n") +
          "通知提交不等于你已收到；结果保存在任务收件箱。允许本次安排？ [y/n] "
        );
      };
      return options.automationStatus ? options.automationStatus().then(render, err => render({ available: false, registered: false, running: false, todoistPlanningAvailable: false, message: String(err) })) : render();
    }
    const id = typeof req.id === "string" ? req.id : "";
    if (action === "cancel") {
      return store.get(id).then(current => !current.ok || current.value.arrangement?.kind !== "reminder" ? undefined : reminderConfirmation({
        action: "cancel", prompt: current.value.prompt, runAt: current.value.runAt, clock: speechClock(),
        footnote: "取消后不会再为这条提醒提交通知。已经提交的通知不会撤回。",
      }));
    }
    if (action === "repeat_pause" || action === "repeat_resume" || action === "repeat_cancel") {
      const reminderAction = action === "repeat_pause" ? "pause" : action === "repeat_resume" ? "resume" : "cancel";
      return store.getRecurring(id).then(current => {
        const series = current.ok ? current.value.recurringTask : undefined;
        return series?.arrangement?.kind !== "reminder" ? undefined : reminderConfirmation({
          action: reminderAction, prompt: series.prompt, recurrence: series.recurrence, clock: speechClock(),
          footnote: "只变更后续安排，不重放已经执行的结果，也不撤回已经提交的通知。",
        });
      });
    }
    if (action === "reschedule") {
      return store.get(id).then(current => current.ok && current.value.arrangement?.kind === "reminder" && typeof req.runAt === "string"
        ? reminderConfirmation({ action: "reschedule", prompt: current.value.prompt, runAt: req.runAt, previousRunAt: current.value.runAt, clock: speechClock(), footnote: "保存时会再次核对状态。改期不代表通知已经送达。" })
        : formatTaskRescheduleConfirmation({ id: req.id, runAt: req.runAt }, current));
    }
    return undefined;
  }

  function speakOnce(action: ReminderSpeechAction, result: TaskToolResult<TaskRecordV3>): TaskToolResult<TaskRecordV3> {
    if (!result.ok || result.value.arrangement?.kind !== "reminder") return result;
    const raw = reminderReadback(action, { prompt: result.value.prompt, runAt: result.value.runAt, clock: speechClock() });
    return { ...result, readback: action === "schedule" || action === "reschedule" ? executionReadback(raw, result.backgroundReady) : raw };
  }

  function speakRecurring(action: ReminderSpeechAction, result: TaskToolResult<RecurringTaskRecord>): TaskToolResult<RecurringTaskRecord> {
    if (!result.ok || result.value.arrangement?.kind !== "reminder") return result;
    const raw = reminderReadback(action, { prompt: result.value.prompt, recurrence: result.value.recurrence, clock: speechClock() });
    return { ...result, readback: action === "schedule" || action === "resume" ? executionReadback(raw, result.backgroundReady) : raw };
  }

  async function checkArrangement(arrangement: TaskArrangement | undefined, prompt: string): Promise<SkillResult<null>> {
    if (arrangement === undefined) return { ok: true, value: null };
    if (!inputArrangementSchema.safeParse(arrangement).success) {
      return { ok: false, error: { code: "INVALID_INPUT", message: "Only complete reminder, Todoist planning or registered Skill arrangements are supported here; RSS requires the existing subscription binding" } };
    }
    if (arrangement.kind === "skill") {
      if (!options.checkSkillArrangement) return { ok: false, error: { code: "SKILL_UNAVAILABLE", message: "No registered Skill schedule validator is configured; no arrangement was saved" } };
      if (Buffer.byteLength(prompt, "utf8") > 4096) return { ok: false, error: { code: "INVALID_INPUT", message: "Skill input exceeds 4 KiB" } };
      return options.checkSkillArrangement(arrangement, prompt);
    }
    if (arrangement.kind === "todoist-brief") {
      let available = options.todoistPlanning?.available === true;
      try { if (options.todoistPlanning?.check) available = await options.todoistPlanning.check(); } catch { available = false; }
      if (!available) return { ok: false, error: { code: "INVALID_INPUT", message: "The background Todoist planning source is unavailable; no arrangement was saved" } };
    }
    return { ok: true, value: null };
  }

  async function serviceAfterSave<T extends TaskRecordV3 | RecurringTaskRecord>(result: TaskStoreResult<T>, kind: "once" | "recurring", arrangement?: TaskArrangement): Promise<TaskToolResult<T>> {
    if (!result.ok || arrangement === undefined) return result;
    if (!options.afterArrangementSaved) return { ...result, taskSaved: true, backgroundReady: false };
    try {
      const service = await options.afterArrangementSaved({ kind, task: result.value } as SavedTaskArrangement);
      return { ...result, service, taskSaved: true, backgroundReady: service.enabled && service.ready === true };
    } catch (error) {
      return { ...result, taskSaved: true, backgroundReady: false, service: { enabled: false, message: `Arrangement saved, but background service setup failed: ${error instanceof Error ? error.message.slice(0, 512) : "unknown error"}` } };
    }
  }

  async function backgroundAfterUpdate<T extends TaskRecordV3 | RecurringTaskRecord>(result: TaskStoreResult<T>): Promise<TaskToolResult<T>> {
    if (!result.ok || result.value.arrangement === undefined) return result;
    try { return { ...result, taskSaved: true, backgroundReady: (await options.backgroundStatus?.())?.ready === true }; }
    catch { return { ...result, taskSaved: true, backgroundReady: false }; }
  }

  return {
    id: "task",
    instructionPlacement: { section: "body", rank: 900 },
    setup(ctx) {
      const permission = { confirmation };
      if (options.workTaskCreate) {
        ctx.registerTool(createWorkTaskCreateTool(options.workTaskCreate), { confirmation, defaults: { remember: "never" } });
        ctx.addInstructions(WORK_TASK_CREATE_INSTRUCTIONS);
      }
      const createTimeout = options.afterArrangementSaved === undefined ? 1_000 : 30_000;

      ctx.registerTool({
        metadata: meta("task_read", "read", true, 1_000),
        tool: tool({
          description: "Read scheduled tasks and daily/weekly response schedules in the configured workspace. action=\"list\" lists one-time tasks (optional status: pending|running|completed|cancelled|attention, limit, recurringTaskId, inbox); \"get\" reads one task by id; \"repeat_list\" lists recurring schedules (optional status: active|paused|cancelled, limit); \"repeat_get\" reads one schedule and its latest task run by id.",
          inputSchema: taskReadInputSchema,
          outputSchema: taskReadOutputSchema,
          execute: async (input, { abortSignal }) => {
            const signal = abortSignal ?? neverAborted;
            throwIfAborted(signal);
            let res: z.infer<typeof taskReadOutputSchema>;
            if (input.action === "list") {
              res = await store.list({
                ...(input.status === undefined ? {} : { status: input.status as TaskListStatusFilter }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
                ...(input.recurringTaskId === undefined ? {} : { recurringTaskId: input.recurringTaskId }),
                ...(input.inbox === undefined ? {} : { inbox: input.inbox }),
              });
            } else if (input.action === "get") {
              res = await store.get(input.id!);
            } else if (input.action === "repeat_list") {
              res = await store.listRecurring({
                ...(input.status === undefined ? {} : { status: input.status as RecurringTaskRecord["status"] }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
              });
            } else {
              res = await store.getRecurring(input.id!);
            }
            throwIfAborted(signal);
            return res;
          },
        }),
      }, permission);

      ctx.registerTool({
        metadata: meta("task_write", "write", false, createTimeout),
        tool: tool({
          description: "Create, reschedule, cancel, acknowledge, or manage daily/weekly schedules. Actions: \"create\" (prompt, runAt, optional arrangement), \"reschedule\" (id, runAt; one-time tasks only, keeps ID), \"cancel\" (id; before worker claims it), \"ack\" (id; only after explicit user confirmation of a terminal task), \"repeat_create\" (prompt, recurrence with fixed UTC offset, optional arrangement), \"repeat_pause\"/\"repeat_resume\"/\"repeat_cancel\" (id). A natural-language reminder must set arrangement {kind:\"reminder\", source:\"none\", notification:\"always\", declarationVersion:1}; that delivers once without a model Run. A complete arrangement may instead declare a read-only Todoist brief or a registered tool-free text Skill pinned by skillId/skillHash (source none, notification always; prompt at most 4 KiB, no inherited Memory or tools). RSS requires its existing bound subscription. Approval covers saving the displayed arrangement and host background setup; report service state separately from execution or delivery. When the result includes readback, that sentence is the entire user-visible reply.",
          inputSchema: taskWriteInputSchema,
          outputSchema: taskWriteOutputSchema,
          execute: async (input, { abortSignal }): Promise<TaskToolResult<TaskRecordV3> | TaskToolResult<RecurringTaskRecord>> => {
            const signal = abortSignal ?? neverAborted;
            throwIfAborted(signal);
            if (input.action === "create") {
              const checked = await checkArrangement(input.arrangement, input.prompt!);
              if (!checked.ok) return checked;
              throwIfAborted(signal);
              const normalized: CreateTaskInput = { prompt: input.prompt!, runAt: input.runAt!, ...(input.arrangement === undefined ? {} : { arrangement: input.arrangement }) };
              return speakOnce("schedule", await serviceAfterSave(await toolCommitResult(store.create(normalized, signal)), "once", input.arrangement));
            }
            if (input.action === "repeat_create") {
              const checked = await checkArrangement(input.arrangement, input.prompt!);
              if (!checked.ok) return checked;
              throwIfAborted(signal);
              const normalized: CreateRecurringTaskInput = { prompt: input.prompt!, recurrence: input.recurrence!, ...(input.arrangement === undefined ? {} : { arrangement: input.arrangement }) };
              return speakRecurring("schedule", await serviceAfterSave(await toolCommitResult(store.createRecurring(normalized, signal)), "recurring", input.arrangement));
            }
            if (input.action === "cancel") return speakOnce("cancel", await toolCommitResult(store.cancel(input.id!, signal)));
            if (input.action === "reschedule") return speakOnce("reschedule", await backgroundAfterUpdate(await toolCommitResult(store.reschedule(input.id!, input.runAt!, signal))));
            if (input.action === "ack") return toolCommitResult(store.acknowledge(input.id!, signal));
            if (input.action === "repeat_pause") return speakRecurring("pause", await toolCommitResult(store.pauseRecurring(input.id!, signal)));
            if (input.action === "repeat_resume") return speakRecurring("resume", await backgroundAfterUpdate(await toolCommitResult(store.resumeRecurring(input.id!, signal))));
            return speakRecurring("cancel", await toolCommitResult(store.cancelRecurring(input.id!, signal)));
          },
        }),
      }, permission);

      ctx.addInstructions(TASK_INSTRUCTIONS);
      if (options.schedulableSkills?.length) ctx.addInstructions(skillScheduleInstructions(options.schedulableSkills));

      ctx.registerCommand({
        name: "task",
        execute(args) {
          const { action, rest } = parseCommandArgs(args);
          const bad = (usage = TASK_COMMAND_USAGE) => { ctx.notify(usage); };
          if (action === "create") {
            const ws = rest.search(/\s/);
            const prompt = ws === -1 ? "" : rest.slice(ws).trim();
            return !prompt ? bad() : runCommand(ctx, () => store.create({ runAt: rest.slice(0, ws), prompt }), r => `Task created: ${JSON.stringify(r)}`);
          }
          if (action === "list") {
            const s = rest.trim();
            if (s && (!taskListStatusSchema.safeParse(s).success || /\s/.test(s))) return bad();
            return runCommand(ctx, () => store.list(s ? { status: s as TaskListStatusFilter } : {}), renderList);
          }
          if (action === "inbox") return rest.trim() ? bad() : runCommand(ctx, () => store.list({ inbox: true }), renderList);
          if (action === "show" || action === "cancel" || action === "ack") {
            const id = singleToken(rest);
            if (!id) return bad();
            if (action === "show") return runCommand(ctx, () => store.get(id), renderDetail);
            return action === "cancel"
              ? runCommand(ctx, () => store.cancel(id), r => `Task cancelled: ${JSON.stringify(r)}`)
              : runCommand(ctx, () => store.acknowledge(id), r => `Task acknowledged: ${JSON.stringify(r)}`);
          }
          if (action === "reschedule") {
            const m = /^(\S+)\s+(\S+)$/.exec(rest.trim());
            if (!m) return bad();
            return runCommand(ctx, async () => {
              const before = await store.get(m[1]!);
              if (!before.ok) return before;
              const after = await store.reschedule(m[1]!, m[2]!);
              return after.ok ? { ok: true as const, value: { before: before.value, after: after.value } } : after;
            }, ({ before, after }) => `Task rescheduled: ID: ${after.id}; previous runAt (observed): ${before.runAt}; new runAt: ${after.runAt}`);
          }
          if (action === "repeat") {
            const { action: repAction, rest: repRest } = parseCommandArgs(rest);
            if (repAction === "create") {
              const parsed = parseRecurringCreate(repRest);
              return !parsed ? bad(TASK_REPEAT_COMMAND_USAGE) : runCommand(ctx, () => store.createRecurring(parsed), r => `Recurring task created: ${JSON.stringify(r)}`);
            }
            if (repAction === "list") {
              const s = repRest.trim();
              if (s && (!recurringTaskStatusSchema.safeParse(s).success || /\s/.test(s))) return bad(TASK_REPEAT_COMMAND_USAGE);
              return runCommand(ctx, () => store.listRecurring(s ? { status: s as RecurringTaskRecord["status"] } : {}), renderRecurringList);
            }
            if (repAction === "show" || repAction === "pause" || repAction === "resume" || repAction === "cancel") {
              const id = singleToken(repRest);
              if (!id) return bad(TASK_REPEAT_COMMAND_USAGE);
              if (repAction === "show") return runCommand(ctx, () => store.getRecurring(id), renderRecurringDetail);
              const [op, label] = repAction === "pause" ? [() => store.pauseRecurring(id), "paused"]
                : repAction === "resume" ? [() => store.resumeRecurring(id), "resumed"]
                : [() => store.cancelRecurring(id), "cancelled"];
              return runCommand(ctx, op, r => `Recurring task ${label}: ${JSON.stringify(r)}`);
            }
            return bad(TASK_REPEAT_COMMAND_USAGE);
          }
          bad();
        },
      });
    },
  };
}
