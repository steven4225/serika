import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EXECUTION_RECORD_MAX_TOOLS } from "@serika/assistant";
import type { TelegramStatus } from "../shared/ui-contract.js";
import type { TelegramKeyboard } from "./telegram-gateway.js";

export const TELEGRAM_INPUT_LIMIT = 1024;
export const TELEGRAM_DELIVERY_LIMIT = 2048;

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
  reminderReceipts?: { toolCallId: string; text: string }[];
  state: "received" | "reserved" | "bound" | "finished" | "rejected" | "unknown" | "reviewed";
  runId: string | null;
  taskId: string | null;
  reviewReport?: string;
}

export interface TelegramDelivery {
  key: string;
  chatId: number;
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
  fromRunAt: string;
  sourceKey?: string;
  sourceRunId?: string;
  scanBefore?: { createdAt: string; id: string };
}

export interface TelegramData {
  version: 1 | 2 | 3 | 4;
  workspace: string;
  enabled: boolean;
  botId: number | null;
  offset: number;
  autonomyPaused?: boolean;
  owner: TelegramStatus["owner"];
  inputs: TelegramInbound[];
  deliveries: TelegramDelivery[];
  routes: TelegramTaskRoute[];
}

const archivalInput = (input: TelegramInbound, offset: number) =>
  ["finished", "rejected", "reviewed"].includes(input.state) && input.updateId < offset;
const archivalDelivery = (d: TelegramDelivery) =>
  d.state === "submitted" || d.state === "cancelled" || (d.state === "unknown" && !!d.reviewReport);

export function telegramCapacity(data: TelegramData): NonNullable<TelegramStatus["capacity"]> {
  return {
    inputs: data.inputs.length,
    inputLimit: TELEGRAM_INPUT_LIMIT,
    deliveries: data.deliveries.length,
    deliveryLimit: TELEGRAM_DELIVERY_LIMIT,
    blocked:
      (data.inputs.length >= TELEGRAM_INPUT_LIMIT && !data.inputs.some((x) => archivalInput(x, data.offset))) ||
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
  return [1, 2, 3, 4].includes(data?.version) && data.workspace === workspace && typeof data.enabled === "boolean" &&
    (data.autonomyPaused === undefined || (data.version >= 3 && typeof data.autonomyPaused === "boolean")) &&
    (data.botId === null || pos(data.botId)) && Number.isSafeInteger(data.offset) && data.offset >= 0 &&
    (data.owner === null || (pos(data.owner.userId) && pos(data.owner.chatId) && typeof data.owner.name === "string" && typeof data.owner.threadId === "string" && !!data.owner.threadId)) &&
    Array.isArray(data.inputs) && data.inputs.length <= TELEGRAM_INPUT_LIMIT && uniqueKeys(data.inputs) && data.inputs.every((x) =>
      typeof x.key === "string" && typeof x.text === "string" && x.text.length <= 16_384 && pos(x.updateId + 1) &&
      (x.receivedAt === undefined || (typeof x.receivedAt === "string" && /\+08:00$/.test(x.receivedAt) && Number.isFinite(Date.parse(x.receivedAt)))) &&
      (x.forwarded === undefined || (data.version >= 3 && x.forwarded === true && !x.nonText && !x.callback && !x.steerId && x.taskId === null)) &&
      (x.nonText === undefined || (data.version >= 3 && x.nonText === true && !x.forwarded && !x.callback && !x.steerId && x.threadId === undefined && x.runId === null && x.taskId === null)) &&
      (x.steerId === undefined || (data.version >= 3 && x.steerId === `tg:${x.key}` && typeof x.runId === "string" && !!x.runId)) &&
      (x.threadId === undefined || (data.version >= 4 && typeof x.threadId === "string" && x.threadId.length > 0 && x.threadId.length <= 256 && !x.nonText)) &&
      (x.callback === undefined || (typeof x.callback.id === "string" && x.callback.id.length > 0 && x.callback.id.length <= 256 && pos(x.callback.messageId))) &&
      (x.reminderReceipts === undefined || (Array.isArray(x.reminderReceipts) && x.reminderReceipts.length <= EXECUTION_RECORD_MAX_TOOLS &&
        new Set(x.reminderReceipts.map((r) => r.toolCallId)).size === x.reminderReceipts.length &&
        x.reminderReceipts.every((r) => typeof r.toolCallId === "string" && r.toolCallId.length > 0 && r.toolCallId.length <= 256 && typeof r.text === "string" && r.text.length > 0 && r.text.length <= 12_000))) &&
      ["received", "reserved", "bound", "finished", "rejected", "unknown", "reviewed"].includes(x.state) && (x.runId === null || typeof x.runId === "string") && (x.taskId === null || typeof x.taskId === "string") &&
      (x.reviewReport === undefined || (typeof x.reviewReport === "string" && x.reviewReport.length > 0 && x.reviewReport.length <= 2000))) &&
    Array.isArray(data.deliveries) && data.deliveries.length <= TELEGRAM_DELIVERY_LIMIT && uniqueKeys(data.deliveries) && data.deliveries.every((x) =>
      typeof x.key === "string" && pos(x.chatId) && typeof x.text === "string" && x.text.length <= 32_768 &&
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
      pos(x.chatId) && pos(x.userId) && x.chatId === data.owner?.chatId && x.userId === data.owner?.userId &&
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

async function writeAtomic(path: string, content: string) {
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

export class TelegramStore {
  #data!: TelegramData;
  #tail: Promise<unknown> = Promise.resolve();
  #failed = false;
  constructor(readonly path: string, readonly workspace: string) {}

  async load() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await assertPrivate(dirname(this.path), true, "Telegram 状态目录权限不安全");
    try {
      await assertPrivate(this.path, false, "Telegram 状态权限或大小无效", 16 * 1024 * 1024);
      this.#data = JSON.parse(await readFile(this.path, "utf8")) as TelegramData;
      if (this.#data.routes === undefined) this.#data.routes = [];
      if (!valid(this.#data, this.workspace)) throw new Error("Telegram 状态无效，不会重新绑定或猜测执行结果");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.#data = { version: 1, workspace: this.workspace, enabled: false, botId: null, offset: 0, owner: null, inputs: [], deliveries: [], routes: [] };
    }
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
    next.inputs = await archiveBatch("inputs", next.inputs, TELEGRAM_INPUT_LIMIT, 128, (x) => archivalInput(x, next.offset));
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

  update(change: (data: TelegramData) => void): Promise<void> {
    const operation = this.#tail.then(async () => {
      if (this.#failed) throw new Error("Telegram 保存未确认，已停止接收；请重启后核对，不会自动重做任务。");
      const next = this.snapshot();
      change(next);
      if (next.version === 4 || next.inputs.some((x) => x.threadId !== undefined) ||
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
      try {
        await writeAtomic(this.path, serialized);
        this.#data = next;
      } catch {
        this.#failed = true;
        throw new Error("Telegram 保存未确认，已停止接收；不会自动重做任务。");
      }
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }
}
