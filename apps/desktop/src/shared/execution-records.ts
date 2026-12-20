import type { ModelUsagePage } from "@serika/assistant";
import type {
  ExecutionRunRecord, ExecutionRunStatus, ExecutionToolRecord, ExecutionToolStatus,
  GetRunResponse, ListRunsResponse, PendingApproval, RunPhase, ShellProgressChunk,
} from "./ui-contract.js";

export type ToolRowStatus =
  | "requested" | "ok" | "incomplete" | "observed" | "dispatched"
  | "not_started" | "failed" | "denied" | "unknown" | "timed_out" | "cancelled";

export const EXECUTION_RECORDS_UNAVAILABLE = "执行记录不可用 / 被其他进程占用";
export const SHELL_PROGRESS_MAX_BYTES = 64 * 1024;
export const SHELL_PROGRESS_MAX_EVENTS = 256;

const RUN_STATUS_LABELS: Record<ExecutionRunStatus, string> = {
  running: "进行中", interrupted: "已中断", completed: "Run 已结束",
  failed: "失败", cancelled: "已取消", timed_out: "超时",
};
const RUN_PHASE_LABELS: Record<RunPhase, string> = { primary: "主任务", consolidation: "整理", skill: "Skill" };
const TOOL_STATUS_LABELS: Record<ExecutionToolStatus, string> = {
  requested: "待开始", not_started: "未执行", started: "执行中",
  completed: "已返回", failed: "失败", unknown: "需人工核对",
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function presentComputerResult(toolName: string, output: unknown): { status: ToolRowStatus; detail: string } | undefined {
  if (toolName !== "computer_action" && toolName !== "computer_observe") return undefined;
  const data = isObj(output) ? output : undefined;
  if (data?.ok === false) {
    const error = isObj(data.error) ? data.error : undefined;
    return {
      status: error?.code === "TOOL_DENIED" ? "denied" : "failed",
      detail: typeof error?.message === "string" ? error.message : "调用未成功；不能据此声称已操作应用",
    };
  }
  if (toolName === "computer_observe") {
    return data?.ok === true
      ? { status: "observed", detail: "观察已返回；是观察时的 UI 参考，不是权限或业务验收" }
      : { status: "failed", detail: "观察回执不可用，不能据此执行动作" };
  }
  if (data?.ok !== true || data.dispatched !== true || data.verified !== false || !["confirmed", "unverifiable", "suspected_noop"].includes(String(data.effect))) {
    return { status: "unknown", detail: "动作回执无法确认，效果未知；请人工核对，不自动重试" };
  }
  return {
    status: "dispatched",
    detail: data.effect === "suspected_noop" ? "疑似未生效；已派发但效果待核对，不自动重试"
      : data.effect === "unverifiable" ? "驱动无法验证效果；请重新观察并人工核对，不自动重试"
      : "驱动回执已返回；效果待核对，不代表保存或业务完成",
  };
}

export interface ComputerApprovalView {
  title: string; allowLabel: string; bundleId: string; pid: number | null;
  windowId: number | null; text: string | null; observationId: string | null; elementToken: string | null;
}

export function describeComputerApproval(approval: PendingApproval): ComputerApprovalView | undefined {
  if (approval.toolName !== "computer_observe" && approval.toolName !== "computer_action") return undefined;
  const input = isObj(approval.input) ? approval.input : undefined;
  if (typeof input?.bundleId !== "string" || input.bundleId.length === 0) return undefined;
  const pos = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const exact = pos(input.pid) && pos(input.windowId);
  if (!exact && (approval.toolName === "computer_action" || input.pid !== undefined || input.windowId !== undefined)) return undefined;
  const action = approval.toolName === "computer_action" ? input.action : "observe";
  if (action !== "observe" && action !== "click" && action !== "type_text") return undefined;
  if (action === "type_text" && (typeof input.text !== "string" || input.text.length === 0 || input.text.length > 4096)) return undefined;
  if (action === "click" && input.text !== undefined) return undefined;
  if (action !== "observe" && (typeof input.observationId !== "string" || !input.observationId || typeof input.elementToken !== "string" || !input.elementToken)) return undefined;
  return {
    title: action === "observe" ? (exact ? "观察指定窗口" : "列出指定应用窗口") : action === "click" ? "点击指定控件" : "向指定控件输入文本",
    allowLabel: action === "observe" ? "允许本次观察" : action === "click" ? "允许这次点击，本任务内沿用" : "允许这次输入，本任务内沿用",
    bundleId: input.bundleId, pid: exact ? (input.pid as number) : null, windowId: exact ? (input.windowId as number) : null,
    text: action === "type_text" ? (input.text as string) : null,
    observationId: action === "observe" ? null : (input.observationId as string),
    elementToken: action === "observe" ? null : (input.elementToken as string),
  };
}

export interface ShellExecPresentation {
  status: ToolRowStatus; detail?: string; exitCode?: number | null;
  timedOut: boolean; cancelled: boolean; truncated: boolean;
}

export function presentShellExec(output: unknown): ShellExecPresentation | undefined {
  if (typeof output !== "object" || output === null) return undefined;
  if (!("exitCode" in output || "timedOut" in output || "cancelled" in output)) return undefined;
  const rec = output as {
    ok?: unknown; exitCode?: unknown; timedOut?: unknown;
    cancelled?: unknown; truncated?: unknown; error?: { code?: unknown; message?: unknown };
  };
  const timedOut = rec.timedOut === true;
  const cancelled = rec.cancelled === true;
  const truncated = rec.truncated === true;
  const exitCode = typeof rec.exitCode === "number" || rec.exitCode === null ? rec.exitCode : undefined;
  if (rec.ok === false) {
    const code = typeof rec.error?.code === "string" ? rec.error.code : "error";
    const msg = typeof rec.error?.message === "string" ? rec.error.message : "";
    return {
      status: code === "TOOL_DENIED" ? "denied" : "failed", detail: msg ? `${code}: ${msg}` : code,
      timedOut, cancelled, truncated, ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }
  const status: ToolRowStatus = cancelled ? "cancelled" : timedOut ? "timed_out"
    : typeof exitCode === "number" && exitCode !== 0 ? "failed" : "ok";
  const parts: string[] = [];
  if (exitCode !== undefined) parts.push(`exit ${String(exitCode)}`);
  if (timedOut) parts.push("Shell 超时");
  if (cancelled) parts.push("已取消");
  return {
    status, timedOut, cancelled, truncated,
    ...(parts.length > 0 ? { detail: parts.join(" · ") } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

const utf8 = new TextEncoder();
const utf8Text = new TextDecoder("utf-8", { fatal: false });
export function utf8ByteLength(text: string): number {
  return utf8.encode(text).length;
}
function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = utf8.encode(text);
  return bytes.length <= maxBytes ? text : utf8Text.decode(bytes.subarray(0, maxBytes));
}

export interface ShellProgressView { toolCallId: string; stdout: string; stderr: string; truncated: boolean; stopped: boolean }
const emptyView = (toolCallId: string): ShellProgressView => ({ toolCallId, stdout: "", stderr: "", truncated: false, stopped: false });

export class ShellProgressBuffer {
  readonly #chunks = new Map<string, Map<number, ShellProgressChunk>>();
  readonly #order: string[] = [];

  clear(): void {
    this.#chunks.clear();
    this.#order.length = 0;
  }

  apply(chunk: ShellProgressChunk): ShellProgressView {
    let bySequence = this.#chunks.get(chunk.toolCallId);
    if (!bySequence) {
      bySequence = new Map();
      this.#chunks.set(chunk.toolCallId, bySequence);
      this.#order.push(chunk.toolCallId);
    }
    if (!bySequence.has(chunk.sequence)) bySequence.set(chunk.sequence, chunk);
    return this.view(chunk.toolCallId) ?? emptyView(chunk.toolCallId);
  }

  view(toolCallId: string): ShellProgressView | undefined {
    const bySequence = this.#chunks.get(toolCallId);
    if (!bySequence) return undefined;
    const ordered = [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
    const view = emptyView(toolCallId);
    let byteLength = 0;
    let events = 0;
    for (const chunk of ordered) {
      if (view.stopped) break;
      events += 1;
      const remainingBytes = SHELL_PROGRESS_MAX_BYTES - byteLength;
      if ((chunk.truncated && chunk.text === "") || remainingBytes <= 0 || SHELL_PROGRESS_MAX_EVENTS - events + 1 <= 0) {
        view.truncated = true;
        view.stopped = true;
        break;
      }
      let text = chunk.text;
      let truncated = chunk.truncated;
      if (utf8ByteLength(text) > remainingBytes) {
        text = utf8Prefix(text, remainingBytes);
        truncated = true;
        view.stopped = true;
      }
      if (chunk.stream === "stdout") view.stdout += text;
      else view.stderr += text;
      byteLength += utf8ByteLength(text);
      view.truncated = view.truncated || truncated;
      if (events >= SHELL_PROGRESS_MAX_EVENTS) {
        view.truncated = true;
        view.stopped = true;
      }
    }
    return view;
  }

  snapshot(): ShellProgressChunk[] {
    return this.#order.flatMap((id) => {
      const bySequence = this.#chunks.get(id);
      return bySequence ? [...bySequence.values()].sort((a, b) => a.sequence - b.sequence) : [];
    });
  }
}

export async function wrapExecutionQuery<T>(query: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; reason: "unavailable"; message: string }> {
  try {
    return { ok: true, value: await query() };
  } catch (error) {
    return { ok: false, reason: "unavailable", message: String(error) };
  }
}
export function toListRunsResponse(result: Awaited<ReturnType<typeof wrapExecutionQuery<ExecutionRunRecord[]>>>, modelUsage?: ModelUsagePage): ListRunsResponse {
  return result.ok ? { ok: true, runs: result.value, ...(modelUsage ? { modelUsage } : {}) } : { ok: false, reason: "unavailable", message: result.message };
}
export function toGetRunResponse(result: Awaited<ReturnType<typeof wrapExecutionQuery<ExecutionRunRecord | null>>>): GetRunResponse {
  return result.ok ? { ok: true, run: result.value } : { ok: false, reason: "unavailable", message: result.message };
}
export const runStatusLabel = (status: ExecutionRunStatus): string => RUN_STATUS_LABELS[status];
export const runPhaseLabel = (phase: RunPhase): string => RUN_PHASE_LABELS[phase];
export const toolStatusLabel = (status: ExecutionToolStatus): string => TOOL_STATUS_LABELS[status];

function parsePreviewJson(preview: string | null): unknown {
  if (preview === null) return undefined;
  try {
    return JSON.parse(preview) as unknown;
  } catch {
    return undefined;
  }
}

export function completedOutcome(tool: ExecutionToolRecord): string {
  if (tool.shell !== null) {
    return [`exit ${String(tool.shell.exitCode)}`, tool.shell.timedOut ? "Shell 超时" : "", tool.shell.cancelled ? "已取消" : ""].filter(Boolean).join(" · ");
  }
  const parsed = parsePreviewJson(tool.resultPreview);
  const computer = presentComputerResult(tool.toolName, tool.resultTruncated ? undefined : parsed);
  if (computer) return tool.resultTruncated ? "Computer 回执已截断，效果待核对" : computer.detail;
  if (tool.toolName === "read_file" && !tool.resultTruncated && isObj(parsed) && parsed.ok === false && isObj(parsed.error) && parsed.error.code === "FILE_NOT_FOUND") {
    return "文件不存在，未读取到内容";
  }
  if (isObj(parsed) && "ok" in parsed) return parsed.ok === true ? "ok:true" : "ok:false";
  return "函数已返回";
}

export function toolTone(tool: ExecutionToolRecord): "ok" | "fail" | "warn" | "muted" | "unknown" {
  if (tool.status === "not_started" || tool.status === "requested") return "muted";
  if (tool.status === "started") return "warn";
  if (tool.status === "unknown") return "unknown";
  if (tool.status === "failed") return "fail";
  if (tool.toolName === "computer_action") {
    const pres = presentComputerResult(tool.toolName, tool.resultTruncated ? undefined : parsePreviewJson(tool.resultPreview));
    return pres?.status === "failed" ? "fail" : pres?.status === "unknown" ? "unknown" : "warn";
  }
  if (tool.shell?.timedOut === true || tool.shell?.cancelled === true) return "warn";
  if (typeof tool.shell?.exitCode === "number" && tool.shell.exitCode !== 0) return "fail";
  const parsed = parsePreviewJson(tool.resultPreview);
  if (isObj(parsed) && "ok" in parsed && parsed.ok === false) return "fail";
  return "ok";
}

export function toolNote(tool: ExecutionToolRecord): string {
  switch (tool.status) {
    case "not_started": return "还没 started，不能当成已经改过文件。";
    case "requested": return "尚未写入 started；若进程在确认中退出，应显示为未执行。";
    case "started": return "本进程内已进入 execute。";
    case "unknown": return "调用已进入执行，但效果未知。请核对磁盘或外部应用；不会自动重试。";
    case "failed": return tool.errorCode === "TOOL_DENIED" ? (tool.errorPreview ? `已拒绝：${tool.errorPreview}` : "已拒绝。") : (tool.errorPreview ?? "明确失败（含用户拒绝）。");
    case "completed": return completedOutcome(tool);
  }
}

export function runSummary(run: ExecutionRunRecord): string {
  const unknown = run.tools.filter((t) => t.status === "unknown").length;
  const completed = run.tools.filter((t) => t.status === "completed").length;
  return [
    runStatusLabel(run.status), runPhaseLabel(run.phase),
    unknown > 0 ? `${unknown} 需核对` : "", completed > 0 ? `${completed} 已返回` : "",
    run.tools.length > 0 ? `${run.tools.length} 工具` : "",
  ].filter(Boolean).join(" · ");
}

export function formatRecordTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString("zh-CN", { hour12: false });
}
