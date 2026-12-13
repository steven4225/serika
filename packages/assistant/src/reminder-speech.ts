import type { Recurrence } from "./recurrence.js";

export type ReminderSpeechClock = { now: Date; timeZone: string };
export type ReminderSpeechAction = "schedule" | "reschedule" | "cancel" | "pause" | "resume";
export type ReminderConfirmAction = "save" | "reschedule" | "cancel" | "pause" | "resume";

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"] as const;
const ISO_WEEKDAY = ["", "一", "二", "三", "四", "五", "六", "日"] as const;
const ACTION_PREFIX: Record<ReminderSpeechAction, string> = {
  schedule: "已定", reschedule: "已改到", cancel: "已取消", pause: "已暂停", resume: "已恢复",
};
const CONFIRM_QUESTION: Record<ReminderConfirmAction, string> = {
  save: "允许这次保存？ [y/n] ", reschedule: "允许这次改期？ [y/n] ",
  cancel: "允许这次取消？ [y/n] ", pause: "允许这次暂停？ [y/n] ", resume: "允许这次恢复？ [y/n] ",
};

export function reminderSubject(prompt: string): string {
  const compact = prompt.trim().replace(/\s+/g, " ");
  const stripped = compact.replace(/^(?:请)?提醒(?:我|一下)?/, "").trim();
  return stripped || compact || "这件事";
}

export function readRecurrence(value: unknown): Recurrence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  if (r.kind === "daily" && typeof r.time === "string" && typeof r.utcOffset === "string") {
    return { kind: "daily", time: r.time, utcOffset: r.utcOffset };
  }
  if (r.kind === "weekly" && typeof r.time === "string" && typeof r.utcOffset === "string" &&
      typeof r.weekday === "number" && Number.isInteger(r.weekday) && r.weekday >= 1 && r.weekday <= 7) {
    return { kind: "weekly", weekday: r.weekday, time: r.time, utcOffset: r.utcOffset };
  }
  return undefined;
}

function localParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === type)?.value ?? "");
  const h = read("hour");
  return { year: read("year"), month: read("month"), day: read("day"), hour: h === 24 ? 0 : h, minute: read("minute") };
}

const clockText = (hour: number, minute: number): string => `${hour}:${String(minute).padStart(2, "0")}`;
const dayIndex = (p: { year: number; month: number; day: number }) => Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000);

function clockFromHHMM(value: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return value;
  const h = Number(m[1]), min = Number(m[2]);
  return h > 23 || min > 59 ? value : clockText(h, min);
}

export function formatOnceWhen(runAt: string, clock: ReminderSpeechClock): string {
  const time = Date.parse(runAt);
  if (!Number.isFinite(time)) return runAt;
  const target = localParts(new Date(time), clock.timeZone);
  const delta = dayIndex(target) - dayIndex(localParts(clock.now, clock.timeZone));
  const hm = clockText(target.hour, target.minute);
  if (delta === 0) return `今天 ${hm}`;
  if (delta === 1) return `明天 ${hm}`;
  if (delta >= 2 && delta <= 6) return `周${WEEKDAY[new Date(Date.UTC(target.year, target.month - 1, target.day)).getUTCDay()] ?? "日"} ${hm}`;
  return `${target.year}年${target.month}月${target.day}日 ${hm}`;
}

export const repeatLabel = (recurrence: Recurrence): string =>
  recurrence.kind === "daily" ? "每天" : `每周${ISO_WEEKDAY[recurrence.weekday] ?? ""}`;

export function reminderWhen(input: { runAt?: string | undefined; recurrence?: Recurrence | undefined; clock: ReminderSpeechClock }): { time: string; repeat: string; phrase: string } {
  if (input.recurrence !== undefined) {
    const hm = clockFromHHMM(input.recurrence.time), repeat = repeatLabel(input.recurrence);
    return { time: hm, repeat, phrase: `${repeat} ${hm}` };
  }
  const when = input.runAt === undefined ? "时间未定" : formatOnceWhen(input.runAt, input.clock);
  return { time: when, repeat: "不重复", phrase: when };
}

export const reminderReadback = (
  action: ReminderSpeechAction,
  input: { prompt: string; runAt?: string | undefined; recurrence?: Recurrence | undefined; clock: ReminderSpeechClock },
): string => `${ACTION_PREFIX[action]}：${reminderWhen(input).phrase} 提醒${reminderSubject(input.prompt)}`;

export interface ReminderConfirmationFields {
  action: ReminderConfirmAction;
  time: string;
  repeat: string;
  subject: string;
  previous?: string;
  footnote?: string;
}

export interface ReminderConfirmationInput {
  action: ReminderConfirmAction;
  prompt: string;
  runAt?: string | undefined;
  recurrence?: Recurrence | undefined;
  previousRunAt?: string | undefined;
  clock: ReminderSpeechClock;
  footnote?: string | undefined;
}

export function reminderConfirmationFields(input: ReminderConfirmationInput): ReminderConfirmationFields {
  const spoken = reminderWhen({
    ...(input.runAt === undefined ? {} : { runAt: input.runAt }),
    ...(input.recurrence === undefined ? {} : { recurrence: input.recurrence }),
    clock: input.clock,
  });
  return {
    action: input.action, time: spoken.time, repeat: spoken.repeat, subject: reminderSubject(input.prompt),
    ...(input.previousRunAt === undefined ? {} : { previous: `${formatOnceWhen(input.previousRunAt, input.clock)}（预览，不锁定这条提醒）` }),
    ...(input.footnote ? { footnote: input.footnote } : {}),
  };
}

export function reminderConfirmationText(fields: ReminderConfirmationFields): string {
  const lines = ["提醒确认", `时间：${fields.time}`, `重复：${fields.repeat}`, `内容：${fields.subject}`];
  if (fields.previous !== undefined) lines.push(`原时间：${fields.previous}`);
  if (fields.footnote !== undefined) lines.push(fields.footnote);
  lines.push(CONFIRM_QUESTION[fields.action]);
  return `\n${lines.join("\n")}\n`;
}

export function reminderConfirmation(input: ReminderConfirmationInput): { text: string; reminder: ReminderConfirmationFields } {
  const reminder = reminderConfirmationFields(input);
  return { text: reminderConfirmationText(reminder), reminder };
}

export const formatReminderConfirmation = (input: ReminderConfirmationInput): string => reminderConfirmation(input).text;
