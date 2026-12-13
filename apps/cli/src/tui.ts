import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import type { UIMessage } from "ai";
import type { AgentEvent, MessageStore, RunHandle, RunRequest, RunResult } from "@serika/core";
import {
  isAutoConsolidationRequest,
  userMessageClock,
  type ToolConfirmation,
  type TuiCommand,
  type TuiResume,
} from "@serika/assistant";

type Runtime = { run<TContext>(request: RunRequest<TContext>): Promise<RunHandle> };
type TuiState =
  | { kind: "idle" }
  | { kind: "running"; handle: RunHandle }
  | { kind: "resuming"; controller: AbortController };

const isTTY = (stream: Readable | Writable): boolean => (stream as Readable & { isTTY?: boolean }).isTTY === true;
const positiveSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export interface RunTuiOptions {
  projectId?: string | null;
  runtime: Runtime;
  store: Pick<MessageStore, "getMessages">;
  threadId: string;
  agentId: string;
  input?: Readable;
  output?: Writable;
  generateId?: () => string;
  toolConfirmation?: ToolConfirmation;
  resume?: TuiResume;
  renderHome?: () => Promise<void>;
  commands?: ReadonlyMap<string, TuiCommand>;
  registerNotificationRedraw?: (redraw: () => void) => void;
}

function toolPartText(part: Extract<UIMessage["parts"][number], { type: "dynamic-tool" }>): string {
  if (part.state === "output-error") return `[tool ${part.toolName} failed: ${part.errorText}]`;
  if (part.state === "output-available") {
    return `[tool ${part.toolName}] ${typeof part.output === "string" ? part.output : JSON.stringify(part.output)}`;
  }
  return `[tool ${part.toolName}]`;
}

function messageText(message: UIMessage): string {
  return message.parts
    .map((part) => (part.type === "text" ? part.text : part.type === "dynamic-tool" ? toolPartText(part) : ""))
    .filter((text) => text.length > 0)
    .join(" ");
}

type UnknownToolAction = { toolName: string; toolCallId: string; summary: string; message: string };

function unknownToolInputSummary(toolName: string, input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const value = input as { path?: unknown; cwd?: unknown };
  if (typeof value.path === "string") return `path=${value.path}`;
  if (toolName === "shell_exec") {
    return typeof value.cwd === "string" ? `cwd=${value.cwd}; command=redacted` : "command=redacted";
  }
  return "input=redacted";
}

function formatCompletedAction(event: Extract<AgentEvent, { type: "tool.call.completed" }>): string | undefined {
  const { toolName, output } = event.data;
  if (typeof output !== "object" || output === null) return undefined;

  if (toolName === "write_file" || toolName === "edit_file") {
    const res = output as { ok?: unknown; path?: unknown; bytes?: unknown };
    if (res.ok === true && typeof res.path === "string" && Number.isInteger(res.bytes) && (res.bytes as number) >= 0) {
      return `${toolName}: ${res.path} (${res.bytes} bytes)`;
    }
    return undefined;
  }

  if (toolName === "pomodoro_start" || toolName === "pomodoro_status" || toolName === "pomodoro_cancel") {
    const res = output as {
      outcome?: unknown;
      status?: { state?: unknown; durationMinutes?: unknown; endsAt?: unknown; remainingSeconds?: unknown };
    };
    const { outcome, status } = res;
    if (typeof outcome !== "string" || typeof status?.state !== "string") return undefined;
    if (outcome === "started" && status.state === "running") {
      return Number.isInteger(status.durationMinutes) && typeof status.endsAt === "string"
        ? `${toolName}: 已启动 ${status.durationMinutes} 分钟番茄钟，预计 ${status.endsAt} 结束。`
        : undefined;
    }
    if (outcome === "cancelled" && status.state === "idle") return `${toolName}: 已取消番茄钟。`;
    if (outcome === "status") {
      if (status.state === "idle") return `${toolName}: 当前没有运行中的番茄钟。`;
      return Number.isInteger(status.remainingSeconds)
        ? `${toolName}: 番茄钟仍在运行，剩余 ${status.remainingSeconds} 秒。`
        : undefined;
    }
    if (outcome === "already_running" && status.state === "running") {
      return Number.isInteger(status.remainingSeconds)
        ? `${toolName}: 已有番茄钟运行中，剩余 ${status.remainingSeconds} 秒，未重置。`
        : undefined;
    }
    if (outcome === "not_running" && status.state === "idle") return `${toolName}: 当前没有运行中的番茄钟。`;
    return undefined;
  }

  if (toolName === "task_create" || toolName === "task_reschedule") {
    const res = output as { ok?: unknown; value?: { id?: unknown; runAt?: unknown; prompt?: unknown } };
    const val = res.value;
    if (res.ok !== true || typeof val !== "object" || val === null || typeof val.id !== "string" || typeof val.runAt !== "string") {
      return undefined;
    }
    if (toolName === "task_reschedule") return `task_reschedule: 已改期任务 ${val.id}，新执行时间 ${val.runAt}`;
    return typeof val.prompt === "string"
      ? `task_create: 已创建任务 ${val.id}，执行时间 ${val.runAt}，内容：${val.prompt}`
      : undefined;
  }

  if (toolName === "memory_apply_candidate") {
    const res = output as { ok?: boolean; value?: { memoryId?: unknown; memoryRevision?: unknown } };
    return res.ok === true && typeof res.value?.memoryId === "string" && positiveSafeInt(res.value.memoryRevision)
      ? `memory_apply_candidate: 已保存记忆 ${res.value.memoryId}，版本 ${res.value.memoryRevision}`
      : undefined;
  }

  if (toolName === "memory_add" || toolName === "memory_update") {
    const res = output as { ok?: unknown; entry?: { id?: unknown; revision?: unknown } | null };
    if (res.ok !== true || !res.entry || typeof res.entry.id !== "string" || !res.entry.id || !positiveSafeInt(res.entry.revision)) {
      return undefined;
    }
    const verb = toolName === "memory_update" ? "已更新记忆" : "已保存记忆";
    return `${toolName}: ${verb} ${res.entry.id}，版本 ${res.entry.revision}`;
  }

  if (toolName === "checkpoint_save") {
    const res = output as { ok?: unknown; checkpoint?: { id?: unknown; version?: unknown; status?: unknown } | null };
    const cp = res.checkpoint;
    if (
      res.ok === true &&
      cp &&
      typeof cp.id === "string" &&
      cp.id.length > 0 &&
      positiveSafeInt(cp.version) &&
      (cp.status === "active" || cp.status === "paused" || cp.status === "completed")
    ) {
      return `checkpoint_save: 已保存工作进度 ${cp.id}，版本 ${cp.version}，状态 ${cp.status}`;
    }
  }
  return undefined;
}

function renderHistory(output: Writable, messages: UIMessage[]): void {
  if (messages.length === 0) return;
  output.write("\nHistory (committed transcript)\n");
  for (const message of messages) {
    const role = isAutoConsolidationRequest(message) ? "auto-consolidation" : message.role;
    output.write(`${role}: ${messageText(message) || "[non-text message]"}\n`);
  }
  output.write("\n");
}

async function renderEvents(output: Writable, events: RunHandle["events"]) {
  let renderedText = "";
  let requestedMemoryTool = false;
  const completedActions: string[] = [];
  const unknownActions: UnknownToolAction[] = [];
  const requestedTools = new Map<string, { toolName: string; input: unknown }>();

  for await (const event of events) {
    switch (event.type) {
      case "model.retry.scheduled":
        output.write(
          `\n[model retry ${event.data.nextAttempt}/${event.data.maxAttempts} in ${event.data.delayMs}ms: ${event.data.error.code}]\n`,
        );
        break;
      case "message.delta":
        renderedText += event.data.text;
        output.write(event.data.text);
        break;
      case "step.started":
        output.write(`\n[step ${event.data.stepNumber}] `);
        break;
      case "tool.call.requested":
        requestedMemoryTool ||= event.data.toolName.startsWith("memory_");
        requestedTools.set(event.data.toolCallId, { toolName: event.data.toolName, input: event.data.input });
        output.write(`\n[tool ${event.data.toolName}]\n`);
        break;
      case "tool.call.failed":
        output.write(`\n[tool failed: ${event.data.error.message}]\n`);
        if (event.data.error.code === "TOOL_OUTCOME_UNKNOWN") {
          const requested = requestedTools.get(event.data.toolCallId);
          unknownActions.push({
            toolName: event.data.toolName,
            toolCallId: event.data.toolCallId,
            summary: unknownToolInputSummary(event.data.toolName, requested?.input),
            message: event.data.error.message,
          });
        }
        break;
      case "tool.call.completed": {
        const line = formatCompletedAction(event);
        if (line !== undefined) completedActions.push(line);
        break;
      }
      default:
        break;
    }
  }
  return { renderedText, requestedMemoryTool, completedActions, unknownActions };
}

function renderResult(
  output: Writable,
  result: RunResult,
  renderedText: string,
  completedActions: readonly string[],
  unknownActions: readonly UnknownToolAction[],
): void {
  if (result.status === "completed") {
    output.write(renderedText.length === 0 && result.text.length > 0 ? `\n\n${result.text}\n\n` : "\n\n");
    return;
  }
  output.write(`\n\nRun ${result.status}`);
  if (result.error) output.write(`: ${result.error.message}`);
  if (completedActions.length > 0) {
    output.write("\n已完成的操作：\n");
    for (const line of completedActions) output.write(`- ${line}\n`);
  }
  if (unknownActions.length > 0) {
    output.write("结果不确定，重试前请先核查：\n");
    for (const action of unknownActions) {
      output.write(`- ${action.toolName} (${action.summary || action.toolCallId}): ${action.message}\n`);
    }
    output.write("本次 Run 不会自动重试该操作。\n");
  }
  output.write("\n\n");
}

function commandParts(line: string): { name: string; args: string } {
  const trimmed = line.trim();
  const whitespace = trimmed.search(/\s/);
  return whitespace === -1
    ? { name: trimmed.slice(1), args: "" }
    : { name: trimmed.slice(1, whitespace), args: trimmed.slice(whitespace).trimStart() };
}

export async function runTui(options: RunTuiOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const generateId = options.generateId ?? (() => crypto.randomUUID());
  renderHistory(output, await options.store.getMessages(options.threadId));
  if (options.renderHome !== undefined) {
    try {
      await options.renderHome();
    } catch (error) {
      output.write(`\n[home] Failed: ${String(error)}\n`);
    }
  }

  const readline = createInterface({ input, output, terminal: isTTY(input) && isTTY(output) });
  let state: TuiState = { kind: "idle" };
  let runStarting = false;
  let cancelSentForRun: string | undefined;
  let stopRequestReason: string | undefined;
  let inputClosed = false;
  let dispatchingCommand = false;
  const tasks = new Set<Promise<void>>();
  const getState = (): TuiState => state;

  options.registerNotificationRedraw?.(() => {
    if (isTTY(input) && !inputClosed && state.kind === "idle" && !runStarting && !dispatchingCommand) {
      readline.prompt(true);
    }
  });
  if (isTTY(input)) readline.prompt();

  const requestStop = (reason: string, announce: boolean): void => {
    if (stopRequestReason === undefined) stopRequestReason = reason;
    if (state.kind === "running") {
      const handle = state.handle;
      if (cancelSentForRun !== handle.runId) {
        cancelSentForRun = handle.runId;
        void handle.cancel(reason);
        if (announce) output.write("\nCancelling current run...\n");
      }
      stopRequestReason = undefined;
      return;
    }
    if (state.kind === "resuming") {
      state.controller.abort(new DOMException("Git inspection cancelled", "AbortError"));
      if (announce) output.write("\nCancelling Git inspection...\n");
      stopRequestReason = undefined;
      return;
    }
    if (!runStarting) readline.close();
  };

  const executeRun = async (agentId: string, message: UIMessage, signal?: AbortSignal, started?: () => void) => {
    options.toolConfirmation?.beginRun();
    try {
      const handle = await options.runtime.run({
        agentId,
        threadId: options.threadId,
        messages: [message],
        context: { agentId },
        ...(signal ? { signal } : {}),
      });
      state = { kind: "running", handle };
      started?.();
      cancelSentForRun = undefined;
      const pendingStopReason = stopRequestReason;
      stopRequestReason = undefined;
      if (pendingStopReason !== undefined || signal?.aborted) {
        await handle.cancel(
          pendingStopReason ?? (signal?.reason instanceof Error ? signal.reason.message : "Foreground chat has priority"),
        );
      }
      const eventsDone = renderEvents(output, handle.events);
      const result = await handle.result;
      const rendered = await eventsDone;
      renderResult(output, result, rendered.renderedText, rendered.completedActions, rendered.unknownActions);
      state = { kind: "idle" };
      return { result, requestedMemoryTool: rendered.requestedMemoryTool };
    } finally {
      options.toolConfirmation?.endRun();
    }
  };

  const submit = async (text: string): Promise<void> => {
    if (state.kind !== "idle" || runStarting) {
      output.write("\nBusy: wait for the current run to finish.\n");
      return;
    }
    if (text.trim() === "") return;
    runStarting = true;
    let runStarted = false;
    try {
      const userMessage: UIMessage = {
        id: generateId(),
        role: "user",
        parts: [{ type: "text", text }],
        metadata: { ...userMessageClock(), memoryProjectId: options.projectId ?? null },
      };
      options.resume?.beginRun();
      try {
        await executeRun(options.agentId, userMessage, undefined, () => {
          runStarted = true;
        });
      } finally {
        options.resume?.endRun();
      }
    } catch (error) {
      output.write(`\n\n${runStarted ? "Run could not finish" : "Run could not start"}: ${String(error)}\n\n`);
    } finally {
      state = { kind: "idle" };
      runStarting = false;
      cancelSentForRun = undefined;
      stopRequestReason = undefined;
      if (isTTY(input) && !inputClosed) readline.prompt();
    }
  };

  const dispatchCommand = async (line: string): Promise<void> => {
    const { name, args } = commandParts(line);
    if (name === "resume" && options.resume !== undefined) {
      if (args.trim() !== "") {
        output.write("\n[resume] Usage: /resume\n");
        return;
      }
      if (state.kind !== "idle" || runStarting) {
        output.write("\nBusy: wait for the current operation to finish.\n");
        return;
      }
      options.resume.clear();
      const controller = new AbortController();
      state = { kind: "resuming", controller };
      output.write("\nInspecting Git reality...\n");
      const task = (async () => {
        try {
          const message = await options.resume!.inspect(controller.signal);
          if (controller.signal.aborted) {
            options.resume!.clear();
            output.write("\n[resume] Cancelled.\n");
          } else {
            output.write(`\n[resume] ${message}\n`);
          }
        } catch (error) {
          options.resume!.clear();
          output.write(controller.signal.aborted ? "\n[resume] Cancelled.\n" : `\n[resume] Failed: ${String(error)}\n`);
        } finally {
          if (state.kind === "resuming" && state.controller === controller) state = { kind: "idle" };
          if (state.kind === "idle" && isTTY(input) && !inputClosed && !runStarting && !dispatchingCommand) {
            readline.prompt();
          }
        }
      })();
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return;
    }

    const command = name === "" ? undefined : options.commands?.get(name);
    if (command === undefined) {
      output.write(`\nUnknown command: ${line.trim()}\n`);
      return;
    }
    try {
      dispatchingCommand = true;
      await command.execute(args);
    } catch (error) {
      output.write(`\nCommand /${name} failed: ${String(error)}\n`);
    } finally {
      dispatchingCommand = false;
    }
  };

  readline.on("SIGINT", () => {
    if (state.kind !== "idle" || runStarting) requestStop("user_interrupt", true);
    else readline.close();
  });

  try {
    for await (const line of readline) {
      if (options.toolConfirmation?.handleLine(line) === true) continue;
      if (getState().kind === "resuming") {
        output.write("\nBusy: Git inspection is in progress.\n");
        continue;
      }
      if (state.kind === "idle" && !runStarting && line.trim().startsWith("/")) {
        await dispatchCommand(line);
        if (isTTY(input) && !inputClosed) readline.prompt();
        continue;
      }
      const task = submit(line);
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
    }
    inputClosed = true;
    requestStop("stdin_closed", false);
    await Promise.all(tasks);
  } finally {
    options.resume?.clear();
    readline.close();
  }
}
