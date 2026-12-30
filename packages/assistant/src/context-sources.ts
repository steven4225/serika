import type { Project } from "./project.js";
import type { UIMessage } from "ai";
import type { ReferenceSource } from "./context-assembler.js";
import type { DreamingService } from "./dreaming.js";
import { createForegroundTaskReference } from "./foreground-autonomy.js";
import { buildTaskContextMessage, formatLocalTaskTime } from "./task-instructions.js";

/** Current time/time zone and the message's receive time, for task scheduling. */
export function createTaskTimeSource(project: Project | null = null, options: { taskEnabled?: boolean } = {}): ReferenceSource {
  const taskEnabled = options.taskEnabled ?? true;
  return {
    name: "task-time",
    slots: ["task-time"],
    collect: ({ now, timeZone, user }) => {
      const receivedAt = typeof (user?.metadata as Record<string, unknown> | undefined)?.receivedAt === "string"
        ? (user!.metadata as { receivedAt: string }).receivedAt
        : undefined;
      const message: UIMessage = taskEnabled
        ? buildTaskContextMessage({ now, timeZone, ...(receivedAt ? { receivedAt } : {}) })
        : {
            id: "runloom-task-instructions",
            role: "assistant",
            parts: [{
              type: "text",
              text: "Current local time: " + formatLocalTaskTime(now, timeZone) + " (" + timeZone + ")." +
                (receivedAt ? " Current user message received at: " + formatLocalTaskTime(new Date(receivedAt), timeZone) + "." : ""),
            }],
          };
      message.parts.push({ type: "text", text: "Host-selected project: " + JSON.stringify(project ? { name: project.name, directory: project.directory, kind: project.kind } : null) });
      return { messages: { "task-time": message } };
    },
  };
}

/** Host-selected learned procedures, primary preparations only. */
export function createLearnedSkillSource(options: {
  dreaming: DreamingService | undefined;
  threadId: string;
}): ReferenceSource {
  return {
    name: "learned-skills",
    slots: ["learned-skills"],
    collect: async ({ signal }) => {
      if (!options.dreaming) return {};
      const selected = await options.dreaming.index(signal);
      if (!selected.ok) throw new Error(`${selected.error.code}: ${selected.error.message}`);
      if (!selected.value.length) return {};
      return { messages: { "learned-skills": { id: "learned-skills", role: "assistant", metadata: { source: "learned-skill-reference", skills: selected.value.map(({ id, revision, title }) => ({ id, revision, title })) },
        parts: [{ type: "text", text: "Existing method index (read with memory_read):\n" + JSON.stringify(selected.value) }] } } };
    },
  };
}

/** The active WorkTask contract, while a WorkTask Run is executing. */
export function createWorkTaskSource(active: () => UIMessage | undefined): ReferenceSource {
  return { name: "work-task", slots: ["work-task"], collect: () => ({ messages: { "work-task": active() } }) };
}

/** The current foreground request plus accepted Steer corrections. */
export function createForegroundTaskSource(request: () => UIMessage | undefined): ReferenceSource {
  return {
    name: "foreground-task",
    slots: ["foreground-task"],
    collect: ({ primary, messages }) => {
      const current = primary ? request() : undefined;
      return current ? { messages: { "foreground-task": createForegroundTaskReference(current, messages) } } : {};
    },
  };
}
