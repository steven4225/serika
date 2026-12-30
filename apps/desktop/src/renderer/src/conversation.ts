import type { MemoryFactReceipt } from "@serika/assistant";
import type { AgentEvent, RunResult } from "@serika/core";
import type { UIMessage } from "ai";
import { presentComputerResult, presentShellExec, type ShellProgressBuffer, type ToolRowStatus } from "../../shared/execution-records.js";
import type { AssistantSteerRecord, ExecutionRunRecord, ExecutionToolRecord, ToolActivity } from "../../shared/ui-contract.js";

export type { ToolRowStatus };

export interface FileToolReceipt { kind: "file"; path: string; bytes: number }

export function fileToolReceipt(toolName: string, output: unknown): FileToolReceipt | undefined {
  if (!["read_file", "write_file", "edit_file"].includes(toolName) || typeof output !== "object" || output === null || Array.isArray(output)) {
    return undefined;
  }
  const result = output as { ok?: unknown; path?: unknown; bytes?: unknown; truncated?: unknown };
  if (result.ok !== true || result.truncated === true || typeof result.path !== "string" || !result.path.trim()
    || typeof result.bytes !== "number" || !Number.isSafeInteger(result.bytes) || result.bytes < 0) {
    return undefined;
  }
  return { kind: "file", path: result.path, bytes: result.bytes };
}

export interface ToolRow {
  kind: "tool"; key: string; toolCallId: string; runId?: string; inputAction?: string; inputPath?: string; inputCommand?: string; inputCwd?: string;
  fileContent?: { text: string; truncated: boolean }; fileChange?: { before?: string; after: string; truncated: boolean };
  errorCode?: string; recordedAt?: string; historical?: true; toolName: string; status: ToolRowStatus; outcomeSource?: "full";
  receipt?: FileToolReceipt; reminder?: { readback: string; backgroundReady?: boolean }; detail?: string;
  stdout?: string; stderr?: string; output?: string; progressTruncated?: boolean; timedOut?: boolean; cancelled?: boolean; exitCode?: number | null;
}

export interface TextRow {
  attachments?: { name: string; url?: string }[];
  kind: "text"; key: string; role: "user" | "assistant" | "system"; text: string; committed: boolean;
  steer?: true; steerRecord?: AssistantSteerRecord; memoryReceipts?: readonly MemoryFactReceipt[];
}

export interface StepRow { kind: "step"; key: string; step: number }
export interface ResultRow { kind: "result"; key: string; status: RunResult["status"]; completion?: NonNullable<RunResult["completion"]>; detail?: string }
export type ConversationRow = ToolRow | TextRow | StepRow | ResultRow;

export function annotateMemoryReceipts(rows: readonly ConversationRow[], receipts: readonly MemoryFactReceipt[], threadId: string): ConversationRow[] {
  return rows.map((row) => {
    if (row.kind !== "text" || row.role !== "user" || !row.committed) return row;
    const { memoryReceipts: _prev, ...source } = row;
    const matching = receipts
      .filter((r) => r.threadId === threadId && row.key === `h:${r.sourceMessageId}:text:0`)
      .filter((r, i, all) => all.findIndex((other) => other.id === r.id) === i);
    return matching.length ? { ...source, memoryReceipts: matching } : source;
  });
}

const HOST_ERROR_CODE = /^([A-Z][A-Z0-9_]{2,}):\s/;

function committedToolStatus(part: Extract<UIMessage["parts"][number], { type: "dynamic-tool" }>): Pick<ToolRow, "status" | "detail" | "reminder" | "errorCode"> {
  switch (part.state) {
    case "output-error": {
      if (part.errorText?.startsWith("STEER_SUPERSEDED")) return { status: "not_started", detail: "因补充要求停止，调用未派发" };
      const code = part.errorText === undefined ? undefined : HOST_ERROR_CODE.exec(part.errorText)?.[1];
      const status: ToolRowStatus = part.errorText?.startsWith("TOOL_OUTCOME_UNKNOWN") ? "unknown"
        : part.errorText?.startsWith("TOOL_DENIED") ? "denied" : "failed";
      return { status, detail: part.errorText, ...(code ? { errorCode: code } : {}) };
    }
    case "output-denied": return { status: "denied" };
    case "output-available": {
      const shell = presentShellExec(part.output);
      if (shell !== undefined) return { status: shell.status, ...(shell.detail ? { detail: shell.detail } : {}) };
      return presentComputerResult(part.toolName, part.output) ?? toolOutcome(part.output);
    }
    default: return { status: "requested" };
  }
}

function shellOutputFields(output: unknown): Pick<ToolRow, "output"> {
  const text = typeof output === "object" && output !== null ? (output as { output?: unknown }).output : undefined;
  return typeof text === "string" ? { output: text } : {};
}

function withShellFields(row: ToolRow, output: unknown): ToolRow {
  const shell = presentShellExec(output);
  if (shell === undefined) return row;
  return {
    ...row, status: shell.status, ...(shell.detail ? { detail: shell.detail } : {}),
    timedOut: shell.timedOut, cancelled: shell.cancelled,
    progressTruncated: row.progressTruncated === true || shell.truncated,
    ...(shell.exitCode !== undefined ? { exitCode: shell.exitCode } : {}),
    ...shellOutputFields(output),
  };
}

function toolInputFields(toolName: string, input: unknown): Pick<ToolRow, "inputAction" | "inputPath" | "inputCommand" | "inputCwd" | "fileChange"> {
  if (typeof input !== "object" || input === null) return {};
  const action = (input as { action?: unknown }).action;
  const actionField = typeof action === "string" && action.length > 0 ? { inputAction: action } : {};
  if (toolName === "shell_exec" || toolName === "terminal_exec") {
    const { command, cwd } = input as { command?: unknown; cwd?: unknown };
    return {
      ...actionField,
      ...(typeof command === "string" && command.length > 0 ? { inputCommand: command } : {}),
      ...(typeof cwd === "string" && cwd.length > 0 ? { inputCwd: cwd } : {}),
    };
  }
  const { path, oldText, newText, content } = input as { path?: unknown; oldText?: unknown; newText?: unknown; content?: unknown };
  const after = toolName === "edit_file" && typeof oldText === "string" && typeof newText === "string" ? newText
    : toolName === "write_file" && typeof content === "string" ? content : undefined;
  const before = toolName === "edit_file" && typeof oldText === "string" ? oldText : undefined;
  const preview = (text: string) => text.slice(0, 4_000).replace(/[\uD800-\uDBFF]$/u, "");
  return {
    ...actionField,
    ...(typeof path === "string" && path.length > 0 ? { inputPath: path } : {}),
    ...(after !== undefined ? {
      fileChange: { after: preview(after), ...(before !== undefined ? { before: preview(before) } : {}), truncated: after.length > 4_000 || (before?.length ?? 0) > 4_000 },
    } : {}),
  };
}

function receiptInputFields(tool: ExecutionToolRecord): ReturnType<typeof toolInputFields> {
  if (tool.inputTruncated) return {};
  try {
    return toolInputFields(tool.toolName, JSON.parse(tool.inputPreview));
  } catch {
    return {};
  }
}

function outputErrorCode(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) return undefined;
  const value = output as { ok?: unknown; error?: { code?: unknown } };
  return value.ok === false && typeof value.error?.code === "string" ? value.error.code : undefined;
}

function withFileReceipt(row: ToolRow, output: unknown): ToolRow {
  const receipt = fileToolReceipt(row.toolName, output);
  const errorCode = outputErrorCode(output);
  const { receipt: _r, errorCode: _c, fileContent: _f, ...withoutReceipt } = row;
  const value = output as { ok?: unknown; content?: unknown; entries?: { name?: unknown; type?: unknown }[]; truncated?: unknown } | null;
  const content = row.toolName === "read_file" && typeof value?.content === "string" ? value.content
    : row.toolName === "list_directory" && Array.isArray(value?.entries)
      ? value.entries.map((e) => typeof e.name === "string" ? `${e.type === "directory" ? "▸ " : "  "}${e.name}` : "").join("\n")
      : undefined;
  const fileContent = row.status === "ok" && value?.ok === true && content !== undefined
    ? { text: content.slice(0, 12_000).replace(/[\uD800-\uDBFF]$/u, ""), truncated: content.length > 12_000 || value.truncated === true }
    : undefined;
  return {
    ...withoutReceipt,
    ...(fileContent ? { fileContent } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(row.status === "ok" && receipt ? { receipt } : {}),
  };
}

function messageAttachments(message: UIMessage): { name: string; url?: string }[] {
  const raw = (message.metadata as { attachments?: { name?: unknown }[] } | undefined)?.attachments;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => typeof item?.name === "string").slice(0, 4).map((item) => {
    const part = message.parts.find((p) => p.type === "file" && p.filename === item.name);
    return {
      name: item.name as string,
      ...(part?.type === "file" && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(part.url) ? { url: part.url } : {}),
    };
  });
}

export function rowsFromHistory(messages: readonly UIMessage[]): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let backgroundConsolidation = false;
  for (const message of messages) {
    if (message.role === "user") backgroundConsolidation = (message.metadata as { source?: string } | undefined)?.source === "auto-consolidation";
    if (backgroundConsolidation) continue;
    const role: TextRow["role"] = message.role === "user" || message.role === "assistant" ? message.role : "system";
    const steering = role === "user" && (message.metadata as { source?: string } | undefined)?.source === "steer";
    const attachments = messageAttachments(message);
    let text = "";
    let textIndex = 0;
    const flushText = (): void => {
      if (text.trim().length === 0) {
        text = "";
        return;
      }
      rows.push({
        kind: "text", key: `h:${message.id}:text:${textIndex}`, role, text, committed: true,
        ...(role === "user" && textIndex === 0 ? { attachments } : {}),
        ...(steering ? { steer: true as const } : {}),
      });
      textIndex += 1;
      text = "";
    };
    for (const part of message.parts) {
      if (part.type === "text") {
        if (attachments.length && part.text.startsWith("\n<attached-document name=")) continue;
        text += part.text;
      } else if (part.type === "dynamic-tool") {
        flushText();
        const outcome = committedToolStatus(part);
        const row: ToolRow = {
          kind: "tool", key: `h:${message.id}:${part.toolCallId}`, toolCallId: part.toolCallId,
          toolName: part.toolName, historical: true, ...toolInputFields(part.toolName, part.input), status: outcome.status,
          ...(["output-available", "output-error", "output-denied"].includes(part.state) ? { outcomeSource: "full" as const } : {}),
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
          ...(outcome.reminder ? { reminder: outcome.reminder } : {}),
        };
        rows.push(part.state === "output-available" ? withFileReceipt(withShellFields(row, part.output), part.output) : row);
      }
    }
    flushText();
  }
  return rows;
}

export function annotateHistoryTools(rows: readonly ConversationRow[], runs: readonly ExecutionRunRecord[], threadId: string): ConversationRow[] {
  const key = (tool: Pick<ToolRow, "toolName" | "toolCallId">) => JSON.stringify([tool.toolName, tool.toolCallId]);
  const occurrences = new Map<string, number>();
  for (const row of rows) {
    if (row.kind === "tool") occurrences.set(key(row), (occurrences.get(key(row)) ?? 0) + 1);
  }
  const owners = new Map<string, { runId: string; tool: ExecutionToolRecord }[]>();
  for (const run of runs) {
    if (run.threadId !== threadId || run.phase !== "primary" || run.status !== "completed") continue;
    for (const tool of run.tools) owners.set(key(tool), [...(owners.get(key(tool)) ?? []), { runId: run.runId, tool }]);
  }
  return rows.map((row) => {
    if (row.kind !== "tool" || occurrences.get(key(row)) !== 1) return row;
    const matches = owners.get(key(row));
    if (matches?.length !== 1) return row;
    const { tool, runId } = matches[0]!;
    if ((row.runId && row.runId !== runId) || (row.inputPath && tool.fileInput?.path && row.inputPath !== tool.fileInput.path)) return row;
    return { ...row, runId, recordedAt: tool.requestedAt };
  });
}

function tryParseComplete(truncated: boolean, raw: string | null | undefined): { parsed: unknown; complete: boolean } {
  if (!truncated && raw?.trim()) {
    try {
      return { parsed: JSON.parse(raw), complete: true };
    } catch { /* bounded preview */ }
  }
  return { parsed: undefined, complete: false };
}

export function rowsFromToolActivity(activity: readonly ToolActivity[], runId?: string): ConversationRow[] {
  return activity.map((item) => {
    const { parsed, complete } = tryParseComplete(item.truncated, item.summary);
    const returned: Pick<ToolRow, "status" | "detail" | "reminder"> = complete
      ? presentComputerResult(item.toolName, parsed) ?? presentShellExec(parsed) ?? toolOutcome(parsed)
      : { status: "incomplete" as const, detail: "回执不完整，不能据此判断工具返回结果" };
    const errorCode = item.errorCode ?? (complete ? outputErrorCode(parsed) : undefined);
    const unknown = item.outcomeUnknown === true || errorCode === "TOOL_OUTCOME_UNKNOWN";
    const failureDetail = item.status === "failed" && !complete ? item.summary.trim() || "调用失败" : undefined;
    return {
      kind: "tool" as const, key: `t:${item.toolCallId}`, toolCallId: item.toolCallId,
      ...(runId ? { runId } : {}), toolName: item.toolName, ...(errorCode ? { errorCode } : {}),
      status: unknown ? "unknown" : errorCode === "TOOL_DENIED" ? "denied" : item.status === "failed" ? "failed" : returned.status,
      ...(!unknown && item.status === "completed" && !item.truncated && returned.reminder ? { reminder: returned.reminder } : {}),
      ...(unknown ? { detail: "效果未知 · 需人工核对，不自动重试" }
        : failureDetail ? { detail: `${failureDetail}${item.truncated ? "（失败详情已截断）" : ""}` }
        : item.truncated ? { detail: "回执已截断，不能据此推断成功" }
        : returned.detail ? { detail: returned.detail } : {}),
    };
  });
}

export function canReuseReceiptHistory(record: Pick<ExecutionRunRecord, "status" | "runId">, historyRunId: string | null): boolean {
  return record.status === "completed" && record.runId === historyRunId;
}

function lastUserTurnStart(rows: readonly ConversationRow[]): number {
  let start = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "text" && row.role === "user" && !row.steer) start = i + 1;
  }
  return start;
}

export function overlayExecutionReceipts(
  rows: readonly ConversationRow[], tools: readonly ExecutionToolRecord[],
  { reuseHistory = true, runId }: { reuseHistory?: boolean; runId?: string } = {},
): ConversationRow[] {
  const result = [...rows];
  const turnStart = lastUserTurnStart(rows);
  for (const tool of tools) {
    const index = reuseHistory ? result.findIndex((row, pos) => pos >= turnStart && row.kind === "tool" && row.toolName === tool.toolName && row.toolCallId === tool.toolCallId) : -1;
    const existing = index < 0 ? undefined : result[index] as ToolRow;
    const { parsed, complete } = tryParseComplete(tool.resultTruncated, tool.resultPreview);
    const shellFacts = tool.shell && (typeof tool.shell.exitCode === "number" || tool.shell.timedOut || tool.shell.cancelled)
      ? presentShellExec(tool.shell) : undefined;
    const returned = existing?.outcomeSource === "full" ? existing
      : complete ? presentComputerResult(tool.toolName, parsed) ?? presentShellExec(parsed) ?? shellFacts ?? toolOutcome(parsed)
      : shellFacts ?? { status: "incomplete" as const, detail: "回执不完整，不能据此判断工具返回结果" };
    const status: ToolRowStatus = tool.status === "unknown" ? "unknown" : tool.status === "not_started" ? "not_started"
      : tool.status === "failed" ? (tool.errorCode === "TOOL_DENIED" ? "denied" : "failed")
      : tool.status === "requested" || tool.status === "started" ? "requested"
      : returned.status;
    const fullFailure = tool.status === "failed" && existing?.outcomeSource === "full" && existing.errorCode !== undefined ? existing : undefined;
    const detail = tool.status === "unknown" ? "已进入执行，但效果未知；请核对应用，不自动重试"
      : tool.status === "not_started" ? "调用未开始，未派发动作"
      : tool.status === "failed" ? fullFailure?.detail ?? tool.errorPreview ?? "调用失败"
      : returned.detail ?? (tool.resultTruncated ? "回执已截断，不能据此推断成功" : undefined);
    const errorCode = fullFailure ? fullFailure.errorCode
      : tool.status === "completed" ? (existing?.outcomeSource === "full" ? existing.errorCode : complete ? outputErrorCode(parsed) : undefined) : undefined;
    const metadata = {
      ...receiptInputFields(tool),
      ...(complete && (tool.toolName === "shell_exec" || tool.toolName === "terminal_exec" || tool.toolName === "recipe_run") ? shellOutputFields(parsed) : {}),
      recordedAt: tool.requestedAt, ...(tool.fileInput?.path ? { inputPath: tool.fileInput.path } : {}),
    };
    if (index < 0) {
      result.push({
        kind: "tool", key: `receipt:${tool.toolName}:${tool.toolCallId}:${result.length}`, toolCallId: tool.toolCallId,
        ...metadata, ...(errorCode ? { errorCode } : {}), toolName: tool.toolName, status,
        ...(runId ? { runId } : {}), ...(tool.shell ?? {}), ...(detail ? { detail } : {}),
      });
    } else {
      const { receipt, fileContent, outcomeSource, errorCode: _prev, ...withoutReceipt } = existing!;
      result[index] = {
        ...withoutReceipt, status, ...(detail ? { detail } : {}), ...(tool.shell ?? {}), ...metadata,
        ...(errorCode ? { errorCode } : {}), ...(runId ? { runId } : {}),
        ...(tool.status === "completed" && outcomeSource === "full" ? { outcomeSource } : {}),
        ...(status === "ok" && receipt ? { receipt } : {}),
        ...(status === "ok" && fileContent ? { fileContent } : {}),
      };
    }
  }
  return result;
}

export interface LiveRun { rows: ConversationRow[]; streaming: string }
export const emptyLiveRun: LiveRun = { rows: [], streaming: "" };

const flushStreaming = (live: LiveRun, key: string): ConversationRow[] =>
  live.streaming.length === 0 ? live.rows : [...live.rows, { kind: "text", key, role: "assistant", text: live.streaming, committed: false }];

export function applySteerRecord(live: LiveRun, record: AssistantSteerRecord): LiveRun {
  const key = record.messageId ? `h:${record.messageId}:text:0` : `steer:${record.runId}:${record.id}`;
  const index = live.rows.findIndex((row) => row.key === key || (row.kind === "text" && row.steerRecord?.id === record.id && row.steerRecord.runId === record.runId));
  if (index >= 0) {
    const previous = live.rows[index]!;
    if (previous.kind !== "text" || (previous.steerRecord?.status !== "accepted" && record.status === "accepted")) return live;
    return { ...live, rows: live.rows.map((row, i) => i === index ? { ...previous, key, steer: true, steerRecord: record } : row) };
  }
  return {
    rows: [...flushStreaming(live, `steer:${record.runId}:${record.id}:before`), { kind: "text", key, role: "user", text: record.text, committed: false, steer: true, steerRecord: record }],
    streaming: "",
  };
}

export function withSteerRecords(rows: readonly ConversationRow[], records: readonly AssistantSteerRecord[]): ConversationRow[] {
  return records.reduce((live, record) => applySteerRecord(live, record), { rows: [...rows], streaming: "" }).rows;
}

function toolOutcome(output: unknown): Pick<ToolRow, "status" | "detail" | "reminder"> {
  if (typeof output !== "object" || output === null) return { status: "ok" };
  const record = output as { ok?: unknown; readback?: unknown; backgroundReady?: unknown; error?: { code?: unknown; message?: unknown } };
  if (record.ok === false) {
    const code = typeof record.error?.code === "string" ? record.error.code : "error";
    const message = typeof record.error?.message === "string" ? record.error.message : "";
    return {
      status: code === "TOOL_DENIED" ? "denied" : code === "TOOL_OUTCOME_UNKNOWN" ? "unknown" : "failed",
      detail: message ? `${code}: ${message}` : code,
    };
  }
  if (record.ok !== true || typeof record.readback !== "string" || !/^已(?:定|记下|改到|取消|暂停|恢复)：/.test(record.readback)) {
    return { status: "ok" };
  }
  return {
    status: "ok", detail: record.readback,
    reminder: { readback: record.readback, ...(typeof record.backgroundReady === "boolean" ? { backgroundReady: record.backgroundReady } : {}) },
  };
}

export function applyEvent(live: LiveRun, event: AgentEvent): LiveRun {
  const seq = String(event.sequence);
  switch (event.type) {
    case "run.steer.accepted":
      return applySteerRecord(live, { ...event.data, runId: event.runId, status: "accepted", receivedAt: event.occurredAt });
    case "run.steer.applied":
    case "run.steer.not_applied": {
      const prev = live.rows.find((r) => r.kind === "text" && r.steerRecord?.id === event.data.id && r.steerRecord.runId === event.runId);
      if (prev?.kind !== "text" || !prev.steerRecord) return live;
      return applySteerRecord(live, event.type === "run.steer.applied"
        ? { ...prev.steerRecord, status: "applied", messageId: event.data.messageId, appliedAt: event.occurredAt }
        : { ...prev.steerRecord, status: "not_applied", reason: event.data.reason });
    }
    case "step.started":
      return { rows: [...flushStreaming(live, `s:${seq}:text`), { kind: "step", key: `s:${seq}`, step: event.data.stepNumber }], streaming: "" };
    case "message.delta":
      return { rows: live.rows, streaming: live.streaming + event.data.text };
    case "tool.call.requested":
      return {
        rows: [...flushStreaming(live, `t:${seq}:text`), {
          kind: "tool", key: `t:${event.data.toolCallId}`, toolCallId: event.data.toolCallId,
          runId: event.runId, toolName: event.data.toolName, recordedAt: event.occurredAt,
          ...toolInputFields(event.data.toolName, event.data.input), status: "requested",
        }],
        streaming: "",
      };
    case "tool.call.completed": {
      const outcome: Pick<ToolRow, "status" | "detail" | "reminder"> = presentComputerResult(event.data.toolName, event.data.output) ?? presentShellExec(event.data.output) ?? toolOutcome(event.data.output);
      return {
        rows: live.rows.map((row) => {
          if (row.kind !== "tool" || row.toolCallId !== event.data.toolCallId) return row;
          const next: ToolRow = {
            ...row, status: outcome.status, outcomeSource: "full",
            ...(outcome.detail ? { detail: outcome.detail } : {}),
            ...(outcome.reminder ? { reminder: outcome.reminder } : {}),
          };
          return withFileReceipt(withShellFields(next, event.data.output), event.data.output);
        }),
        streaming: live.streaming,
      };
    }
    case "tool.call.superseded":
      return {
        rows: live.rows.map((r) => r.kind === "tool" && r.toolCallId === event.data.toolCallId ? { ...r, status: "not_started" as const, detail: "因补充要求停止，调用未派发" } : r),
        streaming: live.streaming,
      };
    case "tool.call.failed": {
      const code = event.data.error.code;
      return {
        rows: live.rows.map((row) => {
          if (row.kind !== "tool" || row.toolCallId !== event.data.toolCallId) return row;
          const { receipt: _r, fileContent: _f, errorCode: _c, ...withoutReceipt } = row;
          return {
            ...withoutReceipt, errorCode: code, outcomeSource: "full",
            status: code === "TOOL_OUTCOME_UNKNOWN" ? "unknown" : code === "TOOL_DENIED" ? "denied" : "failed",
            detail: `${code}: ${event.data.error.message}`,
          };
        }),
        streaming: live.streaming,
      };
    }
    default: return live;
  }
}

export function overlayShellProgress(rows: ConversationRow[], buffer: ShellProgressBuffer): ConversationRow[] {
  const turnStart = lastUserTurnStart(rows);
  return rows.map((row, index) => {
    if (index < turnStart || row.kind !== "tool" || (row.toolName !== "shell_exec" && row.toolName !== "terminal_exec" && row.toolName !== "recipe_run")) return row;
    const view = buffer.view(row.toolCallId);
    return view === undefined ? row : { ...row, stdout: view.stdout, stderr: view.stderr, progressTruncated: view.truncated };
  });
}

export function applyShellProgress(live: LiveRun, toolCallId: string, buffer: ShellProgressBuffer): LiveRun {
  const view = buffer.view(toolCallId);
  if (view === undefined) return live;
  if (!live.rows.some((row) => row.kind === "tool" && row.toolCallId === toolCallId)) {
    return {
      rows: [...live.rows, { kind: "tool", key: `t:${toolCallId}`, toolCallId, toolName: "shell_exec", status: "requested", stdout: view.stdout, stderr: view.stderr, progressTruncated: view.truncated }],
      streaming: live.streaming,
    };
  }
  return { rows: overlayShellProgress(live.rows, buffer), streaming: live.streaming };
}

export function resultRow(result: RunResult): ResultRow {
  const detail = result.error ? `${result.error.code}: ${result.error.message}` : undefined;
  return { kind: "result", key: `r:${result.runId}`, status: result.status, ...(result.completion ? { completion: result.completion } : {}), ...(detail ? { detail } : {}) };
}

export function finishRun(live: LiveRun, result: RunResult): ConversationRow[] {
  return [...flushStreaming(live, `r:${result.runId}:text`), resultRow(result)];
}
