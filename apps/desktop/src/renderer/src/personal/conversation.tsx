/*
 * Work-history disclosure, turn flow and composer options adapted from zai-org/ZCode
 * (29628c9acdb81b703bbd4080c207a0e7ce5e276e). Copyright 2026 Z.AI Co., Ltd. Apache-2.0;
 * see third-party/zcode/NOTICE.md.
 */
import type { ChatAttachment, MemoryFactReceipt } from "@serika/assistant";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction, type TextareaHTMLAttributes } from "react";
import { formatRecordTime } from "../../../shared/execution-records.js";
import { steerStatusLabel, type AppInfo, type AssistantSteerRecord, type MainToRenderer } from "../../../shared/ui-contract.js";
import type { ConversationRow, ResultRow, TextRow, ToolRow } from "../conversation.js";
import { Icon, SerikaMark } from "../icons.js";
import { MessageContent } from "../markdown.js";
import { completionLabel } from "../navigation.js";
import { presentReminderReply, reminderReplyContexts, reminderSpeechLine, type ReminderReplyResult } from "../reminder-copy.js";

export type { ChatAttachment };

const MACHINE_CODE = /\b((?:SKILL|MEMORY)_[A-Z0-9_]+)\b/g;
const LEADING_CODE = /^([A-Z][A-Z0-9_]{2,}):\s*([\s\S]+)$/;
const FAILURE_REASONS: Record<string, string> = {
  SKILL_EXECUTION_FAILED: "这次没有做完。", SKILL_CANCELLED: "已取消，没有继续。",
  SKILL_CHANGED: "内容已经变了，请重新确认后再试。", SKILL_INVALID_INPUT: "这次的内容没法用。",
  SKILL_UNAVAILABLE: "这个能力现在不可用。", SKILL_NO_MATERIAL: "没有新的内容可以处理。",
  MEMORY_DISABLED: "记忆还没开启。", MEMORY_CANDIDATE_NOT_FOUND: "这条待确认的内容已经不在了。",
  MEMORY_CANDIDATE_STALE: "内容已经变了，请重新看过再决定。", MEMORY_CANDIDATE_CONFLICT: "内容已经变了，请重新看过再决定。",
  MEMORY_REVISION_CONFLICT: "这条记忆刚刚被改过，请先看现在的内容。",
  MEMORY_COMMIT_UNCERTAIN: "是否已经记住还不确定。请先查看记忆，不要马上再试一次。",
  MEMORY_ENTRY_NOT_FOUND: "找不到这条记忆。", MEMORY_LIMIT_EXCEEDED: "内容太长，这次没有保存。",
  MEMORY_TEXT_EMPTY: "没有可记住的内容。", MEMORY_TEXT_TOO_LARGE: "内容太长，这次没有保存。",
  MEMORY_BATCH_INVALID: "这次没能整理成记忆，原来记住的还在。",
  MEMORY_FILE_INVALID: "记忆暂时读不出来，不能当作什么都没记住。", MEMORY_READ_FAILED: "记忆暂时读不出来，不能当作什么都没记住。",
  MEMORY_CONTEXT_TOO_LARGE: "一次看不了这么多，请缩小范围再试。",
};

export function presentFailure(input: string): { summary: string; detail: string | null } {
  const text = input.trim();
  if (!text) return { summary: "这次没有做完。", detail: null };
  const codes = [...text.matchAll(MACHINE_CODE)].map((m) => m[1]!);
  if (codes.length > 0) {
    const summary = FAILURE_REASONS[codes[0]!] ?? (codes[0]!.startsWith("MEMORY_") ? "记忆这次没有保存成功。" : "这次没有做完。");
    return { summary, detail: text === summary ? null : text };
  }
  const leading = LEADING_CODE.exec(text);
  if (leading && /\p{Script=Han}/u.test(leading[2]!)) {
    const summary = leading[2]!.trim();
    return { summary, detail: text === summary ? null : text };
  }
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(text)) return { summary: "这次没有做完。", detail: text };
  return { summary: text, detail: null };
}

export function FailureAlert({ text, suffix }: { text: string; suffix?: string }) {
  const view = presentFailure(text);
  return <>
    <p className="error" role="alert">{view.summary}{suffix ? ` ${suffix}` : ""}</p>
    {view.detail ? <details><summary>详情</summary><pre>{view.detail}</pre></details> : null}
  </>;
}

export function FailureInline({ text }: { text: string }): ReactNode {
  const view = presentFailure(text);
  return !view.detail ? view.summary : <span className="failure-inline">{view.summary}<details><summary>详情</summary><pre>{view.detail}</pre></details></span>;
}

export function ErrorBanner({ message, onClose }: { message: string; onClose?: () => void }) {
  const view = presentFailure(message);
  return <div className="error error-banner" role="alert">
    <span>{view.summary}{view.detail ? <details><summary>详情</summary><pre>{view.detail}</pre></details> : null}</span>
    {onClose ? <button type="button" className="icon-button" aria-label="关闭错误提示" onClick={onClose}><Icon name="close" size={16} /></button> : null}
  </div>;
}

export function SteerStatus({ records, onRestore }: { records: readonly AssistantSteerRecord[]; onRestore?: ((text: string) => void) | undefined }) {
  const visible = records.filter((record) => record.status !== "applied");
  if (visible.length === 0) return null;
  return <div className="steer-status-list">
    {visible.map((record) => <div key={`${record.runId}:${record.id}`} className={`steer-status status-${record.status}`}>
      <small role="status">{steerStatusLabel(record)}</small>
      {record.status === "not_applied" && onRestore ? <button type="button" className="ghost" onClick={() => onRestore(record.text)}>移回草稿，不自动发送</button> : null}
    </div>)}
  </div>;
}

export type ConversationFlowItem =
  | { kind: "text"; row: TextRow }
  | { kind: "work"; rows: ConversationRow[] }
  | { kind: "result"; row: ResultRow };

export interface ConversationTurn {
  key: string;
  items: ConversationFlowItem[];
  running: boolean;
  copyText: string;
}

export function conversationTurns(rows: readonly ConversationRow[], running: boolean): ConversationTurn[] {
  const groups: ConversationRow[][] = [];
  let activeRun: string | undefined;
  for (const row of rows) {
    const userBoundary = row.kind === "text" && row.role === "user" && !row.steer;
    const runBoundary = row.kind === "tool" && row.runId && activeRun && row.runId !== activeRun;
    if (userBoundary || runBoundary || groups.length === 0) {
      groups.push([]);
      activeRun = undefined;
    }
    if (row.kind === "tool" && row.runId) activeRun = row.runId;
    groups.at(-1)!.push(row);
  }
  return groups.map((group, index) => {
    const live = running && index === groups.length - 1;
    const tail = group.filter((row) => row.kind !== "step" && row.kind !== "result").at(-1);
    const finalReply = !live && tail?.kind === "text" && tail.role === "assistant" ? tail : undefined;
    const foldWork = group.some((row) => row.kind === "tool");
    const items: ConversationFlowItem[] = [];
    for (const row of group) {
      if (row.kind === "result") {
        if (row.status !== "completed" || row.completion) items.push({ kind: "result", row });
      } else if (row.kind === "text" && (row.role !== "assistant" || row === finalReply || !foldWork)) {
        items.push({ kind: "text", row });
      } else if (row.kind !== "step") {
        const previous = items.at(-1);
        if (previous?.kind === "work") previous.rows.push(row);
        else items.push({ kind: "work", rows: [row] });
      }
    }
    const copyText = group.filter((row): row is TextRow => row.kind === "text" && row.role === "assistant").map((row) => row.text).join("\n\n");
    return { key: group[0]!.key, items, running: live, copyText };
  });
}

const ATTENTION_STATUSES = new Set<ToolRow["status"]>(["unknown", "timed_out", "dispatched", "incomplete"]);
const TOOL_NAMES: Record<string, string> = {
  computer_observe: "观察应用", computer_action: "操作应用", read_file: "读取文件", list_directory: "查看目录",
  search_files: "查找文件", write_file: "写入文件", edit_file: "编辑文件", shell_exec: "运行命令",
  terminal_exec: "控制本地终端", recipe_list: "查看命令配方", recipe_save: "登记命令配方", recipe_run: "运行命令配方", recipe_manage: "管理命令配方", web_fetch: "读取网页", web_search: "搜索网页", feed_read: "读取订阅",
  memory_add: "保存记忆", memory_update: "更新记忆", work_task_create: "保存工作任务", task_read: "查看提醒",
  task_create: "创建提醒", task_reschedule: "调整提醒", task_cancel: "取消提醒", task_repeat_create: "重复提醒", task_repeat_cancel: "取消重复提醒",
  task_repeat_pause: "暂停重复提醒", task_repeat_resume: "恢复重复提醒",
  thread_list: "查找对话", thread_switch: "切换对话",
};
const TASK_WRITE_NAMES: Record<string, string> = {
  create: "创建提醒", reschedule: "调整提醒", cancel: "取消提醒", ack: "确认提醒结果",
  repeat_create: "重复提醒", repeat_cancel: "取消重复提醒", repeat_pause: "暂停重复提醒", repeat_resume: "恢复重复提醒",
};
const TOOL_STATUS_LABELS: Record<ToolRow["status"], string> = {
  requested: "调用中", ok: "返回成功", incomplete: "回执不完整", observed: "观察已返回",
  dispatched: "已派发 · 待核对", not_started: "未执行", failed: "失败", denied: "已拒绝",
  unknown: "效果未知", timed_out: "超时", cancelled: "已取消",
};

export function isMissingFile(row: ToolRow): boolean {
  return row.toolName === "read_file" && row.status === "failed" && row.errorCode === "FILE_NOT_FOUND";
}

function needsAttention(row: ToolRow): boolean {
  return ATTENTION_STATUSES.has(row.status) && !isMissingFile(row) && !(row.historical && (row.status === "failed" || row.status === "timed_out"));
}

export function workSummary(rows: readonly ConversationRow[]): { label: string; needsAttention: boolean; pending: boolean } {
  const tools = rows.filter((row): row is ToolRow => row.kind === "tool");
  const attention = tools.some(needsAttention);
  const pending = tools.some((row) => row.status === "requested");
  const historical = tools.length > 0 && tools.every((row) => row.historical);
  const suffix = attention ? " · 有结果待查看" : pending ? " · 调用未结束" : tools.some(isMissingFile) ? " · 文件不存在"
    : tools.some((row) => row.status === "failed" || row.status === "timed_out") ? " · 有调用未成功"
    : tools.some((row) => row.status === "denied") ? " · 有调用被拒绝" : "";
  return { label: `${historical ? "历史执行" : "执行过程"} · ${tools.length} 次工具调用${suffix}`, needsAttention: attention, pending };
}

export function compactWorkSummary(rows: readonly ConversationRow[], running: boolean, waitingForApproval: boolean, waitLabel?: string | null) {
  const tools = rows.filter((row): row is ToolRow => row.kind === "tool");
  const { needsAttention, pending } = workSummary(rows);
  const commands = tools.filter((row) => row.toolName === "shell_exec" || row.toolName === "terminal_exec" || row.toolName === "recipe_run").length;
  const changed = new Set(tools.filter((row) => (row.toolName === "write_file" || row.toolName === "edit_file") && row.status === "ok" && row.receipt).map((row) => row.receipt!.path)).size;
  const failedCommands = tools.filter((row) => (row.toolName === "shell_exec" || row.toolName === "terminal_exec" || row.toolName === "recipe_run") && row.status === "failed").length;
  const failedOthers = tools.filter((row) => row.toolName !== "shell_exec" && row.toolName !== "terminal_exec" && row.toolName !== "recipe_run" && row.status === "failed" && !isMissingFile(row)).length;
  const notices = [
    tools.some((row) => row.status === "unknown") ? "效果未知 · 需人工核对，不自动重做" : "",
    tools.some((row) => row.status === "dispatched") ? "动作已派发 · 待核对" : "",
    tools.some((row) => row.status === "incomplete") ? "回执不完整 · 待核对" : "",
    tools.some((row) => row.status === "timed_out") ? "有调用超时" : "",
    failedCommands ? `曾有 ${failedCommands} 次命令失败` : "",
    failedOthers ? `曾有 ${failedOthers} 次调用失败` : "",
    tools.some(isMissingFile) ? "文件不存在" : "",
    tools.some((row) => row.status === "denied") ? "有调用被拒绝" : "",
  ].filter(Boolean);
  const settled = tools.filter((row) => row.status !== "requested").length;
  const title = running
    ? `${waitLabel ? waitLabel : waitingForApproval ? "等待确认后继续" : "正在执行"} · 已结束 ${settled} 步`
    : `${tools.length > 0 && tools.every((row) => row.historical) ? "历史执行" : "执行过程"} · ${tools.length} 步`;
  return {
    title,
    facts: [changed ? `修改 ${changed} 个文件` : "", commands ? `${commands} 次命令` : ""].filter(Boolean).join(" · "),
    notice: notices.join(" · "),
    needsAttention,
    pending,
  };
}

export function toolPresentation(row: ToolRow): { name: string; status: string; icon: "terminal" | "memory" | "timer" | "activity"; attention: boolean } {
  const icon = row.toolName === "shell_exec" || row.toolName === "terminal_exec" || row.toolName === "recipe_run" ? "terminal"
    : row.toolName.startsWith("memory_") ? "memory" : row.toolName.startsWith("task_") ? "timer" : "activity";
  const name = row.toolName === "task_write"
    ? (row.inputAction && TASK_WRITE_NAMES[row.inputAction]) || "管理提醒"
    : TOOL_NAMES[row.toolName] ?? row.toolName;
  return { name, status: isMissingFile(row) ? "文件不存在" : TOOL_STATUS_LABELS[row.status], attention: needsAttention(row), icon };
}

const TOOL_TARGET_MAX_INPUT = 4_000;
const TOOL_TARGET_MAX_DISPLAY = 72;
const TARGET_CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const SHELL_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const TARGET_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TARGET_REVISION = /\brevision\b/i;

function safeTargetText(value: unknown, allowNewlines = false): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > TOOL_TARGET_MAX_INPUT) return null;
  if ((allowNewlines ? SHELL_CONTROL_CHARS : TARGET_CONTROL_CHARS).test(value)) return null;
  const candidate = (allowNewlines ? value.split(/\r?\n/, 1)[0] ?? "" : value).trim();
  if (!candidate || TARGET_CONTROL_CHARS.test(candidate) || TARGET_UUID.test(candidate) || TARGET_REVISION.test(candidate)) return null;
  const chars = Array.from(candidate);
  return chars.length > TOOL_TARGET_MAX_DISPLAY ? `${chars.slice(0, TOOL_TARGET_MAX_DISPLAY).join("")}…` : candidate;
}

function safeRelativePath(value: unknown): string | null {
  const path = safeTargetText(value);
  if (!path) return null;
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path) || path.includes("://")) return null;
  if (path.split(/[\\/]/).some((segment) => segment === "..")) return null;
  return path;
}

function safeWebFetchTarget(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > TOOL_TARGET_MAX_INPUT) return null;
  if (TARGET_CONTROL_CHARS.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;
  return safeTargetText(`${parsed.hostname}${parsed.pathname}`);
}

export function summarizeToolCallTarget(toolName: string, input: unknown): string | null {
  if (typeof toolName !== "string" || typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  switch (toolName) {
    case "read_file":
    case "write_file":
    case "edit_file":
    case "list_directory":
      return safeRelativePath(record.path);
    case "search_files":
      return safeTargetText(record.pattern);
    case "shell_exec":
      return safeTargetText(record.command, true);
    case "web_fetch":
      return safeWebFetchTarget(record.url);
    case "web_search":
      return safeTargetText(record.query);
    default:
      return null;
  }
}

type TraceHandler = ((runId: string, toolCallId: string) => void) | undefined;
type RestoreSteer = ((text: string) => void) | undefined;

export function MemoryFactReceipts({ receipts = [] }: { receipts?: readonly MemoryFactReceipt[] | undefined }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  return <>
    {receipts.map((receipt) => <small className="memory-fact-receipt" role="status" key={receipt.id}>
      {receipt.text}
      {receipt.undo ? <button type="button" className="ghost" disabled={working} onClick={() => {
        setWorking(true);
        setError("");
        void window.runloom.applyMemoryAction(receipt.undo!)
          .then((result) => { if (!result.ok) setError(result.error.message); })
          .catch((cause) => setError(String(cause)))
          .finally(() => setWorking(false));
      }}>撤销</button> : null}
    </small>)}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </>;
}

function AssistantText({ text, result }: { text: string; result?: ReminderReplyResult | undefined }) {
  const view = presentReminderReply(text, result);
  return <>
    <MessageContent text={view.primary} />
    {view.aside ? <details className="personal-tool-technical"><summary>原始回复</summary><MessageContent text={view.aside} /></details> : null}
  </>;
}

function PersonalText({ row, result, onRestoreSteer }: { row: TextRow; result?: ReminderReplyResult | undefined; onRestoreSteer?: RestoreSteer }) {
  const article = <article className={`personal-message role-${row.role}`}>
    {row.role === "user" ? <pre className="personal-user-text">{row.text}</pre> : <AssistantText text={row.text} result={result} />}
    <MemoryFactReceipts receipts={row.memoryReceipts} />
    {row.steerRecord ? <SteerStatus records={[row.steerRecord]} onRestore={onRestoreSteer} /> : null}
  </article>;
  return row.role === "assistant" ? <div className="personal-assistant-row"><SerikaMark size={32} />{article}</div> : article;
}

export function PersonalTool({ row, onTrace, workspaceRoot }: { row: ToolRow; onTrace?: TraceHandler; workspaceRoot?: string | undefined }) {
  const view = toolPresentation(row);
  const reply = row.toolName.startsWith("task_") && row.detail ? presentReminderReply(row.detail, row) : null;
  const spoken = reply && (reply.primary !== row.detail || reminderSpeechLine(row.detail) !== null) ? reply.primary : null;
  const path = row.inputPath ?? row.receipt?.path;
  const missing = isMissingFile(row);
  const shell = row.toolName === "shell_exec" || row.toolName === "recipe_run";
  const settled = row.status !== "requested";
  const targetSummary = settled
    ? summarizeToolCallTarget(
      row.toolName,
      row.toolName === "shell_exec" ? { command: row.inputCommand } : { path },
    )
    : null;
  const displayOutput = (text: string) => shell && workspaceRoot ? text.replaceAll(`file://${workspaceRoot}/`, "./").replaceAll(`${workspaceRoot}/`, "./") : text;
  const shortenedOutput = [row.stdout, row.stderr, row.output].some((text) => text !== undefined && displayOutput(text) !== text);
  const status = shell && typeof row.exitCode === "number" && (row.status === "ok" || row.status === "failed")
    ? `${row.status === "failed" ? "失败 · " : ""}exit ${row.exitCode}`
    : row.status === "ok" ? "完成" : view.status;
  const mark = row.status === "ok" ? "✓" : row.status === "failed" ? "×" : row.status === "requested" ? "◌" : view.attention ? "!" : "–";
  return <details className={`personal-tool status-${row.status}${missing ? " missing-file" : ""}`} open={view.attention}>
    <summary>
      <span className="personal-tool-mark" aria-hidden="true">{mark}</span>
      <span className="personal-tool-name">{spoken ?? (row.toolName === "shell_exec" ? "命令" : view.name)}</span>
      {row.toolName === "shell_exec"
        ? (settled ? (targetSummary ? <code className="personal-tool-command" title={targetSummary}>{targetSummary}</code> : null) : row.inputCommand ? <code className="personal-tool-command" title={row.inputCommand}>{row.inputCommand}</code> : null)
        : shell && row.inputCommand ? <code className="personal-tool-command" title={row.inputCommand}>{row.inputCommand}</code> : null}
      {!shell && targetSummary ? <span className="personal-tool-path" title={targetSummary}>{targetSummary}</span> : !settled && path ? <span className="personal-tool-path" title={path}>{path}</span> : null}
      <span className={`personal-tool-status${row.status === "ok" && !shell ? " serika-sr-only" : ""}`}>{status}</span>
    </summary>
    <div className="personal-tool-body">
      {row.fileContent ? <><pre className="personal-tool-output">{row.fileContent.text || "（空文件）"}</pre>{row.fileContent.truncated ? <p className="personal-tool-warning">内容预览已截断</p> : null}</> : null}
      {row.fileChange ? <div className="personal-file-change">
        {row.status !== "ok" ? <p className="personal-tool-warning">请求的修改 · 以执行回执为准</p> : null}
        {row.fileChange.before !== undefined ? <><small>替换前</small><pre className="change-before">{row.fileChange.before}</pre></> : null}
        <small>{row.fileChange.before !== undefined ? "替换后" : "写入内容"}</small>
        <pre className="change-after">{row.fileChange.after}</pre>
        {row.fileChange.truncated ? <p className="personal-tool-warning">修改预览已截断</p> : null}
      </div> : null}
      {missing ? <p>该路径没有文件，未读取到内容。</p> : !spoken && row.detail && !(shell && row.detail === `exit ${row.exitCode}`) && (row.status !== "ok" || (!shell && !row.receipt && !row.fileContent)) ? <p><FailureInline text={row.detail} /></p> : null}
      {row.stdout ? <pre className="personal-tool-output stdout">{displayOutput(row.stdout)}</pre> : null}
      {row.stderr ? <pre className="personal-tool-output stderr">{displayOutput(row.stderr)}</pre> : null}
      {!row.stdout && !row.stderr && row.output ? <pre className="personal-tool-output">{displayOutput(row.output)}</pre> : null}
      {shell && row.status === "ok" && !row.stdout && !row.stderr && !row.output ? <p className="personal-output-empty">无输出</p> : null}
      {row.progressTruncated ? <p className="personal-tool-warning">输出已截断</p> : null}
      {row.status === "unknown" && !row.detail ? <p className="personal-tool-warning">执行效果未知，请核对后再继续。</p> : null}
      <details className="personal-tool-technical">
        <summary>诊断详情</summary>
        <code>{row.toolName}</code>
        <p className="personal-receipt-meta">
          {row.historical ? "历史记录" : "本次调用"}
          {row.recordedAt ? <> · <time dateTime={row.recordedAt}>{formatRecordTime(row.recordedAt)}</time></> : " · 时间未记录"}
        </p>
        {path && workspaceRoot ? <p className="personal-receipt-meta">当前文件工作区：{workspaceRoot}</p> : null}
        {shell && row.inputCommand ? <pre className="personal-tool-input">{row.inputCommand}</pre> : null}
        {shell && row.inputCwd ? <p className="personal-receipt-meta">执行目录：{row.inputCwd}</p> : null}
        {row.receipt ? <p>{row.receipt.bytes} 字节</p> : null}
        {shortenedOutput ? <><p>原始命令输出</p>{row.stdout ? <pre className="personal-tool-output">{row.stdout}</pre> : null}{row.stderr ? <pre className="personal-tool-output">{row.stderr}</pre> : null}{!row.stdout && !row.stderr && row.output ? <pre className="personal-tool-output">{row.output}</pre> : null}</> : null}
        {(missing || shell) && row.detail ? <p>{row.detail}</p> : null}
        {row.runId && onTrace ? <button type="button" className="personal-trace-link" onClick={() => onTrace(row.runId!, row.toolCallId)}>查看本次执行追踪<Icon name="chevron" size={13} /></button> : null}
      </details>
    </div>
  </details>;
}

function Work({ rows, running, waitingForApproval, waitLabel = null, onTrace, workspaceRoot, results }: {
  rows: ConversationRow[]; running: boolean; waitingForApproval: boolean; waitLabel?: string | null;
  onTrace?: TraceHandler; workspaceRoot?: string | undefined; results: ReadonlyMap<string, ReminderReplyResult>;
}) {
  const [showAll, setShowAll] = useState(false);
  const summary = compactWorkSummary(rows, running, waitingForApproval, waitLabel);
  const tools = rows.filter((row): row is ToolRow => row.kind === "tool");
  const recentStart = tools.length > 3 ? rows.indexOf(tools.at(-3)!) : 0;
  const visible = running && !showAll ? rows.filter((row, index) => index >= recentStart || (row.kind === "tool" && toolPresentation(row).attention)) : rows;
  return <details className={`personal-work${summary.needsAttention ? " needs-attention" : ""}${running ? " is-running" : ""}`} open={running || summary.needsAttention || summary.pending}>
    <summary>
      <Icon name="activity" size={14} />
      <span className="personal-work-heading">
        <span>{summary.title}{summary.facts ? <span className="personal-work-facts"> · {summary.facts}</span> : null}</span>
        {summary.notice ? <span className="personal-work-notice">{summary.notice}</span> : null}
      </span>
    </summary>
    <div className="personal-work-content">
      {visible.map((row) => row.kind === "tool" ? <PersonalTool key={row.key} row={row} onTrace={onTrace} workspaceRoot={workspaceRoot} /> : row.kind === "text" ? <PersonalText key={row.key} row={row} result={results.get(row.key)} /> : null)}
      {running && tools.length > 3 ? <button type="button" className="personal-work-more" onClick={() => setShowAll(!showAll)}>{showAll ? "只看最近 3 步" : `查看全部过程（${tools.length} 步）`}</button> : null}
    </div>
  </details>;
}

function ReplyActions({ text }: { text: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return <div className="personal-reply-actions">
    <button
      type="button"
      aria-label={copied === "copied" ? "已复制回复" : copied === "failed" ? "复制失败，重试" : "复制回复"}
      title={copied === "copied" ? "已复制" : "复制回复"}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied("copied"), () => setCopied("failed"))}
    >
      <Icon name={copied === "copied" ? "check" : "copy"} size={14} />
    </button>
    {copied === "failed" ? <span role="alert">复制失败，请重试</span> : null}
  </div>;
}

export interface MessageFocusTarget { threadId: string; messageId: string; sequence: number }

export function turnContainsMessage(turn: ConversationTurn, messageId: string): boolean {
  if (typeof messageId !== "string" || !messageId) return false;
  const prefix = `h:${messageId}:`;
  return turn.items.some((item) => {
    if (item.kind === "text") return item.row.key.startsWith(prefix);
    if (item.kind === "work") return item.rows.some((row) => (row.kind === "text" || row.kind === "tool") && row.key.startsWith(prefix));
    return false;
  });
}

export function PersonalConversation({
  rows, running, streaming, waitingForApproval = false, waitLabel = null, onTrace, workspaceRoot, onRestoreSteer,
  focusTarget = null, currentThreadId, switchingThread = false, historyBefore = null, historyLoading = false, onLoadOlder, onTargetSettled,
}: {
  rows: readonly ConversationRow[]; running: boolean; streaming: string; waitingForApproval?: boolean;
  waitLabel?: string | null; onTrace?: TraceHandler; workspaceRoot?: string | undefined; onRestoreSteer?: RestoreSteer;
  focusTarget?: MessageFocusTarget | null; currentThreadId?: string | undefined; switchingThread?: boolean;
  historyBefore?: string | null; historyLoading?: boolean; onLoadOlder?: (() => Promise<void>) | undefined; onTargetSettled?: (() => void) | undefined;
}) {
  const results = reminderReplyContexts(rows);
  const turns = conversationTurns(rows, running);
  const turnRefs = useRef(new Map<string, HTMLElement>());
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pagedRef = useRef<{ sequence: number; count: number; lastBefore: string | null; loading: boolean }>({ sequence: -1, count: 0, lastBefore: null, loading: false });
  useEffect(() => () => { if (highlightTimer.current !== null) clearTimeout(highlightTimer.current); }, []);
  useEffect(() => {
    if (!focusTarget || currentThreadId !== focusTarget.threadId || switchingThread) return;
    const hit = turns.find((turn) => turnContainsMessage(turn, focusTarget.messageId));
    if (hit) {
      const node = turnRefs.current.get(hit.key);
      if (!node) return;
      node.scrollIntoView({ block: "center", behavior: "smooth" });
      setHighlightKey(hit.key);
      if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(() => {
        setHighlightKey((current) => current === hit.key ? null : current);
        highlightTimer.current = null;
      }, 2200);
      pagedRef.current = { sequence: -1, count: 0, lastBefore: null, loading: false };
      onTargetSettled?.();
      return;
    }
    if (pagedRef.current.sequence !== focusTarget.sequence) {
      pagedRef.current = { sequence: focusTarget.sequence, count: 0, lastBefore: null, loading: false };
    }
    if (historyLoading) {
      pagedRef.current.loading = true;
      return;
    }
    const stalledAfterLoad = pagedRef.current.loading && pagedRef.current.lastBefore === historyBefore;
    pagedRef.current.loading = false;
    if (!stalledAfterLoad && historyBefore && onLoadOlder && pagedRef.current.count < 25 && pagedRef.current.lastBefore !== historyBefore) {
      pagedRef.current = { sequence: focusTarget.sequence, count: pagedRef.current.count + 1, lastBefore: historyBefore, loading: false };
      void onLoadOlder();
      return;
    }
    if (stalledAfterLoad || !historyBefore || pagedRef.current.count >= 25 || !onLoadOlder) {
      pagedRef.current = { sequence: -1, count: 0, lastBefore: null, loading: false };
      onTargetSettled?.();
    }
  }, [focusTarget, currentThreadId, switchingThread, turns, historyBefore, historyLoading, onLoadOlder, onTargetSettled]);
  return <>
    {turns.map((turn) => {
      const activeWork = turn.items.filter((item) => item.kind === "work").at(-1);
      return <section
        className={`personal-turn${highlightKey === turn.key ? " is-search-target" : ""}`}
        key={turn.key}
        aria-label="对话轮次"
        ref={(node) => {
          if (node) turnRefs.current.set(turn.key, node);
          else turnRefs.current.delete(turn.key);
        }}
      >
        {turn.items.map((item, index) => {
          const key = item.kind === "work" ? item.rows[0]!.key : item.row.key || index;
          if (item.kind === "text") return <PersonalText key={key} row={item.row} result={results.byText.get(item.row.key)} onRestoreSteer={onRestoreSteer} />;
          if (item.kind === "work") {
            return <Work key={key} rows={item.rows} running={turn.running && item === activeWork} waitingForApproval={turn.running && waitingForApproval && item === activeWork} waitLabel={turn.running && item === activeWork ? waitLabel : null} onTrace={onTrace} workspaceRoot={workspaceRoot} results={results.byText} />;
          }
          return <div key={key} className={`personal-completion status-${item.row.status}`} role="status">
            <Icon name={item.row.completion?.reason === "delivered" ? "check" : "activity"} size={14} />
            <span>{completionLabel(item.row)}{item.row.detail ? <> · <FailureInline text={item.row.detail} /></> : null}</span>
          </div>;
        })}
        {!turn.running && turn.copyText ? <ReplyActions text={turn.copyText} /> : null}
      </section>;
    })}
    {running && streaming ? <div className="personal-assistant-row">
      <SerikaMark size={32} />
      <article className="personal-message role-assistant streaming" aria-label="正在回复">
        <AssistantText text={streaming} result={results.latest} />
      </article>
    </div> : null}
    {running && !streaming ? <div className="personal-assistant-row">
      <SerikaMark size={32} />
      <p className="personal-loading" role="status"><span aria-hidden="true" />{waitLabel ?? (waitingForApproval ? "等待确认后继续" : "正在处理")}</p>
    </div> : null}
  </>;
}

export function PersonalBackToBottom({ onClick, unread }: { onClick: () => void; unread: boolean }) {
  return <button type="button" className="personal-back-to-bottom" title="回到最新消息" aria-label="回到最新消息" onClick={onClick}>
    <Icon name="arrow" size={16} style={{ transform: "rotate(180deg)" }} />
    {unread ? <span className="personal-new-output" aria-label="有新输出" /> : null}
  </button>;
}

export function PersonalPromptOptions({ children }: { children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) menu.current?.removeAttribute("open");
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || !menu.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      menu.current.open = false;
      menu.current.querySelector<HTMLElement>("summary")?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return <details ref={menu} className="serika-prompt-options">
    <summary title="更多操作" aria-label="更多操作"><Icon name="new-chat" size={18} /></summary>
    <div className="serika-prompt-menu">{children}</div>
  </details>;
}

export function PersonalPromptEditor({
  inputRef, value, topContent, notice, leadingActions, submitControl, hidden, className, onDropFiles, ...inputProps
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "hidden"> & {
  inputRef: RefObject<HTMLTextAreaElement | null>; value: string; topContent?: ReactNode; notice?: string | null;
  leadingActions: ReactNode; submitControl: ReactNode; hidden?: boolean; onDropFiles?: (files: File[]) => void;
}) {
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || hidden) return;
    input.style.height = "0px";
    input.style.height = `${Math.min(160, Math.max(44, input.scrollHeight))}px`;
  }, [value, hidden, inputRef]);
  const hasFiles = (transfer: DataTransfer | null) => !!transfer && Array.from(transfer.types).includes("Files");
  return <div
    className={`personal-composer${dragging ? " is-drag-over" : ""}`}
    hidden={hidden}
    onDragOver={(event) => {
      if (!onDropFiles || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dragging) setDragging(true);
    }}
    onDragLeave={(event) => {
      if (dragging && !event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    }}
    onDrop={(event) => {
      if (!onDropFiles || !hasFiles(event.dataTransfer)) return;
      event.preventDefault();
      setDragging(false);
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length) onDropFiles(files);
    }}
  >
    {topContent || notice || dragging ? <div className="personal-composer-feedback">
      {dragging ? <p className="personal-composer-drop-hint" role="status">松开以添加 PNG、JPG、TXT 或 MD 附件</p> : null}
      {topContent}
      {notice ? <p className="personal-composer-notice" role="status">{notice}</p> : null}
    </div> : null}
    <div className="personal-composer-pill">
      <div className="personal-composer-leading">{leadingActions}</div>
      <textarea {...inputProps} className={`personal-chat-input${className ? ` ${className}` : ""}`} ref={inputRef} value={value} rows={1} />
      <div className="personal-composer-submit">{submitControl}</div>
    </div>
  </div>;
}

const MAX_ATTACHMENT_COUNT = 4;
const MAX_ATTACHMENT_TOTAL_BYTES = 10 * 1024 * 1024;
const decodedByteLength = (base64: string) => base64.length * 3 / 4 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

export function useChatAttachments(info: AppInfo | null, setError: (message: string | null) => void) {
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const attachmentIdentity = useRef("");
  const sentAttachments = useRef<{ runId: string | null; files: ChatAttachment[]; text: string } | null>(null);
  const [recoverableAttachments, setRecoverableAttachments] = useState<{ files: ChatAttachment[]; text: string } | null>(null);
  useEffect(() => {
    const identity = `${info?.workspaceRoot}:${info?.threadId}`;
    if (attachmentIdentity.current === identity) return;
    attachmentIdentity.current = identity;
    setAttachments([]);
    sentAttachments.current = null;
    setRecoverableAttachments(null);
  }, [info?.workspaceRoot, info?.threadId]);
  const settleSentAttachments = useCallback((result: Extract<MainToRenderer, { type: "result" }>["result"]) => {
    const sent = sentAttachments.current;
    if (!sent || (sent.runId !== null && sent.runId !== result.runId)) return;
    if (result.status !== "completed") {
      setRecoverableAttachments({ files: sent.files, text: sent.text });
      const imageRejected = sent.files.some((file) => file.mediaType.startsWith("image/"))
        && /(?:does not support|not supported|unsupported|不支持).*(?:image|vision|图片|视觉)|(?:image|vision|图片|视觉).*(?:not support|unsupported|不支持)/i.test(result.error?.message ?? "");
      setError(imageRejected ? "当前模型不支持图片。附件可恢复到草稿，换用支持图片的模型后再发送。" : "本轮未完成。文字和附件可恢复到草稿；请先核对执行结果，再决定是否重新发送。");
    }
    sentAttachments.current = null;
  }, [setError]);
  return { attachments, setAttachments, sentAttachments, recoverableAttachments, setRecoverableAttachments, settleSentAttachments };
}

export function mergeChatAttachments(existing: readonly ChatAttachment[], incoming: readonly ChatAttachment[]): { ok: true; attachments: ChatAttachment[] } | { ok: false; message: string } {
  const combined = [...existing, ...incoming];
  if (combined.length > MAX_ATTACHMENT_COUNT || combined.reduce((sum, file) => sum + decodedByteLength(file.data), 0) > MAX_ATTACHMENT_TOTAL_BYTES) {
    return { ok: false, message: "每条最多 4 个附件，总大小不超过 10 MiB" };
  }
  return { ok: true, attachments: combined };
}

export function clipboardImageFiles(data: DataTransfer | null | undefined, now = Date.now): File[] {
  if (!data) return [];
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const files: File[] = [];
  let index = 0;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || (item.type !== "image/png" && item.type !== "image/jpeg")) continue;
    const raw = item.getAsFile();
    if (!raw) continue;
    index += 1;
    const ext = item.type === "image/png" ? "png" : "jpg";
    files.push(/\.(png|jpe?g)$/i.test(raw.name) ? raw : new File([raw], `pasted-${stamp}-${index}.${ext}`, { type: item.type }));
  }
  return files;
}

export async function readAttachment(file: File): Promise<ChatAttachment> {
  if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f/\\]/.test(file.name)) {
    throw new Error("附件文件名无效，不能包含路径或控制字符");
  }
  const extension = /\.(png|jpe?g|txt|md)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
  const mediaType = extension === "png" ? "image/png" : ["jpg", "jpeg"].includes(extension) ? "image/jpeg" : extension === "txt" ? "text/plain" : extension === "md" ? "text/markdown" : null;
  if (!mediaType) throw new Error("请选择 PNG、JPG、TXT 或 MD 文件");
  if (!file.size || file.size > (mediaType.startsWith("image/") ? 5 * 1024 * 1024 : 128 * 1024)) {
    throw new Error("附件为空或过大：图片最多 5 MiB，文本最多 128 KiB");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (mediaType === "image/png" && ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) {
    throw new Error("PNG 图片已损坏，请重新选择");
  }
  if (mediaType === "image/jpeg" && !(bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)) {
    throw new Error("JPG 图片已损坏，请重新选择");
  }
  if (!mediaType.startsWith("image/")) {
    if (bytes.includes(0)) throw new Error("文本文件含有二进制内容，请选择 UTF-8 文本");
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("文本文件需使用 UTF-8 编码");
    }
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { name: file.name, mediaType, data: btoa(binary) };
}

export async function readAttachmentFiles(files: readonly File[]): Promise<ChatAttachment[]> {
  if (files.length > MAX_ATTACHMENT_COUNT || files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new Error("每条最多 4 个附件，总大小不超过 10 MiB");
  }
  return Promise.all(files.map(readAttachment));
}

export function AttachmentChooser({ disabled, onPicked, onError }: { disabled: boolean; onPicked: (files: ChatAttachment[]) => void; onError: (error: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return <>
    <button type="button" className="ghost" disabled={disabled} onClick={(event) => {
      event.currentTarget.closest("details")?.removeAttribute("open");
      input.current?.click();
    }}>添加附件</button>
    <input ref={input} type="file" hidden multiple accept=".png,.jpg,.jpeg,.txt,.md" onChange={(event) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (working.current || !files.length) return;
      working.current = true;
      void readAttachmentFiles(files)
        .then((picked) => { if (mounted.current) onPicked(picked); })
        .catch((cause) => { if (mounted.current) onError(cause instanceof Error ? cause.message : "附件读取失败，请重新选择"); })
        .finally(() => { working.current = false; });
    }} />
  </>;
}

export function AttachmentPreview({ attachments, setAttachments, disabled }: { attachments: ChatAttachment[]; setAttachments: Dispatch<SetStateAction<ChatAttachment[]>>; disabled: boolean }) {
  if (!attachments.length) return null;
  return <div className="chat-attachments" aria-label="待发送附件">
    {attachments.map((attachment, index) => <div className="chat-attachment" key={`${index}:${attachment.name}`}>
      {attachment.mediaType.startsWith("image/") ? <img src={`data:${attachment.mediaType};base64,${attachment.data}`} alt={attachment.name} /> : null}
      <span>{attachment.name}</span>
      <button type="button" className="ghost" aria-label={`移除 ${attachment.name}`} disabled={disabled} onClick={() => setAttachments((items) => items.filter((_, i) => i !== index))}>×</button>
    </div>)}
    <small>附件仅保留在本窗口草稿中；切换对话或刷新前请先发送。图片需当前模型支持。</small>
  </div>;
}
