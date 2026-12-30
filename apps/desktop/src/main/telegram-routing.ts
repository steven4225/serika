import { createHash, randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type {
  PendingHerdrSelection,
  SelectHerdrTargetInput,
  WorkTask,
} from "@serika/assistant";
import type {
  AppInfo,
  DirectoryAuthorization,
  DirectorySettingsInput,
  PendingApproval,
  TelegramStatus,
} from "../shared/ui-contract.js";
import {
  TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE,
  stripApprovalPrompt,
  telegramBoundedText,
  type TelegramKeyboard,
} from "./telegram-api.js";
import type {
  TelegramData,
  TelegramDelivery,
  TelegramInbound,
} from "./telegram-store.js";

export { TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE } from "./telegram-api.js";

export const isControlDelivery = (key: string) => /^(?:approval|selection|directory|proposal|review|threads|task_paused):/.test(key);
export const isTransientKeyboardKey = (key: string) => /^(?:selection|result|task_paused):/.test(key);
export const WORK_TASK_PERMIT_TTL_MS = 30 * 60_000;
export const shortCode = () => randomBytes(5).toString("hex").toUpperCase();
export const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const isPosInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
export const approvalPreview = (v: PendingApproval) =>
  !v.preview ? JSON.stringify(v.input) : stripApprovalPrompt(v.preview);
export const approvalHash = (v: PendingApproval) => sha256([v.approvalId, v.toolCallId, v.toolName, v.input, v.herdr ?? null]);
export const CALLBACK_COMMANDS: Record<string, string> = {
  allow: "允许",
  deny: "拒绝",
  task_start: "开始",
  task_cancel: "取消任务",
  ack_unknown: "继续",
  task_accept: "验收",
  task_return: "退回",
  task_resume: "继续任务",
};

export interface OwnerPermitBase {
  expires: number;
  userId: number;
  chatId: number;
  threadId: string;
}

export function createOwnerPermit<T extends Record<string, unknown>>(params: {
  owner: NonNullable<TelegramStatus["owner"]>;
  threadId: string;
  now: number;
  extra: T;
  ttlMs?: number;
}) {
  return {
    code: shortCode(),
    chatId: params.owner.chatId,
    userId: params.owner.userId,
    threadId: params.threadId,
    expires: params.now + (params.ttlMs ?? 5 * 60_000),
    ...params.extra,
  };
}

export function ownerMatchesPermit(params: {
  owner: TelegramStatus["owner"];
  permit: OwnerPermitBase | undefined;
  activeThreadId: string;
  now: number;
  requireIdle?: boolean;
  isIdle?: boolean;
}): boolean {
  const { owner, permit, activeThreadId, now, requireIdle = false, isIdle = false } = params;
  return !!permit && !!owner && permit.expires > now && owner.userId === permit.userId && owner.chatId === permit.chatId &&
    activeThreadId === permit.threadId && (!requireIdle || isIdle);
}

export function isValidCallbackCard(
  deliveries: readonly TelegramDelivery[],
  input: TelegramInbound,
  deliveryKey: string,
): boolean {
  if (!input.callback) return true;
  const card = deliveries.find((x) => x.key === deliveryKey);
  return card?.state === "submitted" && card.messageId === input.callback.messageId;
}

export interface WorkTaskCardPermit {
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

export interface PendingTaskReturn {
  taskId: string;
  expectedRevision: number;
  ownerId: number;
  chatId: number;
  threadId: string;
  expiresAt: number;
}

export function formatWorkTaskCardText(task: WorkTask, mode: "accept" | "paused", code: string, fallbackText?: string): string {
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
