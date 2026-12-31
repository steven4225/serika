import {
  readRecurrence,
  reminderSubject,
  reminderWhen,
  type ChatAttachment,
  type ExecutionRunRecord,
  type ExecutionToolRecord,
} from "@serika/assistant";
import type { AgentErrorData } from "@serika/core";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { ProxyAgent, type Dispatcher } from "undici";
import { unified } from "unified";

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    message_thread_id?: number;
    is_topic_message?: boolean;
    date: number;
    chat: { id: number; type: string };
    from?: { id: number; is_bot: boolean; first_name: string; username?: string };
    text?: string;
    caption?: string;
    photo?: readonly { file_id: string; file_size?: number; width?: number; height?: number }[];
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    forum_topic_created?: { name?: string };
    forum_topic_edited?: { name?: string };
    forum_topic_closed?: unknown;
    forum_topic_reopened?: unknown;
    general_forum_topic_hidden?: unknown;
    general_forum_topic_unhidden?: unknown;
    reply_to_message?: { message_thread_id?: number; forum_topic_created?: { name?: string } };
    forward_origin?: unknown;
    via_bot?: unknown;
  };
  callback_query?: {
    id: string;
    from: { id: number; is_bot: boolean; first_name: string };
    data?: string;
    message?: {
      message_id: number;
      message_thread_id?: number;
      is_topic_message?: boolean;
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
  identity(signal: AbortSignal): Promise<{ id: number; username: string; has_topics_enabled?: boolean }>;
  webhook(signal: AbortSignal): Promise<{ url: string }>;
  updates(offset: number, signal: AbortSignal): Promise<TelegramUpdate[]>;
  send(
    chatId: number,
    text: string,
    signal: AbortSignal,
    format?: "HTML",
    keyboard?: TelegramKeyboard,
    messageThreadId?: number | null,
  ): Promise<number>;
  sendAction?(chatId: number, action: "typing", signal: AbortSignal, messageThreadId?: number | null): Promise<void>;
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
    sendAction: async (chatId, action, signal, messageThreadId) => {
      const validThreadId = messageThreadId !== undefined && messageThreadId !== null &&
        Number.isSafeInteger(messageThreadId) && messageThreadId > 0
        ? messageThreadId
        : undefined;
      await call(
        "sendChatAction",
        { chat_id: chatId, action, ...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}) },
        signal,
      ).catch(() => undefined);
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
    send: async (chatId, text, signal, format, keyboard, messageThreadId) => {
      if (format && (!text || text.length > 4096)) {
        throw new TelegramApiError("INVALID_PART", "not_sent");
      }
      if (messageThreadId !== undefined && messageThreadId !== null &&
        (!Number.isSafeInteger(messageThreadId) || messageThreadId <= 0)) {
        throw new TelegramApiError("INVALID_THREAD_ID", "not_sent");
      }
      const bounded = format ? text : text.length > 4000 ? `${text.slice(0, 3900)}\n[已截断；完整内容见桌面执行记录]` : text;
      const result = await call<{ message_id: number }>(
        "sendMessage",
        {
          chat_id: chatId,
          text: bounded,
          ...(messageThreadId !== undefined && messageThreadId !== null ? { message_thread_id: messageThreadId } : {}),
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

export const CHAT_ATTACHMENT_IMAGE_BYTES = 5 * 1024 * 1024;
export const CHAT_ATTACHMENT_TEXT_BYTES = 128 * 1024;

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

export function toolAction(input: unknown): string | undefined {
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

export const stripApprovalPrompt = (preview: string): string => {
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

export type InboundMedia =
  | { kind: "photo"; fileId: string; maxBytes: number }
  | { kind: "document"; fileId: string; maxBytes: number; name: string; mediaType: ChatAttachment["mediaType"] }
  | { kind: "error"; message: string };

export const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function sanitizeAttachmentName(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const base = raw.split(/[/\\]/).pop()?.replace(/[\x00-\x1f\x7f]/g, "").trim() ?? "";
  return base && base.length <= 255 ? base : fallback;
}

export function classifyInboundMedia(msg: NonNullable<TelegramUpdate["message"]>): InboundMedia | undefined {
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

