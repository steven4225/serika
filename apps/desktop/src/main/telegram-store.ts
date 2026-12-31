import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXECUTION_RECORD_MAX_TOOLS } from "@serika/assistant";
import type { TelegramStatus } from "../shared/ui-contract.js";
import type { TelegramKeyboard } from "./telegram-api.js";

export const TELEGRAM_INPUT_LIMIT = 1024;
export const TELEGRAM_DELIVERY_LIMIT = 2048;

export interface TelegramBotAccount {
  accountId: string;
  botId: number | null;
  enabled: boolean;
  offset: number;
  owner: { userId: number; chatId: number; name: string } | null;
}

export interface TelegramTopicBinding {
  key: string;
  botId: number;
  userId: number;
  chatId: number;
  messageThreadId: number | null;
  threadId: string;
  title?: string;
  autonomyPaused?: boolean;
  createdAt: string;
  updatedAt: string;
}

export function telegramBindingKey(botId: number, chatId: number, messageThreadId: number | null): string {
  return `${botId}:${chatId}:${messageThreadId ?? "main"}`;
}

export interface TelegramInbound {
  key: string;
  updateId: number;
  text: string;
  receivedAt?: string;
  forwarded?: true;
  nonText?: true;
  steerId?: string;
  callback?: { id: string; messageId: number };
  /** Target Thread bound at admission; older records omit it and read from owner.threadId. */
  threadId?: string;
  botId?: number;
  messageThreadId?: number | null;
  reminderReceipts?: { toolCallId: string; text: string }[];
  state: "received" | "reserved" | "bound" | "finished" | "rejected" | "unknown" | "reviewed";
  runId: string | null;
  taskId: string | null;
  reviewReport?: string;
}

export interface TelegramDelivery {
  key: string;
  chatId: number;
  botId?: number;
  messageThreadId?: number | null;
  text: string;
  state: "pending" | "sending" | "submitted" | "failed" | "unknown" | "cancelled";
  messageId: number | null;
  routeKey?: string;
  error?: string;
  retryAt?: string;
  reviewReport?: string;
  keyboard?: TelegramKeyboard;
  parts?: { text: string; state: "pending" | "sending" | "submitted" | "failed" | "unknown"; messageId: number | null }[];
}

export interface TelegramTaskRoute {
  key: string;
  id: string;
  kind: "once" | "recurring";
  chatId: number;
  userId: number;
  botId?: number;
  messageThreadId?: number | null;
  fromRunAt: string;
  sourceKey?: string;
  sourceRunId?: string;
  scanBefore?: { createdAt: string; id: string };
}

export interface TelegramData {
  version: 1 | 2 | 3 | 4 | 5;
  workspace: string;
  enabled: boolean;
  botId: number | null;
  offset: number;
  autonomyPaused?: boolean;
  owner: TelegramStatus["owner"];
  accounts?: TelegramBotAccount[];
  bindings?: TelegramTopicBinding[];
  inputs: TelegramInbound[];
  deliveries: TelegramDelivery[];
  routes: TelegramTaskRoute[];
}

function offsetForInput(data: TelegramData, input: TelegramInbound): number {
  if (input.botId !== undefined) {
    const account = data.accounts?.find((item) => item.botId === input.botId);
    if (account) return account.offset;
  }
  return data.offset;
}

const archivalInput = (input: TelegramInbound, data: TelegramData) =>
  ["finished", "rejected", "reviewed"].includes(input.state) && input.updateId < offsetForInput(data, input);
const archivalDelivery = (d: TelegramDelivery) =>
  d.state === "submitted" || d.state === "cancelled" || (d.state === "unknown" && !!d.reviewReport);

export function telegramCapacity(data: TelegramData): NonNullable<TelegramStatus["capacity"]> {
  return {
    inputs: data.inputs.length,
    inputLimit: TELEGRAM_INPUT_LIMIT,
    deliveries: data.deliveries.length,
    deliveryLimit: TELEGRAM_DELIVERY_LIMIT,
    blocked:
      (data.inputs.length >= TELEGRAM_INPUT_LIMIT && !data.inputs.some((x) => archivalInput(x, data))) ||
      (data.deliveries.length >= TELEGRAM_DELIVERY_LIMIT && !data.deliveries.some(archivalDelivery)),
  };
}

function validKeyboard(key: string, keyboard: TelegramKeyboard, version: number) {
  if (key.startsWith("threads:")) {
    if (version < 4 || !Array.isArray(keyboard.inline_keyboard) || keyboard.inline_keyboard.length < 1 || keyboard.inline_keyboard.length > 5) {
      return false;
    }
    return keyboard.inline_keyboard.every((row) =>
      Array.isArray(row) && row.length === 1 && row.every((b) =>
        typeof b.text === "string" && b.text.length > 0 && b.text.length <= 64 &&
        typeof b.callback_data === "string" && /^thread_select:[A-F0-9]{10}:[1-5]$/.test(b.callback_data)));
  }
  const row = Array.isArray(keyboard.inline_keyboard) && keyboard.inline_keyboard.length === 1 ? keyboard.inline_keyboard[0] : undefined;
  const spec = key.startsWith("approval:") ? { len: 2, pattern: /^(allow|deny):[A-F0-9]{10}$/, v3: false }
    : key.startsWith("directory:") ? { len: 2, pattern: /^directory_(allow|deny):[A-F0-9]{10}$/, v3: false }
    : key.startsWith("proposal:") ? { len: 2, pattern: /^task_(start|cancel):[A-F0-9]{10}$/, v3: true }
    : key.startsWith("review:") ? { len: 1, pattern: /^ack_unknown:[A-F0-9]{10}$/, v3: true } : undefined;
  return !!spec && (!spec.v3 || version >= 3) && Array.isArray(row) && row.length === spec.len && row.every((b) =>
    typeof b.text === "string" && b.text.length > 0 && b.text.length <= 32 && typeof b.callback_data === "string" && spec.pattern.test(b.callback_data));
}

function valid(data: TelegramData, workspace: string) {
  const pos = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
  const uniqueKeys = <T extends { key: string }>(items: T[]) => new Set(items.map((x) => x.key)).size === items.length;
  if (!data || typeof data !== "object") return false;
  const validAccount = (a: unknown): a is TelegramBotAccount => {
    if (!a || typeof a !== "object") return false;
    const x = a as TelegramBotAccount;
    return typeof x.accountId === "string" && x.accountId.trim().length > 0 && x.accountId === x.accountId.trim() && x.accountId.length <= 64 &&
      (x.botId === null || pos(x.botId)) &&
      typeof x.enabled === "boolean" &&
      Number.isSafeInteger(x.offset) && x.offset >= 0 &&
      (x.owner === null || (typeof x.owner === "object" && pos(x.owner.userId) && pos(x.owner.chatId) && typeof x.owner.name === "string"));
  };
  const validAccounts = (accounts: unknown): boolean => {
    if (!Array.isArray(accounts) || !accounts.every(validAccount)) return false;
    const ids = new Set<string>();
    const botIds = new Set<number>();
    for (const a of accounts) {
      if (ids.has(a.accountId)) return false;
      ids.add(a.accountId);
      if (a.botId !== null) {
        if (botIds.has(a.botId)) return false;
        botIds.add(a.botId);
      }
    }
    return true;
  };
  const validBinding = (b: unknown): b is TelegramTopicBinding => {
    if (!b || typeof b !== "object") return false;
    const x = b as TelegramTopicBinding;
    return pos(x.botId) && pos(x.userId) && pos(x.chatId) &&
      (x.messageThreadId === null || pos(x.messageThreadId)) &&
      typeof x.key === "string" && x.key === telegramBindingKey(x.botId, x.chatId, x.messageThreadId) &&
      typeof x.threadId === "string" && x.threadId.trim().length > 0 && x.threadId.length <= 256 &&
      (x.title === undefined || (typeof x.title === "string" && x.title.length <= 256)) &&
      (x.autonomyPaused === undefined || typeof x.autonomyPaused === "boolean") &&
      typeof x.createdAt === "string" && Number.isFinite(Date.parse(x.createdAt)) &&
      typeof x.updatedAt === "string" && Number.isFinite(Date.parse(x.updatedAt));
  };
  const validBindings = (bindings: unknown): boolean =>
    Array.isArray(bindings) && bindings.every(validBinding) && uniqueKeys(bindings);
  const validRouteOwner = (x: TelegramTaskRoute) =>
    x.botId === undefined
      ? (x.chatId === data.owner?.chatId && x.userId === data.owner?.userId)
      : (!!data.accounts?.some((a) => a.botId === x.botId && a.owner?.chatId === x.chatId && a.owner?.userId === x.userId) ||
         (data.botId === x.botId && x.chatId === data.owner?.chatId && x.userId === data.owner?.userId));
  return [1, 2, 3, 4, 5].includes(data.version) && data.workspace === workspace && typeof data.enabled === "boolean" &&
    (data.autonomyPaused === undefined || (data.version >= 3 && typeof data.autonomyPaused === "boolean")) &&
    (data.botId === null || pos(data.botId)) && Number.isSafeInteger(data.offset) && data.offset >= 0 &&
    (data.owner === null || (typeof data.owner === "object" && pos(data.owner.userId) && pos(data.owner.chatId) && typeof data.owner.name === "string" && typeof data.owner.threadId === "string" && !!data.owner.threadId)) &&
    (data.version === 5 ? validAccounts(data.accounts) && validBindings(data.bindings) : data.accounts === undefined && data.bindings === undefined) &&
    Array.isArray(data.inputs) && data.inputs.length <= TELEGRAM_INPUT_LIMIT && uniqueKeys(data.inputs) && data.inputs.every((x) =>
      typeof x.key === "string" && typeof x.text === "string" && x.text.length <= 16_384 && pos(x.updateId + 1) &&
      (x.receivedAt === undefined || (typeof x.receivedAt === "string" && /\+08:00$/.test(x.receivedAt) && Number.isFinite(Date.parse(x.receivedAt)))) &&
      (x.forwarded === undefined || (data.version >= 3 && x.forwarded === true && !x.nonText && !x.callback && !x.steerId && x.taskId === null)) &&
      (x.nonText === undefined || (data.version >= 3 && x.nonText === true && !x.forwarded && !x.callback && !x.steerId && x.threadId === undefined && x.runId === null && x.taskId === null)) &&
      (x.steerId === undefined || (data.version >= 3 && x.steerId === `tg:${x.key}` && typeof x.runId === "string" && !!x.runId)) &&
      (x.threadId === undefined || (data.version >= 4 && typeof x.threadId === "string" && x.threadId.length > 0 && x.threadId.length <= 256 && !x.nonText)) &&
      (x.botId === undefined || (data.version >= 5 && pos(x.botId))) &&
      (x.messageThreadId === undefined || (data.version >= 5 && (x.messageThreadId === null || pos(x.messageThreadId)))) &&
      (x.callback === undefined || (typeof x.callback.id === "string" && x.callback.id.length > 0 && x.callback.id.length <= 256 && pos(x.callback.messageId))) &&
      (x.reminderReceipts === undefined || (Array.isArray(x.reminderReceipts) && x.reminderReceipts.length <= EXECUTION_RECORD_MAX_TOOLS &&
        new Set(x.reminderReceipts.map((r) => r.toolCallId)).size === x.reminderReceipts.length &&
        x.reminderReceipts.every((r) => typeof r.toolCallId === "string" && r.toolCallId.length > 0 && r.toolCallId.length <= 256 && typeof r.text === "string" && r.text.length > 0 && r.text.length <= 12_000))) &&
      ["received", "reserved", "bound", "finished", "rejected", "unknown", "reviewed"].includes(x.state) && (x.runId === null || typeof x.runId === "string") && (x.taskId === null || typeof x.taskId === "string") &&
      (x.reviewReport === undefined || (typeof x.reviewReport === "string" && x.reviewReport.length > 0 && x.reviewReport.length <= 2000))) &&
    Array.isArray(data.deliveries) && data.deliveries.length <= TELEGRAM_DELIVERY_LIMIT && uniqueKeys(data.deliveries) && data.deliveries.every((x) =>
      typeof x.key === "string" && pos(x.chatId) && typeof x.text === "string" && x.text.length <= 32_768 &&
      (x.botId === undefined || (data.version >= 5 && pos(x.botId))) &&
      (x.messageThreadId === undefined || (data.version >= 5 && (x.messageThreadId === null || pos(x.messageThreadId)))) &&
      ["pending", "sending", "submitted", "failed", "unknown", "cancelled"].includes(x.state) && (x.messageId === null || pos(x.messageId)) &&
      (x.keyboard === undefined || validKeyboard(x.key, x.keyboard, data.version)) &&
      (x.parts === undefined || (data.version >= 2 && Array.isArray(x.parts) && x.parts.length > 0 && x.parts.length <= 128 &&
        x.parts.every((part, i) => typeof part.text === "string" && part.text.length > 0 && part.text.length <= 4096 &&
          ["pending", "sending", "submitted", "failed", "unknown"].includes(part.state) &&
          (part.state === "submitted" ? pos(part.messageId) : part.messageId === null) &&
          (i === 0 || part.state !== "submitted" || x.parts![i - 1]!.state === "submitted") &&
          (["pending", "submitted"].includes(part.state) || ((i === 0 || x.parts![i - 1]!.state === "submitted") && x.parts!.slice(i + 1).every((p) => p.state === "pending")))) &&
        (!["pending", "sending", "failed"].includes(x.state) || x.parts.every((p) => p.state !== "unknown" && (p.state !== "sending" || x.state === "sending") && (p.state !== "failed" || x.state === "failed"))) &&
        (x.state !== "submitted" || x.parts.every((p) => p.state === "submitted")))) &&
      (x.routeKey === undefined || typeof x.routeKey === "string") && (x.reviewReport === undefined || (typeof x.reviewReport === "string" && x.reviewReport.trim().length > 0 && x.reviewReport.length <= 2000)) &&
      (x.error === undefined || (typeof x.error === "string" && x.error.length <= 512)) && (x.retryAt === undefined || (typeof x.retryAt === "string" && Number.isFinite(Date.parse(x.retryAt))))) &&
    Array.isArray(data.routes) && data.routes.length <= 128 && uniqueKeys(data.routes) && data.routes.every((x) =>
      typeof x.id === "string" && !!x.id && ["once", "recurring"].includes(x.kind) && x.key === `${x.kind}:${x.id}` &&
      pos(x.chatId) && pos(x.userId) && validRouteOwner(x) &&
      (x.botId === undefined || (data.version >= 5 && pos(x.botId))) &&
      (x.messageThreadId === undefined || (data.version >= 5 && (x.messageThreadId === null || pos(x.messageThreadId)))) &&
      typeof x.fromRunAt === "string" && Number.isFinite(Date.parse(x.fromRunAt)) &&
      (x.scanBefore === undefined || (typeof x.scanBefore.id === "string" && !!x.scanBefore.id && typeof x.scanBefore.createdAt === "string" && Number.isFinite(Date.parse(x.scanBefore.createdAt)))) &&
      (x.sourceKey === undefined || (typeof x.sourceKey === "string" && typeof x.sourceRunId === "string" && !!x.sourceRunId)));
}

async function syncDir(path: string) {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function assertPrivate(path: string, isDir: boolean, message: string, maxBytes?: number) {
  const info = await lstat(path);
  if ((isDir ? !info.isDirectory() : !info.isFile()) || info.isSymbolicLink() || (info.mode & 0o077) ||
    (process.getuid && info.uid !== process.getuid()) || (maxBytes !== undefined && info.size > maxBytes)) {
    throw new Error(message);
  }
}

async function writeAtomic(path: string, content: string | Buffer) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDir(dirname(path));
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function rollbackTelegramStore(filePath: string, workspace: string): Promise<{ restoredVersion: number }> {
  await assertPrivate(dirname(filePath), true, "Telegram 状态目录权限不安全");
  const backupPath = `${filePath}.bak`;
  await assertPrivate(backupPath, false, "Telegram 备份文件权限或大小无效", 16 * 1024 * 1024);
  try {
    await assertPrivate(filePath, false, "Telegram 状态权限或大小无效", 16 * 1024 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const raw = await readFile(backupPath);
  const parsed = JSON.parse(raw.toString("utf8")) as TelegramData;
  const candidate = parsed && typeof parsed === "object" && parsed.routes === undefined ? { ...parsed, routes: [] } : parsed;
  if (!valid(candidate, workspace)) throw new Error("Telegram 备份状态无效，拒绝回滚");
  await writeAtomic(filePath, raw);
  return { restoredVersion: candidate.version };
}

function ownerIdentityEqual(a: TelegramStatus["owner"], b: TelegramStatus["owner"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.userId === b.userId && a.chatId === b.chatId && a.name === b.name;
}

function ensureV5Structures(data: TelegramData, nowIso: string): void {
  data.version = 5;
  if (data.accounts === undefined) data.accounts = [];
  if (data.bindings === undefined) data.bindings = [];
  if (!data.accounts.some((a) => a.accountId === "default")) {
    data.accounts.push({
      accountId: "default",
      botId: data.botId,
      enabled: data.enabled,
      offset: data.offset,
      owner: data.owner ? { userId: data.owner.userId, chatId: data.owner.chatId, name: data.owner.name } : null,
    });
  }
  if (data.owner && data.botId !== null) {
    const mainKey = telegramBindingKey(data.botId, data.owner.chatId, null);
    if (!data.bindings.some((b) => b.key === mainKey)) {
      data.bindings.push({
        key: mainKey,
        botId: data.botId,
        userId: data.owner.userId,
        chatId: data.owner.chatId,
        messageThreadId: null,
        threadId: data.owner.threadId,
        ...(data.autonomyPaused !== undefined ? { autonomyPaused: data.autonomyPaused } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
  }
}

function syncTopToDefault(prev: TelegramData, next: TelegramData, nowIso: string): void {
  if (next.accounts === undefined) next.accounts = [];
  if (next.bindings === undefined) next.bindings = [];
  let def = next.accounts.find((a) => a.accountId === "default");
  if (!def) {
    def = {
      accountId: "default",
      botId: next.botId,
      enabled: next.enabled,
      offset: next.offset,
      owner: next.owner ? { userId: next.owner.userId, chatId: next.owner.chatId, name: next.owner.name } : null,
    };
    next.accounts.push(def);
  } else {
    if (next.enabled !== prev.enabled) def.enabled = next.enabled;
    if (next.botId !== prev.botId) def.botId = next.botId;
    if (next.offset !== prev.offset) def.offset = next.offset;
    if (!ownerIdentityEqual(next.owner, prev.owner)) {
      def.owner = next.owner ? { userId: next.owner.userId, chatId: next.owner.chatId, name: next.owner.name } : null;
    }
  }
  if (next.owner && next.botId !== null) {
    const mainKey = telegramBindingKey(next.botId, next.owner.chatId, null);
    const existing = next.bindings.find((b) => b.key === mainKey);
    if (!existing) {
      if (prev.version < 5 || prev.botId !== next.botId || !ownerIdentityEqual(prev.owner, next.owner)) {
        next.bindings.push({
          key: mainKey,
          botId: next.botId,
          userId: next.owner.userId,
          chatId: next.owner.chatId,
          messageThreadId: null,
          threadId: next.owner.threadId,
          ...(next.autonomyPaused !== undefined ? { autonomyPaused: next.autonomyPaused } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    } else {
      let touched = false;
      if (next.owner.threadId !== prev.owner?.threadId && existing.threadId !== next.owner.threadId) {
        existing.threadId = next.owner.threadId;
        touched = true;
      }
      if (next.owner.userId !== prev.owner?.userId && existing.userId !== next.owner.userId) {
        existing.userId = next.owner.userId;
        touched = true;
      }
      if (next.autonomyPaused !== prev.autonomyPaused) {
        if (next.autonomyPaused === undefined) delete existing.autonomyPaused;
        else existing.autonomyPaused = next.autonomyPaused;
        touched = true;
      }
      if (touched) existing.updatedAt = nowIso;
    }
  }
}

export class TelegramStore {
  #data!: TelegramData;
  #tail: Promise<unknown> = Promise.resolve();
  #failed = false;
  #originalRaw: Buffer | null = null;
  #originalVersion: number | null = null;
  #backupWritten = false;
  constructor(readonly path: string, readonly workspace: string) {}

  async load() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await assertPrivate(dirname(this.path), true, "Telegram 状态目录权限不安全");
    try {
      await assertPrivate(this.path, false, "Telegram 状态权限或大小无效", 16 * 1024 * 1024);
      const raw = await readFile(this.path);
      this.#data = JSON.parse(raw.toString("utf8")) as TelegramData;
      if (this.#data && typeof this.#data === "object" && this.#data.routes === undefined) this.#data.routes = [];
      if (!valid(this.#data, this.workspace)) throw new Error("Telegram 状态无效，不会重新绑定或猜测执行结果");
      if (this.#data.version < 5) {
        this.#originalRaw = raw;
        this.#originalVersion = this.#data.version;
        this.#backupWritten = false;
      } else {
        this.#originalRaw = null;
        this.#originalVersion = null;
        this.#backupWritten = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.#data = { version: 1, workspace: this.workspace, enabled: false, botId: null, offset: 0, owner: null, inputs: [], deliveries: [], routes: [] };
      this.#originalRaw = null;
      this.#originalVersion = null;
      this.#backupWritten = false;
    }
  }

  async #ensureBackup() {
    if (this.#backupWritten || this.#originalRaw === null || this.#originalVersion === null || this.#originalVersion >= 5) {
      return;
    }
    const backupPath = `${this.path}.bak`;
    try {
      await assertPrivate(backupPath, false, "Telegram 备份文件权限或大小无效", 16 * 1024 * 1024);
      this.#backupWritten = true;
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeAtomic(backupPath, this.#originalRaw);
    this.#backupWritten = true;
  }

  snapshot() {
    return structuredClone(this.#data);
  }

  #archivePath(kind: "inputs" | "deliveries", key: string) {
    return join(dirname(this.path), "telegram-archive", kind, `${createHash("sha256").update(key).digest("hex")}.json`);
  }

  async #archive(kind: "inputs" | "deliveries", record: TelegramInbound | TelegramDelivery) {
    const path = this.#archivePath(kind, record.key);
    const directory = dirname(path);
    for (const parent of [dirname(directory), directory]) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await assertPrivate(parent, true, "Telegram 归档目录权限不安全");
    }
    const { text: _body, ...metadata } = record;
    if ("reminderReceipts" in metadata) delete metadata.reminderReceipts;
    if ("keyboard" in metadata) delete metadata.keyboard;
    const text = JSON.stringify({ ...metadata, ...("parts" in record && record.parts ? { parts: record.parts.map(({ text: _p, ...part }) => part) } : {}) });
    try {
      await assertPrivate(path, false, "Telegram 归档冲突；未丢弃活动记录", 128 * 1024);
      const stored = JSON.parse(await readFile(path, "utf8"));
      delete stored.text;
      if (JSON.stringify(stored) !== text) throw new Error("Telegram 归档冲突；未丢弃活动记录");
      await syncDir(directory);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeAtomic(path, text);
  }

  async #retain(next: TelegramData) {
    let archivedAny = false;
    const archiveBatch = async <T extends TelegramInbound | TelegramDelivery>(
      kind: "inputs" | "deliveries",
      items: T[],
      limit: number,
      keep: number,
      isTerminal: (item: T) => boolean,
    ) => {
      if (items.length <= limit / 2) return items;
      const terminal = items.filter(isTerminal);
      const archived = new Set(terminal.slice(0, Math.max(0, terminal.length - keep, items.length - limit)).map((x) => x.key));
      for (const record of terminal) {
        if (!archived.has(record.key)) continue;
        await this.#archive(kind, record);
        archivedAny = true;
      }
      return items.filter((x) => !archived.has(x.key));
    };
    next.inputs = await archiveBatch("inputs", next.inputs, TELEGRAM_INPUT_LIMIT, 128, (x) => archivalInput(x, next));
    next.deliveries = await archiveBatch("deliveries", next.deliveries, TELEGRAM_DELIVERY_LIMIT, 256, archivalDelivery);
    if (archivedAny) {
      await syncDir(join(dirname(this.path), "telegram-archive"));
      await syncDir(dirname(this.path));
    }
  }

  async #hasArchived(kind: "inputs" | "deliveries", key: string): Promise<boolean> {
    const path = this.#archivePath(kind, key);
    try {
      for (const parent of [dirname(dirname(path)), dirname(path)]) {
        await assertPrivate(parent, true, "Telegram 归档目录权限不安全");
      }
      await assertPrivate(path, false, "Telegram 归档无效", 128 * 1024);
      const record = JSON.parse(await readFile(path, "utf8")) as TelegramInbound | TelegramDelivery;
      const terminal = kind === "inputs" ? ["finished", "rejected", "reviewed"] : ["submitted", "cancelled"];
      if (record.key !== key || !(terminal.includes(record.state) || (kind === "deliveries" && record.state === "unknown" && "reviewReport" in record && !!record.reviewReport))) {
        throw new Error("Telegram 归档归属无效");
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async hasDelivery(key: string): Promise<boolean> {
    return this.#data.deliveries.some((x) => x.key === key) || (await this.#hasArchived("deliveries", key));
  }

  async hasInput(key: string): Promise<boolean> {
    return this.#data.inputs.some((x) => x.key === key) || (await this.#hasArchived("inputs", key));
  }

  listAccounts(): TelegramBotAccount[] {
    if (this.#data.version === 5 && this.#data.accounts) {
      return structuredClone(this.#data.accounts);
    }
    return [{
      accountId: "default",
      botId: this.#data.botId,
      enabled: this.#data.enabled,
      offset: this.#data.offset,
      owner: this.#data.owner
        ? { userId: this.#data.owner.userId, chatId: this.#data.owner.chatId, name: this.#data.owner.name }
        : null,
    }];
  }

  listBindings(filter?: { botId?: number; chatId?: number; userId?: number; messageThreadId?: number | null }): TelegramTopicBinding[] {
    const source: TelegramTopicBinding[] = this.#data.version === 5 && this.#data.bindings
      ? this.#data.bindings
      : this.#data.owner && this.#data.botId !== null
        ? [{
            key: telegramBindingKey(this.#data.botId, this.#data.owner.chatId, null),
            botId: this.#data.botId,
            userId: this.#data.owner.userId,
            chatId: this.#data.owner.chatId,
            messageThreadId: null,
            threadId: this.#data.owner.threadId,
            ...(this.#data.autonomyPaused !== undefined ? { autonomyPaused: this.#data.autonomyPaused } : {}),
            createdAt: "",
            updatedAt: "",
          }]
        : [];
    return structuredClone(source.filter((b) =>
      (filter?.botId === undefined || b.botId === filter.botId) &&
      (filter?.chatId === undefined || b.chatId === filter.chatId) &&
      (filter?.userId === undefined || b.userId === filter.userId) &&
      (filter?.messageThreadId === undefined || b.messageThreadId === filter.messageThreadId)));
  }

  getBinding(botId: number, chatId: number, messageThreadId: number | null): TelegramTopicBinding | null {
    const key = telegramBindingKey(botId, chatId, messageThreadId);
    const match = this.listBindings({ botId, chatId, messageThreadId }).find((b) => b.key === key);
    return match ? structuredClone(match) : null;
  }

  async migrateToV5(): Promise<TelegramData> {
    await this.#update((next) => {
      ensureV5Structures(next, new Date().toISOString());
    }, { sync: "none" });
    return this.snapshot();
  }

  async upsertAccount(account: TelegramBotAccount): Promise<TelegramBotAccount> {
    let saved!: TelegramBotAccount;
    await this.#update((next) => {
      ensureV5Structures(next, new Date().toISOString());
      const copy = structuredClone(account);
      const index = next.accounts!.findIndex((a) => a.accountId === copy.accountId);
      if (index >= 0) next.accounts![index] = copy;
      else next.accounts!.push(copy);
      if (copy.accountId === "default") {
        next.enabled = copy.enabled;
        next.botId = copy.botId;
        next.offset = copy.offset;
        if (copy.owner === null) {
          next.owner = null;
        } else {
          const mainBinding = copy.botId !== null
            ? next.bindings!.find((b) => b.key === telegramBindingKey(copy.botId!, copy.owner!.chatId, null))
            : undefined;
          const threadId = mainBinding?.threadId ?? next.owner?.threadId;
          next.owner = threadId
            ? { userId: copy.owner.userId, chatId: copy.owner.chatId, name: copy.owner.name, threadId }
            : null;
        }
      }
      saved = structuredClone(copy);
    }, { sync: "none" });
    return saved;
  }

  async upsertBinding(
    input: Omit<TelegramTopicBinding, "key" | "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string },
  ): Promise<TelegramTopicBinding> {
    let saved!: TelegramTopicBinding;
    await this.#update((next) => {
      const nowIso = new Date().toISOString();
      ensureV5Structures(next, nowIso);
      const key = telegramBindingKey(input.botId, input.chatId, input.messageThreadId);
      const existing = next.bindings!.find((b) => b.key === key);
      const binding: TelegramTopicBinding = {
        key,
        botId: input.botId,
        userId: input.userId,
        chatId: input.chatId,
        messageThreadId: input.messageThreadId,
        threadId: input.threadId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.autonomyPaused !== undefined ? { autonomyPaused: input.autonomyPaused } : {}),
        createdAt: input.createdAt ?? existing?.createdAt ?? nowIso,
        updatedAt: input.updatedAt ?? nowIso,
      };
      if (existing) Object.assign(next.bindings![next.bindings!.indexOf(existing)]!, binding);
      else next.bindings!.push(binding);
      const def = next.accounts!.find((a) => a.accountId === "default");
      if (
        binding.messageThreadId === null &&
        def && def.botId === binding.botId && def.owner &&
        def.owner.chatId === binding.chatId && def.owner.userId === binding.userId
      ) {
        next.owner = {
          userId: def.owner.userId,
          chatId: def.owner.chatId,
          name: def.owner.name,
          threadId: binding.threadId,
        };
        if (binding.autonomyPaused !== undefined) next.autonomyPaused = binding.autonomyPaused;
      }
      saved = structuredClone(binding);
    }, { sync: "none" });
    return saved;
  }

  async removeBinding(botId: number, chatId: number, messageThreadId: number | null): Promise<boolean> {
    let removed = false;
    await this.#update((next) => {
      ensureV5Structures(next, new Date().toISOString());
      const key = telegramBindingKey(botId, chatId, messageThreadId);
      const before = next.bindings!.length;
      next.bindings = next.bindings!.filter((b) => b.key !== key);
      removed = next.bindings.length < before;
    }, { sync: "none" });
    return removed;
  }

  update(change: (data: TelegramData) => void): Promise<void> {
    return this.#update(change, { sync: "top-to-default" });
  }

  #update(change: (data: TelegramData) => void, options: { sync: "top-to-default" | "none" }): Promise<void> {
    const operation = this.#tail.then(async () => {
      if (this.#failed) throw new Error("Telegram 保存未确认，已停止接收；请重启后核对，不会自动重做任务。");
      const prev = this.snapshot();
      const next = this.snapshot();
      change(next);
      const needsV5 =
        next.version === 5 ||
        next.accounts !== undefined ||
        next.bindings !== undefined ||
        next.inputs.some((x) => x.botId !== undefined || x.messageThreadId !== undefined) ||
        next.deliveries.some((x) => x.botId !== undefined || x.messageThreadId !== undefined) ||
        next.routes.some((x) => x.botId !== undefined || x.messageThreadId !== undefined);
      if (needsV5) {
        const nowIso = new Date().toISOString();
        next.version = 5;
        if (options.sync === "top-to-default") syncTopToDefault(prev, next, nowIso);
        else {
          if (next.accounts === undefined) next.accounts = [];
          if (next.bindings === undefined) next.bindings = [];
        }
      } else if (next.version === 4 || next.inputs.some((x) => x.threadId !== undefined) ||
        next.deliveries.some((x) => x.keyboard && x.key.startsWith("threads:"))) {
        next.version = 4;
      } else if (next.version === 3 || next.autonomyPaused !== undefined || next.inputs.some((x) => x.steerId || x.forwarded || x.nonText) ||
        next.deliveries.some((x) => x.keyboard && /^(?:proposal|review):/.test(x.key))) {
        next.version = 3;
      } else if (next.deliveries.some((x) => x.parts)) {
        next.version = 2;
      }
      try {
        await this.#retain(next);
      } catch {
        this.#failed = true;
        throw new Error("Telegram 归档保存未确认，已停止接收；既有活动记录与接收位置未改变，请重启后核对。");
      }
      if (!valid(next, this.workspace)) throw new Error("Telegram 记录无效或已满；未丢弃既有记录。");
      const serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) > 16 * 1024 * 1024) throw new Error("Telegram 记录容量已满，未确认新的消息；未丢弃既有记录。");
      if (next.version === 5 && this.#originalRaw !== null && this.#originalVersion !== null && this.#originalVersion < 5) {
        await this.#ensureBackup();
      }
      try {
        await writeAtomic(this.path, serialized);
        this.#data = next;
        if (next.version < 5) {
          this.#originalRaw = Buffer.from(serialized);
          this.#originalVersion = next.version;
        } else {
          this.#originalRaw = null;
          this.#originalVersion = null;
        }
      } catch {
        this.#failed = true;
        throw new Error("Telegram 保存未确认，已停止接收；不会自动重做任务。");
      }
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }
}
