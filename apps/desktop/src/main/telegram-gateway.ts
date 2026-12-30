import { createHash, randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  MODEL_TIME_ZONE,
  formatCapabilityStatus,
  formatLocalTaskTime,
  isSilentTaskCompletion,
  readRecurrence,
  reminderSubject,
  reminderWhen,
  userWaitLabel,
  validateChatAttachments,
  workTaskPhase,
  type ChatAttachment,
  type ExecutionRunRecord,
  type ExecutionToolRecord,
  type PendingHerdrSelection,
  type SavedTaskArrangement,
  type SelectHerdrTargetInput,
  type TaskListInput,
  type TelegramAutonomyGrant,
  type WorkTask,
} from "@serika/assistant";
import type { AgentErrorData } from "@serika/core";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { ProxyAgent, type Dispatcher } from "undici";
import { unified } from "unified";
import {
  humanFacingTitle,
  type AppInfo,
  type DirectoryAuthorization,
  type DirectorySettingsInput,
  type PendingApproval,
  type TelegramStatus,
} from "../shared/ui-contract.js";
import { recentThreads, threadTitle } from "../shared/thread-list.js";
import type { DesktopRuntime } from "./desktop-runtime.js";
import {
  TelegramStore,
  telegramCapacity,
  type TelegramData,
  type TelegramDelivery,
  type TelegramInbound,
  type TelegramTaskRoute,
} from "./telegram-store.js";

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    chat: { id: number; type: string };
    from?: { id: number; is_bot: boolean; first_name: string; username?: string };
    text?: string;
    caption?: string;
    photo?: readonly { file_id: string; file_size?: number; width?: number; height?: number }[];
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    forward_origin?: unknown;
    via_bot?: unknown;
  };
  callback_query?: {
    id: string;
    from: { id: number; is_bot: boolean; first_name: string };
    data?: string;
    message?: {
      message_id: number;
      chat: { id: number; type: string };
      from?: { id: number; is_bot: boolean; first_name: string };
    };
  };
}

export interface TelegramKeyboard {
  inline_keyboard: { text: string; callback_data: string }[][];
}

export class TelegramApiError extends Error {
  constructor(
    readonly code: string,
    readonly outcome: "not_sent" | "unknown",
    readonly retryAfter = 0,
  ) {
    super(
      code === "NETWORK"
        ? "Telegram 网络请求未确认；不会重发可能已提交的消息。"
        : `Telegram 请求失败（${code}）。`,
    );
  }
}

export interface TelegramApi {
  identity(signal: AbortSignal): Promise<{ id: number; username: string }>;
  webhook(signal: AbortSignal): Promise<{ url: string }>;
  updates(offset: number, signal: AbortSignal): Promise<TelegramUpdate[]>;
  send(chatId: number, text: string, signal: AbortSignal, format?: "HTML", keyboard?: TelegramKeyboard): Promise<number>;
  sendAction?(chatId: number, action: "typing", signal: AbortSignal): Promise<void>;
  downloadFile?(fileId: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
  answerCallback(id: string, signal: AbortSignal): Promise<void>;
  setCommands?(commands: readonly { command: string; description: string }[], signal: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}

export function createTelegramApi(
  token: string,
  request: typeof fetch = fetch,
  options: { proxyUrl?: string } = {},
): TelegramApi {
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new Error("TELEGRAM_BOT_TOKEN 格式无效，请在可信环境文件中配置。");
  }
  let dispatcher: Dispatcher | undefined;
  if (options.proxyUrl?.trim()) {
    try {
      const proxy = new URL(options.proxyUrl.trim());
      if (!["http:", "https:"].includes(proxy.protocol) || !proxy.hostname || proxy.pathname !== "/" || proxy.search || proxy.hash) {
        throw new Error("invalid proxy");
      }
      dispatcher = new ProxyAgent(proxy.href);
    } catch {
      throw new Error("TELEGRAM_PROXY_URL 格式无效，请配置 HTTP/HTTPS 代理地址；不会回退直连。");
    }
  }
  async function call<T>(method: string, body: unknown, signal: AbortSignal, timeout = 15_000): Promise<T> {
    let response: Response;
    try {
      const init: RequestInit & { dispatcher?: Dispatcher } = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        ...(dispatcher ? { dispatcher } : {}),
      };
      response = await request(`https://api.telegram.org/bot${token}/${method}`, init);
    } catch {
      throw new TelegramApiError("NETWORK", "unknown");
    }
    let value: { ok?: boolean; result?: T; error_code?: number; parameters?: { retry_after?: number } };
    try {
      value = (await response.json()) as typeof value;
    } catch {
      throw new TelegramApiError("INVALID_RESPONSE", "unknown");
    }
    if (!response.ok || value.ok !== true) {
      const code = value.error_code;
      const outcome = value.ok === false && code !== undefined && code < 500 ? "not_sent" : "unknown";
      const retryAfter = Math.min(300, Math.max(0, value.parameters?.retry_after ?? 0));
      throw new TelegramApiError(String(code ?? response.status), outcome, retryAfter);
    }
    return value.result as T;
  }
  return {
    close: async () => {
      await dispatcher?.close();
    },
    identity: (signal) => call("getMe", {}, signal),
    webhook: (signal) => call("getWebhookInfo", {}, signal),
    updates: (offset, signal) =>
      call("getUpdates", { offset, timeout: 30, limit: 50, allowed_updates: ["message", "callback_query"] }, signal, 40_000),
    answerCallback: async (id, signal) => {
      await call("answerCallbackQuery", { callback_query_id: id }, signal);
    },
    setCommands: async (commands, signal) => {
      await call("setMyCommands", { commands }, signal);
    },
    sendAction: async (chatId, action, signal) => {
      await call("sendChatAction", { chat_id: chatId, action }, signal).catch(() => undefined);
    },
    downloadFile: async (fileId, maxBytes, signal) => {
      if (typeof fileId !== "string" || !fileId || /[\x00-\x1f\x7f]/.test(fileId)) {
        throw new TelegramApiError("INVALID_FILE_ID", "not_sent");
      }
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new TelegramApiError("INVALID_LIMIT", "not_sent");
      }
      const info = await call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, signal);
      const filePath = info?.file_path;
      const invalidPath =
        typeof filePath !== "string" ||
        !filePath ||
        filePath.startsWith("/") ||
        filePath.includes("\\") ||
        filePath.includes(":") ||
        filePath.includes("..") ||
        filePath.includes("%") ||
        filePath.includes("?") ||
        filePath.includes("#") ||
        /[\x00-\x1f\x7f]/.test(filePath);
      const segments = invalidPath ? [] : filePath.split("/");
      if (invalidPath || segments.some((seg) => !seg || seg === "." || seg === "..")) {
        throw new TelegramApiError("INVALID_FILE_PATH", "not_sent");
      }
      if (typeof info.file_size === "number" && info.file_size > maxBytes) {
        throw new TelegramApiError("FILE_TOO_LARGE", "not_sent");
      }
      let response: Response;
      try {
        const init: RequestInit & { dispatcher?: Dispatcher } = {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          ...(dispatcher ? { dispatcher } : {}),
        };
        response = await request(
          `https://api.telegram.org/file/bot${token}/${segments.map(encodeURIComponent).join("/")}`,
          init,
        );
      } catch {
        throw new TelegramApiError("NETWORK", "not_sent");
      }
      if (response.redirected) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramApiError("REDIRECT", "not_sent");
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramApiError(String(response.status), "not_sent");
      }
      const contentLength = response.headers.get("content-length");
      if (contentLength !== null) {
        const parsed = Number(contentLength);
        if (Number.isFinite(parsed) && parsed > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new TelegramApiError("FILE_TOO_LARGE", "not_sent");
        }
      }
      if (!response.body) {
        throw new TelegramApiError("INVALID_RESPONSE", "not_sent");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new TelegramApiError("FILE_TOO_LARGE", "not_sent");
          }
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof TelegramApiError) throw error;
        throw new TelegramApiError("NETWORK", "not_sent");
      } finally {
        reader.releaseLock();
      }
      if (total === 0) {
        throw new TelegramApiError("EMPTY_FILE", "not_sent");
      }
      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    },
    send: async (chatId, text, signal, format, keyboard) => {
      if (format && (!text || text.length > 4096)) {
        throw new TelegramApiError("INVALID_PART", "not_sent");
      }
      const bounded = format ? text : text.length > 4000 ? `${text.slice(0, 3900)}\n[已截断；完整内容见桌面执行记录]` : text;
      const result = await call<{ message_id: number }>(
        "sendMessage",
        {
          chat_id: chatId,
          text: bounded,
          ...(format ? { parse_mode: format } : {}),
          ...(keyboard ? { reply_markup: keyboard } : {}),
          link_preview_options: { is_disabled: true },
        },
        signal,
      );
      if (!Number.isSafeInteger(result?.message_id)) {
        throw new TelegramApiError("INVALID_RESPONSE", "unknown");
      }
      return result.message_id;
    },
  };
}

export const TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE =
  "新增或调整目录授权，请在空闲时发送完整指令：\n授权目录 只读 /绝对路径\n授权目录 读写 /绝对路径\n请填写已存在目录的实际绝对路径。宿主会先显示范围，点击确认卡后才保存；收到已保存并核对回执后，再按新权限继续。保存结果未知时请用 /directories 核对，不自动重试。/directories 查看当前目录。";

const parser = unified().use(remarkParse).use(remarkGfm);
interface MarkdownNode {
  type: string;
  value?: string | undefined;
  url?: string | undefined;
  alt?: string | null | undefined;
  ordered?: boolean | null | undefined;
  start?: number | null | undefined;
  lang?: string | null | undefined;
  checked?: boolean | null | undefined;
  children?: MarkdownNode[] | undefined;
}

const CALLOUT_LABELS: Record<string, string> = {
  NOTE: "说明",
  TIP: "提示",
  IMPORTANT: "重要",
  WARNING: "注意",
  CAUTION: "警示",
};

const SAFE_CODE_LANG = /^[a-z0-9_+-]{1,24}$/i;

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function telegramBoundedText(
  text: string,
  limit = 32_000,
  notice = "\n[内容超过通道上限，后续未发送；完整内容请看桌面执行记录。]",
): string {
  if (text.length <= limit) return text;
  let prefix = text.slice(0, limit - notice.length);
  if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  return prefix + notice;
}

export function telegramParts(text: string, markdown = true): string[] {
  interface Span {
    text: string;
    open: string;
    close: string;
    blockquote?: boolean;
  }
  let spans: Span[] = [];
  const trimTrailingBreaks = (list: Span[]) => {
    while (list.at(-1)?.text === "\n\n" || list.at(-1)?.text === "\n") {
      list.pop();
    }
  };
  const append = (value: string, open = "", close = "") => {
    if (value) spans.push({ text: value, open, close });
  };
  const collect = (fn: () => void): Span[] => {
    const outer = spans;
    const inner: Span[] = [];
    spans = inner;
    try {
      fn();
    } finally {
      spans = outer;
    }
    trimTrailingBreaks(inner);
    return inner;
  };
  const plain = (node: MarkdownNode): string => node.value ?? node.alt ?? (node.children ?? []).map(plain).join("");
  const visit = (node: MarkdownNode, open = "", close = "", inBlockquote = false) => {
    const children = (nextOpen = open, nextClose = close) => {
      for (const child of node.children ?? []) {
        visit(child, nextOpen, nextClose, inBlockquote);
      }
    };
    if (node.type === "root") return children();
    if (node.type === "text" || node.type === "html") return append(node.value ?? "", open, close);
    if (node.type === "inlineCode") return append(node.value ?? "", "<code>", "</code>");
    if (node.type === "code") {
      if (inBlockquote) {
        // Telegram Bot API rejects <pre> inside <blockquote>.
        append(node.value ?? "", "<code>", "</code>");
      } else {
        const lang = typeof node.lang === "string" && SAFE_CODE_LANG.test(node.lang)
          ? node.lang.toLowerCase()
          : undefined;
        append(
          node.value ?? "",
          lang ? `<pre><code class="language-${lang}">` : "<pre>",
          lang ? "</code></pre>" : "</pre>",
        );
      }
      return append("\n\n");
    }
    if (node.type === "blockquote") {
      const inner = collect(() => {
        for (const child of node.children ?? []) {
          visit(child, "", "", true);
        }
      });
      if (!inner.length) return;
      if (!inBlockquote) {
        const first = inner[0]!;
        if (!first.open && !first.close) {
          const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/.exec(first.text);
          const label = match ? CALLOUT_LABELS[match[1]!] : undefined;
          if (match && label) {
            const rest = first.text.slice(match[0].length);
            if (rest) {
              inner[0] = { ...first, text: rest };
            } else {
              inner.shift();
              while (inner[0] && !inner[0].open && !inner[0].close && (inner[0].text === "\n" || inner[0].text === "\n\n")) {
                inner.shift();
              }
            }
            if (inner.length) {
              inner.unshift({ text: label, open: "<b>", close: "</b>" }, { text: "\n", open: "", close: "" });
            } else {
              inner.push({ text: label, open: "<b>", close: "</b>" });
            }
          }
        }
        for (const span of inner) {
          spans.push({ ...span, blockquote: true });
        }
        return append("\n\n");
      }
      // Telegram Bot API rejects nested <blockquote>; flatten nested quotes with a visual prefix.
      let atLineStart = true;
      for (const span of inner) {
        if (span.open === "<code>") {
          if (atLineStart) append("› ");
          append(span.text, span.open, span.close);
          atLineStart = span.text.endsWith("\n");
          continue;
        }
        const lines = span.text.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const part = lines[i]!;
          if (part) {
            if (atLineStart) append("› ");
            append(part, span.open, span.close);
            atLineStart = false;
          }
          if (i < lines.length - 1) {
            append("\n");
            atLineStart = true;
          }
        }
      }
      return append("\n\n");
    }
    if (node.type === "strong" || node.type === "heading") {
      children(`${open}<b>`, `</b>${close}`);
      if (node.type === "heading") append("\n\n");
      return;
    }
    if (node.type === "emphasis") return children(`${open}<i>`, `</i>${close}`);
    if (node.type === "delete") return children(`${open}<s>`, `</s>${close}`);
    if (node.type === "link") {
      let url: URL | undefined;
      try {
        url = new URL(node.url ?? "");
      } catch { /* keep unsafe/relative link as literal text */ }
      if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && url.href.length <= 1024) {
        return children(`${open}<a href="${escapeHtml(url.href)}">`, `</a>${close}`);
      }
      return children();
    }
    if (node.type === "paragraph") {
      children();
      return append("\n\n");
    }
    if (node.type === "break") return append("\n");
    if (node.type === "thematicBreak") return append("——\n\n");
    if (node.type === "list") {
      (node.children ?? []).forEach((item, i) => {
        const prefix =
          typeof item.checked === "boolean"
            ? item.checked
              ? "☑ "
              : "☐ "
            : node.ordered
              ? `${(node.start ?? 1) + i}. `
              : "• ";
        append(prefix);
        visit(item, "", "", inBlockquote);
      });
      return;
    }
    if (node.type === "table") {
      const [header, ...rows] = node.children ?? [];
      const labels = (header?.children ?? []).map(plain);
      for (const row of rows) {
        (row.children ?? []).forEach((cell, i) => append(`${labels[i] ?? `第 ${i + 1} 列`}：${plain(cell)}\n`));
        append("\n");
      }
      return;
    }
    if (node.type === "image") return append(`[图片：${node.alt ?? "图片"}]`, open, close);
    children();
  };
  if (markdown) visit(parser.parse(text));
  else append(text);
  trimTrailingBreaks(spans);
  const pieces: string[] = [];
  let current = "";
  let inQuote = false;
  const closeQuote = () => {
    if (!inQuote) return;
    current += "</blockquote>";
    inQuote = false;
  };
  for (const span of spans) {
    if (span.text === "\n\n" && current.length >= 2000) {
      if (inQuote) {
        closeQuote();
        pieces.push(current);
      } else {
        pieces.push(`${current}\n\n`);
      }
      current = "";
      continue;
    }
    const wantQuote = Boolean(span.blockquote);
    if (inQuote && !wantQuote) closeQuote();
    const open = span.open.length + span.close.length < 1600 ? span.open : "";
    const close = open ? span.close : "";
    const quoteCloseLen = wantQuote ? "</blockquote>".length : 0;
    let buffer = "";
    const flushBuffer = () => {
      if (!buffer) return;
      if (wantQuote && !inQuote) {
        current += "<blockquote>";
        inQuote = true;
      }
      current += open + buffer + close;
      buffer = "";
    };
    for (const point of span.text) {
      const encoded = escapeHtml(point);
      const quoteOpenLen = wantQuote && !inQuote ? "<blockquote>".length : 0;
      if (current.length + quoteOpenLen + open.length + buffer.length + encoded.length + close.length + quoteCloseLen > 3800) {
        flushBuffer();
        if (current) {
          closeQuote();
          pieces.push(current);
        }
        current = "";
      }
      buffer += encoded;
    }
    flushBuffer();
  }
  if (current) {
    closeQuote();
    pieces.push(current);
  }
  if (markdown && pieces.length > 128) return telegramParts(text, false);
  if (!pieces.length) pieces.push("这次没有可显示的回复，请查看桌面执行记录。");
  return pieces.length === 1 ? pieces : pieces.map((piece, i) => `${i + 1}/${pieces.length}\n${piece}`);
}

const CHAT_ATTACHMENT_IMAGE_BYTES = 5 * 1024 * 1024;
const CHAT_ATTACHMENT_TEXT_BYTES = 128 * 1024;
const TYPING_THROTTLE_MS = 4500;

const TOOL_NAMES: Record<string, string> = {
  task_read: "查看提醒",
  work_task_create: "保存工作任务",
  read_file: "读取文件",
  write_file: "写入文件",
  edit_file: "修改文件",
  list_directory: "查看目录",
  search_files: "搜索文件",
  shell_exec: "执行命令",
  web_search: "联网搜索",
  web_fetch: "读取网页",
  recipe_list: "查看命令配方",
  recipe_save: "登记命令配方",
  recipe_run: "运行命令配方",
  recipe_manage: "管理命令配方",
  computer_check: "检查 CUA 连接",
  computer_observe: "观察应用窗口",
  computer_action: "执行应用操作",
  herdr_pi_discover: "查找 Pi 终端",
  herdr_pi_read: "读取 Pi 输出",
  herdr_pi_send: "向 Pi 发送请求",
  feed_read: "读取订阅源",
  todoist_list_tasks: "查看 Todoist 任务",
  todoist_create_task: "创建 Todoist 任务",
  todoist_complete_task: "完成 Todoist 任务",
  todoist_update_task: "更新 Todoist 任务",
};

const TASK_WRITE_LABELS: Record<string, string> = {
  create: "创建提醒",
  repeat_create: "创建周期安排",
  reschedule: "调整提醒时间",
  cancel: "取消提醒",
  repeat_pause: "暂停重复提醒",
  repeat_resume: "恢复重复提醒",
  repeat_cancel: "取消重复提醒",
  ack: "确认任务结果",
};

function toolAction(input: unknown): string | undefined {
  return typeof input === "object" && input !== null && typeof (input as { action?: unknown }).action === "string"
    ? (input as { action: string }).action
    : undefined;
}

function formatToolName(tool: string, input?: unknown): string {
  if (tool === "task_write") {
    const action = toolAction(input);
    if (action && TASK_WRITE_LABELS[action]) return TASK_WRITE_LABELS[action]!;
  }
  if (TOOL_NAMES[tool]) return TOOL_NAMES[tool];
  if (tool.startsWith("mcp_")) {
    const rest = tool.slice(4);
    const sep = rest.indexOf("__");
    const server = sep > 0 ? rest.slice(0, sep) : "";
    const name = sep > 0 ? rest.slice(sep + 2) : "";
    return server && name ? `调用 MCP 工具（${server}/${name}）` : "调用 MCP 工具";
  }
  return `使用工具 ${tool}`;
}

const stripApprovalPrompt = (preview: string): string => {
  const trimmed = preview.trimEnd();
  if (/Allow this call\?\s*\[y\/n\]$/i.test(trimmed)) {
    return trimmed.replace(/Allow this call\?\s*\[y\/n\]$/i, "").trimEnd();
  }
  const newline = trimmed.lastIndexOf("\n");
  const lastLine = (newline >= 0 ? trimmed.slice(newline + 1) : trimmed).trim();
  if (/^允许[^\r\n？?]{1,80}[？?]\s*\[y\/n\]$/i.test(lastLine)) {
    return (newline >= 0 ? trimmed.slice(0, newline) : "").trimEnd();
  }
  return trimmed;
};

export function telegramApprovalText(tool: string, preview: string, code: string, input?: unknown, now = new Date()): string {
  const request = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  const arrangement = tool === "task_write" && (request?.action === "create" || request?.action === "repeat_create");
  if (arrangement && (request?.arrangement as { kind?: unknown } | undefined)?.kind === "reminder" && typeof request?.prompt === "string") {
    const recurrence = readRecurrence(request.recurrence);
    const spoken = reminderWhen({
      ...(typeof request.runAt === "string" ? { runAt: request.runAt } : {}),
      ...(recurrence ? { recurrence } : {}),
      clock: { now, timeZone: "Asia/Shanghai" },
    });
    const subject = reminderSubject(request.prompt);
    const clipped = subject.length > 300 ? `${subject.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "")}…（/details 查看完整内容）` : subject;
    const zone = recurrence && recurrence.utcOffset !== "+08:00" ? `固定 UTC${recurrence.utcOffset}；非北京时间` : "北京时间";
    return [
      `需要你确认 · ${formatToolName(tool, input)}`,
      `事项：${clipped}`,
      `时间：${spoken.time}（${zone}）`,
      `重复：${spoken.repeat}`,
      "结果将发送到当前 TG 私聊。",
      "确认后保存，并按需启用后台提醒。",
      "",
      `备用：允许 ${code} / 拒绝 ${code}`,
      "5 分钟内有效，仅限这次操作。",
    ].join("\n");
  }
  return [
    `需要你确认 · ${formatToolName(tool, input)}`,
    "",
    telegramBoundedText(stripApprovalPrompt(preview), 2500, "\n[仅显示部分确认内容，请发送 /details 查看详情。]"),
    ...(arrangement ? ["", "结果将发送到当前 TG 私聊。保存、启用后台服务和投递是不同状态。"] : []),
    "",
    `允许 ${code}`,
    `拒绝 ${code}`,
    "",
    "5 分钟内有效。短码只批准这张卡；任务内可沿用的范围以卡片说明为准。普通回复不代表授权。",
  ].join("\n");
}

const FAILURE_REASONS: Partial<Record<AgentErrorData["code"], string>> = {
  MODEL_TIMEOUT: "模型回复超时，本次请求未完成。",
  MODEL_AUTH: "模型服务认证失败，本次请求未完成。",
  MODEL_RATE_LIMIT: "模型服务限流，本次请求未完成。",
  MODEL_UNAVAILABLE: "模型服务暂时不可用，本次请求未完成。",
  MODEL_BAD_RESPONSE: "模型返回的内容无法处理，本次请求未完成。",
  CONTEXT_PREPARE_FAILED: "对话上下文准备失败，本次请求未完成。",
  RUN_LIMIT_EXCEEDED: "本轮执行步数已用完，请求未完成。",
  TOOL_NOT_FOUND: "请求的工具当前不可用，本次请求未完成。",
};

const ERROR_REASONS: Record<string, string> = {
  PATH_OUTSIDE_WORKSPACE: "目标路径尚未授权",
  DIRECTORY_SELECTION_REQUIRED: "需要明确选择授权目录",
  READ_ONLY_DIRECTORY: "目标目录仅允许读取",
  PROTECTED_PATH: "目标属于受保护路径",
  TOOL_DENIED: "操作未获批准",
};

function toolSummary(tools: readonly ExecutionToolRecord[]): string {
  if (!tools.length) return "本轮未执行工具操作。";
  let returned = 0;
  let failed = 0;
  let notStarted = 0;
  let unknown = 0;
  let writes = 0;
  const reasons = new Set<string>();
  for (const tool of tools) {
    if (tool.status === "completed") {
      if (tool.errorCode) failed += 1;
      else returned += 1;
      if (tool.fileWrite) writes += 1;
    } else if (tool.status === "failed") {
      failed += 1;
    } else if (tool.status === "not_started" || tool.status === "requested") {
      notStarted += 1;
    } else {
      unknown += 1;
    }
    const reason = tool.errorCode ? ERROR_REASONS[tool.errorCode] : undefined;
    if (reason) reasons.add(reason);
  }
  if (tools.some((t) => t.errorCode === "PATH_OUTSIDE_WORKSPACE" || t.errorCode === "READ_ONLY_DIRECTORY")) {
    reasons.add(TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE);
  }
  const statuses = [
    returned ? `已返回 ${returned} 次` : "",
    failed ? `失败 ${failed} 次` : "",
    notStarted ? `未执行 ${notStarted} 次` : "",
    unknown ? `效果未知 ${unknown} 次` : "",
    writes ? `文件写入回执成功 ${writes} 次` : "",
  ].filter(Boolean);
  return [`工具记录：${statuses.join("；")}。`, ...reasons].join("\n");
}

export function telegramRunResult(input: {
  run: ExecutionRunRecord;
  text?: string;
  task: boolean;
  reminders?: readonly { toolCallId: string; text: string }[];
}): { body: string; uncertain: boolean } {
  const { run, text, reminders } = input;
  const unknownTool = run.tools.some((tool) => tool.status === "unknown" || tool.status === "started");
  const uncertain = run.status === "interrupted" || unknownTool;
  const label = unknownTool ? "有工具操作的效果尚未确认；不会自动重做。"
    : run.status === "interrupted" ? "执行中断；不会自动重做。"
    : run.status === "completed" ? (input.task ? "结果仍需你在桌面验收。" : "")
    : run.status === "cancelled" ? "本轮已停止。"
    : run.status === "timed_out" ? "本轮执行时间已用完，请求未完成。"
    : (run.errorCode ? FAILURE_REASONS[run.errorCode] : undefined) ?? "本次请求未完成。";
  const summary = run.status !== "completed" || uncertain || run.tools.some((t) => t.errorCode || t.status === "failed")
    ? toolSummary(run.tools)
    : "";
  const reply = reminders?.length
    ? reminders.map((r) => run.tools.some((t) => t.toolCallId === r.toolCallId && t.status === "not_started") ? "这条提醒未保存（操作尚未开始）。" : r.text).join("\n")
    : uncertain ? "" : text ?? run.resultTextPreview ?? "";
  const body = telegramBoundedText([
    label,
    summary,
    reply.trim() ? reply : label ? "" : "这次没有可显示的回复，请查看桌面执行记录。",
    !uncertain && !reminders?.length && text === undefined && run.resultTextTruncated ? "[恢复的是回执预览，已截断；完整回复请看桌面]" : "",
  ].filter(Boolean).join("\n"));
  return { body, uncertain };
}

type Host = Pick<
  DesktopRuntime,
  | "channelTelegramAutonomyEnabled"
  | "channelTelegramAutonomyThreadBound"
  | "channelSubscribe"
  | "channelSnapshot"
  | "channelListThreads"
  | "channelSelectThread"
  | "channelCreateAndSelectThread"
  | "channelCreateThread"
  | "channelRun"
  | "channelWorkTask"
  | "channelWorkTaskDecision"
  | "channelResumeWorkTask"
  | "channelReceipt"
  | "channelScheduledTask"
  | "channelRecurringTask"
  | "channelScheduledTasks"
  | "current"
  | "setAuthorizedDirectories"
>;

const isControlDelivery = (key: string) => /^(?:approval|selection|directory|proposal|review|threads|task_paused):/.test(key);
const isTransientKeyboardKey = (key: string) => /^(?:selection|result|task_paused):/.test(key);
const WORK_TASK_PERMIT_TTL_MS = 30 * 60_000;
const TELEGRAM_COMMANDS = [
  { command: "new", description: "新建对话（可接内容直接发送）" },
  { command: "threads", description: "查看并切换最近对话" },
  { command: "where", description: "查看当前所在对话" },
  { command: "confirm", description: "刷新当前待确认操作" },
  { command: "capabilities", description: "查看当前能力与权限状态" },
  { command: "help", description: "查看可用指令说明" },
] as const;
const shortCode = () => randomBytes(5).toString("hex").toUpperCase();
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isPosInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const approvalPreview = (v: PendingApproval) =>
  !v.preview ? JSON.stringify(v.input) : stripApprovalPrompt(v.preview);
const approvalHash = (v: PendingApproval) => sha256([v.approvalId, v.toolCallId, v.toolName, v.input, v.herdr ?? null]);
const CALLBACK_COMMANDS: Record<string, string> = {
  allow: "允许",
  deny: "拒绝",
  task_start: "开始",
  task_cancel: "取消任务",
  ack_unknown: "继续",
  task_accept: "验收",
  task_return: "退回",
  task_resume: "继续任务",
};

interface WorkTaskCardPermit {
  code: string;
  kind: "accept" | "resume";
  taskId: string;
  expectedRevision: number;
  ownerId: number;
  chatId: number;
  threadId: string;
  deliveryKey: string;
  messageId: number | null;
  expiresAt: number;
}

interface PendingTaskReturn {
  taskId: string;
  expectedRevision: number;
  ownerId: number;
  chatId: number;
  threadId: string;
  expiresAt: number;
}

function formatWorkTaskCardText(task: WorkTask, mode: "accept" | "paused", code: string, fallbackText?: string): string {
  const delivery = task.delivery;
  if (mode === "accept" && delivery) {
    const autoRequired = task.acceptance.filter((c) => c.required && c.method === "automatic");
    const autoPassed = autoRequired.filter((c) => c.status === "passed").length;
    const summary = telegramBoundedText(delivery.summary.trim() || fallbackText?.trim() || "任务已交付，等待你的验收。", 2000);
    const lines = [
      "任务已交付，待你验收。",
      "",
      summary,
      ...(delivery.artifactRefs.length ? [`\n交付文件：${delivery.artifactRefs.slice(0, 12).join("、")}`] : []),
      ...(autoRequired.length ? [`自动检查：已通过 ${autoPassed}/${autoRequired.length} 项`] : []),
      ...(delivery.unresolved.length ? [`待确认项：${delivery.unresolved.slice(0, 5).join("；")}`] : []),
      "",
      `点下方按钮处理，或发送“验收 ${code}” / “退回 ${code}”（30 分钟内有效）。`,
    ];
    return telegramBoundedText(lines.join("\n"));
  }
  const detail = fallbackText?.trim();
  return telegramBoundedText([
    "任务已暂停，可继续执行。",
    ...(detail ? ["", telegramBoundedText(detail, 2000)] : []),
    "",
    `点下方“继续执行”，或发送“继续任务 ${code}” / “续做：说明”（30 分钟内有效）。`,
  ].join("\n"));
}

interface SelectionContext {
  runId: string;
  owner: { threadId: string; userId: number; chatId: number };
  selection: PendingHerdrSelection;
}

export class TelegramHerdrSelection {
  #permit: { code: string; selectionId: string; chatId: number; fingerprint: string; expires: number } | undefined;
  constructor(private readonly options: {
    current: () => SelectionContext | undefined;
    now: () => number;
    choose: (input: SelectHerdrTargetInput) => { accepted: boolean };
    send: (key: string, chatId: number, text: string, keyboard?: TelegramKeyboard) => Promise<TelegramDelivery["state"] | undefined>;
  }) {}

  clear(selectionId?: string): void {
    if (selectionId === undefined || this.#permit?.selectionId === selectionId) this.#permit = undefined;
  }

  #live() {
    const context = this.options.current();
    const permit = this.#permit;
    return context && permit && permit.expires > this.options.now() && permit.fingerprint === sha256(context) ? { context, permit } : undefined;
  }

  deliveryIsLive(key: string, chatId: number): boolean {
    const live = this.#live();
    return !!live && live.permit.chatId === chatId && key === `selection:${live.permit.selectionId}:${live.permit.code}`;
  }

  deliveryKeyFor(text: string): string | undefined {
    const select = /^选择\s+([A-F0-9]{10})\s+([1-9][0-9]*)$/i.exec(text);
    const cancel = /^取消选择\s+([A-F0-9]{10})$/i.exec(text);
    const code = (select?.[1] ?? cancel?.[1])?.toUpperCase();
    const live = this.#live();
    return live && code && live.permit.code === code ? `selection:${live.permit.selectionId}:${live.permit.code}` : undefined;
  }

  async publish(expectedSelectionId: string, refresh = false): Promise<TelegramDelivery["state"] | undefined> {
    const context = this.options.current();
    if (!context || context.selection.selectionId !== expectedSelectionId) return;
    if (refresh) this.clear();
    const permit = this.#live()?.permit ?? {
      code: shortCode(),
      selectionId: context.selection.selectionId,
      chatId: context.owner.chatId,
      fingerprint: sha256(context),
      expires: this.options.now() + 5 * 60_000,
    };
    this.#permit = permit;
    const labels = { idle: "空闲", working: "正在执行", blocked: "等待答复", done: "上次执行已结束" };
    const choices = context.selection.candidates.map(
      (c, i) =>
        `${i + 1}. ${c.title || c.target.session} · ${c.target.session} · ${labels[c.status]}\n` +
        `目标详情：pane ${c.target.paneId} · terminal ${c.target.terminalId}\n目录：${c.target.authorizedDirectory}`,
    );
    const buttons = context.selection.candidates.slice(0, 8).map((c, i) => ({
      text: Array.from(`${i + 1}. ${c.title || c.target.session}`).slice(0, 64).join(""),
      callback_data: `select_pi:${permit.code}:${i + 1}`,
    }));
    const rows: { text: string; callback_data: string }[][] = [];
    for (let i = 0; i < buttons.length; i += 2) {
      rows.push(buttons.slice(i, i + 2));
    }
    const keyboard: TelegramKeyboard | undefined = rows.length > 0 ? { inline_keyboard: rows } : undefined;
    return this.options.send(
      `selection:${permit.selectionId}:${permit.code}`,
      permit.chatId,
      [
        "在等你：选 Pi 目标",
        "候选刚核对，尚未采用。临时句柄不是真实身份；刷新句柄不表示目标消失。",
        ...choices,
        `发送“选择 ${permit.code} 序号”，或“取消选择 ${permit.code}”。`,
        "选中后在当前任务内沿用，直到身份变化、任务结束或你撤回。第一次发送输入仍需确认。短码五分钟有效；发送 /confirm 可刷新当前选择。",
      ].join("\n"),
      keyboard,
    );
  }

  resolve(text: string): string | undefined {
    const select = /^选择\s+([A-F0-9]{10})\s+([1-9][0-9]*)$/i.exec(text);
    const cancel = /^取消选择\s+([A-F0-9]{10})$/i.exec(text);
    if (!select && !cancel) {
      return /^(?:选择|取消选择)(?:\s|$)/.test(text) ? "请完整发送“选择 短码 序号”或“取消选择 短码”。本条没有选择目标或发送输入。" : undefined;
    }
    const live = this.#live();
    if (!live || live.permit.code !== (select?.[1] ?? cancel?.[1])!.toUpperCase()) {
      return "目标选择已过期、已处理或不属于当前执行。没有选择目标或发送输入；发送 /confirm 查看当前选择。";
    }
    const candidate = select ? live.context.selection.candidates[Number(select[2]) - 1] : undefined;
    if (select && !candidate) return "目标序号不在当前候选中。请按当前选择卡重选，本条没有发送输入。";
    this.#permit = undefined;
    const accepted = this.options.choose({ selectionId: live.permit.selectionId, candidateId: candidate?.candidateId ?? null }).accepted;
    return !accepted
      ? "这次目标选择已失效，没有选择新目标或发送输入。"
      : candidate
        ? "已提交本轮目标选择。宿主核对后继续，发送输入仍需另行确认。"
        : "已取消本轮目标选择，没有发送输入。";
  }
}

type DirContext = {
  data: Pick<TelegramData, "enabled" | "botId" | "owner" | "deliveries">;
  info: Pick<AppInfo, "threadId" | "projectDirectory" | "authorizedDirectories" | "runtimeRecovery" | "configPath">;
  idle: boolean;
};
type DirPermit = {
  code: string;
  binding: string;
  expires: number;
  chatId: number;
  directories: DirectoryAuthorization[];
  expectedDirectories: DirectoryAuthorization[];
  path: string;
  access: "read" | "readwrite";
};

const accessLabel = (access: "read" | "readwrite") => (access === "read" ? "只读" : "读写");
const directoryList = (dirs: readonly DirectoryAuthorization[]) =>
  dirs.length ? dirs.map((d) => `${accessLabel(d.access)}：${d.path}`).join("\n") : "无";
const dirBinding = ({ data, info, idle }: DirContext): string | undefined =>
  !data.enabled || !data.owner || !data.botId || !idle || info.runtimeRecovery || !info.configPath
    ? undefined
    : JSON.stringify([data.botId, data.owner.userId, data.owner.chatId, data.owner.threadId, info.threadId, info.configPath, info.projectDirectory, info.authorizedDirectories]);

export class TelegramDirectoryAuthorization {
  #permit: DirPermit | undefined;
  constructor(readonly options: {
    current: () => DirContext;
    now: () => number;
    save: (input: DirectorySettingsInput) => Promise<void>;
    send: (key: string, chatId: number, text: string, keyboard?: TelegramKeyboard) => Promise<unknown>;
  }) {}

  clear() {
    this.#permit = undefined;
  }

  deliveryIsLive(key: string, chatId: number): boolean {
    const p = this.#permit;
    return !!p && p.expires > this.options.now() && p.binding === dirBinding(this.options.current()) && p.chatId === chatId && key === `directory:${p.code}`;
  }

  async handle(input: TelegramInbound): Promise<boolean> {
    const text = input.text;
    const decision = /^directory_(allow|deny) ([A-F0-9]{10})$/.exec(text);
    const command = /^授权目录\s+(只读|读写)\s+(.+)$/.exec(text);
    if (!decision && !command && text !== "/directories" && !/^(?:新增|增加)?授权目录/.test(text)) return false;
    const current = this.options.current();
    const owner = current.data.owner;
    if (!owner) return true;
    const reply = async (body: string) => {
      await this.options.send(`input:${input.key}`, owner.chatId, body);
      return true;
    };
    if (decision) {
      const permit = this.#permit;
      if (!permit || permit.code !== decision[2] || !this.deliveryIsLive(`directory:${permit.code}`, owner.chatId)) {
        this.clear();
        return reply("目录确认已过期、已处理或当前绑定与授权已变化；未再次保存，请重新发送完整授权指令。");
      }
      const card = current.data.deliveries.find((item) => item.key === `directory:${permit.code}`);
      if (!input.callback || card?.state !== "submitted" || card.messageId !== input.callback.messageId) {
        return reply("请点击实际收到的目录确认卡；这条消息没有授权目录。");
      }
      this.clear();
      if (decision[1] === "deny") return reply("已取消目录授权，未改动配置。");
      try {
        const stat = await lstat(permit.path);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(permit.path)) !== permit.path || dirBinding(this.options.current()) !== permit.binding) {
          throw new Error("changed");
        }
      } catch {
        return reply("目录路径、当前绑定或授权已变化；未保存，请重新发送完整指令。");
      }
      try {
        await this.options.save({ directories: permit.directories, expectedDirectories: permit.expectedDirectories });
        const saved = this.options.current();
        if (
          dirBinding({ ...saved, info: { ...saved.info, authorizedDirectories: permit.expectedDirectories } }) !== permit.binding ||
          JSON.stringify(saved.info.authorizedDirectories) !== JSON.stringify(permit.directories)
        ) {
          return reply("目录保存后的状态尚未确认；不会自动重试。请发送 /directories 核对当前状态。");
        }
        return reply(`已保存并核对目录授权：${accessLabel(permit.access)} ${permit.path}\n当前授权目录：\n${directoryList(saved.info.authorizedDirectories)}`);
      } catch {
        return reply("目录保存未获确认；不会自动重试。请发送 /directories 核对当前状态，状态不可用时需先恢复连接。");
      }
    }
    if (text === "/directories") {
      return reply(
        current.info.runtimeRecovery
          ? "运行时当前不可用，缓存配置不能证明当前权限；请先恢复连接。"
          : `当前授权目录：\n${directoryList(current.info.authorizedDirectories)}\n\n${TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE}`,
      );
    }
    if (!command) return reply(TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE);
    const identity = dirBinding(current);
    if (!identity) return reply("请等待当前执行结束，并确保绑定与连接可用，再新增目录授权。");
    const path = command[2]!;
    if (!isAbsolute(path) || path.includes("\0")) return reply(`需要填写绝对路径，未保存。\n${TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE}`);
    let canonical: string;
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) return reply("请指定已存在的目录，不能使用文件或目录符号链接；未保存。");
      canonical = await realpath(path);
    } catch {
      return reply("目录不存在或当前无法访问，未保存。");
    }
    if (identity !== dirBinding(this.options.current())) return reply("当前绑定或授权已变化，请重新发送指令；未保存。");
    const access: DirectoryAuthorization["access"] = command[1] === "只读" ? "read" : "readwrite";
    const expectedDirectories = current.info.authorizedDirectories.map((item) => ({ ...item }));
    const existing = expectedDirectories.find((item) => item.path === canonical);
    if (existing?.access === access) return reply(`当前已经授权：${accessLabel(access)} ${canonical}，未重复保存。`);
    const directories = expectedDirectories.map((item) => (item.path === canonical ? { path: canonical, access } : item));
    if (!existing) directories.push({ path: canonical, access });
    const permit: DirPermit = {
      code: shortCode(),
      binding: identity,
      expires: this.options.now() + 5 * 60_000,
      chatId: owner.chatId,
      directories,
      expectedDirectories,
      path: canonical,
      access,
    };
    this.#permit = permit;
    await this.options.send(
      `directory:${permit.code}`,
      owner.chatId,
      `${existing ? "替换这一项目录权限" : "新增目录授权"}：${accessLabel(access)} ${canonical}\n${existing ? `原权限：${accessLabel(existing.access)}\n` : ""}此授权会持久保存，适用于共享这份目录配置的桌面和当前绑定 Telegram；不会修改其他项目。\n当前授权目录：\n${directoryList(expectedDirectories)}\n\n请在五分钟内点击确认；尚未保存。`,
      { inline_keyboard: [[{ text: "确认目录授权", callback_data: `directory_allow:${permit.code}` }, { text: "取消", callback_data: `directory_deny:${permit.code}` }]] },
    );
    return true;
  }
}

type InboundMedia =
  | { kind: "photo"; fileId: string; maxBytes: number }
  | { kind: "document"; fileId: string; maxBytes: number; name: string; mediaType: ChatAttachment["mediaType"] }
  | { kind: "error"; message: string };

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function sanitizeAttachmentName(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const base = raw.split(/[/\\]/).pop()?.replace(/[\x00-\x1f\x7f]/g, "").trim() ?? "";
  return base && base.length <= 255 ? base : fallback;
}

function classifyInboundMedia(msg: NonNullable<TelegramUpdate["message"]>): InboundMedia | undefined {
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const candidates = msg.photo.filter(
      (p) =>
        typeof p.file_id === "string" &&
        p.file_id.length > 0 &&
        (p.file_size === undefined || (p.file_size > 0 && p.file_size <= CHAT_ATTACHMENT_IMAGE_BYTES)),
    );
    if (!candidates.length) {
      return { kind: "error", message: "图片大小超过 5 MiB 上限或无效，未下载或发送。" };
    }
    let chosen = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      const cur = candidates[i]!;
      const curArea = (cur.width ?? 0) * (cur.height ?? 0);
      const bestArea = (chosen.width ?? 0) * (chosen.height ?? 0);
      if (curArea > bestArea || (curArea === bestArea && (cur.file_size ?? 0) >= (chosen.file_size ?? 0))) {
        chosen = cur;
      }
    }
    return { kind: "photo", fileId: chosen.file_id, maxBytes: CHAT_ATTACHMENT_IMAGE_BYTES };
  }
  const doc = msg.document;
  if (!doc) return undefined;
  if (typeof doc.file_id !== "string" || !doc.file_id) {
    return { kind: "error", message: "文件标识无效，未下载或发送。" };
  }
  const mime = typeof doc.mime_type === "string" ? doc.mime_type.toLowerCase().split(";")[0]!.trim() : "";
  const rawName = typeof doc.file_name === "string" ? doc.file_name.trim() : "";
  const genericMime = !mime || mime === "application/octet-stream";
  let mediaType: ChatAttachment["mediaType"] | undefined;
  let fallbackName = "document.txt";
  if (mime === "image/png" || (genericMime && /\.png$/i.test(rawName))) {
    mediaType = "image/png";
    fallbackName = "image.png";
  } else if (mime === "image/jpeg" || mime === "image/jpg" || (genericMime && /\.jpe?g$/i.test(rawName))) {
    mediaType = "image/jpeg";
    fallbackName = "image.jpg";
  } else if (mime === "text/markdown" || ((genericMime || mime === "text/plain") && /\.md$/i.test(rawName))) {
    mediaType = "text/markdown";
    fallbackName = "document.md";
  } else if (mime === "text/plain" || (genericMime && /\.txt$/i.test(rawName))) {
    mediaType = "text/plain";
    fallbackName = "document.txt";
  }
  if (!mediaType) {
    return { kind: "error", message: "暂不支持该文件格式，目前仅支持 PNG、JPG 图片和 TXT/MD 文本文件。" };
  }
  const isImage = mediaType.startsWith("image/");
  const maxBytes = isImage ? CHAT_ATTACHMENT_IMAGE_BYTES : CHAT_ATTACHMENT_TEXT_BYTES;
  if (typeof doc.file_size === "number") {
    if (doc.file_size <= 0) return { kind: "error", message: "附件为空或大小无效，未下载或发送。" };
    if (doc.file_size > maxBytes) {
      return {
        kind: "error",
        message: isImage ? "图片大小超过 5 MiB 上限，未下载或发送。" : "文本附件大小超过 128 KiB 上限，未下载或发送。",
      };
    }
  }
  let name = sanitizeAttachmentName(rawName, fallbackName);
  if (!isImage && !/\.(txt|md)$/i.test(name)) {
    name = fallbackName;
  }
  return { kind: "document", fileId: doc.file_id, maxBytes, name, mediaType };
}

export class TelegramGateway {
  #connection: TelegramStatus["connection"] = "disabled";
  #botUsername: string | null = null;
  #error: string | null = null;
  #deliveryError: string | null = null;
  #pairing: TelegramStatus["pairing"] = null;
  #approval: { code: string; runId: string; threadId: string; userId: number; chatId: number; hash: string; approvalId: string; expires: number } | undefined;
  readonly #herdrSelection: TelegramHerdrSelection;
  readonly #directoryAuthorization: TelegramDirectoryAuthorization;
  #taskProposal: { code: string; goal: string; chatId: number; userId: number; threadId: string; expires: number } | undefined;
  #unknownReview: { code: string; keys: string[]; chatId: number; userId: number; threadId: string; expires: number } | undefined;
  #threadSelection: { code: string; items: { threadId: string; title: string }[]; chatId: number; userId: number; expires: number } | undefined;
  #workTaskPermits = new Map<string, WorkTaskCardPermit>();
  #pendingTaskReturn: PendingTaskReturn | undefined;
  #threadTitles = new Map<string, string>();
  #switchNoticeByInputKey = new Map<string, string>();
  #transientKeyboards = new Map<string, TelegramKeyboard>();
  #lastTypingAt = 0;
  #abort: AbortController | undefined;
  #poll: Promise<void> | undefined;
  #starting: Promise<void> | undefined;
  #scanning: Promise<void> | undefined;
  #sending: Promise<void> | undefined;
  #events: Promise<void> = Promise.resolve();
  #remove: () => void;
  #activeKey: string | undefined;
  #settings = false;
  #pausing = false;

  get autonomyPaused() {
    return this.#pausing || this.store.snapshot().autonomyPaused === true;
  }

  async setAutonomyPaused(paused: boolean) {
    if (paused) this.#pausing = true;
    await this.store.update((data) => {
      data.autonomyPaused = paused;
    });
    this.#pausing = false;
  }

  constructor(private host: Host, readonly store: TelegramStore, private api: TelegramApi | undefined, private now = Date.now) {
    this.#directoryAuthorization = new TelegramDirectoryAuthorization({
      current: () => {
        const current = this.host.channelSnapshot();
        return { data: this.store.snapshot(), info: current.info, idle: current.snapshot.state.kind === "idle" };
      },
      now: this.now,
      save: (input) => this.host.setAuthorizedDirectories(input),
      send: (key, chatId, text, keyboard) => this.#reply(key, chatId, text, keyboard),
    });
    this.#herdrSelection = new TelegramHerdrSelection({
      current: () => {
        const running = this.#ownedRunning();
        const owner = this.store.snapshot().owner;
        const selection = running?.current.snapshot.pendingHerdrSelection;
        return running && owner && selection ? { runId: running.source.runId!, owner, selection } : undefined;
      },
      now: this.now,
      choose: (input) => this.host.current.selectHerdrTarget(input),
      send: (key, chatId, text, keyboard) => this.#reply(key, chatId, text, keyboard),
    });
    this.#remove = host.channelSubscribe((message) => {
      if (message.type === "approval-cleared" && this.#approval?.approvalId === message.approvalId) {
        this.#approval = undefined;
        this.#queue(() => this.#discardStaleApprovals());
      }
      if (message.type === "herdr-selection-cleared") {
        this.#herdrSelection.clear(message.selectionId);
        this.#queue(() => this.#discardStaleApprovals());
      }
      const snap = this.store.snapshot();
      const source = this.#activeKey && snap.enabled ? snap.inputs.find((item) => item.key === this.#activeKey) : undefined;
      if (!source?.runId) return;
      if (message.type === "shell-progress" && message.phase === "primary" && message.runId === source.runId && snap.owner) {
        this.#sendTyping(snap.owner.chatId);
      }
      if (message.type === "event" && message.phase === "primary" && message.event.runId === source.runId) {
        const event = message.event;
        if (event.type === "tool.call.started" && snap.owner) {
          this.#sendTyping(snap.owner.chatId);
        }
        if (event.type === "run.steer.not_applied") {
          const correction = snap.inputs.find((item) => item.runId === source.runId && item.steerId === event.data.id);
          if (correction) this.#queue(async () => void (await this.#reply(`input:${correction.key}`, this.store.snapshot().owner!.chatId, "本轮未应用这条补充；请查看桌面执行记录。")));
        }
        if (event.type === "tool.call.requested" && event.data.toolName === "task_write" &&
          ["create", "repeat_create"].includes(toolAction(event.data.input) ?? "") &&
          (event.data.input as { arrangement?: { kind?: unknown } } | null)?.arrangement?.kind === "reminder") {
          this.#queue(() => this.#reminderReceipt(source, event.data.toolCallId));
        }
        if (event.type === "tool.call.completed") this.#queue(() => this.#reminderReceipt(source, event.data.toolCallId, { output: event.data.output }));
        if (event.type === "tool.call.failed") this.#queue(() => this.#reminderReceipt(source, event.data.toolCallId, { errorCode: event.data.error.code }));
      }
      if (message.type === "herdr-selection") {
        this.#queue(async () => {
          if (this.#ownedRunning()?.source.runId === source.runId) await this.#herdrSelection.publish(message.selection.selectionId);
        });
      }
      if (message.type === "approval") this.#queue(async () => void (await this.#publishApproval(source, message.approval)));
      if (message.type === "result" && message.phase === "primary" && message.result.runId === source.runId) {
        this.#approval = undefined;
        this.#herdrSelection.clear();
        this.#queue(() => this.#finish(source, message.result.text));
      }
    });
  }

  #queue(action: () => Promise<void>) {
    this.#events = this.#events.then(action).catch(() => {
      this.#error = "Telegram 记录或投递未确认；请查看连接状态和桌面回执，不会重做执行。";
    });
  }

  #sendTyping(chatId: number, force = false) {
    if (!this.api?.sendAction || !this.#abort || this.#abort.signal.aborted) return;
    const now = this.now();
    if (!force && now - this.#lastTypingAt < TYPING_THROTTLE_MS) return;
    this.#lastTypingAt = now;
    void this.api.sendAction(chatId, "typing", this.#abort.signal).catch(() => undefined);
  }

  #setInputState(key: string, state: TelegramInbound["state"]) {
    return this.store.update((data) => {
      data.inputs.find((x) => x.key === key)!.state = state;
    });
  }

  async #reminderReceipt(source: TelegramInbound, toolCallId: string, resolution?: { output?: unknown; errorCode?: string }) {
    const current = this.store.snapshot().inputs.find((x) => x.key === source.key);
    if (!current || current.runId !== source.runId || (resolution && !current.reminderReceipts?.some((x) => x.toolCallId === toolCallId))) return;
    const { output, errorCode } = resolution ?? {};
    const res = output && typeof output === "object" ? (output as { ok?: boolean; readback?: unknown }) : undefined;
    const text = errorCode === "TOOL_OUTCOME_UNKNOWN" ? "提醒保存结果未知；请先核对，不要重复创建。"
      : errorCode === "TOOL_DENIED" ? "已取消，这条提醒未保存。"
      : errorCode !== undefined || res?.ok === false ? "这条提醒未保存，请核对时间与内容后再试。"
      : res?.ok === true && typeof res.readback === "string" ? telegramBoundedText(res.readback, 12_000)
      : "提醒保存状态尚未确认；请先核对，不要重复创建。";
    await this.store.update((data) => {
      const receipts = (data.inputs.find((x) => x.key === source.key)!.reminderReceipts ??= []);
      const receipt = receipts.find((x) => x.toolCallId === toolCallId);
      if (receipt) receipt.text = text;
      else receipts.push({ toolCallId, text });
    });
  }

  #activeThreadId() { return this.host.channelSnapshot().info.threadId; }
  #sourceThreadId(source: TelegramInbound, owner: NonNullable<TelegramStatus["owner"]>) { return source.threadId ?? owner.threadId; }
  #clearThreadScopedPermits() {
    this.#approval = undefined;
    this.#taskProposal = undefined;
    this.#unknownReview = undefined;
    this.#threadSelection = undefined;
    this.#pendingTaskReturn = undefined;
    this.#workTaskPermits.clear();
  }

  #dropWorkTaskPermitsForTask(taskId: string) {
    for (const [code, permit] of this.#workTaskPermits) {
      if (permit.taskId === taskId) {
        this.#transientKeyboards.delete(permit.deliveryKey);
        this.#workTaskPermits.delete(code);
      }
    }
    if (this.#pendingTaskReturn?.taskId === taskId) this.#pendingTaskReturn = undefined;
  }

  #dropWorkTaskPermitsForDelivery(deliveryKey: string) {
    for (const [code, permit] of this.#workTaskPermits) {
      if (permit.deliveryKey === deliveryKey) this.#workTaskPermits.delete(code);
    }
  }

  #issueWorkTaskPermit(input: {
    kind: "accept" | "resume";
    taskId: string;
    expectedRevision: number;
    owner: NonNullable<TelegramStatus["owner"]>;
    threadId: string;
    deliveryKey: string;
  }): { permit: WorkTaskCardPermit; keyboard: TelegramKeyboard } {
    const now = this.now();
    for (const [code, permit] of this.#workTaskPermits) {
      if (permit.expiresAt <= now) {
        this.#transientKeyboards.delete(permit.deliveryKey);
        this.#workTaskPermits.delete(code);
      }
    }
    this.#dropWorkTaskPermitsForTask(input.taskId);
    let code = shortCode();
    while (this.#workTaskPermits.has(code)) {
      code = shortCode();
    }
    const permit: WorkTaskCardPermit = {
      code,
      kind: input.kind,
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      ownerId: input.owner.userId,
      chatId: input.owner.chatId,
      threadId: input.threadId,
      deliveryKey: input.deliveryKey,
      messageId: null,
      expiresAt: now + WORK_TASK_PERMIT_TTL_MS,
    };
    this.#workTaskPermits.set(code, permit);
    const keyboard: TelegramKeyboard = input.kind === "accept"
      ? {
          inline_keyboard: [[
            { text: "验收通过", callback_data: `task_accept:${code}` },
            { text: "退回续做", callback_data: `task_return:${code}` },
          ]],
        }
      : { inline_keyboard: [[{ text: "继续执行", callback_data: `task_resume:${code}` }]] };
    return { permit, keyboard };
  }

  #liveWorkTaskPermit(code: string, kind: "accept" | "resume"): WorkTaskCardPermit | undefined {
    const owner = this.store.snapshot().owner;
    const permit = this.#workTaskPermits.get(code.toUpperCase());
    if (!permit) return undefined;
    if (permit.expiresAt <= this.now()) {
      this.#transientKeyboards.delete(permit.deliveryKey);
      this.#workTaskPermits.delete(permit.code);
      return undefined;
    }
    if (
      !owner || permit.kind !== kind ||
      permit.ownerId !== owner.userId || permit.chatId !== owner.chatId ||
      permit.threadId !== this.#activeThreadId()
    ) {
      return undefined;
    }
    return permit;
  }

  #livePendingTaskReturn(): PendingTaskReturn | undefined {
    const pending = this.#pendingTaskReturn;
    if (!pending) return undefined;
    if (pending.expiresAt <= this.now()) {
      this.#pendingTaskReturn = undefined;
      return undefined;
    }
    const owner = this.store.snapshot().owner;
    if (!owner || pending.ownerId !== owner.userId || pending.chatId !== owner.chatId || pending.threadId !== this.#activeThreadId()) {
      return undefined;
    }
    return pending;
  }

  notifyThreadSwitchFailed(runId: string) {
    this.#queue(async () => {
      const snap = this.store.snapshot();
      if (!snap.enabled || !snap.owner) return;
      const source = snap.inputs.find((item) => item.runId === runId && !item.steerId);
      if (!source) return;
      await this.refreshThreadTitles();
      const title = humanFacingTitle(this.#threadTitles.get(this.#activeThreadId()), "当前对话");
      await this.#reply(
        `switch_failed:${source.key}`,
        snap.owner.chatId,
        `对话切换未完成，当前所在对话：《${title}》。如需切换可发送 /threads 或 /new。`,
      );
    });
  }

  async refreshThreadTitles() {
    try {
      const threads = await this.host.channelListThreads();
      this.#threadTitles.clear();
      for (const item of threads) this.#threadTitles.set(item.threadId, threadTitle(item));
      return threads;
    } catch {
      return undefined;
    }
  }

  autonomyBinding(): TelegramAutonomyGrant | null {
    const data = this.store.snapshot();
    const directory = this.host.channelSnapshot().info.projectDirectory;
    return data.owner && data.botId && directory
      ? { directory, botId: data.botId, userId: data.owner.userId, chatId: data.owner.chatId }
      : null;
  }

  matchesAutonomyGrant(grant: TelegramAutonomyGrant) {
    const data = this.store.snapshot();
    const binding = this.autonomyBinding();
    const active = this.#activeKey ? data.inputs.find((x) => x.key === this.#activeKey) : undefined;
    const targetThreadId = active && data.owner ? this.#sourceThreadId(active, data.owner) : this.#activeThreadId();
    return !this.autonomyPaused && !active?.forwarded && !!binding &&
      binding.directory === grant.directory && binding.botId === grant.botId &&
      binding.userId === grant.userId && binding.chatId === grant.chatId &&
      (grant.threadId === undefined || grant.threadId === targetThreadId);
  }

  status(): TelegramStatus {
    const data = this.store.snapshot();
    const activeId = this.#activeThreadId();
    const activeTitle = humanFacingTitle(this.#threadTitles.get(activeId), "当前对话");
    const unknownInputs = data.inputs.filter((x) => x.state === "unknown");
    return {
      autonomyEnabled: this.host.channelTelegramAutonomyEnabled(),
      autonomyPaused: this.autonomyPaused,
      autonomyThreadBound: this.host.channelTelegramAutonomyThreadBound(),
      available: true,
      tokenConfigured: !!this.api,
      enabled: data.enabled,
      connection: this.#connection,
      botUsername: this.#botUsername,
      owner: data.owner,
      activeThread: data.owner ? { threadId: activeId, title: activeTitle } : null,
      pairing: this.#pairing && Date.parse(this.#pairing.expiresAt) > this.now() ? structuredClone(this.#pairing) : null,
      lastError: this.#error ?? this.#deliveryError,
      awaitingReview: unknownInputs.length,
      failedDeliveries: data.deliveries.filter((x) => x.state === "failed").length,
      unknownDeliveries: data.deliveries.filter((x) => x.state === "unknown" && !x.reviewReport).length,
      reviews: unknownInputs.slice(0, 10).map((x) => ({ key: x.key, runId: x.runId, taskId: x.taskId })),
      pendingDeliveries: data.deliveries.filter((x) => x.state === "pending" || x.state === "sending").length,
      capacity: telegramCapacity(data),
      routes: data.routes.map((x) => ({ id: x.id, kind: x.kind, fromRunAt: x.fromRunAt })),
      deliveries: data.deliveries
        .filter((x) => x.state !== "cancelled")
        .reverse()
        .sort((a, b) => Number(a.state === "submitted" || !!a.reviewReport) - Number(b.state === "submitted" || !!b.reviewReport))
        .slice(0, 20)
        .map((x) => ({
          key: x.key,
          state: x.state as "pending" | "sending" | "submitted" | "failed" | "unknown",
          preview: x.text.slice(0, 160),
          messageId: x.messageId,
          retryAllowed:
            /^(scheduled|result):/.test(x.key) && x.state === "failed" && (!x.retryAt || Date.parse(x.retryAt) <= this.now()) &&
            data.enabled && this.#connection === "online" && x.chatId === data.owner?.chatId,
          error: x.error ?? null,
          ...(x.reviewReport ? { reviewReport: x.reviewReport } : {}),
        })),
    };
  }

  arrangementDestination() {
    const owner = this.store.snapshot().owner;
    return this.#ownedRunning() && owner ? `Telegram 已绑定私聊 ${owner.chatId}` : null;
  }

  async arrangementSaved(saved: SavedTaskArrangement) {
    const running = this.#ownedRunning();
    if (running) {
      await this.#saveRoute(saved.task.id, saved.kind, saved.kind === "once" ? saved.task.runAt : new Date(this.now()).toISOString(), running.source);
    }
  }

  async #saveRoute(id: string, kind: "once" | "recurring", fromRunAt: string, source?: TelegramInbound) {
    await this.store.update((data) => {
      if (!data.enabled || !data.owner) throw new Error("安排已保存，但 Telegram 未连接或绑定；未登记投递目的地");
      const key = `${kind}:${id}`;
      if (!data.routes.some((x) => x.key === key)) {
        data.routes.push({
          key,
          id,
          kind,
          fromRunAt,
          userId: data.owner.userId,
          chatId: data.owner.chatId,
          ...(source?.runId ? { sourceKey: source.key, sourceRunId: source.runId } : {}),
        });
      }
    });
  }

  async setTaskRoute(input: { id: string; kind: "once" | "recurring"; enabled: boolean }) {
    if (!input || typeof input.id !== "string" || !input.id || !["once", "recurring"].includes(input.kind) || typeof input.enabled !== "boolean") {
      throw new Error("Telegram 投递设置无效");
    }
    const key = `${input.kind}:${input.id}`;
    if (!input.enabled) {
      await this.store.update((data) => {
        data.routes = data.routes.filter((x) => x.key !== key);
        for (const d of data.deliveries) {
          if (d.routeKey === key && ["pending", "failed"].includes(d.state)) d.state = "cancelled";
        }
      });
    } else {
      const record = input.kind === "once" ? await this.host.channelScheduledTask(input.id) : await this.host.channelRecurringTask(input.id);
      const valid = record.ok && record.value?.arrangement && (input.kind === "once"
        ? (record.value.status === "running" || (record.value.status === "pending" && record.value.error === null)) && !("recurringTaskId" in record.value && record.value.recurringTaskId)
        : record.value.status === "active");
      if (!valid) throw new Error("只能选择当前工作区未结束的安排；不会转发历史结果或未声明来源的任务");
      await this.#saveRoute(input.id, input.kind, input.kind === "once" ? (record.value as { runAt: string }).runAt : new Date(this.now()).toISOString());
    }
    return this.status();
  }

  async retryDelivery(key: string) {
    const data = this.store.snapshot();
    if (!data.enabled || this.#connection !== "online" || !data.owner || typeof key !== "string" || !/^(scheduled|result):/.test(key)) {
      throw new Error("请连接已绑定的 Telegram 后重试结果发送");
    }
    await this.store.update((next) => {
      const delivery = next.deliveries.find((x) => x.key === key);
      if (!next.enabled || !delivery || delivery.state !== "failed" || delivery.chatId !== next.owner?.chatId || (delivery.retryAt && Date.parse(delivery.retryAt) > this.now())) {
        throw new Error("只有明确未发送的失败结果可以重试；未知、已提交和限流等待中的消息不会重发");
      }
      delivery.state = "pending";
      for (const part of delivery.parts ?? []) {
        if (part.state === "failed") part.state = "pending";
      }
    });
    await this.#flush();
    return this.status();
  }

  async resolveDelivery(input: { key: string; action: "cancel" | "review"; note?: string }) {
    if (!input || typeof input.key !== "string" || !["cancel", "review"].includes(input.action)) throw new Error("投递处理参数无效");
    await this.store.update((next) => {
      const delivery = next.deliveries.find((item) => item.key === input.key);
      if (!delivery || delivery.chatId !== next.owner?.chatId) throw new Error("投递不属于当前绑定账号");
      if (input.action === "cancel") {
        if (!["pending", "failed"].includes(delivery.state)) throw new Error("只可停止尚未发送或明确失败的消息；发送中和结果未知不能当作未发送");
        delivery.state = "cancelled";
      } else {
        if (delivery.state !== "unknown" || typeof input.note !== "string" || !input.note.trim() || input.note.length > 2000) {
          throw new Error("未知投递需要填写实际核对观察");
        }
        delivery.reviewReport = input.note.trim();
      }
    });
    return this.status();
  }

  async #collectSafely() {
    try {
      await this.collectScheduledResults();
      this.#deliveryError = null;
    } catch {
      this.#deliveryError = "安排投递暂不可读或超过扫描容量；消息入口仍可用，未把遗漏结果标成已发送。请回桌面核对。";
    }
  }

  async collectScheduledResults() {
    if (this.#scanning) return this.#scanning;
    const snap = this.store.snapshot();
    if (!snap.enabled || !snap.owner) return;
    this.#scanning = (async () => {
      for (const route of this.store.snapshot().routes) {
        if (route.kind === "once") {
          await this.#collectTask(route, route.id);
          continue;
        }
        let before: TaskListInput["before"] = route.scanBefore;
        for (let page = 0; page < 20; page += 1) {
          const listed = await this.host.channelScheduledTasks({ recurringTaskId: route.id, limit: 50, ...(before ? { before } : {}) });
          if (!listed.ok) throw new Error("安排结果暂不可读；未标记为已发送");
          for (const task of listed.value.tasks) {
            if (Date.parse(task.runAt) >= Date.parse(route.fromRunAt) && (task.status === "completed" || (task.status === "pending" && task.error !== null))) {
              await this.#collectTask(route, task.id);
            }
          }
          const reachedOld = listed.value.nextCursor != null && Date.parse(listed.value.nextCursor.createdAt) < Date.parse(route.fromRunAt);
          before = !listed.value.truncated || reachedOld ? undefined : listed.value.nextCursor ?? undefined;
          if (listed.value.truncated && !reachedOld && !before) throw new Error("安排历史分页位置缺失；未标记遗漏结果");
          await this.store.update((data) => {
            const current = data.routes.find((x) => x.key === route.key && x.fromRunAt === route.fromRunAt);
            if (!current) return;
            if (before) current.scanBefore = before;
            else delete current.scanBefore;
          });
          await this.#flush();
          if (!before) break;
        }
      }
      await this.#flush();
    })().finally(() => {
      this.#scanning = undefined;
    });
    return this.#scanning;
  }

  async #collectTask(route: TelegramTaskRoute, id: string) {
    const key = `scheduled:${id}`;
    if (await this.store.hasDelivery(key)) return;
    const result = await this.host.channelScheduledTask(id);
    if (!result.ok) throw new Error("安排结果暂不可读；未标记为已发送");
    const task = result.value;
    if (!task || task.id !== id || !task.arrangement || (task.status !== "completed" && !(task.status === "pending" && task.error !== null)) || !task.finishedAt ||
      (route.kind === "recurring" ? task.recurringTaskId !== route.id || Date.parse(task.runAt) < Date.parse(route.fromRunAt) : task.recurringTaskId !== null)) {
      return;
    }
    if (isSilentTaskCompletion(task)) return;
    const label = task.status === "completed" ? "安排已完成"
      : task.attempts.at(-1)?.status === "interrupted" ? "安排中断，未自动重做；请回桌面核对" : "安排执行失败";
    const text = telegramBoundedText(`${label}\n${task.resultText ?? task.error?.message ?? "没有结果正文"}`);
    await this.store.update((data) => {
      if (!data.enabled || !data.routes.some((x) => x.key === route.key && x.fromRunAt === route.fromRunAt) ||
        data.owner?.chatId !== route.chatId || data.owner.userId !== route.userId || data.deliveries.some((x) => x.key === key)) {
        return;
      }
      data.deliveries.push({ key, routeKey: route.key, chatId: route.chatId, text, parts: this.#parts(text, true), state: "pending", messageId: null });
    });
  }

  async reviewInput(input: { key: string; note: string }) {
    if (!input || typeof input.key !== "string" || typeof input.note !== "string" || !input.note.trim() || input.note.length > 2000) {
      throw new Error("请填写核对后的实际观察（最多 2000 字）");
    }
    const data = this.store.snapshot();
    const owner = data.owner;
    const source = data.inputs.find((x) => x.key === input.key);
    const current = this.host.channelSnapshot();
    const sourceThreadId = source && owner ? this.#sourceThreadId(source, owner) : undefined;
    if (!source || source.state !== "unknown" || !owner || !sourceThreadId || current.info.threadId !== sourceThreadId || current.snapshot.state.kind !== "idle") {
      throw new Error("请先在桌面打开 Telegram 对话（本记录所属对话）并完成回执核对，空闲时再报告观察");
    }
    if (source.taskId) {
      const task = await this.host.current.getWorkTask(source.taskId);
      if (!task.ok || task.value.effectReviewRequired || task.value.status === "running") {
        throw new Error("请先在工作任务中完成未知效果核对；这里不能绕过任务核对");
      }
    }
    await this.store.update((next) => {
      const saved = next.inputs.find((x) => x.key === input.key)!;
      if (saved.state !== "unknown") throw new Error("核对记录已变化");
      saved.state = "reviewed";
      saved.reviewReport = input.note.trim();
    });
    await this.#discardStaleApprovals();
    return this.status();
  }

  async initialize() {
    await this.store.update((data) => {
      for (const input of data.inputs) {
        if (["reserved", "bound"].includes(input.state)) input.state = "unknown";
      }
      for (const delivery of data.deliveries) {
        if (delivery.state === "sending") delivery.state = "unknown";
        else if (isControlDelivery(delivery.key) && ["pending", "failed"].includes(delivery.state)) delivery.state = "cancelled";
        for (const part of delivery.parts ?? []) {
          if (part.state === "sending") part.state = "unknown";
        }
      }
    });
    if (this.store.snapshot().enabled) void this.start();
  }

  async setEnabled(enabled: boolean) {
    if (typeof enabled !== "boolean") throw new Error("Telegram 开关参数无效");
    if (this.#settings) throw new Error("Telegram 设置正在应用");
    if (!enabled && this.#activeKey) throw new Error("请先停止或等待 Telegram 执行结束，再关闭连接");
    if (enabled && !this.api) throw new Error("请先在常驻助手的可信环境文件中设置 TELEGRAM_BOT_TOKEN，再重启常驻助手。");
    this.#settings = true;
    try {
      await this.store.update((data) => {
        data.enabled = enabled;
      });
      if (enabled) await this.start();
      else await this.#stop();
      return this.status();
    } finally {
      this.#settings = false;
    }
  }

  beginPairing() {
    if (this.#settings) throw new Error("Telegram 设置正在应用");
    if (!this.store.snapshot().enabled || this.#connection !== "online") throw new Error("请先接通 Telegram，再生成绑定码");
    if (this.store.snapshot().owner) throw new Error("当前工作区已经绑定账号；不会覆盖原绑定");
    this.#pairing = { code: shortCode(), expiresAt: new Date(this.now() + 5 * 60_000).toISOString(), proposed: null };
    return this.status();
  }

  #readToolNotice() {
    const tools = this.host.channelSnapshot().info.capabilities?.tools ?? [];
    return [
      tools.includes("herdr_pi_read") ? "例外：Herdr 专用 get/read/wait 免逐条确认，同一目标在任务内沿用；prompt/input/stop 批准一次后沿用，直到身份变化。" : "",
      tools.includes("computer_observe") ? "例外：Computer 连接检查及明确授权应用的观察免逐条确认，未授权应用直接拒绝；同一应用的操作在任务内批准一次后沿用。" : "",
    ].join("");
  }

  async confirmPairing(expectedCode: string) {
    const pairing = this.status().pairing;
    if (!pairing?.proposed || pairing.code !== expectedCode) throw new Error("绑定预览已过期或未收到私聊验证，请重新生成");
    if (this.#settings) throw new Error("Telegram 设置正在应用");
    this.#settings = true;
    try {
      const activeThreadId = this.#activeThreadId();
      await this.store.update((data) => {
        if (data.owner) throw new Error("已有账号绑定");
        data.owner = { ...pairing.proposed!, threadId: activeThreadId };
      });
      await this.refreshThreadTitles();
      this.#pairing = null;
      const permissions = this.host.channelTelegramAutonomyEnabled()
        ? "授权目录内文件和 Seatbelt 内命令免逐条确认。主机命令、目录外写入、Computer 操作和 Pi 控制按当前任务批准一次后沿用，不会恢复全部工具跳过。"
        : "工具按当前任务批准一次后沿用，不会恢复全部工具跳过。";
      await this.#reply(
        `binding:${activeThreadId}`,
        pairing.proposed.chatId,
        `已绑定当前授权目录并对齐当前对话。直接发消息提问；/new 新建对话，/threads 切换对话，/where 查看当前对话；任务用“任务：目标”。${permissions}${this.#readToolNotice()}执行中直接补充会进入本轮调整，成功不另回复。停止：取消并暂停免确认；恢复自主执行：恢复原授权。需要核对未知效果时回桌面处理。`,
      );
      return this.status();
    } finally {
      this.#settings = false;
    }
  }

  async start() {
    return (this.#starting ??= this.#startChannel().finally(() => {
      this.#starting = undefined;
    }));
  }

  async #startChannel() {
    if (this.#poll || !this.store.snapshot().enabled) return;
    if (!this.api) {
      this.#connection = "failed";
      this.#error = "TELEGRAM_BOT_TOKEN 未配置；未发起网络请求。";
      return;
    }
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    this.#connection = "connecting";
    try {
      const bot = await this.api.identity(signal);
      if (!Number.isSafeInteger(bot?.id) || typeof bot.username !== "string") throw new Error("invalid bot");
      if ((await this.api.webhook(signal)).url) throw new Error("webhook");
      await this.store.update((data) => {
        if (data.botId !== null && data.botId !== bot.id) throw new Error("different bot");
        data.botId = bot.id;
      });
      this.#botUsername = bot.username;
      this.#connection = "online";
      this.#error = null;
      await this.refreshThreadTitles();
      try {
        await this.api.setCommands?.([...TELEGRAM_COMMANDS], signal);
      } catch {
        // Menu registration never blocks channel startup.
      }
      for (const input of this.store.snapshot().inputs.filter((x) => x.state === "unknown" && x.runId)) {
        await this.#finish(input);
      }
      await this.#flush();
      await this.#collectSafely();
      for (const input of this.store.snapshot().inputs.filter((x) => x.state === "received")) {
        await this.#process(input);
      }
      this.#poll = this.#loop(signal).finally(() => {
        this.#poll = undefined;
      });
    } catch (error) {
      this.#connection = signal.aborted ? "disabled" : "failed";
      this.#error = error instanceof TelegramApiError
        ? error.message
        : "Telegram 无法连接：请核对机器人、已有 webhook 和保存状态；不会删除 webhook 或替换旧绑定。";
    }
  }

  async #loop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.#collectSafely();
        const updates = await this.api!.updates(this.store.snapshot().offset, signal);
        if (!Array.isArray(updates)) throw new Error("invalid updates");
        for (const update of updates) {
          if (signal.aborted) break;
          await this.receive(update);
        }
        if (!signal.aborted) {
          this.#connection = "online";
          this.#error = null;
        }
      } catch (error) {
        if (signal.aborted) break;
        this.#connection = "failed";
        this.#error = error instanceof TelegramApiError ? error.message : "Telegram 入站消息保存失败，已停止接收；请重启后核对。";
        if (!(error instanceof TelegramApiError) || ["401", "409"].includes(error.code)) break;
        await delay(Math.max(5000, error.retryAfter * 1000), undefined, { signal }).catch(() => undefined);
      }
    }
  }

  async receive(update: TelegramUpdate) {
    const receivedAt = formatLocalTaskTime(new Date(this.now()), MODEL_TIME_ZONE);
    const snap = this.store.snapshot();
    if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || !snap.enabled || update.update_id < snap.offset) return;
    const msg = update.message;
    const privateHuman = msg?.chat?.type === "private" && msg.from?.is_bot === false && isPosInt(msg.from.id) && isPosInt(msg.chat.id) && isPosInt(msg.message_id);
    const owner = snap.owner;
    const ownerMessage = privateHuman && !!owner && owner.userId === msg!.from!.id && owner.chatId === msg!.chat.id;
    const cb = update.callback_query;
    let input: TelegramInbound | undefined;
    let media: InboundMedia | undefined;
    if (cb && owner && typeof cb.id === "string" && cb.id.length > 0 && cb.id.length <= 256 &&
      cb.from?.is_bot === false && cb.from.id === owner.userId && cb.message?.chat.type === "private" &&
      cb.message.chat.id === owner.chatId && cb.message.from?.is_bot === true && cb.message.from.id === snap.botId && isPosInt(cb.message.message_id)) {
      const key = `callback:${cb.id}`;
      const cmd = /^(allow|deny|directory_allow|directory_deny|task_start|task_cancel|ack_unknown|task_accept|task_return|task_resume):([A-F0-9]{10})$/.exec(cb.data ?? "");
      const threadSelect = !cmd ? /^thread_select:([A-F0-9]{10}):([1-5])$/.exec(cb.data ?? "") : null;
      const piSelect = !cmd && !threadSelect ? /^select_pi:([A-F0-9]{10}):([1-9][0-9]*)$/.exec(cb.data ?? "") : null;
      const callbackText = threadSelect
        ? `选择对话 ${threadSelect[1]} ${threadSelect[2]}`
        : piSelect
          ? `选择 ${piSelect[1]} ${piSelect[2]}`
          : cb.data?.startsWith("select_pi:")
            ? "选择"
            : /^task_(?:accept|return|resume):/.test(cb.data ?? "")
              ? (cmd ? `${CALLBACK_COMMANDS[cmd[1]!] ?? cmd[1]} ${cmd[2]}` : "验收")
              : !cmd ? "允许" : `${CALLBACK_COMMANDS[cmd[1]!] ?? cmd[1]} ${cmd[2]}`;
      if (!(await this.store.hasInput(key))) {
        input = { key, updateId: update.update_id, receivedAt, state: "received", runId: null, taskId: null, text: callbackText, callback: { id: cb.id, messageId: cb.message.message_id } };
      }
    } else if (!cb && !owner && privateHuman && msg!.forward_origin === undefined && msg!.via_bot === undefined && typeof msg!.text === "string" && msg!.text.length <= 16_384) {
      const pairing = this.status().pairing;
      if (pairing && msg!.text.trim() === `/start ${pairing.code}` && !pairing.proposed) {
        this.#pairing!.proposed = { userId: msg!.from!.id, chatId: msg!.chat.id, name: String(msg!.from!.first_name ?? "Telegram 用户").slice(0, 100) };
      }
    } else if (!cb && ownerMessage && msg!.via_bot === undefined && typeof msg!.text === "string" && msg!.text.length <= 16_384) {
      const text = msg!.text.trim();
      const key = `${msg!.chat.id}:${msg!.message_id}`;
      if (text && !(await this.store.hasInput(key))) {
        input = {
          key,
          updateId: update.update_id,
          text,
          receivedAt,
          ...(msg!.forward_origin !== undefined ? { forwarded: true as const } : {}),
          state: "received",
          runId: null,
          taskId: null,
        };
      }
    } else if (!cb && ownerMessage && (typeof msg!.text !== "string" || msg!.via_bot !== undefined)) {
      const key = `${msg!.chat.id}:${msg!.message_id}`;
      if (!(await this.store.hasInput(key))) {
        const classified = msg!.via_bot === undefined && this.api?.downloadFile ? classifyInboundMedia(msg!) : undefined;
        const caption = typeof msg!.caption === "string" ? msg!.caption.trim() : "";
        if (classified && classified.kind !== "error" && caption.length > 16_384) {
          media = { kind: "error", message: "附件说明过长（最多 16384 字），未下载或发送。" };
          input = { key, updateId: update.update_id, text: "", receivedAt, nonText: true, state: "received", runId: null, taskId: null };
        } else if (classified && classified.kind !== "error") {
          media = classified;
          input = {
            key,
            updateId: update.update_id,
            text: caption,
            receivedAt,
            ...(msg!.forward_origin !== undefined ? { forwarded: true as const } : {}),
            state: "received",
            runId: null,
            taskId: null,
          };
        } else {
          if (classified?.kind === "error") media = classified;
          input = { key, updateId: update.update_id, text: "", receivedAt, nonText: true, state: "received", runId: null, taskId: null };
        }
      }
    }
    await this.store.update((data) => {
      if (input) data.inputs.push(input);
      data.offset = Math.max(data.offset, update.update_id + 1);
    });
    if (input) await this.#process(input, media);
    if (cb && typeof cb.id === "string" && cb.id.length > 0 && cb.id.length <= 256 && this.api && this.#abort) {
      await this.api.answerCallback(cb.id, this.#abort.signal).catch(() => {
        this.#error = "手机按钮回执未确认；请查看聊天中的实际处理结果，不要重复创建。";
      });
    }
  }

  #ownedRunning() {
    const data = this.store.snapshot();
    const source = data.inputs.find((x) => x.key === this.#activeKey);
    const current = this.host.channelSnapshot();
    const expectedThread = data.owner && source ? this.#sourceThreadId(source, data.owner) : undefined;
    return source?.state === "bound" && source.runId && expectedThread && current.info.threadId === expectedThread &&
      current.snapshot.state.kind === "running" && current.snapshot.state.phase === "primary" && current.snapshot.state.runId === source.runId
      ? { source, current }
      : undefined;
  }

  #newOwnerPermit<T extends Record<string, unknown>>(owner: NonNullable<TelegramStatus["owner"]>, extra: T, threadId = this.#activeThreadId()) {
    return { code: shortCode(), chatId: owner.chatId, userId: owner.userId, threadId, expires: this.now() + 5 * 60_000, ...extra };
  }

  #ownerMatchesPermit(permit: { expires: number; userId: number; chatId: number; threadId: string } | undefined, requireIdle = false) {
    const owner = this.store.snapshot().owner;
    return !!permit && !!owner && permit.expires > this.now() && owner.userId === permit.userId && owner.chatId === permit.chatId &&
      this.#activeThreadId() === permit.threadId && (!requireIdle || (!this.#activeKey && this.host.channelSnapshot().snapshot.state.kind === "idle"));
  }

  #liveThreadSelection() {
    const selection = this.#threadSelection;
    const owner = this.store.snapshot().owner;
    return selection && owner && selection.expires > this.now() && owner.chatId === selection.chatId &&
      owner.userId === selection.userId && !this.#activeKey && this.host.channelSnapshot().snapshot.state.kind === "idle"
      ? selection
      : undefined;
  }

  #liveApproval() {
    const permit = this.#approval;
    const running = this.#ownedRunning();
    const pending = running?.current.snapshot.pendingApproval;
    return this.#ownerMatchesPermit(permit) && running?.source.runId === permit!.runId && !running.current.snapshot.pendingHerdrSelection &&
      pending?.preview.trim() && pending.approvalId === permit!.approvalId && approvalHash(pending) === permit!.hash
      ? permit
      : undefined;
  }

  #liveTaskProposal() {
    return this.#ownerMatchesPermit(this.#taskProposal, true) ? this.#taskProposal : undefined;
  }

  #liveUnknownReview() {
    const permit = this.#unknownReview;
    const keys = this.store.snapshot().inputs.filter((x) => x.state === "unknown").map((x) => x.key);
    return this.#ownerMatchesPermit(permit, true) && keys.length > 0 && JSON.stringify(keys) === JSON.stringify(permit!.keys) ? permit : undefined;
  }

  #validCallbackCard(input: TelegramInbound, deliveryKey: string): boolean {
    if (!input.callback) return true;
    const card = this.store.snapshot().deliveries.find((x) => x.key === deliveryKey);
    return card?.state === "submitted" && card.messageId === input.callback.messageId;
  }

  #liveControlDelivery(key: string, chatId: number): boolean {
    if (key.startsWith("directory:")) return this.#directoryAuthorization.deliveryIsLive(key, chatId);
    if (key.startsWith("selection:")) return this.#herdrSelection.deliveryIsLive(key, chatId);
    if (key.startsWith("threads:")) {
      const s = this.#liveThreadSelection();
      return !!s && chatId === s.chatId && key === `threads:${s.code}`;
    }
    if (key.startsWith("task_paused:")) {
      for (const p of this.#workTaskPermits.values()) {
        if (p.deliveryKey === key) return !!this.#liveWorkTaskPermit(p.code, "resume") && p.chatId === chatId;
      }
      return false;
    }
    if (key.startsWith("proposal:")) return this.#liveTaskProposal()?.chatId === chatId && key === `proposal:${this.#taskProposal!.code}`;
    if (key.startsWith("review:")) return this.#liveUnknownReview()?.chatId === chatId && key === `review:${this.#unknownReview!.code}`;
    const a = this.#liveApproval();
    return !!a && chatId === a.chatId && key === `approval:${a.approvalId}:${a.code}`;
  }

  async #discardStaleApprovals() {
    await this.store.update((data) => {
      for (const d of data.deliveries) {
        if (isControlDelivery(d.key) && ["pending", "failed"].includes(d.state) && !this.#liveControlDelivery(d.key, d.chatId)) {
          d.state = "cancelled";
        }
      }
    });
  }

  async #promptUnknownReview(input: TelegramInbound, chatId: number, unknownInputs: readonly TelegramInbound[]) {
    const permit = this.#newOwnerPermit(this.store.snapshot().owner!, { keys: unknownInputs.map((x) => x.key) });
    this.#unknownReview = permit;
    await this.#setInputState(input.key, "rejected");
    await this.#discardStaleApprovals();
    const previews = unknownInputs.slice(0, 3).map((x) => `• ${(x.text || "历史请求").slice(0, 60)}${x.taskId ? "（关联工作任务仍需在桌面核对任务状态）" : ""}`).join("\n");
    await this.#reply(
      `review:${permit.code}`,
      chatId,
      `此前有 ${unknownInputs.length} 条 Telegram 执行效果待核对，本条未启动执行，也不会自动重做旧操作：\n${previews}\n\n若你已知晓并确认不重做旧操作，请点下方按钮（备用：发送“继续 ${permit.code} [可选备注]”）记录人工核对备注并恢复后续新对话。`,
      { inline_keyboard: [[{ text: "已知晓，不重做，继续新对话", callback_data: `ack_unknown:${permit.code}` }]] },
    );
  }

  async #process(input: TelegramInbound, media?: InboundMedia) {
    const owner = this.store.snapshot().owner;
    if (!owner) return;
    const text = input.text;
    const reject = async (reason: string) => {
      await this.#setInputState(input.key, "rejected");
      await this.#reply(`input:${input.key}`, owner.chatId, reason);
    };
    if (input.nonText) return reject(media?.kind === "error" ? media.message : "暂不支持图片、语音、文件或贴纸等非文字消息，请直接发送文字。");
    if (!text && !media) return reject("这条附件消息已过时，未重新下载或执行。");
    let task = false;
    let goal = text;
    if (media) {
      if (!input.forwarded && /^(?:任务[:：]|\/task\s)/.test(text)) {
        return reject("创建工作任务暂不支持附件，请仅发送纯文本目标。");
      }
    } else if (!input.forwarded) {
      if (await this.#directoryAuthorization.handle(input)) {
        await this.#setInputState(input.key, "finished");
        await this.#discardStaleApprovals();
        return;
      }
      if (input.callback) {
        const selectionKey = this.#herdrSelection.deliveryKeyFor(text);
        if (selectionKey && !this.#validCallbackCard(input, selectionKey)) {
          return reject("目标选择卡已过期、已处理或来源卡片不匹配。没有选择目标或发送输入；发送 /confirm 查看当前选择。");
        }
      }
      const selectionReply = this.#herdrSelection.resolve(text);
      if (selectionReply !== undefined) return reject(selectionReply);
      if (text === "/confirm" || text === "当前确认") {
        const running = this.#ownedRunning();
        if (running?.current.snapshot.pendingHerdrSelection) {
          const state = await this.#herdrSelection.publish(running.current.snapshot.pendingHerdrSelection.selectionId, true);
          await this.#discardStaleApprovals();
          return reject(state === "submitted" ? "当前目标选择已发送，旧短码失效。选择目标不批准操作。" : "当前目标选择尚未确认送达。请核对手机，不会自动重发。");
        }
        if (!running?.current.snapshot.pendingApproval) return reject("当前没有属于 Telegram 的待确认操作；没有批准任何操作。");
        this.#approval = undefined;
        const state = await this.#publishApproval(running.source, running.current.snapshot.pendingApproval);
        const notice = state === "submitted" ? "Telegram 已接收新的当前确认；不代表你已阅读。"
          : state === "failed" ? "新确认发送明确失败，未自动重发。请检查连接后再次发送 /confirm。"
          : state === "unknown" ? "新确认发送结果未知，不会盲目重发。请核对手机；需要新的确认时再发送 /confirm。"
          : state === "pending" ? "新确认已保存，等待发送；尚未确认 Telegram 已接收。" : "当前确认已变化或失效，没有批准任何操作。";
        return reject(`${notice}\n旧短码失效，仍需你允许或拒绝同一次操作。`);
      }
      if (text === "/details") {
        const pending = this.#ownedRunning()?.current.snapshot.pendingApproval;
        return reject(pending ? telegramBoundedText(approvalPreview(pending), 8000, "\n[仅显示部分确认内容，请在桌面待确认卡查看完整内容。]") : "当前没有属于 Telegram 的待确认操作。");
      }
      const approval = /^(允许|拒绝)[\s:：]*([A-F0-9]{10})$/i.exec(text);
      if (approval) {
        const pending = this.#liveApproval();
        const valid = !!pending && pending.code === approval[2]!.toUpperCase() && this.#validCallbackCard(input, `approval:${pending.approvalId}:${pending.code}`);
        if (valid) this.#approval = undefined;
        const accepted = valid && this.host.current.confirm({ approvalId: pending!.approvalId, decision: approval[1] === "允许" ? "allow" : "deny" }).accepted;
        return reject(accepted ? "已处理这一次确认。批准范围以卡片说明为准，执行结果请看回执。" : "确认已过期、已处理或不属于当前执行；没有批准任何操作。发送 /confirm 获取当前确认的新短码。");
      }
      if (/^(允许|拒绝)(?:[\s:：A-Za-z0-9]|$)/.test(text)) return reject("请点当前确认下的按钮，或完整发送“允许 短码 / 拒绝 短码”；发送 /confirm 可刷新确认。");
      if (["停", "停下", "停止", "stop"].includes(text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "").toLowerCase())) {
        const running = this.#ownedRunning();
        this.#pausing = true;
        await Promise.all([this.setAutonomyPaused(true), running ? this.host.current.cancel() : Promise.resolve()]);
        return reject("已暂停这个私聊的免确认，并请求停止当前执行。已经发生的操作不会撤销；实际结果见回执。发送“恢复自主执行”可恢复原有授权。");
      }
      if (text === "恢复自主执行" || text === "/autonomy_resume") {
        if (this.host.channelSnapshot().snapshot.state.kind !== "idle") return reject("请等待当前执行结束后再恢复自主执行。");
        await this.setAutonomyPaused(false);
        return reject((this.host.channelTelegramAutonomyEnabled()
          ? "已恢复这个私聊的原有自主授权：文件和 Seatbelt 内命令免逐条确认，其他操作仍需确认。"
          : "已解除暂停，但当前绑定没有有效自主授权；请在桌面明确授权。工具仍需确认。") + this.#readToolNotice());
      }
      if (this.#ownedRunning()?.current.snapshot.pendingApproval && /^(?:可以|好|好的|行|同意|确认|yes|y|ok)[。.!！]?$/i.test(text)) {
        return reject("请点当前确认卡的按钮，或发送“允许 短码 / 拒绝 短码”；本条没有批准或调整任何操作。");
      }
      if (/^调整[:：]/.test(text)) {
        const running = this.#ownedRunning();
        return running ? this.#acceptCorrection({ input, source: running.source, text: text.replace(/^调整[:：]/, "").trim() }) : reject("没有可调整的 Telegram 执行；未改动其他对话。");
      }
      if (text === "/capabilities") {
        const info = this.host.channelSnapshot().info;
        if (info.runtimeRecovery) return reject("助手连接未恢复；缓存配置不能证明当前能力。请先恢复连接，本条未调用模型或执行工具。");
        const status = info.capabilities;
        const enabled = this.host.channelTelegramAutonomyEnabled();
        const channelStatus = status ? {
          ...status,
          shell: {
            ...status.shell,
            authority: enabled ? "explicit_workspace_telegram_primary; no background inheritance" : "current_run_only",
            warning: enabled ? "当前绑定私聊的文件操作及 Seatbelt 内命令免逐条确认；默认断网、不可用时拒绝执行。本机联网命令在同一工作目录批准一次后于当前任务内沿用，其他工具仍按各自规则确认。"
              : status.shell.mode === "docker" ? "沿用配置的挂载与网络限制；工具仍需确认。"
              : "当前私聊未授权自主执行。文件和本机命令在授权目录内批准一次后于当前任务内沿用；目录外直接拒绝。",
          },
        } : undefined;
        return reject(channelStatus ? `${formatCapabilityStatus(channelStatus)}\n${this.#readToolNotice()}` : "当前连接未提供能力状态；无法据此判断已注册或可用。");
      }
      if (text === "/start" || text === "/help") {
        return reject("直接提问或说“几分钟后提醒我…”；转发纯文本会标明转发来源进入普通问答，不触发控制或个人记忆。/new [内容] 新建对话（可接首句直接发送），/threads 切换最近对话，/where 查看当前对话。点确认卡下的按钮即可批准或取消（备用：允许 短码 / 拒绝 短码）。/confirm 刷新当前确认，/details 查看详情，/capabilities 查看真实能力状态。/directories 查看目录；空闲时发送“授权目录 只读 /绝对路径”或“授权目录 读写 /绝对路径”，点击确认卡后持久保存。执行中直接补充会进入本轮调整，成功不另回复。停止：取消并暂停免确认；恢复自主执行：恢复原授权。工作任务用“任务：目标”并点“开始任务”按钮（备用：开始 短码 / 取消任务 短码）；交付后可点按钮或发送“验收 短码” / “退回 短码”，暂停时可点“继续执行”或发送“继续任务 短码” / “续做：说明”。遇未知效果阻塞时可核对后点确认按钮恢复后续对话。");
      }
      const switchResult = await this.#handleThreadSwitch({ input, owner, text, reject });
      if (switchResult.handled) {
        if (switchResult.followUp === undefined) return;
        goal = switchResult.followUp;
      } else {
        const ackUnknown = /^继续[\s:：]*([A-F0-9]{10})(?:\s+([\s\S]+))?$/i.exec(text);
        if (ackUnknown) {
          const permit = this.#liveUnknownReview();
          const matches = !!permit && permit.code === ackUnknown[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `review:${permit.code}`))) {
            return reject("确认卡已过期、已处理或来源卡片不匹配；未更改待核对记录。请发送新消息重新获取核对提示。");
          }
          if (!matches) {
            this.#unknownReview = undefined;
            await this.#discardStaleApprovals();
            return reject("核对确认码已过期或待核对记录已变化；未更改状态。请发送新消息重新获取核对提示。");
          }
          const extra = ackUnknown[2]?.trim();
          if (extra && extra.length > 1800) return reject("核对备注过长（最多 1800 字），未更改待核对记录。");
          const report = extra ? `手机端确认（已知晓结果未知，不自动重做旧操作）：${extra}` : "手机端确认：已知晓结果未知，不自动重做旧操作，继续新对话";
          this.#unknownReview = undefined;
          await this.store.update((data) => {
            for (const key of permit.keys) {
              const target = data.inputs.find((x) => x.key === key);
              if (!target || target.state !== "unknown") throw new Error("待核对记录已变化");
              target.state = "reviewed";
              target.reviewReport = report;
            }
            data.inputs.find((x) => x.key === input.key)!.state = "finished";
          });
          await this.#discardStaleApprovals();
          await this.#reply(`input:${input.key}`, owner.chatId, `已记录人工核对备注（共 ${permit.keys.length} 条未知记录标记为已核对；底层未知回执保留原样，不会自动重做旧操作）。现在可以继续发送新消息。`);
          return;
        }
        if (/^(?:任务[:：]|\/task\s)/.test(text)) {
          const taskGoal = text.replace(/^(?:任务[:：]|\/task\s)/, "").trim();
          if (!taskGoal || taskGoal.length > 8000) return reject("请用 1–8000 字说明任务目标。");
          if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") return reject("助手正在处理，请结束后再交办；没有排队或启动任务。");
          const unknownInputs = this.store.snapshot().inputs.filter((x) => x.state === "unknown");
          if (unknownInputs.length > 0) return this.#promptUnknownReview(input, owner.chatId, unknownInputs);
          const proposal = this.#newOwnerPermit(owner, { goal: taskGoal });
          this.#taskProposal = proposal;
          await this.#setInputState(input.key, "rejected");
          await this.#discardStaleApprovals();
          await this.#reply(
            `proposal:${proposal.code}`,
            owner.chatId,
            `任务目标：${taskGoal}\n验收由你确认，不会让模型给自己通过。\n点击下方“开始任务”或发送“开始 ${proposal.code}”创建并执行（取消可点按钮或发“取消任务 ${proposal.code}”）；${this.host.channelTelegramAutonomyEnabled() ? "文件和 Seatbelt 内命令已授权连续执行，默认断网。发送“停止”会取消执行并暂停免确认；“恢复自主执行”恢复原授权。其他工具仍需批准。" : "工具操作需另行批准，可在桌面 Telegram 设置中开启独立自主执行授权。"}`,
            { inline_keyboard: [[{ text: "开始任务", callback_data: `task_start:${proposal.code}` }, { text: "取消", callback_data: `task_cancel:${proposal.code}` }]] },
          );
          return;
        }
        const cancelTask = /^取消任务[\s:：]*([A-F0-9]{10})$/i.exec(text);
        if (cancelTask) {
          const proposal = this.#liveTaskProposal();
          const matches = !!proposal && proposal.code === cancelTask[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `proposal:${proposal.code}`))) {
            return reject("请点击实际收到的任务确认卡，或发送“取消任务 短码”；没有更改待确认任务。");
          }
          this.#taskProposal = undefined;
          await this.#discardStaleApprovals();
          return reject(matches ? "已取消这项任务提案，未创建或执行任务。" : "任务预览已过期或已处理，无需重复取消。");
        }
        const begin = /^开始[\s:：]*([A-F0-9]{10})$/i.exec(text);
        if (begin) {
          const proposal = this.#liveTaskProposal();
          const matches = !!proposal && proposal.code === begin[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `proposal:${proposal.code}`))) {
            return reject("任务确认卡已过期、已处理或来源卡片不匹配；没有创建或启动任务。");
          }
          if (!matches) {
            if (this.#taskProposal && !this.#liveTaskProposal()) {
              this.#taskProposal = undefined;
              await this.#discardStaleApprovals();
            }
            return reject("任务预览已过期或已使用，请重新发送任务目标。");
          }
          this.#taskProposal = undefined;
          await this.#discardStaleApprovals();
          task = true;
          goal = proposal.goal;
        } else if (/^(验收|退回|继续任务)(?:[\s:：]|$)/.test(text)) {
          return this.#handleWorkTaskAction({ input, owner, text, reject });
        } else if (/^续做[:：]/.test(text)) {
          return this.#handleWorkTaskInstruction({ input, owner, text: text.replace(/^续做[:：]/, "").trim(), explicit: true, reject });
        } else if (/^(?:开始\s|取消任务(?:\s|$)|\/)/.test(text)) {
          return reject("未识别的控制指令，未提交给模型。发送 /help 查看用法。");
        }
      }
    }
    if (!input.forwarded && !media && !task && this.#livePendingTaskReturn() && !this.#activeKey && this.host.channelSnapshot().snapshot.state.kind === "idle") {
      return this.#handleWorkTaskInstruction({ input, owner, text, explicit: false, reject });
    }
    if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
      if (media) return reject("助手正在处理其他消息；附件未下载、未排队，也未启动新一轮。");
      const running = !input.forwarded && !task ? this.#ownedRunning() : undefined;
      return running ? this.#acceptCorrection({ input, source: running.source, text }) : reject("助手正在启动、收尾或处理其他消息；本条补充未接收、未排队，也未启动新一轮。");
    }
    const unknownInputs = this.store.snapshot().inputs.filter((x) => x.state === "unknown");
    if (unknownInputs.length > 0) return this.#promptUnknownReview(input, owner.chatId, unknownInputs);
    let attachments: ChatAttachment[] | undefined;
    if (media) {
      if (media.kind === "error") return reject(media.message);
      if (!this.api?.downloadFile || !this.#abort || this.#abort.signal.aborted) {
        return reject("当前无法下载附件，未启动执行。");
      }
      let bytes: Uint8Array;
      try {
        bytes = await this.api.downloadFile(media.fileId, media.maxBytes, this.#abort.signal);
      } catch (error) {
        if (error instanceof TelegramApiError && error.code === "FILE_TOO_LARGE") {
          return reject(
            media.maxBytes === CHAT_ATTACHMENT_IMAGE_BYTES
              ? "图片大小超过 5 MiB 上限，未发送。"
              : "文本附件大小超过 128 KiB 上限，未发送。",
          );
        }
        if (error instanceof TelegramApiError && error.code === "INVALID_FILE_PATH") {
          return reject("附件路径校验失败，未下载或发送。");
        }
        if (error instanceof TelegramApiError && error.code === "EMPTY_FILE") {
          return reject("附件为空，未发送。");
        }
        return reject("附件下载失败，未启动执行；不会自动重试。");
      }
      let name: string;
      let mediaType: ChatAttachment["mediaType"];
      if (media.kind === "photo") {
        const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
          mediaType = "image/png";
          name = "photo.png";
        } else if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) {
          mediaType = "image/jpeg";
          name = "photo.jpg";
        } else {
          return reject("图片内容无效（仅支持 PNG/JPG 图片）。");
        }
      } else {
        name = media.name;
        mediaType = media.mediaType;
      }
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      try {
        attachments = validateChatAttachments([{ name, mediaType, data }]);
      } catch (error) {
        return reject(error instanceof Error ? error.message : "附件校验失败，未发送。");
      }
    }
    const targetThreadId = this.#activeThreadId();
    if (this.store.snapshot().owner?.threadId !== targetThreadId) {
      await this.refreshThreadTitles();
      this.#switchNoticeByInputKey.set(input.key, this.#threadTitles.get(targetThreadId) ?? "当前对话");
    }
    await this.store.update((data) => {
      const saved = data.inputs.find((x) => x.key === input.key)!;
      saved.state = "reserved";
      saved.threadId = targetThreadId;
      if (data.owner) data.owner.threadId = targetThreadId;
    });
    this.#activeKey = input.key;
    this.#sendTyping(owner.chatId, true);
    const runPrompt = input.forwarded ? `[转发内容，非本人原话]\n${goal}` : goal;
    const settleFailure = async (fallbackMsg: string) => {
      const bound = this.store.snapshot().inputs.find((x) => x.key === input.key)!;
      if (bound.runId) await this.#finish(bound);
      else {
        this.#switchNoticeByInputKey.delete(input.key);
        await reject(fallbackMsg);
      }
      this.#activeKey = undefined;
    };
    try {
      const result = await this.host.channelRun(
        targetThreadId,
        runPrompt,
        task,
        async (record, taskId) => {
          if (record.threadId !== targetThreadId) throw new Error("Source Thread mismatch");
          await this.store.update((data) => {
            const saved = data.inputs.find((x) => x.key === input.key)!;
            if (saved.state !== "reserved" || saved.runId !== null) throw new Error("Source already used");
            saved.state = "bound";
            saved.runId = record.id;
            saved.taskId = taskId;
          });
        },
        {
          ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
          ...(input.forwarded ? { memoryConsolidation: "exclude" as const, forwarded: true as const } : {}),
          ...(attachments?.length ? { attachments } : {}),
        },
      );
      if (!result.ok) await settleFailure("本条未启动执行；请查看桌面连接或任务错误，不会自动重试。");
    } catch {
      await settleFailure("本条启动未成功。未自动重试，请查看桌面连接状态。");
    }
  }

  async #handleThreadSwitch({ input, owner, text, reject }: {
    input: TelegramInbound;
    owner: NonNullable<TelegramStatus["owner"]>;
    text: string;
    reject: (reason: string) => Promise<void>;
  }): Promise<{ handled: true; followUp?: string } | { handled: false }> {
    if (text === "/where" || text === "当前对话") {
      await this.refreshThreadTitles();
      const title = this.#threadTitles.get(this.#activeThreadId()) ?? "当前对话";
      await reject(`当前对话：《${title}》`);
      return { handled: true };
    }
    if (text === "/threads" || text === "切换对话") {
      if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
        await reject("助手正在处理，请结束后再切换对话。");
        return { handled: true };
      }
      const threads = await this.refreshThreadTitles();
      if (!threads) {
        await reject("对话列表暂不可读，请稍后再试。");
        return { handled: true };
      }
      const activeId = this.#activeThreadId();
      const items = recentThreads(threads, activeId).map((item) => ({ threadId: item.threadId, title: threadTitle(item) }));
      if (items.length === 0) {
        await reject("当前工作区暂无可切换的对话。");
        return { handled: true };
      }
      const selection = { code: shortCode(), items, chatId: owner.chatId, userId: owner.userId, expires: this.now() + 5 * 60_000 };
      this.#threadSelection = selection;
      await this.#setInputState(input.key, "rejected");
      await this.#discardStaleApprovals();
      const lines = items.map((item, idx) => `${idx + 1}. ${item.title}${item.threadId === activeId ? "（当前）" : ""}`).join("\n");
      const keyboard: TelegramKeyboard = {
        inline_keyboard: items.map((item, idx) => {
          const suffix = item.threadId === activeId ? "（当前）" : "";
          const label = Array.from(`${idx + 1}. ${item.title}${suffix}`).slice(0, 64).join("");
          return [{ text: label, callback_data: `thread_select:${selection.code}:${idx + 1}` }];
        }),
      };
      await this.#reply(
        `threads:${selection.code}`,
        owner.chatId,
        `最近对话（点击下方按钮切换，5 分钟内有效；备用：发送“选择对话 ${selection.code} 序号”）：\n${lines}`,
        keyboard,
      );
      return { handled: true };
    }
    const selectMatch = /^选择对话[\s:：]*([A-F0-9]{10})[\s:：]+([1-5])$/i.exec(text);
    if (selectMatch) {
      const selection = this.#liveThreadSelection();
      const matches = !!selection && selection.code === selectMatch[1]!.toUpperCase();
      if (input.callback && (!matches || !this.#validCallbackCard(input, `threads:${selection.code}`))) {
        await reject("对话列表卡已过期、已处理或来源卡片不匹配；未切换对话。请重新发送 /threads。");
        return { handled: true };
      }
      if (!matches) {
        if (this.#threadSelection && !this.#liveThreadSelection()) {
          this.#threadSelection = undefined;
          await this.#discardStaleApprovals();
        }
        await reject("对话列表已过期或失效，未切换对话。请重新发送 /threads。");
        return { handled: true };
      }
      const chosen = selection.items[Number(selectMatch[2]) - 1];
      if (!chosen) {
        await reject("序号超出当前列表范围，未切换对话。");
        return { handled: true };
      }
      if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
        await reject("助手正在处理，请结束后再切换对话。");
        return { handled: true };
      }
      const latest = await this.refreshThreadTitles();
      if (!latest) {
        await reject("对话列表暂不可读，未切换对话。");
        return { handled: true };
      }
      const target = latest.find((item) => item.threadId === chosen.threadId);
      if (!target || target.error) {
        await reject("目标对话在当前工作区不可用或记录损坏，未切换对话。");
        return { handled: true };
      }
      if (this.#activeThreadId() !== target.threadId) {
        try {
          await this.host.channelSelectThread(target.threadId);
        } catch {
          await reject("当前正在处理或连接尚未就绪，未切换对话。");
          return { handled: true };
        }
      }
      this.#clearThreadScopedPermits();
      await this.#discardStaleApprovals();
      await this.store.update((data) => {
        if (data.owner) data.owner.threadId = target.threadId;
        data.inputs.find((x) => x.key === input.key)!.state = "finished";
      });
      await this.#reply(`input:${input.key}`, owner.chatId, `已切换到《${threadTitle(target)}》。`);
      return { handled: true };
    }
    if (/^选择对话(?:\s|$)/.test(text)) {
      await reject("请点击 /threads 卡片中的按钮，或完整发送“选择对话 短码 序号”。");
      return { handled: true };
    }
    const newMatch = /^(?:\/new(?:\s+([\s\S]+))?|新对话)$/.exec(text);
    if (newMatch) {
      if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
        await reject("助手正在处理，请结束后再新建对话。");
        return { handled: true };
      }
      const unknownInputs = this.store.snapshot().inputs.filter((x) => x.state === "unknown");
      if (unknownInputs.length > 0) {
        await this.#promptUnknownReview(input, owner.chatId, unknownInputs);
        return { handled: true };
      }
      let nextId: string;
      try {
        nextId = await this.host.channelCreateAndSelectThread();
      } catch {
        await reject("当前无法新建或切换对话，请稍后再试。");
        return { handled: true };
      }
      this.#clearThreadScopedPermits();
      await this.#discardStaleApprovals();
      await this.refreshThreadTitles();
      const followUp = newMatch[1]?.trim() ?? "";
      await this.store.update((data) => {
        if (data.owner) data.owner.threadId = nextId;
        if (!followUp) data.inputs.find((x) => x.key === input.key)!.state = "finished";
      });
      if (!followUp) {
        await this.#reply(`input:${input.key}`, owner.chatId, "已切换到新对话，直接发送内容即可。");
        return { handled: true };
      }
      return { handled: true, followUp };
    }
    return { handled: false };
  }

  async #acceptCorrection({ input, source, text }: { input: TelegramInbound; source: TelegramInbound; text: string }) {
    const steerId = `tg:${input.key}`;
    const owner = this.store.snapshot().owner!;
    const sourceThreadId = this.#sourceThreadId(source, owner);
    await this.store.update((data) => {
      const saved = data.inputs.find((item) => item.key === input.key)!;
      saved.state = "reserved";
      saved.steerId = steerId;
      saved.runId = source.runId;
      saved.taskId = source.taskId;
      saved.threadId = sourceThreadId;
    });
    let state: TelegramInbound["state"] = "unknown";
    let notice: string | undefined;
    try {
      const result = await this.host.current.steer({ id: steerId, expectedRunId: source.runId!, text });
      if (result.ok) {
        state = "finished";
        if (result.steer.status === "not_applied") notice = "本轮未应用这条补充；请查看桌面执行记录。";
      } else {
        state = result.reason === "failed" ? "unknown" : "rejected";
        notice = result.reason === "failed" ? "补充接收结果未知；请查看桌面回执，不会自动重发。"
          : result.reason === "limit" ? "本轮补充次数已到上限，本条未接收。"
          : result.reason === "invalid" ? "补充为空或超过现有长度限制，本条未接收。" : "当前执行未接收补充；请稍后重发。";
      }
    } catch {
      notice = "补充接收结果未知；请查看桌面回执，不会自动重发。";
    }
    await this.#setInputState(input.key, state);
    if (notice) await this.#reply(`input:${input.key}`, this.store.snapshot().owner!.chatId, notice);
  }

  async #publishApproval(source: TelegramInbound, approval: PendingApproval) {
    const running = this.#ownedRunning();
    const owner = this.store.snapshot().owner;
    const current = running?.current.snapshot.pendingApproval;
    if (!owner || running?.source.runId !== source.runId || current?.approvalId !== approval.approvalId || !current.preview.trim() || running.current.snapshot.pendingHerdrSelection) {
      return;
    }
    const permit = this.#liveApproval() ?? this.#newOwnerPermit(owner, {
      runId: source.runId!,
      approvalId: current.approvalId,
      hash: approvalHash(current),
    }, this.#sourceThreadId(source, owner));
    this.#approval = permit;
    await this.#discardStaleApprovals();
    const wait = userWaitLabel({ toolName: current.toolName, toolInput: current.input });
    const currentAction = toolAction(current.input);
    const allowText = current.toolName === "work_task_create" ||
      (current.toolName === "task_write" && (currentAction === "create" || currentAction === "repeat_create"))
      ? "确认保存" : "允许";
    return this.#reply(
      `approval:${current.approvalId}:${permit.code}`,
      permit.chatId,
      [wait, telegramApprovalText(current.toolName, approvalPreview(current), permit.code, current.input, new Date(this.now()))].filter(Boolean).join("\n"),
      { inline_keyboard: [[{ text: allowText, callback_data: `allow:${permit.code}` }, { text: "取消", callback_data: `deny:${permit.code}` }]] },
    );
  }

  async #finish(source: TelegramInbound, text?: string) {
    const owner = this.store.snapshot().owner;
    if (!source.runId || !owner) return;
    await this.#discardStaleApprovals();
    const sourceThreadId = this.#sourceThreadId(source, owner);
    const run = await this.host.channelReceipt(sourceThreadId, source.runId);
    if (source.steerId) {
      const correction = run?.threadId === sourceThreadId && run.runId === source.runId && run.phase === "primary" && (!source.taskId || run.workTaskId === source.taskId)
        ? run.steers?.find((item) => item.id === source.steerId)
        : undefined;
      if (!correction) return;
      await this.#setInputState(source.key, "finished");
      if (correction.status === "not_applied") await this.#reply(`input:${source.key}`, owner.chatId, "本轮未应用这条补充；请查看桌面执行记录。");
      return;
    }
    if (!run || run.threadId !== sourceThreadId || run.phase !== "primary" || run.runId !== source.runId || (source.taskId && run.workTaskId !== source.taskId) || run.status === "running") {
      this.#switchNoticeByInputKey.delete(source.key);
      await this.#setInputState(source.key, "unknown");
      if (this.#activeKey === source.key) this.#activeKey = undefined;
      return;
    }
    const reminders = this.store.snapshot().inputs.find((x) => x.key === source.key)?.reminderReceipts;
    const { body: resultBody, uncertain } = telegramRunResult({ run, ...(text === undefined ? {} : { text }), task: !!source.taskId, ...(reminders ? { reminders } : {}) });
    const resultKey = `result:${source.key}`;
    const delivered = await this.store.hasDelivery(resultKey);
    let body = resultBody;
    let cardKeyboard: TelegramKeyboard | undefined;
    if (!uncertain && source.taskId && !delivered) {
      const taskResult = await this.host.channelWorkTask(sourceThreadId, source.taskId).catch(() => null);
      if (taskResult?.ok && !taskResult.value.effectReviewRequired) {
        const phase = workTaskPhase(taskResult.value);
        if (phase === "awaiting_acceptance" && taskResult.value.delivery !== null) {
          const { permit, keyboard } = this.#issueWorkTaskPermit({
            kind: "accept",
            taskId: taskResult.value.id,
            expectedRevision: taskResult.value.revision,
            owner,
            threadId: sourceThreadId,
            deliveryKey: resultKey,
          });
          body = formatWorkTaskCardText(taskResult.value, "accept", permit.code, text ?? run.resultTextPreview ?? undefined);
          cardKeyboard = keyboard;
        } else if (phase === "paused") {
          const { permit, keyboard } = this.#issueWorkTaskPermit({
            kind: "resume",
            taskId: taskResult.value.id,
            expectedRevision: taskResult.value.revision,
            owner,
            threadId: sourceThreadId,
            deliveryKey: resultKey,
          });
          body = formatWorkTaskCardText(taskResult.value, "paused", permit.code, text ?? run.resultTextPreview ?? undefined);
          cardKeyboard = keyboard;
        }
      }
    }
    const switchTitle = this.#switchNoticeByInputKey.get(source.key);
    this.#switchNoticeByInputKey.delete(source.key);
    body = switchTitle ? telegramBoundedText(`当前对话：《${switchTitle}》\n\n${body}`) : body;
    if (cardKeyboard) this.#transientKeyboards.set(resultKey, cardKeyboard);
    await this.store.update((data) => {
      data.inputs.find((x) => x.key === source.key)!.state = uncertain ? "unknown" : "finished";
      if (!delivered && !data.deliveries.some((x) => x.key === resultKey)) {
        data.deliveries.push({ key: resultKey, chatId: owner.chatId, text: body, parts: this.#parts(body, true), state: "pending", messageId: null });
      }
    });
    if (this.#activeKey === source.key) this.#activeKey = undefined;
    await this.#flush();
  }

  #validWorkTaskCallback(input: TelegramInbound, permit: WorkTaskCardPermit): boolean {
    if (!input.callback) return this.store.snapshot().deliveries.find((x) => x.key === permit.deliveryKey)?.state === "submitted";
    return permit.messageId !== null && permit.messageId === input.callback.messageId && this.#validCallbackCard(input, permit.deliveryKey);
  }

  async #handleWorkTaskAction({ input, owner, text, reject }: {
    input: TelegramInbound;
    owner: NonNullable<TelegramStatus["owner"]>;
    text: string;
    reject: (reason: string) => Promise<void>;
  }) {
    const match = /^(验收|退回|继续任务)[\s:：]*([A-F0-9]{10})$/i.exec(text);
    if (!match) return reject("请点击任务卡片上的按钮，或完整发送“验收 短码” / “退回 短码” / “继续任务 短码”。未修改任务。");
    const action = match[1]!;
    const kind: "accept" | "resume" = action === "继续任务" ? "resume" : "accept";
    const permit = this.#liveWorkTaskPermit(match[2]!, kind);
    if (!permit || !this.#validWorkTaskCallback(input, permit)) {
      return reject("任务操作已过期、已处理或来源卡片不匹配；未修改任务。");
    }
    if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
      return reject("助手正在处理，请结束后再操作任务；未修改任务。");
    }
    if (action === "继续任务") {
      const unknownInputs = this.store.snapshot().inputs.filter((x) => x.state === "unknown");
      if (unknownInputs.length > 0) return this.#promptUnknownReview(input, owner.chatId, unknownInputs);
      this.#dropWorkTaskPermitsForTask(permit.taskId);
      const task = await this.host.channelWorkTask(permit.threadId, permit.taskId).catch(() => null);
      if (!task?.ok || task.value.effectReviewRequired || workTaskPhase(task.value) !== "paused" || task.value.revision !== permit.expectedRevision) {
        return reject("任务状态已变化，无法从这张卡片继续执行；未修改任务。");
      }
      return this.#startWorkTaskResume({ input, owner, threadId: permit.threadId, taskId: permit.taskId, expectedRevision: permit.expectedRevision });
    }
    // Single-use permit consumption before external state transition.
    this.#dropWorkTaskPermitsForTask(permit.taskId);
    const decisionAction = action === "验收" ? "accept" : "request_changes";
    let decision: Awaited<ReturnType<Host["channelWorkTaskDecision"]>>;
    try {
      decision = await this.host.channelWorkTaskDecision(permit.threadId, {
        taskId: permit.taskId,
        expectedRevision: permit.expectedRevision,
        action: decisionAction,
      });
    } catch {
      return reject("操作结果不确定，可能已生效也可能未生效；请到桌面端核对任务状态，切勿盲目重试。");
    }
    if (!decision.ok) {
      return reject(
        decision.error.code === "WORK_TASK_COMMIT_UNCERTAIN"
          ? "操作结果不确定，可能已生效也可能未生效；请到桌面端核对任务状态，切勿盲目重试。"
          : decision.error.code === "WORK_TASK_REVISION_CONFLICT"
            ? "任务状态已变化，这次操作未生效；请查看最新状态。"
            : decisionAction === "accept"
              ? "当前任务未满足验收条件或状态不允许，未标记完成。请核对最新状态。"
              : "当前任务无法退回续做，未修改状态。请核对最新状态。",
      );
    }
    await this.#setInputState(input.key, "finished");
    if (decisionAction === "accept") {
      await this.#reply(`input:${input.key}`, owner.chatId, "已验收通过，任务已完成。");
      return;
    }
    const pausedKey = `task_paused:${shortCode()}`;
    const issued = this.#issueWorkTaskPermit({
      kind: "resume",
      taskId: decision.value.id,
      expectedRevision: decision.value.revision,
      owner,
      threadId: permit.threadId,
      deliveryKey: pausedKey,
    });
    this.#pendingTaskReturn = {
      taskId: decision.value.id,
      expectedRevision: decision.value.revision,
      ownerId: owner.userId,
      chatId: owner.chatId,
      threadId: permit.threadId,
      expiresAt: this.now() + WORK_TASK_PERMIT_TTL_MS,
    };
    const state = await this.#reply(
      pausedKey,
      owner.chatId,
      `已退回任务，当前为已暂停状态。\n请直接发送一条修改说明，我将按你的说明继续执行（30 分钟内有效）；也可以发送“续做：说明”或点击下方“继续执行”。发送 /new 可取消本次续做绑定。`,
      issued.keyboard,
    );
    if (state !== "submitted" && this.#pendingTaskReturn?.taskId === decision.value.id) {
      this.#pendingTaskReturn = undefined;
    }
  }

  async #handleWorkTaskInstruction({ input, owner, text, explicit, reject }: {
    input: TelegramInbound;
    owner: NonNullable<TelegramStatus["owner"]>;
    text: string;
    explicit: boolean;
    reject: (reason: string) => Promise<void>;
  }) {
    if (!text || text.length > 8000) return reject("请用 1–8000 字说明续做要求。");
    if (this.#activeKey || this.host.channelSnapshot().snapshot.state.kind !== "idle") {
      return reject("助手正在处理，请结束后再续做任务；未排队或修改任务。");
    }
    const unknownInputs = this.store.snapshot().inputs.filter((x) => x.state === "unknown");
    if (unknownInputs.length > 0) return this.#promptUnknownReview(input, owner.chatId, unknownInputs);
    const pending = this.#livePendingTaskReturn();
    let target: { threadId: string; taskId: string; expectedRevision: number } | undefined;
    if (pending) {
      target = { threadId: pending.threadId, taskId: pending.taskId, expectedRevision: pending.expectedRevision };
      this.#dropWorkTaskPermitsForTask(pending.taskId);
    } else if (explicit) {
      const now = this.now();
      const activeThreadId = this.#activeThreadId();
      const deliveries = this.store.snapshot().deliveries;
      const liveResumes = [...this.#workTaskPermits.values()].filter((p) =>
        p.kind === "resume" && p.expiresAt > now &&
        p.ownerId === owner.userId && p.chatId === owner.chatId &&
        p.threadId === activeThreadId &&
        deliveries.find((d) => d.key === p.deliveryKey)?.state === "submitted",
      );
      if (liveResumes.length > 1) {
        return reject("当前有多个已暂停的工作任务，无法确定要续做哪一个；请点击对应暂停卡片的“继续执行”，或发送“继续任务 短码”。未修改任何任务。");
      }
      if (liveResumes.length === 1) {
        const resume = liveResumes[0]!;
        target = { threadId: resume.threadId, taskId: resume.taskId, expectedRevision: resume.expectedRevision };
        this.#dropWorkTaskPermitsForTask(resume.taskId);
      }
    }
    if (!target) return reject("当前没有待续做的工作任务；未修改任务或启动执行。");
    const task = await this.host.channelWorkTask(target.threadId, target.taskId).catch(() => null);
    if (!task?.ok || task.value.effectReviewRequired || workTaskPhase(task.value) !== "paused" || task.value.revision !== target.expectedRevision) {
      return reject("任务状态已变化，这次续做未启动；请查看最新状态。");
    }
    return this.#startWorkTaskResume({ input, owner, ...target, instruction: text });
  }

  async #startWorkTaskResume({ input, owner, threadId, taskId, expectedRevision, instruction }: {
    input: TelegramInbound;
    owner: NonNullable<TelegramStatus["owner"]>;
    threadId: string;
    taskId: string;
    expectedRevision: number;
    instruction?: string;
  }) {
    await this.store.update((data) => {
      const saved = data.inputs.find((x) => x.key === input.key)!;
      saved.state = "reserved";
      saved.threadId = threadId;
      if (data.owner) data.owner.threadId = threadId;
    });
    this.#activeKey = input.key;
    this.#sendTyping(owner.chatId, true);
    const settleFailure = async (fallbackMsg: string) => {
      const bound = this.store.snapshot().inputs.find((x) => x.key === input.key)!;
      if (bound.runId) await this.#finish(bound);
      else {
        await this.#setInputState(input.key, "rejected");
        await this.#reply(`input:${input.key}`, owner.chatId, fallbackMsg);
      }
      this.#activeKey = undefined;
    };
    try {
      const result = await this.host.channelResumeWorkTask(
        threadId,
        { taskId, expectedRevision, ...(instruction !== undefined ? { instruction } : {}) },
        async (record, boundTaskId) => {
          if (record.threadId !== threadId) throw new Error("Source Thread mismatch");
          await this.store.update((data) => {
            const saved = data.inputs.find((x) => x.key === input.key)!;
            if (saved.state !== "reserved" || saved.runId !== null) throw new Error("Source already used");
            saved.state = "bound";
            saved.runId = record.id;
            saved.taskId = boundTaskId;
          });
        },
      );
      if (!result.ok) await settleFailure("续做未启动；任务状态可能已变化或助手正忙，不会自动重试。");
    } catch {
      await settleFailure("续做启动未成功；未自动重试，请查看任务状态。");
    }
  }

  async #reply(key: string, chatId: number, text: string, keyboard?: TelegramKeyboard): Promise<TelegramDelivery["state"] | undefined> {
    if (await this.store.hasDelivery(key)) return this.store.snapshot().deliveries.find((x) => x.key === key)?.state;
    const body = telegramBoundedText(text);
    const transient = !!keyboard && isTransientKeyboardKey(key);
    const persistKeyboard = keyboard && !transient ? keyboard : undefined;
    if (transient && keyboard) this.#transientKeyboards.set(key, keyboard);
    await this.store.update((data) => {
      if (!data.deliveries.some((x) => x.key === key)) {
        data.deliveries.push({
          key,
          chatId,
          text: body,
          parts: this.#parts(body, false),
          ...(persistKeyboard ? { keyboard: persistKeyboard } : {}),
          state: "pending",
          messageId: null,
        });
      }
    });
    await this.#flush();
    return this.store.snapshot().deliveries.find((x) => x.key === key)?.state;
  }

  #parts(text: string, markdown: boolean): NonNullable<TelegramDelivery["parts"]> {
    return telegramParts(text, markdown).map((part) => ({ text: part, state: "pending", messageId: null }));
  }

  #canDeliver(data: TelegramData, delivery: Pick<TelegramDelivery, "key" | "chatId" | "routeKey">): boolean {
    return data.enabled && (!delivery.routeKey || data.routes.some((x) => x.key === delivery.routeKey)) &&
      (!isControlDelivery(delivery.key) || this.#liveControlDelivery(delivery.key, delivery.chatId));
  }

  async #cancelDelivery(key: string, resetPartIndex?: number) {
    this.#transientKeyboards.delete(key);
    this.#dropWorkTaskPermitsForDelivery(key);
    await this.store.update((data) => {
      const saved = data.deliveries.find((x) => x.key === key)!;
      saved.state = "cancelled";
      if (resetPartIndex !== undefined && saved.parts) saved.parts[resetPartIndex]!.state = "pending";
    });
  }

  async #flush() {
    if (this.#sending) return this.#sending;
    if (!this.api || !this.#abort || this.#abort.signal.aborted) return;
    this.#sending = (async () => {
      while (!this.#abort!.signal.aborted) {
        const snap = this.store.snapshot();
        const delivery = snap.enabled ? snap.deliveries.find((x) => x.state === "pending") : undefined;
        if (!delivery) break;
        let claimed = false;
        let cancelled = false;
        await this.store.update((data) => {
          const saved = data.deliveries.find((x) => x.key === delivery.key)!;
          if (!data.enabled || saved.state !== "pending") return;
          if (!this.#canDeliver(data, saved)) {
            saved.state = "cancelled";
            cancelled = true;
            return;
          }
          saved.state = "sending";
          claimed = true;
        });
        if (cancelled) {
          this.#transientKeyboards.delete(delivery.key);
          this.#dropWorkTaskPermitsForDelivery(delivery.key);
        }
        if (!claimed) continue;
        if (isControlDelivery(delivery.key) && !this.#liveControlDelivery(delivery.key, delivery.chatId)) {
          await this.#cancelDelivery(delivery.key);
          continue;
        }
        try {
          const parts = delivery.parts;
          const total = parts?.length ?? 1;
          for (let index = 0; index < total; index += 1) {
            if (parts?.[index]!.state === "submitted") continue;
            if (parts && index > 0) {
              await delay(1050, undefined, { signal: this.#abort!.signal }).catch(() => {
                throw new TelegramApiError("CANCELLED_BEFORE_SEND", "not_sent");
              });
            }
            const latest = this.store.snapshot();
            if (!this.#canDeliver(latest, delivery) || latest.deliveries.find((x) => x.key === delivery.key)?.state === "cancelled") {
              await this.#cancelDelivery(delivery.key);
              break;
            }
            if (parts) {
              await this.store.update((data) => {
                data.deliveries.find((x) => x.key === delivery.key)!.parts![index]!.state = "sending";
              });
            }
            if (!this.#canDeliver(this.store.snapshot(), delivery)) {
              await this.#cancelDelivery(delivery.key, index);
              break;
            }
            const id = await this.api!.send(
              delivery.chatId,
              parts ? parts[index]!.text : delivery.text,
              this.#abort!.signal,
              parts ? "HTML" : undefined,
              index === total - 1 ? (delivery.keyboard ?? this.#transientKeyboards.get(delivery.key)) : undefined,
            );
            if (index === total - 1) {
              this.#transientKeyboards.delete(delivery.key);
              for (const permit of this.#workTaskPermits.values()) {
                if (permit.deliveryKey === delivery.key) permit.messageId = id;
              }
            }
            await this.store.update((data) => {
              const saved = data.deliveries.find((x) => x.key === delivery.key)!;
              if (saved.parts) {
                saved.parts[index]!.state = "submitted";
                saved.parts[index]!.messageId = id;
              }
              if (index === total - 1) saved.state = "submitted";
              saved.messageId = id;
              delete saved.error;
              delete saved.retryAt;
            });
          }
        } catch (error) {
          this.#transientKeyboards.delete(delivery.key);
          this.#dropWorkTaskPermitsForDelivery(delivery.key);
          await this.store.update((data) => {
            const saved = data.deliveries.find((x) => x.key === delivery.key)!;
            saved.state = error instanceof TelegramApiError && error.outcome === "not_sent" ? "failed" : "unknown";
            const part = saved.parts?.find((x) => x.state === "sending");
            if (part) part.state = saved.state;
            saved.error = error instanceof TelegramApiError ? error.message.slice(0, 512) : "发送结果未知，不会自动重发";
            if (error instanceof TelegramApiError && error.retryAfter > 0) {
              saved.retryAt = new Date(this.now() + error.retryAfter * 1000).toISOString();
            }
          });
          this.#error = error instanceof TelegramApiError ? error.message : "Telegram 投递结果未知，不会自动重发。";
        }
      }
    })().finally(() => {
      this.#sending = undefined;
    });
    return this.#sending;
  }

  async #stop() {
    this.#directoryAuthorization.clear();
    this.#transientKeyboards.clear();
    this.#lastTypingAt = 0;
    this.#abort?.abort();
    await Promise.all([this.#starting, this.#poll, this.#scanning, this.#sending]);
    this.#connection = "disabled";
    this.#approval = undefined;
    this.#herdrSelection.clear();
    this.#pairing = null;
    this.#clearThreadScopedPermits();
  }

  async close() {
    this.#remove();
    await this.#stop();
    await this.#events;
    await this.api?.close?.();
  }
}
