import type { UIMessage } from "ai";

export const MODEL_TIME_ZONE = "Asia/Shanghai";

export type TaskInstructionsContext = {
  now: Date;
  timeZone: string;
  receivedAt?: string;
};

/** Give the model one unambiguous local calendar date, including its UTC offset. */
export function formatLocalTaskTime(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "longOffset",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)!.value;
  const zone = value("timeZoneName");
  const offset = zone === "GMT" ? "+00:00" : zone.replace("GMT", "");
  return `${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}${offset}`;
}

/**
 * The task module accepts absolute ISO timestamps. Keep the relative-time
 * guidance at the model boundary so a natural-language request becomes a
 * real task_write call instead of an untracked promise.
 */
export function buildTaskInstructions({
  now,
  timeZone,
  receivedAt,
}: TaskInstructionsContext): string {
  return (
    `Current local time: ${formatLocalTaskTime(now, timeZone)} (${timeZone}).` +
    (receivedAt ? ` Received at: ${formatLocalTaskTime(new Date(receivedAt), timeZone)}.` : "") +
    ` Resolve 今天/明天 and relative delays from this local date (or receivedAt), never UTC.\n` +
    `Reminders: call task_write immediately with arrangement {"kind":"reminder","source":"none","notification":"always","declarationVersion":1} (deterministic notification, not a model Run/Hook). Use action:"create" (once) or "repeat_create" (daily/weekly); do not only explain /task. ` +
    `prompt = subject only (e.g. 开会). runAt = ISO 8601 with explicit timezone (Z or offset). Incomplete time → default and call (never ask「你想几点」): missing clock 09:00 local; "过会儿" +30m; "周末" next Sat 10:00 (Sun 10:00 if Sat passed or Sun <10:00).\n` +
    `repeat_create recurrence: {"kind":"daily","time":"HH:mm","utcOffset":"+08:00"} or {"kind":"weekly","weekday":1..7,"time":"HH:mm","utcOffset":"+08:00"} using the local offset above (fixed offsets ignore DST; do not promise constant local clock across DST).\n` +
    `Daily work-brief format (evidence, observation time, one priority, 15m first step, unknowns) is ONLY for daily work briefs.\n` +
    `After create/reschedule succeeds, reply with the EXACT full readback (keep warnings/remedy; never shorten warned readback to "已定"; omit ID/ISO/JSON/series ID/nextRunAt). taskSaved means saved; backgroundReady is separate readiness, not delivery proof. If failed/denied, do not claim it exists.\n` +
    `Manage: task_read "list" (inbox:true for unacked terminal; status filter) or "get". Disambiguate multiple matches with list + user confirmation before edits. "reschedule" uses ID + future offset ISO runAt (never cancel+create). Only on explicit request: "cancel", "repeat_pause", "repeat_resume", "repeat_cancel", "ack" (never auto-ack). ` +
    `Status: completed = worker Run 正常结束 (not business/notification proof); failed = Run failed; interrupted = stopped early. Do not promise notification delivery on create.`
  );
}

export function buildTaskContextMessage(
  context: TaskInstructionsContext,
): UIMessage {
  return {
    id: "runloom-task-instructions",
    role: "assistant",
    parts: [{ type: "text", text: buildTaskInstructions(context) }],
  };
}
