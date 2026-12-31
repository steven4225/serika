import { setTimeout as delay } from "node:timers/promises";
import {
  MODEL_TIME_ZONE,
  formatCapabilityStatus,
  formatLocalTaskTime,
  isSilentTaskCompletion,
  userWaitLabel,
  validateChatAttachments,
  workTaskPhase,
  type ChatAttachment,
  type SavedTaskArrangement,
  type TaskListInput,
  type TelegramAutonomyGrant,
} from "@serika/assistant";
import {
  humanFacingTitle,
  type PendingApproval,
  type TelegramAccountStatus,
  type TelegramBindingRunState,
  type TelegramBindingStatus,
  type TelegramStatus,
  type TelegramTopicUnbindInput,
} from "../shared/ui-contract.js";
import { recentThreads, threadTitle } from "../shared/thread-list.js";
import type { DesktopRuntime } from "./desktop-runtime.js";
import {
  CHAT_ATTACHMENT_IMAGE_BYTES,
  PNG_MAGIC,
  TelegramApiError,
  classifyInboundMedia,
  telegramApprovalText,
  telegramBoundedText,
  telegramParts,
  telegramRunResult,
  toolAction,
  type InboundMedia,
  type TelegramApi,
  type TelegramKeyboard,
  type TelegramUpdate,
} from "./telegram-api.js";
import {
  CALLBACK_COMMANDS,
  TelegramDirectoryAuthorization,
  TelegramHerdrSelection,
  WORK_TASK_PERMIT_TTL_MS,
  approvalHash,
  approvalPreview,
  createOwnerPermit,
  extractTopicTitleHint,
  formatWorkTaskCardText,
  isControlDelivery,
  isForumTopicServiceMessage,
  isPosInt,
  isTransientKeyboardKey,
  isValidCallbackCard,
  ownerMatchesPermit,
  shortCode,
  type PendingTaskReturn,
  type TelegramAccountConfig,
  type WorkTaskCardPermit,
} from "./telegram-routing.js";
import {
  TelegramStore,
  telegramBindingKey,
  telegramCapacity,
  type TelegramData,
  type TelegramDelivery,
  type TelegramInbound,
  type TelegramTaskRoute,
} from "./telegram-store.js";

export {
  TELEGRAM_DIRECTORY_AUTHORIZATION_USAGE,
  TelegramApiError,
  createTelegramApi,
  telegramApprovalText,
  telegramBoundedText,
  telegramParts,
  telegramRunResult,
  type TelegramApi,
  type TelegramKeyboard,
  type TelegramUpdate,
} from "./telegram-api.js";
export {
  TelegramDirectoryAuthorization,
  TelegramHerdrSelection,
  resolveTelegramAccountConfigs,
  type TelegramAccountConfig,
} from "./telegram-routing.js";

const TYPING_THROTTLE_MS = 4500;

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
> & Partial<Pick<
  DesktopRuntime,
  | "channelCanStartRun"
  | "isWorkspaceIdle"
  | "channelConfirm"
  | "channelCancel"
  | "channelSteer"
  | "channelSelectHerdrTarget"
  | "clearUnknownLockForRun"
  | "channelCreateThreadForBinding"
  | "channelTelegramAutonomyForBinding"
>>;

const TELEGRAM_COMMANDS = [
  { command: "new", description: "新建对话（可接内容直接发送）" },
  { command: "threads", description: "查看并切换最近对话" },
  { command: "where", description: "查看当前所在对话" },
  { command: "confirm", description: "刷新当前待确认操作" },
  { command: "capabilities", description: "查看当前能力与权限状态" },
  { command: "help", description: "查看可用指令说明" },
] as const;

interface AccountRuntime {
  accountId: string;
  tokenEnvKey: string;
  api: TelegramApi | undefined;
  configError: string | null;
  connection: TelegramStatus["connection"];
  botId: number | null;
  botUsername: string | null;
  hasTopicsEnabled: boolean;
  error: string | null;
  deliveryError: string | null;
  pairing: TelegramStatus["pairing"];
  abort: AbortController | undefined;
  poll: Promise<void> | undefined;
  starting: Promise<void> | undefined;
  sending: Promise<void> | undefined;
  settings: boolean;
  lastTypingByBinding: Map<string, number>;
  topicTitleHints: Map<number, string>;
}

interface ApprovalPermit {
  code: string;
  runId: string;
  threadId: string;
  userId: number;
  chatId: number;
  botId?: number | undefined;
  messageThreadId?: number | null | undefined;
  hash: string;
  approvalId: string;
  expires: number;
}

interface TaskProposalPermit {
  code: string;
  goal: string;
  chatId: number;
  userId: number;
  botId?: number | undefined;
  messageThreadId?: number | null | undefined;
  threadId: string;
  expires: number;
}

interface UnknownReviewPermit {
  code: string;
  keys: string[];
  chatId: number;
  userId: number;
  botId?: number | undefined;
  messageThreadId?: number | null | undefined;
  threadId: string;
  expires: number;
}

interface ThreadSelectionPermit {
  code: string;
  items: { threadId: string; title: string }[];
  chatId: number;
  userId: number;
  botId?: number | undefined;
  messageThreadId?: number | null | undefined;
  threadId: string;
  expires: number;
}

interface BindingContext {
  account: AccountRuntime;
  bindingKey: string;
  botId: number | null;
  chatId: number;
  messageThreadId: number | null;
  owner: NonNullable<TelegramStatus["owner"]>;
  threadId: string;
}

function ownerFromAccount(
  data: TelegramData,
  account: AccountRuntime,
): NonNullable<TelegramStatus["owner"]> | null {
  if (account.accountId === "default") return data.owner;
  const saved = data.accounts?.find((a) => a.accountId === account.accountId);
  if (!saved?.owner) return null;
  const botId = saved.botId ?? account.botId;
  const mainBinding = botId !== null
    ? data.bindings?.find((b) => b.botId === botId && b.chatId === saved.owner!.chatId && b.messageThreadId === null)
    : undefined;
  if (!mainBinding) return null;
  return { ...saved.owner, threadId: mainBinding.threadId };
}

function accountEnabled(data: TelegramData, account: AccountRuntime): boolean {
  if (account.accountId === "default") return data.enabled;
  return data.accounts?.find((a) => a.accountId === account.accountId)?.enabled === true;
}

function accountOffset(data: TelegramData, account: AccountRuntime): number {
  if (account.accountId === "default") return data.offset;
  return data.accounts?.find((a) => a.accountId === account.accountId)?.offset ?? 0;
}

function accountSavedBotId(data: TelegramData, account: AccountRuntime): number | null {
  if (account.accountId === "default") return data.botId;
  return data.accounts?.find((a) => a.accountId === account.accountId)?.botId ?? null;
}

export class TelegramGateway {
  readonly #accounts = new Map<string, AccountRuntime>();
  readonly #isMultiAccountMode: boolean;
  readonly #herdrSelections = new Map<string, TelegramHerdrSelection>();
  readonly #directoryAuthorization: TelegramDirectoryAuthorization;
  readonly #approvals = new Map<string, ApprovalPermit>();
  readonly #taskProposals = new Map<string, TaskProposalPermit>();
  readonly #unknownReviews = new Map<string, UnknownReviewPermit>();
  readonly #threadSelections = new Map<string, ThreadSelectionPermit>();
  readonly #workTaskPermits = new Map<string, WorkTaskCardPermit & { bindingKey: string }>();
  readonly #pendingTaskReturns = new Map<string, PendingTaskReturn>();
  readonly #activeKeyByBinding = new Map<string, string>();
  readonly #activeKeyByThread = new Map<string, string>();
  readonly #creatingBindings = new Map<string, Promise<string>>();
  readonly #threadTitles = new Map<string, string>();
  readonly #switchNoticeByInputKey = new Map<string, string>();
  readonly #transientKeyboards = new Map<string, TelegramKeyboard>();
  readonly #pausingBindings = new Set<string>();
  #scanning: Promise<void> | undefined;
  #events: Promise<void> = Promise.resolve();
  #remove: () => void;
  #pausing = false;

  get autonomyPaused() {
    return this.#pausing || this.store.snapshot().autonomyPaused === true;
  }

  async setAutonomyPaused(paused: boolean) {
    if (paused) this.#pausing = true;
    try {
      await this.store.update((data) => {
        data.autonomyPaused = paused;
      });
    } finally {
      this.#pausing = false;
    }
  }

  async #setBindingAutonomyPaused(ctx: BindingContext, paused: boolean) {
    const isDefaultMain = ctx.account.accountId === "default" && ctx.messageThreadId === null;
    if (paused) {
      this.#pausingBindings.add(ctx.bindingKey);
      if (isDefaultMain) this.#pausing = true;
    }
    try {
      if (isDefaultMain) {
        await this.store.update((data) => {
          data.autonomyPaused = paused;
          const binding = ctx.botId !== null
            ? data.bindings?.find((b) => b.key === telegramBindingKey(ctx.botId!, ctx.chatId, null))
            : undefined;
          if (binding) {
            binding.autonomyPaused = paused;
            binding.updatedAt = new Date(this.now()).toISOString();
          }
        });
      } else if (ctx.botId !== null) {
        const existing = this.store.getBinding(ctx.botId, ctx.chatId, ctx.messageThreadId);
        await this.store.upsertBinding({
          botId: ctx.botId,
          userId: ctx.owner.userId,
          chatId: ctx.chatId,
          messageThreadId: ctx.messageThreadId,
          threadId: existing?.threadId ?? ctx.threadId,
          ...(existing?.title !== undefined ? { title: existing.title } : {}),
          autonomyPaused: paused,
          ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
        });
      }
    } finally {
      this.#pausingBindings.delete(ctx.bindingKey);
      if (isDefaultMain) this.#pausing = false;
    }
  }

  #isBindingPaused(bindingKey: string, data: TelegramData, botId: number | null, chatId: number, messageThreadId: number | null, isDefaultMain: boolean): boolean {
    if (this.#pausingBindings.has(bindingKey)) return true;
    if (isDefaultMain && (this.#pausing || data.autonomyPaused === true)) return true;
    if (botId !== null) {
      const binding = data.bindings?.find((b) => b.key === telegramBindingKey(botId, chatId, messageThreadId));
      if (binding?.autonomyPaused === true) return true;
    }
    return false;
  }

  constructor(
    private host: Host,
    readonly store: TelegramStore,
    apiOrAccounts: TelegramApi | readonly TelegramAccountConfig[] | undefined,
    private now = Date.now,
  ) {
    if (Array.isArray(apiOrAccounts)) {
      const configs = apiOrAccounts.length > 0
        ? apiOrAccounts
        : [{ accountId: "default", tokenEnvKey: "TELEGRAM_BOT_TOKEN" }];
      this.#isMultiAccountMode = configs.length > 1 || configs.some((c) => c.accountId !== "default");
      for (const config of configs) {
        this.#accounts.set(config.accountId, {
          accountId: config.accountId,
          tokenEnvKey: config.tokenEnvKey,
          api: config.api,
          configError: config.configError ?? null,
          connection: "disabled",
          botId: accountSavedBotId(store.snapshot(), { accountId: config.accountId } as AccountRuntime),
          botUsername: null,
          hasTopicsEnabled: false,
          error: config.configError ?? null,
          deliveryError: null,
          pairing: null,
          abort: undefined,
          poll: undefined,
          starting: undefined,
          sending: undefined,
          settings: false,
          lastTypingByBinding: new Map(),
          topicTitleHints: new Map(),
        });
      }
    } else {
      const singleApi = apiOrAccounts as TelegramApi | undefined;
      this.#isMultiAccountMode = false;
      this.#accounts.set("default", {
        accountId: "default",
        tokenEnvKey: "TELEGRAM_BOT_TOKEN",
        api: singleApi,
        configError: null,
        connection: "disabled",
        botId: store.snapshot().botId,
        botUsername: null,
        hasTopicsEnabled: false,
        error: null,
        deliveryError: null,
        pairing: null,
        abort: undefined,
        poll: undefined,
        starting: undefined,
        sending: undefined,
        settings: false,
        lastTypingByBinding: new Map(),
        topicTitleHints: new Map(),
      });
    }

    this.#directoryAuthorization = new TelegramDirectoryAuthorization({
      current: () => {
        const defaultAcct = this.#primaryAccount();
        const data = this.store.snapshot();
        const owner = ownerFromAccount(data, defaultAcct);
        const current = this.host.channelSnapshot();
        const idle = this.host.isWorkspaceIdle ? this.host.isWorkspaceIdle() : current.snapshot.state.kind === "idle";
        return {
          data: {
            enabled: accountEnabled(data, defaultAcct),
            botId: defaultAcct.botId ?? accountSavedBotId(data, defaultAcct),
            owner,
            deliveries: data.deliveries,
          },
          info: current.info,
          idle,
          messageThreadId: null,
        };
      },
      now: this.now,
      save: (input) => this.host.setAuthorizedDirectories(input),
      send: (key, chatId, text, keyboard, target) =>
        this.#reply(key, chatId, text, keyboard, target),
    });

    this.#remove = host.channelSubscribe((message, msgThreadId) => {
      if (message.type === "approval-cleared") {
        let cleared = false;
        for (const [bKey, permit] of this.#approvals) {
          if (permit.approvalId === message.approvalId && (msgThreadId === undefined || msgThreadId === permit.threadId)) {
            this.#approvals.delete(bKey);
            cleared = true;
          }
        }
        if (cleared) this.#queue(() => this.#discardStaleApprovals());
      }
      if (message.type === "herdr-selection-cleared") {
        let cleared = false;
        for (const [bKey, sel] of this.#herdrSelections) {
          const running = this.#ownedRunningForBinding(bKey);
          if (msgThreadId === undefined || msgThreadId === running?.threadId) {
            sel.clear(message.selectionId);
            cleared = true;
          }
        }
        if (cleared) this.#queue(() => this.#discardStaleApprovals());
      }

      const snap = this.store.snapshot();
      const matchedSources = this.#activeSourcesForThread(snap, msgThreadId);
      for (const { source, ctx } of matchedSources) {
        if (!source.runId || !accountEnabled(snap, ctx.account)) continue;
        if (message.type === "shell-progress" && message.phase === "primary" && message.runId === source.runId) {
          this.#sendTyping(ctx.account, ctx.chatId, ctx.messageThreadId);
        }
        if (message.type === "event" && message.phase === "primary" && message.event.runId === source.runId) {
          const event = message.event;
          if (event.type === "tool.call.started") {
            this.#sendTyping(ctx.account, ctx.chatId, ctx.messageThreadId);
          }
          if (event.type === "run.steer.not_applied") {
            const correction = snap.inputs.find((item) => item.runId === source.runId && item.steerId === event.data.id);
            if (correction) {
              this.#queue(async () => {
                await this.#reply(
                  `input:${correction.key}`,
                  ctx.chatId,
                  "本轮未应用这条补充；请查看桌面执行记录。",
                  undefined,
                  this.#deliveryTarget(ctx),
                );
              });
            }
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
            if (this.#ownedRunningForBinding(ctx.bindingKey)?.source.runId === source.runId) {
              await this.#herdrSelectionFor(ctx).publish(message.selection.selectionId);
            }
          });
        }
        if (message.type === "approval") {
          this.#queue(async () => {
            await this.#publishApproval(ctx, source, message.approval);
          });
        }
        if (message.type === "result" && message.phase === "primary" && message.result.runId === source.runId) {
          this.#approvals.delete(ctx.bindingKey);
          this.#herdrSelections.get(ctx.bindingKey)?.clear();
          this.#queue(() => this.#finish(source, message.result.text));
        }
      }
    });
  }

  #primaryAccount(): AccountRuntime {
    return this.#accounts.get("default") ?? this.#accounts.values().next().value!;
  }

  #accountForBotId(botId: number | undefined): AccountRuntime | undefined {
    if (botId === undefined) return this.#primaryAccount();
    for (const account of this.#accounts.values()) {
      if (account.botId === botId) return account;
    }
    const snap = this.store.snapshot();
    const saved = snap.accounts?.find((a) => a.botId === botId);
    if (saved) return this.#accounts.get(saved.accountId);
    if (snap.botId === botId) return this.#accounts.get("default");
    return undefined;
  }

  #bindingKeyFor(account: AccountRuntime, botId: number | null, chatId: number, messageThreadId: number | null): string {
    return botId !== null ? telegramBindingKey(botId, chatId, messageThreadId) : `${account.accountId}:${chatId}:${messageThreadId ?? "main"}`;
  }

  #deliveryTarget(ctx: Pick<BindingContext, "botId" | "messageThreadId">): { botId?: number; messageThreadId?: number | null } | undefined {
    if (this.#isMultiAccountMode || this.store.snapshot().version === 5 || ctx.messageThreadId !== null) {
      return {
        ...(ctx.botId !== null ? { botId: ctx.botId } : {}),
        messageThreadId: ctx.messageThreadId,
      };
    }
    return undefined;
  }

  #useV5Fields(account: AccountRuntime, messageThreadId: number | null): boolean {
    return this.#isMultiAccountMode || account.accountId !== "default" || messageThreadId !== null || this.store.snapshot().version === 5;
  }

  #inboundKey(account: AccountRuntime, chatId: number, messageId: number): string {
    return account.accountId === "default" ? `${chatId}:${messageId}` : `${account.accountId}:${chatId}:${messageId}`;
  }

  #callbackKey(account: AccountRuntime, callbackId: string): string {
    return account.accountId === "default" ? `callback:${callbackId}` : `callback:${account.accountId}:${callbackId}`;
  }

  #defaultBindingContext(data = this.store.snapshot()): BindingContext | undefined {
    const account = this.#primaryAccount();
    const owner = ownerFromAccount(data, account);
    if (!owner) return undefined;
    const botId = account.botId ?? accountSavedBotId(data, account);
    return {
      account,
      bindingKey: this.#bindingKeyFor(account, botId, owner.chatId, null),
      botId,
      chatId: owner.chatId,
      messageThreadId: null,
      owner,
      threadId: owner.threadId,
    };
  }

  #resolveContextForSource(data: TelegramData, source: TelegramInbound): BindingContext | undefined {
    const account = this.#accountForBotId(source.botId) ?? this.#primaryAccount();
    const owner = ownerFromAccount(data, account);
    if (!owner) return undefined;
    const botId = source.botId ?? account.botId ?? accountSavedBotId(data, account);
    const messageThreadId = source.messageThreadId ?? null;
    const savedBinding = botId !== null ? data.bindings?.find((b) => b.key === telegramBindingKey(botId, owner.chatId, messageThreadId)) : undefined;
    const threadId = source.threadId ?? savedBinding?.threadId ?? (messageThreadId === null ? owner.threadId : undefined);
    if (!threadId) return undefined;
    return {
      account,
      bindingKey: this.#bindingKeyFor(account, botId, owner.chatId, messageThreadId),
      botId,
      chatId: owner.chatId,
      messageThreadId,
      owner,
      threadId,
    };
  }

  #activeSourcesForThread(snap: TelegramData, msgThreadId?: string): { source: TelegramInbound; ctx: BindingContext }[] {
    if (msgThreadId !== undefined) {
      const key = this.#activeKeyByThread.get(msgThreadId);
      if (!key) return [];
      const source = snap.inputs.find((item) => item.key === key);
      const ctx = source ? this.#resolveContextForSource(snap, source) : undefined;
      return source && ctx ? [{ source, ctx }] : [];
    }
    const list: { source: TelegramInbound; ctx: BindingContext }[] = [];
    for (const key of this.#activeKeyByBinding.values()) {
      const source = snap.inputs.find((item) => item.key === key);
      const ctx = source ? this.#resolveContextForSource(snap, source) : undefined;
      if (source && ctx) list.push({ source, ctx });
    }
    return list;
  }

  #dirContextFor(ctx: BindingContext) {
    const data = this.store.snapshot();
    const current = this.host.channelSnapshot(ctx.threadId);
    const idle = this.host.isWorkspaceIdle ? this.host.isWorkspaceIdle() : current.snapshot.state.kind === "idle";
    return {
      data: {
        enabled: accountEnabled(data, ctx.account),
        botId: ctx.botId,
        owner: { ...ctx.owner, threadId: ctx.threadId },
        deliveries: data.deliveries,
      },
      info: current.info,
      idle,
      messageThreadId: ctx.messageThreadId,
    };
  }

  #herdrSelectionFor(ctx: BindingContext): TelegramHerdrSelection {
    let instance = this.#herdrSelections.get(ctx.bindingKey);
    if (!instance) {
      instance = new TelegramHerdrSelection({
        current: () => {
          const running = this.#ownedRunningForBinding(ctx.bindingKey);
          const selection = running?.current.snapshot.pendingHerdrSelection;
          if (!running || !selection) return undefined;
          return {
            runId: running.source.runId!,
            owner: { userId: running.ctx.owner.userId, chatId: running.ctx.chatId, threadId: running.threadId },
            selection,
            ...(running.ctx.botId !== null ? { botId: running.ctx.botId } : {}),
            messageThreadId: running.ctx.messageThreadId,
          };
        },
        now: this.now,
        choose: (input) => {
          const running = this.#ownedRunningForBinding(ctx.bindingKey);
          return running && this.host.channelSelectHerdrTarget
            ? this.host.channelSelectHerdrTarget(running.threadId, input)
            : this.host.current.selectHerdrTarget(input);
        },
        send: (key, chatId, text, keyboard, target) => this.#reply(key, chatId, text, keyboard, target ?? this.#deliveryTarget(ctx)),
      });
      this.#herdrSelections.set(ctx.bindingKey, instance);
    }
    return instance;
  }

  #queue(action: () => Promise<void>) {
    this.#events = this.#events.then(action).catch(() => {
      this.#primaryAccount().error = "Telegram 记录或投递未确认；请查看连接状态和桌面回执，不会重做执行。";
    });
  }

  #sendTyping(account: AccountRuntime, chatId: number, messageThreadId: number | null, force = false) {
    if (!account.api?.sendAction || !account.abort || account.abort.signal.aborted) return;
    const key = `${chatId}:${messageThreadId ?? "main"}`;
    const now = this.now();
    if (!force && now - (account.lastTypingByBinding.get(key) ?? 0) < TYPING_THROTTLE_MS) return;
    account.lastTypingByBinding.set(key, now);
    void account.api.sendAction(chatId, "typing", account.abort.signal, messageThreadId ?? undefined).catch(() => undefined);
  }

  #setInputState(key: string, state: TelegramInbound["state"]) {
    return this.store.update((data) => {
      const target = data.inputs.find((x) => x.key === key);
      if (target) target.state = state;
    });
  }

  #setActiveInput(bindingKey: string, threadId: string, inputKey: string) {
    this.#activeKeyByBinding.set(bindingKey, inputKey);
    this.#activeKeyByThread.set(threadId, inputKey);
  }

  #clearActiveInput(bindingKey: string, threadId: string, inputKey: string) {
    if (this.#activeKeyByBinding.get(bindingKey) === inputKey) this.#activeKeyByBinding.delete(bindingKey);
    if (this.#activeKeyByThread.get(threadId) === inputKey) this.#activeKeyByThread.delete(threadId);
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

  #activeThreadId(ctx?: BindingContext) {
    if (ctx) return ctx.threadId;
    return this.#defaultBindingContext()?.threadId ?? this.host.channelSnapshot().info.threadId;
  }

  #isThreadIdle(threadId = this.#activeThreadId(), bindingKey?: string) {
    if (bindingKey && this.#activeKeyByBinding.has(bindingKey)) return false;
    if (!bindingKey && this.#activeKeyByThread.has(threadId)) return false;
    return this.host.channelSnapshot(threadId).snapshot.state.kind === "idle";
  }

  #inputMatchesBinding(item: TelegramInbound, ctx: BindingContext, data: TelegramData): boolean {
    if (item.threadId !== undefined) return item.threadId === ctx.threadId;
    const itemBotId = item.botId ?? data.botId;
    const itemTopic = item.messageThreadId ?? null;
    return itemBotId === ctx.botId && itemTopic === ctx.messageThreadId;
  }

  #unknownInputsForBinding(data: TelegramData, ctx: BindingContext): TelegramInbound[] {
    return data.inputs.filter((x) => x.state === "unknown" && this.#inputMatchesBinding(x, ctx, data));
  }

  async applyNaturalThreadSwitch(sourceThreadId: string, targetThreadId: string, runId?: string): Promise<void> {
    const threads = await this.refreshThreadTitles();
    const target = threads?.find((item) => item.threadId === targetThreadId);
    if (!target || target.error) throw new Error("目标对话在当前工作区不可用或记录损坏，未切换对话。");
    await this.host.channelSelectThread(targetThreadId);
    const snap = this.store.snapshot();
    const matchedInput = runId ? snap.inputs.find((item) => item.runId === runId && !item.steerId) : undefined;
    const sourceCtx = matchedInput ? this.#resolveContextForSource(snap, matchedInput) : undefined;
    await this.store.update((data) => {
      if (sourceCtx) {
        if (sourceCtx.account.accountId === "default" && sourceCtx.messageThreadId === null && data.owner) {
          data.owner.threadId = targetThreadId;
        }
        const binding = sourceCtx.botId !== null
          ? data.bindings?.find((b) => b.key === telegramBindingKey(sourceCtx.botId!, sourceCtx.chatId, sourceCtx.messageThreadId))
          : undefined;
        if (binding) {
          binding.threadId = targetThreadId;
          binding.updatedAt = new Date(this.now()).toISOString();
        }
      } else {
        if (data.owner && data.owner.threadId === sourceThreadId) data.owner.threadId = targetThreadId;
        for (const binding of data.bindings ?? []) {
          if (binding.threadId === sourceThreadId && binding.chatId === data.owner?.chatId && binding.botId === data.botId) {
            binding.threadId = targetThreadId;
          }
        }
      }
    });
    if (sourceCtx) this.#clearBindingPermits(sourceCtx.bindingKey);
    else this.#clearAllThreadScopedPermits();
    await this.#discardStaleApprovals();
  }

  #clearBindingPermits(bindingKey: string) {
    this.#approvals.delete(bindingKey);
    this.#taskProposals.delete(bindingKey);
    this.#unknownReviews.delete(bindingKey);
    this.#threadSelections.delete(bindingKey);
    this.#pendingTaskReturns.delete(bindingKey);
    this.#herdrSelections.get(bindingKey)?.clear();
    for (const [code, permit] of this.#workTaskPermits) {
      if (permit.bindingKey === bindingKey) {
        this.#transientKeyboards.delete(permit.deliveryKey);
        this.#workTaskPermits.delete(code);
      }
    }
  }

  #clearAllThreadScopedPermits() {
    this.#approvals.clear();
    this.#taskProposals.clear();
    this.#unknownReviews.clear();
    this.#threadSelections.clear();
    this.#pendingTaskReturns.clear();
    for (const sel of this.#herdrSelections.values()) sel.clear();
    this.#workTaskPermits.clear();
  }

  #dropWorkTaskPermitsForTask(taskId: string) {
    for (const [code, permit] of this.#workTaskPermits) {
      if (permit.taskId === taskId) {
        this.#transientKeyboards.delete(permit.deliveryKey);
        this.#workTaskPermits.delete(code);
      }
    }
    for (const [bKey, pending] of this.#pendingTaskReturns) {
      if (pending.taskId === taskId) this.#pendingTaskReturns.delete(bKey);
    }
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
    ctx: BindingContext;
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
    const permit: WorkTaskCardPermit & { bindingKey: string } = {
      code,
      kind: input.kind,
      taskId: input.taskId,
      expectedRevision: input.expectedRevision,
      ownerId: input.ctx.owner.userId,
      chatId: input.ctx.chatId,
      ...(input.ctx.botId !== null ? { botId: input.ctx.botId } : {}),
      messageThreadId: input.ctx.messageThreadId,
      threadId: input.ctx.threadId,
      bindingKey: input.ctx.bindingKey,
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

  #liveWorkTaskPermit(code: string, kind: "accept" | "resume", ctx: BindingContext): (WorkTaskCardPermit & { bindingKey: string }) | undefined {
    const permit = this.#workTaskPermits.get(code.toUpperCase());
    if (!permit) return undefined;
    if (permit.expiresAt <= this.now()) {
      this.#transientKeyboards.delete(permit.deliveryKey);
      this.#workTaskPermits.delete(permit.code);
      return undefined;
    }
    if (
      permit.kind !== kind ||
      permit.bindingKey !== ctx.bindingKey ||
      permit.ownerId !== ctx.owner.userId ||
      permit.chatId !== ctx.chatId ||
      permit.threadId !== ctx.threadId ||
      (permit.messageThreadId ?? null) !== ctx.messageThreadId
    ) {
      return undefined;
    }
    return permit;
  }

  #livePendingTaskReturn(ctx: BindingContext): PendingTaskReturn | undefined {
    const pending = this.#pendingTaskReturns.get(ctx.bindingKey);
    if (!pending) return undefined;
    if (pending.expiresAt <= this.now()) {
      this.#pendingTaskReturns.delete(ctx.bindingKey);
      return undefined;
    }
    if (
      pending.ownerId !== ctx.owner.userId ||
      pending.chatId !== ctx.chatId ||
      pending.threadId !== ctx.threadId ||
      (pending.messageThreadId ?? null) !== ctx.messageThreadId
    ) {
      return undefined;
    }
    return pending;
  }

  notifyThreadSwitchFailed(runId: string) {
    this.#queue(async () => {
      const snap = this.store.snapshot();
      const source = snap.inputs.find((item) => item.runId === runId && !item.steerId);
      if (!source) return;
      const ctx = this.#resolveContextForSource(snap, source);
      if (!ctx || !accountEnabled(snap, ctx.account)) return;
      await this.refreshThreadTitles();
      const title = humanFacingTitle(this.#threadTitles.get(ctx.threadId), "当前对话");
      await this.#reply(
        `switch_failed:${source.key}`,
        ctx.chatId,
        `对话切换未完成，当前所在对话：《${title}》。如需切换可发送 /threads 或 /new。`,
        undefined,
        this.#deliveryTarget(ctx),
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
    return this.autonomyBindingFor()?.grant ?? null;
  }

  autonomyBindingFor(target?: { botId?: number | undefined; chatId?: number | undefined; messageThreadId?: number | null | undefined }): {
    grant: TelegramAutonomyGrant;
    isDefaultAccount: boolean;
    paused: boolean;
    threadId: string;
    ownerThreadId: string;
  } | null {
    const data = this.store.snapshot();
    if (target?.botId === undefined && target?.messageThreadId === undefined) {
      const account = this.#primaryAccount();
      const owner = ownerFromAccount(data, account);
      const botId = account.botId ?? accountSavedBotId(data, account);
      const directory = this.host.channelSnapshot(owner?.threadId).info.projectDirectory;
      if (!owner || !botId || !directory) return null;
      const isDefaultAccount = account.accountId === "default";
      const bindingKey = this.#bindingKeyFor(account, botId, owner.chatId, null);
      const paused = this.#isBindingPaused(bindingKey, data, botId, owner.chatId, null, isDefaultAccount);
      return {
        grant: { directory, botId, userId: owner.userId, chatId: owner.chatId, messageThreadId: null },
        isDefaultAccount,
        paused,
        threadId: owner.threadId,
        ownerThreadId: owner.threadId,
      };
    }
    const rawBotId = target.botId ?? (this.#primaryAccount().botId ?? accountSavedBotId(data, this.#primaryAccount()));
    if (!isPosInt(rawBotId)) return null;
    const messageThreadId = target.messageThreadId ?? null;
    if (messageThreadId !== null && !isPosInt(messageThreadId)) return null;
    const account = this.#accountForBotId(rawBotId);
    if (!account) return null;
    const owner = ownerFromAccount(data, account);
    if (!owner) return null;
    if (target.chatId !== undefined && target.chatId !== owner.chatId) return null;
    const bindingKey = telegramBindingKey(rawBotId, owner.chatId, messageThreadId);
    const binding = data.bindings?.find((b) => b.key === bindingKey);
    if (messageThreadId !== null && !binding) return null;
    const threadId = binding?.threadId ?? owner.threadId;
    const directory = this.host.channelSnapshot(threadId).info.projectDirectory;
    if (!directory) return null;
    const isDefaultAccount = account.accountId === "default" && messageThreadId === null;
    const paused = this.#isBindingPaused(bindingKey, data, rawBotId, owner.chatId, messageThreadId, isDefaultAccount);
    return {
      grant: {
        directory,
        botId: rawBotId,
        userId: binding?.userId ?? owner.userId,
        chatId: owner.chatId,
        messageThreadId,
      },
      isDefaultAccount,
      paused,
      threadId,
      ownerThreadId: owner.threadId,
    };
  }

  async clearBindingAutonomyPaused(target: { botId: number; chatId: number; messageThreadId: number | null }) {
    const account = this.#accountForBotId(target.botId);
    if (!account) return;
    const data = this.store.snapshot();
    const owner = ownerFromAccount(data, account);
    if (!owner || owner.chatId !== target.chatId) return;
    const bindingKey = telegramBindingKey(target.botId, target.chatId, target.messageThreadId);
    const binding = data.bindings?.find((b) => b.key === bindingKey);
    await this.#setBindingAutonomyPaused({
      account,
      bindingKey,
      botId: target.botId,
      chatId: target.chatId,
      messageThreadId: target.messageThreadId,
      owner,
      threadId: binding?.threadId ?? owner.threadId,
    }, false);
  }

  assertTopicUnbindable(input: TelegramTopicUnbindInput) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      !isPosInt(input.botId) || !isPosInt(input.chatId)) {
      throw new Error("Telegram 话题解绑参数无效");
    }
    if (!isPosInt(input.messageThreadId)) {
      throw new Error("主私聊绑定不能解绑；只能解绑具体话题");
    }
    const binding = this.store.getBinding(input.botId, input.chatId, input.messageThreadId);
    if (!binding) throw new Error("未找到该话题绑定，请刷新核对");
    const account = this.#accountForBotId(input.botId);
    const data = this.store.snapshot();
    const owner = account ? ownerFromAccount(data, account) : null;
    if (this.#activeKeyByBinding.has(binding.key) || this.#activeKeyByThread.has(binding.threadId)) {
      throw new Error("该话题当前正在执行或等待确认，请结束后再解绑");
    }
    const snap = this.host.channelSnapshot(binding.threadId).snapshot;
    if (snap.state.kind !== "idle" || snap.pendingApproval !== null || snap.pendingHerdrSelection !== null) {
      throw new Error("该话题当前正在执行或等待确认，请结束后再解绑");
    }
    const ctx: BindingContext = {
      account: account ?? this.#primaryAccount(),
      bindingKey: binding.key,
      botId: binding.botId,
      chatId: binding.chatId,
      messageThreadId: binding.messageThreadId,
      owner: owner ?? { userId: binding.userId, chatId: binding.chatId, name: "", threadId: binding.threadId },
      threadId: binding.threadId,
    };
    const unknowns = this.#unknownInputsForBinding(data, ctx);
    if (unknowns.length > 0) {
      throw new Error("该话题有未知执行结果待核对，请先完成核对后再解绑");
    }
    return { binding, account };
  }

  async completeTopicUnbind(input: TelegramTopicUnbindInput) {
    const { binding, account } = this.assertTopicUnbindable(input);
    this.#clearBindingPermits(binding.key);
    account?.topicTitleHints.delete(input.messageThreadId);
    await this.store.update((data) => {
      if (data.bindings) {
        data.bindings = data.bindings.filter((b) => b.key !== binding.key);
      }
      data.routes = data.routes.filter((r) => {
        const routeBotId = r.botId ?? data.botId;
        return !(routeBotId === input.botId && r.chatId === input.chatId && (r.messageThreadId ?? null) === input.messageThreadId);
      });
      for (const delivery of data.deliveries) {
        const deliveryBotId = delivery.botId ?? data.botId;
        if (deliveryBotId === input.botId && delivery.chatId === input.chatId &&
          (delivery.messageThreadId ?? null) === input.messageThreadId &&
          ["pending", "failed"].includes(delivery.state)) {
          delivery.state = "cancelled";
        }
      }
    });
    await this.#discardStaleApprovals();
  }

  #targetLabel(account: AccountRuntime | undefined, messageThreadId: number | null, topicTitle?: string | null): string {
    const botLabel = account?.botUsername
      ? `@${account.botUsername}`
      : (account && account.accountId !== "default" ? account.accountId : "");
    const scope = messageThreadId !== null
      ? (topicTitle ? `话题「${humanFacingTitle(topicTitle, `#${messageThreadId}`)}」(#${messageThreadId})` : `话题 #${messageThreadId}`)
      : "私聊";
    return botLabel ? `${botLabel} · ${scope}` : scope;
  }

  #bindingAutonomyEnabled(ctx: BindingContext): boolean {
    if (this.host.channelTelegramAutonomyForBinding && ctx.botId !== null) {
      return this.host.channelTelegramAutonomyForBinding({
        botId: ctx.botId,
        userId: ctx.owner.userId,
        chatId: ctx.chatId,
        messageThreadId: ctx.messageThreadId,
        threadId: ctx.threadId,
      }).enabled;
    }
    return ctx.account.accountId === "default" && ctx.messageThreadId === null && this.host.channelTelegramAutonomyEnabled();
  }

  matchesAutonomyGrant(grant: TelegramAutonomyGrant, callerThreadId?: string) {
    const data = this.store.snapshot();
    const activeKey = callerThreadId !== undefined
      ? this.#activeKeyByThread.get(callerThreadId)
      : this.#activeKeyByBinding.values().next().value;
    const active = activeKey ? data.inputs.find((x) => x.key === activeKey) : undefined;
    if (active?.forwarded) return false;
    const ctx = active ? this.#resolveContextForSource(data, active) : this.#defaultBindingContext(data);
    if (!ctx || ctx.botId === null) return false;
    const directory = this.host.channelSnapshot(ctx.threadId).info.projectDirectory;
    if (!directory) return false;
    const isDefaultMain = ctx.account.accountId === "default" && ctx.messageThreadId === null;
    const paused = this.#isBindingPaused(ctx.bindingKey, data, ctx.botId, ctx.chatId, ctx.messageThreadId, isDefaultMain);
    const targetThreadId = active?.threadId ?? ctx.threadId;
    return !paused &&
      directory === grant.directory &&
      ctx.botId === grant.botId &&
      ctx.owner.userId === grant.userId &&
      ctx.chatId === grant.chatId &&
      ctx.messageThreadId === (grant.messageThreadId ?? null) &&
      (grant.threadId === undefined || grant.threadId === targetThreadId);
  }

  status(): TelegramStatus {
    const data = this.store.snapshot();
    const primary = this.#primaryAccount();
    const owner = ownerFromAccount(data, primary);
    const activeId = owner?.threadId ?? this.host.channelSnapshot().info.threadId;
    const activeTitle = humanFacingTitle(this.#threadTitles.get(activeId), "当前对话");
    const unknownInputs = data.inputs.filter((x) => x.state === "unknown");
    const primaryError = primary.error ?? primary.deliveryError;
    let fallbackError: string | null = null;
    if (!primaryError) {
      for (const account of this.#accounts.values()) {
        fallbackError = account.error ?? account.deliveryError;
        if (fallbackError) break;
      }
    }
    const accountOrder = [...this.#accounts.keys()];
    const accounts: TelegramAccountStatus[] = [...this.#accounts.values()].map((account) => {
      const savedOwner = ownerFromAccount(data, account);
      return {
        accountId: account.accountId,
        tokenEnvKey: account.tokenEnvKey,
        tokenConfigured: !!account.api,
        enabled: accountEnabled(data, account),
        connection: account.connection,
        botId: account.botId ?? accountSavedBotId(data, account),
        botUsername: account.botUsername,
        hasTopicsEnabled: account.hasTopicsEnabled,
        owner: savedOwner ? { userId: savedOwner.userId, chatId: savedOwner.chatId, name: savedOwner.name } : null,
        pairing: account.pairing && Date.parse(account.pairing.expiresAt) > this.now() ? structuredClone(account.pairing) : null,
        lastError: account.error ?? account.deliveryError,
      };
    });
    const bindingRows = new Map<string, {
      account: AccountRuntime;
      botId: number;
      userId: number;
      chatId: number;
      ownerName: string;
      messageThreadId: number | null;
      topicTitle: string | null;
      threadId: string;
    }>();
    for (const account of this.#accounts.values()) {
      const acctOwner = ownerFromAccount(data, account);
      const botId = account.botId ?? accountSavedBotId(data, account);
      if (acctOwner && botId !== null) {
        const key = telegramBindingKey(botId, acctOwner.chatId, null);
        bindingRows.set(key, {
          account,
          botId,
          userId: acctOwner.userId,
          chatId: acctOwner.chatId,
          ownerName: acctOwner.name,
          messageThreadId: null,
          topicTitle: null,
          threadId: acctOwner.threadId,
        });
      }
    }
    for (const saved of this.store.listBindings()) {
      const account = this.#accountForBotId(saved.botId);
      if (!account) continue;
      const acctOwner = ownerFromAccount(data, account);
      const existing = bindingRows.get(saved.key);
      if (existing) {
        existing.threadId = saved.threadId;
        existing.userId = saved.userId;
        if (saved.title) existing.topicTitle = humanFacingTitle(saved.title, `话题 #${saved.messageThreadId}`);
      } else {
        const rawHint = saved.title ?? (saved.messageThreadId !== null ? account.topicTitleHints.get(saved.messageThreadId) : undefined);
        bindingRows.set(saved.key, {
          account,
          botId: saved.botId,
          userId: saved.userId,
          chatId: saved.chatId,
          ownerName: acctOwner?.name ?? "",
          messageThreadId: saved.messageThreadId,
          topicTitle: saved.messageThreadId !== null
            ? (rawHint ? humanFacingTitle(rawHint, `话题 #${saved.messageThreadId}`) : `话题 #${saved.messageThreadId}`)
            : null,
          threadId: saved.threadId,
        });
      }
    }
    const bindings: TelegramBindingStatus[] = [...bindingRows.entries()]
      .sort(([, a], [, b]) => {
        const acctDiff = accountOrder.indexOf(a.account.accountId) - accountOrder.indexOf(b.account.accountId);
        if (acctDiff !== 0) return acctDiff;
        if (a.messageThreadId === null && b.messageThreadId !== null) return -1;
        if (a.messageThreadId !== null && b.messageThreadId === null) return 1;
        return (a.messageThreadId ?? 0) - (b.messageThreadId ?? 0);
      })
      .map(([key, row]) => {
        const isDefaultMain = row.account.accountId === "default" && row.messageThreadId === null;
        const paused = this.#isBindingPaused(key, data, row.botId, row.chatId, row.messageThreadId, isDefaultMain);
        const ctx: BindingContext = {
          account: row.account,
          bindingKey: key,
          botId: row.botId,
          chatId: row.chatId,
          messageThreadId: row.messageThreadId,
          owner: { userId: row.userId, chatId: row.chatId, name: row.ownerName, threadId: row.threadId },
          threadId: row.threadId,
        };
        const awaitingReviewCount = this.#unknownInputsForBinding(data, ctx).length;
        const snap = this.host.channelSnapshot(row.threadId).snapshot;
        let runState: TelegramBindingRunState = "idle";
        if (awaitingReviewCount > 0) runState = "awaiting_review";
        else if (snap.pendingApproval !== null || snap.pendingHerdrSelection !== null) runState = "awaiting_approval";
        else if (snap.state.kind !== "idle" || this.#activeKeyByBinding.has(key)) runState = "running";
        const grantInfo = this.host.channelTelegramAutonomyForBinding
          ? this.host.channelTelegramAutonomyForBinding({
              botId: row.botId,
              userId: row.userId,
              chatId: row.chatId,
              messageThreadId: row.messageThreadId,
              threadId: row.threadId,
            })
          : {
              enabled: isDefaultMain && this.host.channelTelegramAutonomyEnabled(),
              threadBound: isDefaultMain && this.host.channelTelegramAutonomyThreadBound(),
            };
        const autonomyEnabled = grantInfo.enabled && !paused;
        return {
          key,
          accountId: row.account.accountId,
          botId: row.botId,
          botUsername: row.account.botUsername,
          userId: row.userId,
          chatId: row.chatId,
          ownerName: row.ownerName,
          messageThreadId: row.messageThreadId,
          topicTitle: row.topicTitle,
          threadId: row.threadId,
          threadTitle: humanFacingTitle(this.#threadTitles.get(row.threadId), "新对话"),
          runState,
          autonomyEnabled,
          autonomyPaused: paused,
          autonomyThreadBound: grantInfo.threadBound,
          awaitingReviewCount,
          canUnbind: row.messageThreadId !== null && runState === "idle" && awaitingReviewCount === 0,
        };
      });
    const labelFor = (botId: number | undefined, messageThreadId: number | null | undefined) => {
      const account = this.#accountForBotId(botId);
      const acctBotId = botId ?? account?.botId ?? (account ? accountSavedBotId(data, account) : null);
      const saved = acctBotId !== null && messageThreadId !== undefined && messageThreadId !== null
        ? data.bindings?.find((b) => b.botId === acctBotId && b.messageThreadId === messageThreadId)
        : undefined;
      const titleHint = saved?.title ?? (messageThreadId !== undefined && messageThreadId !== null ? account?.topicTitleHints.get(messageThreadId) : undefined);
      return this.#targetLabel(account, messageThreadId ?? null, titleHint);
    };
    return {
      autonomyEnabled: this.host.channelTelegramAutonomyEnabled(),
      autonomyPaused: this.autonomyPaused,
      autonomyThreadBound: this.host.channelTelegramAutonomyThreadBound(),
      available: true,
      tokenConfigured: [...this.#accounts.values()].some((a) => !!a.api),
      enabled: accountEnabled(data, primary),
      connection: primary.connection,
      botUsername: primary.botUsername,
      owner,
      activeThread: owner ? { threadId: activeId, title: activeTitle } : null,
      pairing: primary.pairing && Date.parse(primary.pairing.expiresAt) > this.now() ? structuredClone(primary.pairing) : null,
      lastError: primaryError ?? fallbackError,
      accounts,
      bindings,
      awaitingReview: unknownInputs.length,
      failedDeliveries: data.deliveries.filter((x) => x.state === "failed").length,
      unknownDeliveries: data.deliveries.filter((x) => x.state === "unknown" && !x.reviewReport).length,
      reviews: unknownInputs.slice(0, 10).map((x) => {
        const ctx = this.#resolveContextForSource(data, x);
        const safeThreadTitle = ctx ? humanFacingTitle(this.#threadTitles.get(ctx.threadId), "关联对话") : undefined;
        const safePreview = x.text.trim() ? humanFacingTitle(x.text.slice(0, 80), "") : "";
        return {
          key: x.key,
          runId: x.runId,
          taskId: x.taskId,
          ...(x.botId !== undefined ? { botId: x.botId } : {}),
          ...(x.messageThreadId !== undefined ? { messageThreadId: x.messageThreadId } : {}),
          targetLabel: labelFor(x.botId, x.messageThreadId),
          ...(ctx ? { threadId: ctx.threadId } : {}),
          ...(safeThreadTitle ? { threadTitle: safeThreadTitle } : {}),
          ...(safePreview ? { preview: safePreview } : {}),
        };
      }),
      pendingDeliveries: data.deliveries.filter((x) => x.state === "pending" || x.state === "sending").length,
      capacity: telegramCapacity(data),
      routes: data.routes.map((x) => ({
        id: x.id,
        kind: x.kind,
        fromRunAt: x.fromRunAt,
        ...(x.botId !== undefined ? { botId: x.botId } : {}),
        ...(x.messageThreadId !== undefined ? { messageThreadId: x.messageThreadId } : {}),
        targetLabel: labelFor(x.botId, x.messageThreadId),
      })),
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
            this.#canRetryDelivery(data, x),
          error: x.error ?? null,
          ...(x.reviewReport ? { reviewReport: x.reviewReport } : {}),
          ...(x.botId !== undefined ? { botId: x.botId } : {}),
          ...(x.messageThreadId !== undefined ? { messageThreadId: x.messageThreadId } : {}),
          targetLabel: labelFor(x.botId, x.messageThreadId),
        })),
    };
  }

  #canRetryDelivery(data: TelegramData, delivery: TelegramDelivery): boolean {
    const account = this.#accountForBotId(delivery.botId);
    if (!account || !accountEnabled(data, account) || account.connection !== "online") return false;
    const owner = ownerFromAccount(data, account);
    return !!owner && delivery.chatId === owner.chatId;
  }

  #ownedRunningForThread(callerThreadId?: string): { source: TelegramInbound; ctx: BindingContext; current: ReturnType<Host["channelSnapshot"]>; threadId: string } | undefined {
    const activeKey = callerThreadId !== undefined
      ? this.#activeKeyByThread.get(callerThreadId)
      : this.#activeKeyByBinding.values().next().value;
    if (!activeKey) return undefined;
    const data = this.store.snapshot();
    const source = data.inputs.find((x) => x.key === activeKey);
    const ctx = source ? this.#resolveContextForSource(data, source) : undefined;
    if (!source || !ctx || source.state !== "bound" || !source.runId) return undefined;
    const current = this.host.channelSnapshot(ctx.threadId);
    return current.info.threadId === ctx.threadId &&
      current.snapshot.state.kind === "running" && current.snapshot.state.phase === "primary" && current.snapshot.state.runId === source.runId
      ? { source, ctx, current, threadId: ctx.threadId }
      : undefined;
  }

  #ownedRunningForBinding(bindingKey: string) {
    const activeKey = this.#activeKeyByBinding.get(bindingKey);
    if (!activeKey) return undefined;
    const data = this.store.snapshot();
    const source = data.inputs.find((x) => x.key === activeKey);
    const ctx = source ? this.#resolveContextForSource(data, source) : undefined;
    if (!source || !ctx || source.state !== "bound" || !source.runId) return undefined;
    const current = this.host.channelSnapshot(ctx.threadId);
    return current.info.threadId === ctx.threadId &&
      current.snapshot.state.kind === "running" && current.snapshot.state.phase === "primary" && current.snapshot.state.runId === source.runId
      ? { source, ctx, current, threadId: ctx.threadId }
      : undefined;
  }

  arrangementDestination(callerThreadId?: string) {
    const running = this.#ownedRunningForThread(callerThreadId);
    if (!running) return null;
    const topicPart = running.ctx.messageThreadId !== null ? ` 话题 #${running.ctx.messageThreadId}` : "";
    return `Telegram 已绑定私聊 ${running.ctx.chatId}${topicPart}`;
  }

  async arrangementSaved(saved: SavedTaskArrangement, callerThreadId?: string) {
    const running = this.#ownedRunningForThread(callerThreadId);
    if (running) {
      await this.#saveRoute(
        saved.task.id,
        saved.kind,
        saved.kind === "once" ? saved.task.runAt : new Date(this.now()).toISOString(),
        running.source,
        running.ctx,
      );
    }
  }

  async #saveRoute(id: string, kind: "once" | "recurring", fromRunAt: string, source?: TelegramInbound, ctx?: BindingContext) {
    const targetCtx = ctx ?? this.#defaultBindingContext();
    if (!targetCtx) throw new Error("安排已保存，但 Telegram 未连接或绑定；未登记投递目的地");
    const includeV5 = this.#useV5Fields(targetCtx.account, targetCtx.messageThreadId);
    await this.store.update((data) => {
      if (!accountEnabled(data, targetCtx.account) || !ownerFromAccount(data, targetCtx.account)) {
        throw new Error("安排已保存，但 Telegram 未连接或绑定；未登记投递目的地");
      }
      const key = `${kind}:${id}`;
      if (!data.routes.some((x) => x.key === key)) {
        data.routes.push({
          key,
          id,
          kind,
          fromRunAt,
          userId: targetCtx.owner.userId,
          chatId: targetCtx.chatId,
          ...(includeV5 && targetCtx.botId !== null ? { botId: targetCtx.botId } : {}),
          ...(includeV5 ? { messageThreadId: targetCtx.messageThreadId } : {}),
          ...(source?.runId ? { sourceKey: source.key, sourceRunId: source.runId } : {}),
        });
      }
    });
  }

  async setTaskRoute(input: { id: string; kind: "once" | "recurring"; enabled: boolean; botId?: number; messageThreadId?: number | null }) {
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
      let targetCtx: BindingContext | undefined;
      if (input.botId !== undefined || input.messageThreadId !== undefined) {
        const resolved = this.autonomyBindingFor({
          botId: input.botId,
          messageThreadId: input.messageThreadId,
        });
        const data = this.store.snapshot();
        const account = resolved ? this.#accountForBotId(resolved.grant.botId) : undefined;
        const owner = account ? ownerFromAccount(data, account) : null;
        if (!resolved || !account || !owner || !accountEnabled(data, account)) {
          throw new Error("所选 Telegram 投递目标未连接或已解绑");
        }
        targetCtx = {
          account,
          bindingKey: telegramBindingKey(resolved.grant.botId, resolved.grant.chatId, resolved.grant.messageThreadId ?? null),
          botId: resolved.grant.botId,
          chatId: resolved.grant.chatId,
          messageThreadId: resolved.grant.messageThreadId ?? null,
          owner,
          threadId: resolved.threadId,
        };
      }
      const record = input.kind === "once" ? await this.host.channelScheduledTask(input.id) : await this.host.channelRecurringTask(input.id);
      const valid = record.ok && record.value?.arrangement && (input.kind === "once"
        ? (record.value.status === "running" || (record.value.status === "pending" && record.value.error === null)) && !("recurringTaskId" in record.value && record.value.recurringTaskId)
        : record.value.status === "active");
      if (!valid) throw new Error("只能选择当前工作区未结束的安排；不会转发历史结果或未声明来源的任务");
      await this.#saveRoute(
        input.id,
        input.kind,
        input.kind === "once" ? (record.value as { runAt: string }).runAt : new Date(this.now()).toISOString(),
        undefined,
        targetCtx,
      );
    }
    return this.status();
  }

  async retryDelivery(key: string) {
    const data = this.store.snapshot();
    const targetDelivery = typeof key === "string" ? data.deliveries.find((x) => x.key === key) : undefined;
    const ownerAccount = targetDelivery ? this.#accountForBotId(targetDelivery.botId) : this.#primaryAccount();
    if (!targetDelivery || !ownerAccount || !this.#canRetryDelivery(data, targetDelivery) || !/^(scheduled|result):/.test(key)) {
      throw new Error("请连接已绑定的 Telegram 后重试结果发送");
    }
    await this.store.update((next) => {
      const delivery = next.deliveries.find((x) => x.key === key);
      if (!delivery || delivery.state !== "failed" || !this.#canRetryDelivery(next, delivery) || (delivery.retryAt && Date.parse(delivery.retryAt) > this.now())) {
        throw new Error("只有明确未发送的失败结果可以重试；未知、已提交和限流等待中的消息不会重发");
      }
      delivery.state = "pending";
      for (const part of delivery.parts ?? []) {
        if (part.state === "failed") part.state = "pending";
      }
    });
    await this.#flushAccount(ownerAccount);
    return this.status();
  }

  async resolveDelivery(input: { key: string; action: "cancel" | "review"; note?: string }) {
    if (!input || typeof input.key !== "string" || !["cancel", "review"].includes(input.action)) throw new Error("投递处理参数无效");
    await this.store.update((next) => {
      const delivery = next.deliveries.find((item) => item.key === input.key);
      const account = delivery ? this.#accountForBotId(delivery.botId) : undefined;
      const owner = account ? ownerFromAccount(next, account) : null;
      if (!delivery || !owner || delivery.chatId !== owner.chatId) throw new Error("投递不属于当前绑定账号");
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

  async #collectSafely(account: AccountRuntime) {
    try {
      await this.collectScheduledResults();
      account.deliveryError = null;
    } catch {
      account.deliveryError = "安排投递暂不可读或超过扫描容量；消息入口仍可用，未把遗漏结果标成已发送。请回桌面核对。";
    }
  }

  async collectScheduledResults() {
    if (this.#scanning) return this.#scanning;
    const snap = this.store.snapshot();
    const anyEnabled = [...this.#accounts.values()].some((a) => accountEnabled(snap, a) && ownerFromAccount(snap, a));
    if (!anyEnabled) return;
    this.#scanning = (async () => {
      for (const route of this.store.snapshot().routes) {
        const account = this.#accountForBotId(route.botId);
        const latest = this.store.snapshot();
        if (!account || !accountEnabled(latest, account) || !ownerFromAccount(latest, account)) continue;
        if (route.kind === "once") {
          await this.#collectTask(route, route.id, account);
          continue;
        }
        let before: TaskListInput["before"] = route.scanBefore;
        for (let page = 0; page < 20; page += 1) {
          const listed = await this.host.channelScheduledTasks({ recurringTaskId: route.id, limit: 50, ...(before ? { before } : {}) });
          if (!listed.ok) throw new Error("安排结果暂不可读；未标记为已发送");
          for (const task of listed.value.tasks) {
            if (Date.parse(task.runAt) >= Date.parse(route.fromRunAt) && (task.status === "completed" || (task.status === "pending" && task.error !== null))) {
              await this.#collectTask(route, task.id, account);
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
          await this.#flushAccount(account);
          if (!before) break;
        }
      }
      await this.#flushAll();
    })().finally(() => {
      this.#scanning = undefined;
    });
    return this.#scanning;
  }

  async #collectTask(route: TelegramTaskRoute, id: string, account: AccountRuntime) {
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
      const owner = ownerFromAccount(data, account);
      if (!accountEnabled(data, account) || !data.routes.some((x) => x.key === route.key && x.fromRunAt === route.fromRunAt) ||
        owner?.chatId !== route.chatId || owner.userId !== route.userId || data.deliveries.some((x) => x.key === key)) {
        return;
      }
      data.deliveries.push({
        key,
        routeKey: route.key,
        chatId: route.chatId,
        ...(route.botId !== undefined ? { botId: route.botId } : {}),
        ...(route.messageThreadId !== undefined ? { messageThreadId: route.messageThreadId } : {}),
        text,
        parts: this.#parts(text, true),
        state: "pending",
        messageId: null,
      });
    });
  }

  async reviewInput(input: { key: string; note: string }) {
    if (!input || typeof input.key !== "string" || typeof input.note !== "string" || !input.note.trim() || input.note.length > 2000) {
      throw new Error("请填写核对后的实际观察（最多 2000 字）");
    }
    const data = this.store.snapshot();
    const source = data.inputs.find((x) => x.key === input.key);
    const ctx = source ? this.#resolveContextForSource(data, source) : undefined;
    const current = this.host.channelSnapshot();
    const sourceThreadId = ctx?.threadId;
    if (!source || source.state !== "unknown" || !ctx || !sourceThreadId || current.info.threadId !== sourceThreadId ||
      this.host.channelSnapshot(sourceThreadId).snapshot.state.kind !== "idle") {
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
    if (source.runId && !this.store.snapshot().inputs.some((x) => x.state === "unknown" && x.runId === source.runId)) {
      await this.host.clearUnknownLockForRun?.(source.runId);
    }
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
    if (this.#isMultiAccountMode) {
      for (const account of this.#accounts.values()) {
        if (account.accountId === "default") continue;
        const existing = this.store.listAccounts().find((a) => a.accountId === account.accountId);
        if (!existing) {
          await this.store.upsertAccount({
            accountId: account.accountId,
            botId: null,
            enabled: false,
            offset: 0,
            owner: null,
          });
        }
      }
    }
    const snap = this.store.snapshot();
    for (const account of this.#accounts.values()) {
      if (accountEnabled(snap, account)) void this.#startAccount(account);
    }
  }

  async setEnabled(input: boolean | { accountId: string; enabled: boolean }) {
    let accountId = "default";
    let enabled: boolean;
    if (typeof input === "boolean") {
      enabled = input;
    } else if (input && typeof input === "object" && !Array.isArray(input) &&
      typeof input.accountId === "string" && input.accountId.trim().length > 0 &&
      typeof input.enabled === "boolean") {
      accountId = input.accountId.trim();
      enabled = input.enabled;
    } else {
      throw new Error("Telegram 开关参数无效");
    }
    const account = this.#accounts.get(accountId);
    if (!account) throw new Error("未找到指定的 Telegram 账号配置");
    if (account.settings) throw new Error("Telegram 设置正在应用");
    if (!enabled && this.#accountHasActiveInput(account)) throw new Error("请先停止或等待 Telegram 执行结束，再关闭连接");
    if (enabled && !account.api) throw new Error(`请先在常驻助手的可信环境文件中设置 ${account.tokenEnvKey}，再重启常驻助手。`);
    account.settings = true;
    try {
      await this.#persistAccountEnabled(account, enabled);
      if (enabled) await this.#startAccount(account);
      else await this.#stopAccount(account);
      return this.status();
    } finally {
      account.settings = false;
    }
  }

  #accountHasActiveInput(account: AccountRuntime): boolean {
    const data = this.store.snapshot();
    for (const activeKey of this.#activeKeyByBinding.values()) {
      const source = data.inputs.find((x) => x.key === activeKey);
      if (source && (this.#accountForBotId(source.botId)?.accountId ?? "default") === account.accountId) {
        return true;
      }
    }
    return false;
  }

  async #persistAccountEnabled(account: AccountRuntime, enabled: boolean) {
    if (account.accountId === "default") {
      await this.store.update((data) => {
        data.enabled = enabled;
      });
    } else {
      const existing = this.store.listAccounts().find((a) => a.accountId === account.accountId);
      await this.store.upsertAccount({
        accountId: account.accountId,
        botId: existing?.botId ?? account.botId,
        enabled,
        offset: existing?.offset ?? 0,
        owner: existing?.owner ?? null,
      });
    }
  }

  beginPairing(input?: string | { accountId?: string }) {
    const accountId = typeof input === "string"
      ? input
      : (input && typeof input === "object" && typeof input.accountId === "string" && input.accountId.trim().length > 0
          ? input.accountId.trim()
          : "default");
    const account = this.#accounts.get(accountId);
    if (!account) throw new Error("未找到指定的 Telegram 账号配置");
    if (account.settings) throw new Error("Telegram 设置正在应用");
    const data = this.store.snapshot();
    if (!accountEnabled(data, account) || account.connection !== "online") throw new Error("请先接通 Telegram，再生成绑定码");
    if (ownerFromAccount(data, account)) throw new Error("当前工作区已经绑定账号；不会覆盖原绑定");
    account.pairing = { code: shortCode(), expiresAt: new Date(this.now() + 5 * 60_000).toISOString(), proposed: null };
    return accountId === "default" ? this.status() : { ...this.status(), pairing: structuredClone(account.pairing) };
  }

  #readToolNotice(threadId?: string) {
    const tools = this.host.channelSnapshot(threadId).info.capabilities?.tools ?? [];
    return [
      tools.includes("herdr_pi_read") ? "例外：Herdr 专用 get/read/wait 免逐条确认，同一目标在任务内沿用；prompt/input/stop 批准一次后沿用，直到身份变化。" : "",
      tools.includes("computer_observe") ? "例外：Computer 连接检查及明确授权应用的观察免逐条确认，未授权应用直接拒绝；同一应用的操作在任务内批准一次后沿用。" : "",
    ].join("");
  }

  async confirmPairing(codeOrInput: string | { accountId?: string; code: string }, maybeAccountId = "default") {
    let expectedCode: string;
    let accountId = maybeAccountId;
    if (typeof codeOrInput === "string") {
      expectedCode = codeOrInput;
    } else if (codeOrInput && typeof codeOrInput === "object" && !Array.isArray(codeOrInput) && typeof codeOrInput.code === "string") {
      expectedCode = codeOrInput.code;
      accountId = typeof codeOrInput.accountId === "string" && codeOrInput.accountId.trim().length > 0
        ? codeOrInput.accountId.trim()
        : "default";
    } else {
      throw new Error("绑定预览已过期或未收到私聊验证，请重新生成");
    }
    const account = this.#accounts.get(accountId);
    if (!account) throw new Error("未找到指定的 Telegram 账号配置");
    const pairing = account.pairing && Date.parse(account.pairing.expiresAt) > this.now() ? account.pairing : null;
    if (!pairing?.proposed || pairing.code !== expectedCode) throw new Error("绑定预览已过期或未收到私聊验证，请重新生成");
    if (account.settings) throw new Error("Telegram 设置正在应用");
    account.settings = true;
    try {
      let activeThreadId = this.host.channelSnapshot().info.threadId;
      if (account.accountId === "default") {
        await this.store.update((data) => {
          if (data.owner) throw new Error("已有账号绑定");
          data.owner = { ...pairing.proposed!, threadId: activeThreadId };
        });
      } else {
        const existing = this.store.listAccounts().find((a) => a.accountId === account.accountId);
        if (existing?.owner) throw new Error("已有账号绑定");
        const botId = existing?.botId ?? account.botId;
        if (!botId) throw new Error("机器人身份尚未确认，请重新连接后再绑定");
        const snap = this.store.snapshot();
        const usedThreadIds = new Set<string>([
          ...(snap.owner ? [snap.owner.threadId] : []),
          ...this.store.listBindings().map((b) => b.threadId),
        ]);
        if (usedThreadIds.has(activeThreadId) && this.host.channelCreateThreadForBinding) {
          const created = await this.host.channelCreateThreadForBinding();
          activeThreadId = created.threadId;
        }
        await this.store.upsertAccount({
          accountId: account.accountId,
          botId,
          enabled: existing?.enabled ?? true,
          offset: existing?.offset ?? 0,
          owner: { ...pairing.proposed! },
        });
        await this.store.upsertBinding({
          botId,
          userId: pairing.proposed.userId,
          chatId: pairing.proposed.chatId,
          messageThreadId: null,
          threadId: activeThreadId,
        });
      }
      await this.refreshThreadTitles();
      account.pairing = null;
      const botId = account.botId ?? accountSavedBotId(this.store.snapshot(), account);
      const autonomyEnabled = botId !== null && this.host.channelTelegramAutonomyForBinding
        ? this.host.channelTelegramAutonomyForBinding({
            botId,
            userId: pairing.proposed.userId,
            chatId: pairing.proposed.chatId,
            messageThreadId: null,
            threadId: activeThreadId,
          }).enabled
        : account.accountId === "default" && this.host.channelTelegramAutonomyEnabled();
      const permissions = autonomyEnabled
        ? "授权目录内文件和 Seatbelt 内命令免逐条确认。主机命令、目录外写入、Computer 操作和 Pi 控制按当前任务批准一次后沿用，不会恢复全部工具跳过。"
        : "工具按当前任务批准一次后沿用，不会恢复全部工具跳过。";
      const deliveryKey = account.accountId === "default" ? `binding:${activeThreadId}` : `binding:${account.accountId}:${activeThreadId}`;
      const target = this.#useV5Fields(account, null) && botId !== null
        ? { botId, messageThreadId: null }
        : undefined;
      await this.#reply(
        deliveryKey,
        pairing.proposed.chatId,
        `已绑定当前授权目录并对齐当前对话。直接发消息提问；/new 新建对话，/threads 切换对话，/where 查看当前对话；任务用“任务：目标”。${permissions}${this.#readToolNotice(activeThreadId)}执行中直接补充会进入本轮调整，成功不另回复。停止：取消并暂停免确认；恢复自主执行：恢复原授权。需要核对未知效果时回桌面处理。`,
        undefined,
        target,
      );
      return this.status();
    } finally {
      account.settings = false;
    }
  }

  async start() {
    const snap = this.store.snapshot();
    await Promise.all([...this.#accounts.values()].filter((a) => accountEnabled(snap, a)).map((a) => this.#startAccount(a)));
  }

  async #startAccount(account: AccountRuntime) {
    return (account.starting ??= this.#startAccountChannel(account).finally(() => {
      account.starting = undefined;
    }));
  }

  async #startAccountChannel(account: AccountRuntime) {
    if (account.poll || !accountEnabled(this.store.snapshot(), account)) return;
    if (!account.api) {
      account.connection = "failed";
      account.error = account.configError ?? `${account.tokenEnvKey} 未配置；未发起网络请求。`;
      return;
    }
    account.abort = new AbortController();
    const signal = account.abort.signal;
    account.connection = "connecting";
    try {
      const bot = await account.api.identity(signal);
      if (!Number.isSafeInteger(bot?.id) || typeof bot.username !== "string") throw new Error("invalid bot");
      if ((await account.api.webhook(signal)).url) throw new Error("webhook");

      // Prevent duplicate pollers across live accounts and persisted accounts.
      for (const other of this.#accounts.values()) {
        if (other.accountId !== account.accountId && other.botId === bot.id && other.connection === "online") {
          throw new Error("duplicate bot");
        }
      }
      const savedAccounts = this.store.listAccounts();
      const duplicateSaved = savedAccounts.find((a) => a.accountId !== account.accountId && a.botId === bot.id);
      if (duplicateSaved) throw new Error("duplicate bot");

      if (account.accountId === "default") {
        await this.store.update((data) => {
          if (data.botId !== null && data.botId !== bot.id) throw new Error("different bot");
          data.botId = bot.id;
        });
      } else {
        const existing = savedAccounts.find((a) => a.accountId === account.accountId);
        if (existing && existing.botId !== null && existing.botId !== bot.id) throw new Error("different bot");
        await this.store.upsertAccount({
          accountId: account.accountId,
          botId: bot.id,
          enabled: existing?.enabled ?? true,
          offset: existing?.offset ?? 0,
          owner: existing?.owner ?? null,
        });
      }

      account.botId = bot.id;
      account.botUsername = bot.username;
      account.hasTopicsEnabled = bot.has_topics_enabled === true;
      account.connection = "online";
      account.error = null;
      await this.refreshThreadTitles();
      try {
        await account.api.setCommands?.([...TELEGRAM_COMMANDS], signal);
      } catch {
        // Menu registration never blocks channel startup.
      }
      for (const input of this.store.snapshot().inputs.filter((x) => {
        if (x.state !== "unknown" || !x.runId) return false;
        const ownerAcct = this.#accountForBotId(x.botId);
        return ownerAcct?.accountId === account.accountId;
      })) {
        await this.#finish(input);
      }
      await this.#flushAccount(account);
      await this.#collectSafely(account);
      for (const input of this.store.snapshot().inputs.filter((x) => {
        if (x.state !== "received") return false;
        const ownerAcct = this.#accountForBotId(x.botId);
        return ownerAcct?.accountId === account.accountId;
      })) {
        await this.#process(input);
      }
      account.poll = this.#loopAccount(account, signal).finally(() => {
        account.poll = undefined;
      });
    } catch (error) {
      account.connection = signal.aborted ? "disabled" : "failed";
      if (error instanceof TelegramApiError) {
        account.error = error.message;
      } else if (error instanceof Error && error.message === "duplicate bot") {
        account.error = "同一 Telegram 机器人已在其他账号配置中启用，拒绝重复轮询。";
      } else {
        account.error = "Telegram 无法连接：请核对机器人、已有 webhook 和保存状态；不会删除 webhook 或替换旧绑定。";
      }
    }
  }

  async #loopAccount(account: AccountRuntime, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.#collectSafely(account);
        const offset = accountOffset(this.store.snapshot(), account);
        const updates = await account.api!.updates(offset, signal);
        if (!Array.isArray(updates)) throw new Error("invalid updates");
        for (const update of updates) {
          if (signal.aborted) break;
          await this.receive(update, account.accountId);
        }
        if (!signal.aborted) {
          account.connection = "online";
          account.error = null;
        }
      } catch (error) {
        if (signal.aborted) break;
        account.connection = "failed";
        account.error = error instanceof TelegramApiError ? error.message : "Telegram 入站消息保存失败，已停止接收；请重启后核对。";
        if (!(error instanceof TelegramApiError) || ["401", "409"].includes(error.code)) break;
        await delay(Math.max(5000, error.retryAfter * 1000), undefined, { signal }).catch(() => undefined);
      }
    }
  }

  async #advanceOffset(account: AccountRuntime, updateId: number, input?: TelegramInbound) {
    const nextOffset = updateId + 1;
    if (account.accountId === "default") {
      await this.store.update((data) => {
        if (input) data.inputs.push(input);
        data.offset = Math.max(data.offset, nextOffset);
      });
    } else {
      await this.store.update((data) => {
        if (input) data.inputs.push(input);
        const saved = data.accounts?.find((a) => a.accountId === account.accountId);
        if (saved) saved.offset = Math.max(saved.offset, nextOffset);
      });
    }
  }

  async #ensureTopicBinding(account: AccountRuntime, botId: number, owner: NonNullable<TelegramStatus["owner"]>, messageThreadId: number, titleHint?: string): Promise<string> {
    const key = telegramBindingKey(botId, owner.chatId, messageThreadId);
    const existing = this.store.getBinding(botId, owner.chatId, messageThreadId);
    if (existing) {
      if (titleHint && existing.title !== titleHint) {
        await this.store.upsertBinding({
          botId,
          userId: owner.userId,
          chatId: owner.chatId,
          messageThreadId,
          threadId: existing.threadId,
          title: titleHint,
          ...(existing.autonomyPaused !== undefined ? { autonomyPaused: existing.autonomyPaused } : {}),
          ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
        });
      }
      return existing.threadId;
    }
    const inflight = this.#creatingBindings.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
      const threadId = this.host.channelCreateThreadForBinding
        ? (await this.host.channelCreateThreadForBinding()).threadId
        : await this.host.channelCreateAndSelectThread();
      const cachedTitle = titleHint ?? account.topicTitleHints.get(messageThreadId);
      await this.store.upsertBinding({
        botId,
        userId: owner.userId,
        chatId: owner.chatId,
        messageThreadId,
        threadId,
        ...(cachedTitle ? { title: cachedTitle } : {}),
      });
      await this.refreshThreadTitles();
      return threadId;
    })().finally(() => {
      this.#creatingBindings.delete(key);
    });
    this.#creatingBindings.set(key, promise);
    return promise;
  }

  async receive(update: TelegramUpdate, accountId = "default") {
    const account = this.#accounts.get(accountId);
    if (!account) return;
    const receivedAt = formatLocalTaskTime(new Date(this.now()), MODEL_TIME_ZONE);
    const snap = this.store.snapshot();
    if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || !accountEnabled(snap, account) || update.update_id < accountOffset(snap, account)) {
      return;
    }
    const msg = update.message;
    const cb = update.callback_query;
    const privateHuman = msg?.chat?.type === "private" && msg.from?.is_bot === false && isPosInt(msg.from.id) && isPosInt(msg.chat.id) && isPosInt(msg.message_id);
    const owner = ownerFromAccount(snap, account);
    const botId = account.botId ?? accountSavedBotId(snap, account);
    const ownerMessage = privateHuman && !!owner && owner.userId === msg!.from!.id && owner.chatId === msg!.chat.id;
    const useV5 = this.#useV5Fields(account, null);

    // Handle message_thread_id validation and forum topic service messages before admission.
    if (!cb && ownerMessage && msg!.message_thread_id !== undefined) {
      if (!isPosInt(msg!.message_thread_id)) {
        await this.#advanceOffset(account, update.update_id);
        return;
      }
      const topicId = msg!.message_thread_id;
      const titleHint = extractTopicTitleHint(msg!);
      if (titleHint) account.topicTitleHints.set(topicId, titleHint);
      if (isForumTopicServiceMessage(msg!)) {
        if (titleHint && botId !== null && owner) {
          const existing = this.store.getBinding(botId, owner.chatId, topicId);
          if (existing && existing.title !== titleHint) {
            await this.store.upsertBinding({
              botId,
              userId: owner.userId,
              chatId: owner.chatId,
              messageThreadId: topicId,
              threadId: existing.threadId,
              title: titleHint,
              ...(existing.autonomyPaused !== undefined ? { autonomyPaused: existing.autonomyPaused } : {}),
              ...(existing.createdAt ? { createdAt: existing.createdAt } : {}),
            });
          }
        }
        await this.#advanceOffset(account, update.update_id);
        return;
      }
    }

    if (cb && cb.message?.message_thread_id !== undefined && !isPosInt(cb.message.message_thread_id)) {
      await this.#advanceOffset(account, update.update_id);
      if (typeof cb.id === "string" && cb.id.length > 0 && cb.id.length <= 256 && account.api && account.abort) {
        await account.api.answerCallback(cb.id, account.abort.signal).catch(() => undefined);
      }
      return;
    }

    const messageThreadId: number | null = cb
      ? (cb.message?.message_thread_id ?? null)
      : (msg?.message_thread_id ?? null);

    let input: TelegramInbound | undefined;
    let media: InboundMedia | undefined;
    let rejectWithoutBinding: { key: string; chatId: number; messageThreadId: number | null; text: string } | undefined;

    if (cb && owner && botId !== null && typeof cb.id === "string" && cb.id.length > 0 && cb.id.length <= 256 &&
      cb.from?.is_bot === false && cb.from.id === owner.userId && cb.message?.chat.type === "private" &&
      cb.message.chat.id === owner.chatId && cb.message.from?.is_bot === true && cb.message.from.id === botId && isPosInt(cb.message.message_id)) {
      const key = this.#callbackKey(account, cb.id);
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
      if (messageThreadId !== null && !account.hasTopicsEnabled) {
        rejectWithoutBinding = {
          key,
          chatId: owner.chatId,
          messageThreadId,
          text: "当前机器人尚未在 BotFather 开启私聊话题（Topics）能力；请开启并重新连接后再在话题中操作。本条不会落入主私聊。",
        };
      } else if (messageThreadId !== null && !this.store.getBinding(botId, owner.chatId, messageThreadId)) {
        rejectWithoutBinding = {
          key,
          chatId: owner.chatId,
          messageThreadId,
          text: "该话题尚未绑定对话，请先发送一条文字消息后再使用按钮。",
        };
      } else if (!(await this.store.hasInput(key))) {
        const includeTopicMeta = useV5 || messageThreadId !== null;
        input = {
          key,
          updateId: update.update_id,
          receivedAt,
          state: "received",
          runId: null,
          taskId: null,
          text: callbackText,
          callback: { id: cb.id, messageId: cb.message.message_id },
          ...(includeTopicMeta ? { botId, messageThreadId } : {}),
        };
      }
    } else if (!cb && !owner && privateHuman && msg!.forward_origin === undefined && msg!.via_bot === undefined && typeof msg!.text === "string" && msg!.text.length <= 16_384) {
      const pairing = account.pairing && Date.parse(account.pairing.expiresAt) > this.now() ? account.pairing : null;
      if (pairing && msg!.text.trim() === `/start ${pairing.code}` && !pairing.proposed) {
        account.pairing!.proposed = { userId: msg!.from!.id, chatId: msg!.chat.id, name: String(msg!.from!.first_name ?? "Telegram 用户").slice(0, 100) };
      }
    } else if (!cb && ownerMessage && msg!.via_bot === undefined && typeof msg!.text === "string" && msg!.text.length <= 16_384) {
      const text = msg!.text.trim();
      const key = this.#inboundKey(account, msg!.chat.id, msg!.message_id);
      if (text && !(await this.store.hasInput(key))) {
        if (messageThreadId !== null && !account.hasTopicsEnabled) {
          input = {
            key,
            updateId: update.update_id,
            text,
            receivedAt,
            state: "rejected",
            runId: null,
            taskId: null,
            ...(botId !== null ? { botId } : {}),
            messageThreadId,
          };
          rejectWithoutBinding = {
            key,
            chatId: msg!.chat.id,
            messageThreadId,
            text: "当前机器人尚未在 BotFather 开启私聊话题（Topics）能力；请开启并重新连接后再在话题中发送消息。本条不会落入主私聊。",
          };
        } else {
          const includeTopicMeta = useV5 || messageThreadId !== null;
          let boundThreadId: string | undefined;
          if (messageThreadId !== null && botId !== null && owner) {
            const titleHint = extractTopicTitleHint(msg!);
            boundThreadId = await this.#ensureTopicBinding(account, botId, owner, messageThreadId, titleHint);
          }
          input = {
            key,
            updateId: update.update_id,
            text,
            receivedAt,
            ...(msg!.forward_origin !== undefined ? { forwarded: true as const } : {}),
            ...(includeTopicMeta && botId !== null ? { botId, messageThreadId } : {}),
            ...(boundThreadId !== undefined ? { threadId: boundThreadId } : {}),
            state: "received",
            runId: null,
            taskId: null,
          };
        }
      }
    } else if (!cb && ownerMessage && (typeof msg!.text !== "string" || msg!.via_bot !== undefined)) {
      const key = this.#inboundKey(account, msg!.chat.id, msg!.message_id);
      if (!(await this.store.hasInput(key))) {
        const classified = msg!.via_bot === undefined && account.api?.downloadFile ? classifyInboundMedia(msg!) : undefined;
        const caption = typeof msg!.caption === "string" ? msg!.caption.trim() : "";
        const includeTopicMeta = useV5 || messageThreadId !== null;
        if (messageThreadId !== null && !account.hasTopicsEnabled) {
          input = {
            key,
            updateId: update.update_id,
            text: "",
            receivedAt,
            nonText: true,
            state: "rejected",
            runId: null,
            taskId: null,
            ...(botId !== null ? { botId } : {}),
            messageThreadId,
          };
          rejectWithoutBinding = {
            key,
            chatId: msg!.chat.id,
            messageThreadId,
            text: "当前机器人尚未在 BotFather 开启私聊话题（Topics）能力；请开启并重新连接后再在话题中发送消息。本条不会落入主私聊。",
          };
        } else if (classified && classified.kind !== "error" && caption.length > 16_384) {
          media = { kind: "error", message: "附件说明过长（最多 16384 字），未下载或发送。" };
          input = {
            key,
            updateId: update.update_id,
            text: "",
            receivedAt,
            nonText: true,
            state: "received",
            runId: null,
            taskId: null,
            ...(includeTopicMeta && botId !== null ? { botId, messageThreadId } : {}),
          };
        } else if (classified && classified.kind !== "error") {
          media = classified;
          let boundThreadId: string | undefined;
          if (messageThreadId !== null && botId !== null && owner) {
            const titleHint = extractTopicTitleHint(msg!);
            boundThreadId = await this.#ensureTopicBinding(account, botId, owner, messageThreadId, titleHint);
          }
          input = {
            key,
            updateId: update.update_id,
            text: caption,
            receivedAt,
            ...(msg!.forward_origin !== undefined ? { forwarded: true as const } : {}),
            ...(includeTopicMeta && botId !== null ? { botId, messageThreadId } : {}),
            ...(boundThreadId !== undefined ? { threadId: boundThreadId } : {}),
            state: "received",
            runId: null,
            taskId: null,
          };
        } else {
          if (classified?.kind === "error") media = classified;
          if (messageThreadId !== null && botId !== null && owner && !this.store.getBinding(botId, owner.chatId, messageThreadId)) {
            input = {
              key,
              updateId: update.update_id,
              text: "",
              receivedAt,
              nonText: true,
              state: "rejected",
              runId: null,
              taskId: null,
              botId,
              messageThreadId,
            };
            rejectWithoutBinding = {
              key,
              chatId: msg!.chat.id,
              messageThreadId,
              text: media?.kind === "error" ? media.message : "暂不支持图片、语音、文件或贴纸等非文字消息，请直接发送文字。",
            };
          } else {
            input = {
              key,
              updateId: update.update_id,
              text: "",
              receivedAt,
              nonText: true,
              state: "received",
              runId: null,
              taskId: null,
              ...(includeTopicMeta && botId !== null ? { botId, messageThreadId } : {}),
            };
          }
        }
      }
    }

    await this.#advanceOffset(account, update.update_id, input);
    if (rejectWithoutBinding) {
      const target = this.#useV5Fields(account, rejectWithoutBinding.messageThreadId) && botId !== null
        ? { botId, messageThreadId: rejectWithoutBinding.messageThreadId }
        : { messageThreadId: rejectWithoutBinding.messageThreadId };
      await this.#reply(`input:${rejectWithoutBinding.key}`, rejectWithoutBinding.chatId, rejectWithoutBinding.text, undefined, target);
    } else if (input) {
      await this.#process(input, media);
    }
    if (cb && typeof cb.id === "string" && cb.id.length > 0 && cb.id.length <= 256 && account.api && account.abort) {
      await account.api.answerCallback(cb.id, account.abort.signal).catch(() => {
        account.error = "手机按钮回执未确认；请查看聊天中的实际处理结果，不要重复创建。";
      });
    }
  }

  #newOwnerPermit<T extends Record<string, unknown>>(ctx: BindingContext, extra: T, threadId = ctx.threadId) {
    return createOwnerPermit({
      owner: { ...ctx.owner, threadId },
      threadId,
      now: this.now(),
      extra,
      ...(ctx.botId !== null ? { botId: ctx.botId } : {}),
      messageThreadId: ctx.messageThreadId,
    });
  }

  #ownerMatchesPermit(
    ctx: BindingContext,
    permit: { expires: number; userId: number; chatId: number; threadId: string; botId?: number | undefined; messageThreadId?: number | null | undefined } | undefined,
    requireIdle = false,
  ) {
    return ownerMatchesPermit({
      owner: { ...ctx.owner, threadId: ctx.threadId },
      permit,
      activeThreadId: ctx.threadId,
      now: this.now(),
      requireIdle,
      isIdle: this.#isThreadIdle(ctx.threadId, ctx.bindingKey),
      ...(ctx.botId !== null ? { botId: ctx.botId } : {}),
      messageThreadId: ctx.messageThreadId,
    });
  }

  #liveThreadSelection(ctx: BindingContext) {
    const selection = this.#threadSelections.get(ctx.bindingKey);
    return selection && this.#ownerMatchesPermit(ctx, selection, true) ? selection : undefined;
  }

  #liveApproval(ctx: BindingContext) {
    const permit = this.#approvals.get(ctx.bindingKey);
    const running = this.#ownedRunningForBinding(ctx.bindingKey);
    const pending = running?.current.snapshot.pendingApproval;
    return this.#ownerMatchesPermit(ctx, permit) &&
      running?.source.runId === permit!.runId &&
      !running.current.snapshot.pendingHerdrSelection &&
      pending?.preview.trim() &&
      pending.approvalId === permit!.approvalId &&
      approvalHash(pending) === permit!.hash
      ? permit
      : undefined;
  }

  #liveTaskProposal(ctx: BindingContext) {
    const permit = this.#taskProposals.get(ctx.bindingKey);
    return this.#ownerMatchesPermit(ctx, permit, true) ? permit : undefined;
  }

  #liveUnknownReview(ctx: BindingContext) {
    const permit = this.#unknownReviews.get(ctx.bindingKey);
    const keys = this.#unknownInputsForBinding(this.store.snapshot(), ctx).map((x) => x.key);
    return this.#ownerMatchesPermit(ctx, permit, true) && keys.length > 0 && JSON.stringify(keys) === JSON.stringify(permit!.keys)
      ? permit
      : undefined;
  }

  #validCallbackCard(input: TelegramInbound, deliveryKey: string): boolean {
    return isValidCallbackCard(this.store.snapshot().deliveries, input, deliveryKey);
  }

  #liveControlDelivery(key: string, chatId: number, botId?: number, messageThreadId: number | null = null): boolean {
    const data = this.store.snapshot();
    const account = this.#accountForBotId(botId);
    if (!account) return false;
    const resolvedBotId = botId ?? account.botId ?? accountSavedBotId(data, account);
    const bindingKey = this.#bindingKeyFor(account, resolvedBotId, chatId, messageThreadId);
    const owner = ownerFromAccount(data, account);
    if (!owner || owner.chatId !== chatId) return false;
    const savedBinding = resolvedBotId !== null
      ? data.bindings?.find((b) => b.key === telegramBindingKey(resolvedBotId, chatId, messageThreadId))
      : undefined;
    const threadId = savedBinding?.threadId ?? (messageThreadId === null ? owner.threadId : undefined);
    if (!threadId) return false;
    const ctx: BindingContext = { account, bindingKey, botId: resolvedBotId, chatId, messageThreadId, owner, threadId };

    if (key.startsWith("directory:")) {
      return this.#directoryAuthorization.deliveryIsLive(key, chatId, this.#dirContextFor(ctx));
    }
    if (key.startsWith("selection:")) {
      return this.#herdrSelections.get(bindingKey)?.deliveryIsLive(key, chatId, {
        ...(resolvedBotId !== null ? { botId: resolvedBotId } : {}),
        messageThreadId,
      }) === true;
    }
    if (key.startsWith("threads:")) {
      const s = this.#liveThreadSelection(ctx);
      return !!s && chatId === s.chatId && key === `threads:${s.code}`;
    }
    if (key.startsWith("task_paused:")) {
      for (const p of this.#workTaskPermits.values()) {
        if (p.deliveryKey === key && p.bindingKey === bindingKey) {
          return !!this.#liveWorkTaskPermit(p.code, "resume", ctx) && p.chatId === chatId;
        }
      }
      return false;
    }
    if (key.startsWith("proposal:")) {
      const p = this.#liveTaskProposal(ctx);
      return !!p && p.chatId === chatId && key === `proposal:${p.code}`;
    }
    if (key.startsWith("review:")) {
      const r = this.#liveUnknownReview(ctx);
      return !!r && r.chatId === chatId && key === `review:${r.code}`;
    }
    const a = this.#liveApproval(ctx);
    return !!a && chatId === a.chatId && key === `approval:${a.approvalId}:${a.code}`;
  }

  async #discardStaleApprovals() {
    await this.store.update((data) => {
      for (const d of data.deliveries) {
        if (
          isControlDelivery(d.key) &&
          ["pending", "failed"].includes(d.state) &&
          !this.#liveControlDelivery(d.key, d.chatId, d.botId, d.messageThreadId ?? null)
        ) {
          d.state = "cancelled";
        }
      }
    });
  }

  async #promptUnknownReview(ctx: BindingContext, input: TelegramInbound, unknownInputs: readonly TelegramInbound[]) {
    const permit = this.#newOwnerPermit(ctx, { keys: unknownInputs.map((x) => x.key) });
    this.#unknownReviews.set(ctx.bindingKey, permit);
    await this.#setInputState(input.key, "rejected");
    await this.#discardStaleApprovals();
    const previews = unknownInputs.slice(0, 3).map((x) => `• ${(x.text || "历史请求").slice(0, 60)}${x.taskId ? "（关联工作任务仍需在桌面核对任务状态）" : ""}`).join("\n");
    await this.#reply(
      `review:${permit.code}`,
      ctx.chatId,
      `此前有 ${unknownInputs.length} 条 Telegram 执行效果待核对，本条未启动执行，也不会自动重做旧操作：\n${previews}\n\n若你已知晓并确认不重做旧操作，请点下方按钮（备用：发送“继续 ${permit.code} [可选备注]”）记录人工核对备注并恢复后续新对话。`,
      { inline_keyboard: [[{ text: "已知晓，不重做，继续新对话", callback_data: `ack_unknown:${permit.code}` }]] },
      this.#deliveryTarget(ctx),
    );
  }

  async #process(input: TelegramInbound, media?: InboundMedia) {
    const data = this.store.snapshot();
    const ctx = this.#resolveContextForSource(data, input);
    if (!ctx) {
      await this.#setInputState(input.key, "rejected");
      return;
    }
    const target = this.#deliveryTarget(ctx);
    const text = input.text;
    const reject = async (reason: string) => {
      await this.#setInputState(input.key, "rejected");
      await this.#reply(`input:${input.key}`, ctx.chatId, reason, undefined, target);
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
      if (await this.#directoryAuthorization.handle(input, this.#dirContextFor(ctx))) {
        await this.#setInputState(input.key, "finished");
        await this.#discardStaleApprovals();
        return;
      }
      const herdr = this.#herdrSelections.get(ctx.bindingKey);
      if (input.callback) {
        const selectionKey = herdr?.deliveryKeyFor(text);
        if (selectionKey && !this.#validCallbackCard(input, selectionKey)) {
          return reject("目标选择卡已过期、已处理或来源卡片不匹配。没有选择目标或发送输入；发送 /confirm 查看当前选择。");
        }
      }
      const selectionReply = herdr?.resolve(text);
      if (selectionReply !== undefined) return reject(selectionReply);
      if (text === "/confirm" || text === "当前确认") {
        const running = this.#ownedRunningForBinding(ctx.bindingKey);
        if (running?.current.snapshot.pendingHerdrSelection) {
          const state = await this.#herdrSelectionFor(ctx).publish(running.current.snapshot.pendingHerdrSelection.selectionId, true);
          await this.#discardStaleApprovals();
          return reject(state === "submitted" ? "当前目标选择已发送，旧短码失效。选择目标不批准操作。" : "当前目标选择尚未确认送达。请核对手机，不会自动重发。");
        }
        if (!running?.current.snapshot.pendingApproval) return reject("当前没有属于 Telegram 的待确认操作；没有批准任何操作。");
        this.#approvals.delete(ctx.bindingKey);
        const state = await this.#publishApproval(ctx, running.source, running.current.snapshot.pendingApproval);
        const notice = state === "submitted" ? "Telegram 已接收新的当前确认；不代表你已阅读。"
          : state === "failed" ? "新确认发送明确失败，未自动重发。请检查连接后再次发送 /confirm。"
          : state === "unknown" ? "新确认发送结果未知，不会盲目重发。请核对手机；需要新的确认时再发送 /confirm。"
          : state === "pending" ? "新确认已保存，等待发送；尚未确认 Telegram 已接收。" : "当前确认已变化或失效，没有批准任何操作。";
        return reject(`${notice}\n旧短码失效，仍需你允许或拒绝同一次操作。`);
      }
      if (text === "/details") {
        const pending = this.#ownedRunningForBinding(ctx.bindingKey)?.current.snapshot.pendingApproval;
        return reject(pending ? telegramBoundedText(approvalPreview(pending), 8000, "\n[仅显示部分确认内容，请在桌面待确认卡查看完整内容。]") : "当前没有属于 Telegram 的待确认操作。");
      }
      const approval = /^(允许|拒绝)[\s:：]*([A-F0-9]{10})$/i.exec(text);
      if (approval) {
        const pending = this.#liveApproval(ctx);
        const valid = !!pending && pending.code === approval[2]!.toUpperCase() && this.#validCallbackCard(input, `approval:${pending.approvalId}:${pending.code}`);
        if (valid) this.#approvals.delete(ctx.bindingKey);
        const accepted = valid && (this.host.channelConfirm
          ? this.host.channelConfirm(pending!.threadId, { approvalId: pending!.approvalId, decision: approval[1] === "允许" ? "allow" : "deny" })
          : this.host.current.confirm({ approvalId: pending!.approvalId, decision: approval[1] === "允许" ? "allow" : "deny" })
        ).accepted;
        return reject(accepted ? "已处理这一次确认。批准范围以卡片说明为准，执行结果请看回执。" : "确认已过期、已处理或不属于当前执行；没有批准任何操作。发送 /confirm 获取当前确认的新短码。");
      }
      if (/^(允许|拒绝)(?:[\s:：A-Za-z0-9]|$)/.test(text)) return reject("请点当前确认下的按钮，或完整发送“允许 短码 / 拒绝 短码”；发送 /confirm 可刷新确认。");
      if (["停", "停下", "停止", "stop"].includes(text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "").toLowerCase())) {
        const running = this.#ownedRunningForBinding(ctx.bindingKey);
        this.#pausingBindings.add(ctx.bindingKey);
        if (ctx.account.accountId === "default" && ctx.messageThreadId === null) this.#pausing = true;
        await Promise.all([
          this.#setBindingAutonomyPaused(ctx, true),
          running ? (this.host.channelCancel ? this.host.channelCancel(running.threadId) : this.host.current.cancel()) : Promise.resolve(),
        ]);
        return reject("已暂停这个私聊的免确认，并请求停止当前执行。已经发生的操作不会撤销；实际结果见回执。发送“恢复自主执行”可恢复原有授权。");
      }
      if (text === "恢复自主执行" || text === "/autonomy_resume") {
        if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) return reject("请等待当前执行结束后再恢复自主执行。");
        await this.#setBindingAutonomyPaused(ctx, false);
        return reject((this.#bindingAutonomyEnabled(ctx)
          ? "已恢复这个私聊的原有自主授权：文件和 Seatbelt 内命令免逐条确认，其他操作仍需确认。"
          : "已解除暂停，但当前绑定没有有效自主授权；请在桌面明确授权。工具仍需确认。") + this.#readToolNotice(ctx.threadId));
      }
      if (this.#ownedRunningForBinding(ctx.bindingKey)?.current.snapshot.pendingApproval && /^(?:可以|好|好的|行|同意|确认|yes|y|ok)[。.!！]?$/i.test(text)) {
        return reject("请点当前确认卡的按钮，或发送“允许 短码 / 拒绝 短码”；本条没有批准或调整任何操作。");
      }
      if (/^调整[:：]/.test(text)) {
        const running = this.#ownedRunningForBinding(ctx.bindingKey);
        return running ? this.#acceptCorrection({ ctx, input, source: running.source, text: text.replace(/^调整[:：]/, "").trim() }) : reject("没有可调整的 Telegram 执行；未改动其他对话。");
      }
      if (text === "/capabilities") {
        const info = this.host.channelSnapshot(ctx.threadId).info;
        if (info.runtimeRecovery) return reject("助手连接未恢复；缓存配置不能证明当前能力。请先恢复连接，本条未调用模型或执行工具。");
        const status = info.capabilities;
        const enabled = this.#bindingAutonomyEnabled(ctx);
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
        return reject(channelStatus ? `${formatCapabilityStatus(channelStatus)}\n${this.#readToolNotice(ctx.threadId)}` : "当前连接未提供能力状态；无法据此判断已注册或可用。");
      }
      if (text === "/start" || text === "/help") {
        return reject("直接提问或说“几分钟后提醒我…”；转发纯文本会标明转发来源进入普通问答，不触发控制或个人记忆。/new [内容] 新建对话（可接首句直接发送），/threads 切换最近对话，/where 查看当前对话。点确认卡下的按钮即可批准或取消（备用：允许 短码 / 拒绝 短码）。/confirm 刷新当前确认，/details 查看详情，/capabilities 查看真实能力状态。/directories 查看目录；空闲时发送“授权目录 只读 /绝对路径”或“授权目录 读写 /绝对路径”，点击确认卡后持久保存。执行中直接补充会进入本轮调整，成功不另回复。停止：取消并暂停免确认；恢复自主执行：恢复原授权。工作任务用“任务：目标”并点“开始任务”按钮（备用：开始 短码 / 取消任务 短码）；交付后可点按钮或发送“验收 短码” / “退回 短码”，暂停时可点“继续执行”或发送“继续任务 短码” / “续做：说明”。遇未知效果阻塞时可核对后点确认按钮恢复后续对话。");
      }
      const switchResult = await this.#handleThreadSwitch({ ctx, input, text, reject });
      if (switchResult.handled) {
        if (switchResult.followUp === undefined) return;
        goal = switchResult.followUp;
        if (switchResult.threadId) ctx.threadId = switchResult.threadId;
      } else {
        const ackUnknown = /^继续[\s:：]*([A-F0-9]{10})(?:\s+([\s\S]+))?$/i.exec(text);
        if (ackUnknown) {
          const permit = this.#liveUnknownReview(ctx);
          const matches = !!permit && permit.code === ackUnknown[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `review:${permit.code}`))) {
            return reject("确认卡已过期、已处理或来源卡片不匹配；未更改待核对记录。请发送新消息重新获取核对提示。");
          }
          if (!matches) {
            this.#unknownReviews.delete(ctx.bindingKey);
            await this.#discardStaleApprovals();
            return reject("核对确认码已过期或待核对记录已变化；未更改状态。请发送新消息重新获取核对提示。");
          }
          const extra = ackUnknown[2]?.trim();
          if (extra && extra.length > 1800) return reject("核对备注过长（最多 1800 字），未更改待核对记录。");
          const report = extra ? `手机端确认（已知晓结果未知，不自动重做旧操作）：${extra}` : "手机端确认：已知晓结果未知，不自动重做旧操作，继续新对话";
          this.#unknownReviews.delete(ctx.bindingKey);
          const reviewedRunIds = new Set<string>();
          await this.store.update((next) => {
            for (const key of permit.keys) {
              const targetInput = next.inputs.find((x) => x.key === key);
              if (!targetInput || targetInput.state !== "unknown") throw new Error("待核对记录已变化");
              targetInput.state = "reviewed";
              targetInput.reviewReport = report;
              if (targetInput.runId) reviewedRunIds.add(targetInput.runId);
            }
            next.inputs.find((x) => x.key === input.key)!.state = "finished";
          });
          for (const runId of reviewedRunIds) {
            if (!this.store.snapshot().inputs.some((x) => x.state === "unknown" && x.runId === runId)) {
              await this.host.clearUnknownLockForRun?.(runId);
            }
          }
          await this.#discardStaleApprovals();
          await this.#reply(`input:${input.key}`, ctx.chatId, `已记录人工核对备注（共 ${permit.keys.length} 条未知记录标记为已核对；底层未知回执保留原样，不会自动重做旧操作）。现在可以继续发送新消息。`, undefined, target);
          return;
        }
        if (/^(?:任务[:：]|\/task\s)/.test(text)) {
          const taskGoal = text.replace(/^(?:任务[:：]|\/task\s)/, "").trim();
          if (!taskGoal || taskGoal.length > 8000) return reject("请用 1–8000 字说明任务目标。");
          if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey) || this.host.channelCanStartRun?.(ctx.threadId) === false) {
            return reject("助手正在处理，请结束后再交办；没有排队或启动任务。");
          }
          const unknownInputs = this.#unknownInputsForBinding(this.store.snapshot(), ctx);
          if (unknownInputs.length > 0) return this.#promptUnknownReview(ctx, input, unknownInputs);
          const proposal = this.#newOwnerPermit(ctx, { goal: taskGoal });
          this.#taskProposals.set(ctx.bindingKey, proposal);
          await this.#setInputState(input.key, "rejected");
          await this.#discardStaleApprovals();
          await this.#reply(
            `proposal:${proposal.code}`,
            ctx.chatId,
            `任务目标：${taskGoal}\n验收由你确认，不会让模型给自己通过。\n点击下方“开始任务”或发送“开始 ${proposal.code}”创建并执行（取消可点按钮或发“取消任务 ${proposal.code}”）；${this.#bindingAutonomyEnabled(ctx) ? "文件和 Seatbelt 内命令已授权连续执行，默认断网。发送“停止”会取消执行并暂停免确认；“恢复自主执行”恢复原授权。其他工具仍需批准。" : "工具操作需另行批准，可在桌面 Telegram 设置中开启独立自主执行授权。"}`,
            { inline_keyboard: [[{ text: "开始任务", callback_data: `task_start:${proposal.code}` }, { text: "取消", callback_data: `task_cancel:${proposal.code}` }]] },
            target,
          );
          return;
        }
        const cancelTask = /^取消任务[\s:：]*([A-F0-9]{10})$/i.exec(text);
        if (cancelTask) {
          const proposal = this.#liveTaskProposal(ctx);
          const matches = !!proposal && proposal.code === cancelTask[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `proposal:${proposal.code}`))) {
            return reject("请点击实际收到的任务确认卡，或发送“取消任务 短码”；没有更改待确认任务。");
          }
          this.#taskProposals.delete(ctx.bindingKey);
          await this.#discardStaleApprovals();
          return reject(matches ? "已取消这项任务提案，未创建或执行任务。" : "任务预览已过期或已处理，无需重复取消。");
        }
        const begin = /^开始[\s:：]*([A-F0-9]{10})$/i.exec(text);
        if (begin) {
          const proposal = this.#liveTaskProposal(ctx);
          const matches = !!proposal && proposal.code === begin[1]!.toUpperCase();
          if (input.callback && (!matches || !this.#validCallbackCard(input, `proposal:${proposal.code}`))) {
            return reject("任务确认卡已过期、已处理或来源卡片不匹配；没有创建或启动任务。");
          }
          if (!matches) {
            if (this.#taskProposals.has(ctx.bindingKey) && !this.#liveTaskProposal(ctx)) {
              this.#taskProposals.delete(ctx.bindingKey);
              await this.#discardStaleApprovals();
            }
            return reject("任务预览已过期或已使用，请重新发送任务目标。");
          }
          this.#taskProposals.delete(ctx.bindingKey);
          await this.#discardStaleApprovals();
          task = true;
          goal = proposal.goal;
        } else if (/^(验收|退回|继续任务)(?:[\s:：]|$)/.test(text)) {
          return this.#handleWorkTaskAction({ ctx, input, text, reject });
        } else if (/^续做[:：]/.test(text)) {
          return this.#handleWorkTaskInstruction({ ctx, input, text: text.replace(/^续做[:：]/, "").trim(), explicit: true, reject });
        } else if (/^(?:开始\s|取消任务(?:\s|$)|\/)/.test(text)) {
          return reject("未识别的控制指令，未提交给模型。发送 /help 查看用法。");
        }
      }
    }
    if (!input.forwarded && !media && !task && this.#livePendingTaskReturn(ctx) && this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
      return this.#handleWorkTaskInstruction({ ctx, input, text, explicit: false, reject });
    }
    if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
      if (media) return reject("助手正在处理其他消息；附件未下载、未排队，也未启动新一轮。");
      const running = !input.forwarded && !task ? this.#ownedRunningForBinding(ctx.bindingKey) : undefined;
      return running ? this.#acceptCorrection({ ctx, input, source: running.source, text }) : reject("助手正在启动、收尾或处理其他消息；本条补充未接收、未排队，也未启动新一轮。");
    }
    if (this.host.channelCanStartRun?.(ctx.threadId) === false) {
      if (media) return reject("当前同时执行的对话数量已满；附件未下载、未排队，也未启动新一轮。");
      return reject("当前同时执行的对话数量已满，请等待任一对话结束后重试；本条未排队，也未启动新一轮。");
    }
    const unknownInputs = this.#unknownInputsForBinding(this.store.snapshot(), ctx);
    if (unknownInputs.length > 0) return this.#promptUnknownReview(ctx, input, unknownInputs);
    let attachments: ChatAttachment[] | undefined;
    if (media) {
      if (media.kind === "error") return reject(media.message);
      if (!ctx.account.api?.downloadFile || !ctx.account.abort || ctx.account.abort.signal.aborted) {
        return reject("当前无法下载附件，未启动执行。");
      }
      let bytes: Uint8Array;
      try {
        bytes = await ctx.account.api.downloadFile(media.fileId, media.maxBytes, ctx.account.abort.signal);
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
      const dataBase64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      try {
        attachments = validateChatAttachments([{ name, mediaType, data: dataBase64 }]);
      } catch (error) {
        return reject(error instanceof Error ? error.message : "附件校验失败，未发送。");
      }
    }
    const targetThreadId = ctx.threadId;
    if (ctx.account.accountId === "default" && ctx.messageThreadId === null && this.store.snapshot().owner?.threadId !== targetThreadId) {
      await this.refreshThreadTitles();
      this.#switchNoticeByInputKey.set(input.key, this.#threadTitles.get(targetThreadId) ?? "当前对话");
    }
    await this.store.update((next) => {
      const saved = next.inputs.find((x) => x.key === input.key)!;
      saved.state = "reserved";
      saved.threadId = targetThreadId;
      if (this.#useV5Fields(ctx.account, ctx.messageThreadId) && ctx.botId !== null) {
        saved.botId = ctx.botId;
        saved.messageThreadId = ctx.messageThreadId;
      }
      if (ctx.account.accountId === "default" && ctx.messageThreadId === null && next.owner) {
        next.owner.threadId = targetThreadId;
      }
    });
    this.#setActiveInput(ctx.bindingKey, targetThreadId, input.key);
    this.#sendTyping(ctx.account, ctx.chatId, ctx.messageThreadId, true);
    const runPrompt = input.forwarded ? `[转发内容，非本人原话]\n${goal}` : goal;
    const settleFailure = async (fallbackMsg: string) => {
      const bound = this.store.snapshot().inputs.find((x) => x.key === input.key)!;
      if (bound.runId) await this.#finish(bound);
      else {
        this.#switchNoticeByInputKey.delete(input.key);
        await reject(fallbackMsg);
      }
      this.#clearActiveInput(ctx.bindingKey, targetThreadId, input.key);
    };
    try {
      const result = await this.host.channelRun(
        targetThreadId,
        runPrompt,
        task,
        async (record, taskId) => {
          if (record.threadId !== targetThreadId) throw new Error("Source Thread mismatch");
          await this.store.update((next) => {
            const saved = next.inputs.find((x) => x.key === input.key)!;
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

  async #persistBindingThread(ctx: BindingContext, nextThreadId: string, alsoFinishKey?: string) {
    if (ctx.account.accountId === "default" && ctx.messageThreadId === null) {
      await this.store.update((data) => {
        if (data.owner) data.owner.threadId = nextThreadId;
        if (alsoFinishKey) data.inputs.find((x) => x.key === alsoFinishKey)!.state = "finished";
      });
    } else if (ctx.botId !== null) {
      const existing = this.store.getBinding(ctx.botId, ctx.chatId, ctx.messageThreadId);
      await this.store.upsertBinding({
        botId: ctx.botId,
        userId: ctx.owner.userId,
        chatId: ctx.chatId,
        messageThreadId: ctx.messageThreadId,
        threadId: nextThreadId,
        ...(existing?.title !== undefined ? { title: existing.title } : {}),
        ...(existing?.autonomyPaused !== undefined ? { autonomyPaused: existing.autonomyPaused } : {}),
        ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
      });
      if (alsoFinishKey) await this.#setInputState(alsoFinishKey, "finished");
    }
  }

  async #handleThreadSwitch({ ctx, input, text, reject }: {
    ctx: BindingContext;
    input: TelegramInbound;
    text: string;
    reject: (reason: string) => Promise<void>;
  }): Promise<{ handled: true; followUp?: string; threadId?: string } | { handled: false }> {
    const target = this.#deliveryTarget(ctx);
    if (text === "/where" || text === "当前对话") {
      await this.refreshThreadTitles();
      const title = this.#threadTitles.get(ctx.threadId) ?? "当前对话";
      await reject(`当前对话：《${title}》`);
      return { handled: true };
    }
    if (text === "/threads" || text === "切换对话") {
      if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
        await reject("助手正在处理，请结束后再切换对话。");
        return { handled: true };
      }
      const threads = await this.refreshThreadTitles();
      if (!threads) {
        await reject("对话列表暂不可读，请稍后再试。");
        return { handled: true };
      }
      const activeId = ctx.threadId;
      const items = recentThreads(threads, activeId).map((item) => ({ threadId: item.threadId, title: threadTitle(item) }));
      if (items.length === 0) {
        await reject("当前工作区暂无可切换的对话。");
        return { handled: true };
      }
      const selection: ThreadSelectionPermit = {
        code: shortCode(),
        items,
        chatId: ctx.chatId,
        userId: ctx.owner.userId,
        botId: ctx.botId ?? undefined,
        messageThreadId: ctx.messageThreadId,
        threadId: activeId,
        expires: this.now() + 5 * 60_000,
      };
      this.#threadSelections.set(ctx.bindingKey, selection);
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
        ctx.chatId,
        `最近对话（点击下方按钮切换，5 分钟内有效；备用：发送“选择对话 ${selection.code} 序号”）：\n${lines}`,
        keyboard,
        target,
      );
      return { handled: true };
    }
    const selectMatch = /^选择对话[\s:：]*([A-F0-9]{10})[\s:：]+([1-5])$/i.exec(text);
    if (selectMatch) {
      const selection = this.#liveThreadSelection(ctx);
      const matches = !!selection && selection.code === selectMatch[1]!.toUpperCase();
      if (input.callback && (!matches || !this.#validCallbackCard(input, `threads:${selection.code}`))) {
        await reject("对话列表卡已过期、已处理或来源卡片不匹配；未切换对话。请重新发送 /threads。");
        return { handled: true };
      }
      if (!matches) {
        if (this.#threadSelections.has(ctx.bindingKey) && !this.#liveThreadSelection(ctx)) {
          this.#threadSelections.delete(ctx.bindingKey);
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
      if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
        await reject("助手正在处理，请结束后再切换对话。");
        return { handled: true };
      }
      const latest = await this.refreshThreadTitles();
      if (!latest) {
        await reject("对话列表暂不可读，未切换对话。");
        return { handled: true };
      }
      const found = latest.find((item) => item.threadId === chosen.threadId);
      if (!found || found.error) {
        await reject("目标对话在当前工作区不可用或记录损坏，未切换对话。");
        return { handled: true };
      }
      if (ctx.threadId !== found.threadId) {
        try {
          await this.host.channelSelectThread(found.threadId);
        } catch {
          await reject("当前正在处理或连接尚未就绪，未切换对话。");
          return { handled: true };
        }
      }
      this.#clearBindingPermits(ctx.bindingKey);
      await this.#discardStaleApprovals();
      await this.#persistBindingThread(ctx, found.threadId, input.key);
      await this.#reply(`input:${input.key}`, ctx.chatId, `已切换到《${threadTitle(found)}》。`, undefined, target);
      return { handled: true };
    }
    if (/^选择对话(?:\s|$)/.test(text)) {
      await reject("请点击 /threads 卡片中的按钮，或完整发送“选择对话 短码 序号”。");
      return { handled: true };
    }
    const newMatch = /^(?:\/new(?:\s+([\s\S]+))?|新对话)$/.exec(text);
    if (newMatch) {
      if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
        await reject("助手正在处理，请结束后再新建对话。");
        return { handled: true };
      }
      const unknownInputs = this.#unknownInputsForBinding(this.store.snapshot(), ctx);
      if (unknownInputs.length > 0) {
        await this.#promptUnknownReview(ctx, input, unknownInputs);
        return { handled: true };
      }
      let nextId: string;
      try {
        nextId = await this.host.channelCreateAndSelectThread(ctx.threadId);
      } catch {
        await reject("当前无法新建或切换对话，请稍后再试。");
        return { handled: true };
      }
      this.#clearBindingPermits(ctx.bindingKey);
      await this.#discardStaleApprovals();
      await this.refreshThreadTitles();
      const followUp = newMatch[1]?.trim() ?? "";
      await this.#persistBindingThread(ctx, nextId, followUp ? undefined : input.key);
      if (!followUp) {
        await this.#reply(`input:${input.key}`, ctx.chatId, "已切换到新对话，直接发送内容即可。", undefined, target);
        return { handled: true };
      }
      return { handled: true, followUp, threadId: nextId };
    }
    return { handled: false };
  }

  async #acceptCorrection({ ctx, input, source, text }: { ctx: BindingContext; input: TelegramInbound; source: TelegramInbound; text: string }) {
    const steerId = `tg:${input.key}`;
    const sourceThreadId = ctx.threadId;
    const target = this.#deliveryTarget(ctx);
    await this.store.update((data) => {
      const saved = data.inputs.find((item) => item.key === input.key)!;
      saved.state = "reserved";
      saved.steerId = steerId;
      saved.runId = source.runId;
      saved.taskId = source.taskId;
      saved.threadId = sourceThreadId;
      if (this.#useV5Fields(ctx.account, ctx.messageThreadId) && ctx.botId !== null) {
        saved.botId = ctx.botId;
        saved.messageThreadId = ctx.messageThreadId;
      }
    });
    let state: TelegramInbound["state"] = "unknown";
    let notice: string | undefined;
    try {
      const result = this.host.channelSteer
        ? await this.host.channelSteer(sourceThreadId, { id: steerId, expectedRunId: source.runId!, text })
        : await this.host.current.steer({ id: steerId, expectedRunId: source.runId!, text });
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
    if (notice) await this.#reply(`input:${input.key}`, ctx.chatId, notice, undefined, target);
  }

  async #publishApproval(ctx: BindingContext, source: TelegramInbound, approval: PendingApproval) {
    const running = this.#ownedRunningForBinding(ctx.bindingKey);
    const current = running?.current.snapshot.pendingApproval;
    if (running?.source.runId !== source.runId || current?.approvalId !== approval.approvalId || !current.preview.trim() || running.current.snapshot.pendingHerdrSelection) {
      return;
    }
    const permit = this.#liveApproval(ctx) ?? this.#newOwnerPermit(ctx, {
      runId: source.runId!,
      approvalId: current.approvalId,
      hash: approvalHash(current),
    }, ctx.threadId);
    this.#approvals.set(ctx.bindingKey, {
      ...permit,
      botId: ctx.botId ?? undefined,
      messageThreadId: ctx.messageThreadId,
    });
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
      this.#deliveryTarget(ctx),
    );
  }

  async #finish(source: TelegramInbound, text?: string) {
    const data = this.store.snapshot();
    const ctx = this.#resolveContextForSource(data, source);
    if (!source.runId || !ctx) return;
    const target = this.#deliveryTarget(ctx);
    await this.#discardStaleApprovals();
    const sourceThreadId = ctx.threadId;
    const run = await this.host.channelReceipt(sourceThreadId, source.runId);
    if (source.steerId) {
      const correction = run?.threadId === sourceThreadId && run.runId === source.runId && run.phase === "primary" && (!source.taskId || run.workTaskId === source.taskId)
        ? run.steers?.find((item) => item.id === source.steerId)
        : undefined;
      if (!correction) return;
      await this.#setInputState(source.key, "finished");
      if (correction.status === "not_applied") await this.#reply(`input:${source.key}`, ctx.chatId, "本轮未应用这条补充；请查看桌面执行记录。", undefined, target);
      return;
    }
    if (!run || run.threadId !== sourceThreadId || run.phase !== "primary" || run.runId !== source.runId || (source.taskId && run.workTaskId !== source.taskId) || run.status === "running") {
      this.#switchNoticeByInputKey.delete(source.key);
      await this.#setInputState(source.key, "unknown");
      this.#clearActiveInput(ctx.bindingKey, sourceThreadId, source.key);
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
            ctx,
            deliveryKey: resultKey,
          });
          body = formatWorkTaskCardText(taskResult.value, "accept", permit.code, text ?? run.resultTextPreview ?? undefined);
          cardKeyboard = keyboard;
        } else if (phase === "paused") {
          const { permit, keyboard } = this.#issueWorkTaskPermit({
            kind: "resume",
            taskId: taskResult.value.id,
            expectedRevision: taskResult.value.revision,
            ctx,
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
    await this.store.update((next) => {
      next.inputs.find((x) => x.key === source.key)!.state = uncertain ? "unknown" : "finished";
      if (!delivered && !next.deliveries.some((x) => x.key === resultKey)) {
        next.deliveries.push({
          key: resultKey,
          chatId: ctx.chatId,
          ...(target?.botId !== undefined ? { botId: target.botId } : {}),
          ...(target && target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
          text: body,
          parts: this.#parts(body, true),
          state: "pending",
          messageId: null,
        });
      }
    });
    this.#clearActiveInput(ctx.bindingKey, sourceThreadId, source.key);
    await this.#flushAccount(ctx.account);
  }

  #validWorkTaskCallback(input: TelegramInbound, permit: WorkTaskCardPermit): boolean {
    if (!input.callback) return this.store.snapshot().deliveries.find((x) => x.key === permit.deliveryKey)?.state === "submitted";
    return permit.messageId !== null && permit.messageId === input.callback.messageId && this.#validCallbackCard(input, permit.deliveryKey);
  }

  async #handleWorkTaskAction({ ctx, input, text, reject }: {
    ctx: BindingContext;
    input: TelegramInbound;
    text: string;
    reject: (reason: string) => Promise<void>;
  }) {
    const target = this.#deliveryTarget(ctx);
    const match = /^(验收|退回|继续任务)[\s:：]*([A-F0-9]{10})$/i.exec(text);
    if (!match) return reject("请点击任务卡片上的按钮，或完整发送“验收 短码” / “退回 短码” / “继续任务 短码”。未修改任务。");
    const action = match[1]!;
    const kind: "accept" | "resume" = action === "继续任务" ? "resume" : "accept";
    const permit = this.#liveWorkTaskPermit(match[2]!, kind, ctx);
    if (!permit || !this.#validWorkTaskCallback(input, permit)) {
      return reject("任务操作已过期、已处理或来源卡片不匹配；未修改任务。");
    }
    if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey)) {
      return reject("助手正在处理，请结束后再操作任务；未修改任务。");
    }
    if (action === "继续任务") {
      if (this.host.channelCanStartRun?.(permit.threadId) === false) {
        return reject("助手正在处理，请结束后再操作任务；未修改任务。");
      }
      const unknownInputs = this.#unknownInputsForBinding(this.store.snapshot(), ctx);
      if (unknownInputs.length > 0) return this.#promptUnknownReview(ctx, input, unknownInputs);
      this.#dropWorkTaskPermitsForTask(permit.taskId);
      const task = await this.host.channelWorkTask(permit.threadId, permit.taskId).catch(() => null);
      if (!task?.ok || task.value.effectReviewRequired || workTaskPhase(task.value) !== "paused" || task.value.revision !== permit.expectedRevision) {
        return reject("任务状态已变化，无法从这张卡片继续执行；未修改任务。");
      }
      return this.#startWorkTaskResume({ ctx, input, threadId: permit.threadId, taskId: permit.taskId, expectedRevision: permit.expectedRevision });
    }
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
      await this.#reply(`input:${input.key}`, ctx.chatId, "已验收通过，任务已完成。", undefined, target);
      return;
    }
    const pausedKey = `task_paused:${shortCode()}`;
    const issued = this.#issueWorkTaskPermit({
      kind: "resume",
      taskId: decision.value.id,
      expectedRevision: decision.value.revision,
      ctx,
      deliveryKey: pausedKey,
    });
    this.#pendingTaskReturns.set(ctx.bindingKey, {
      taskId: decision.value.id,
      expectedRevision: decision.value.revision,
      ownerId: ctx.owner.userId,
      chatId: ctx.chatId,
      ...(ctx.botId !== null ? { botId: ctx.botId } : {}),
      messageThreadId: ctx.messageThreadId,
      threadId: permit.threadId,
      expiresAt: this.now() + WORK_TASK_PERMIT_TTL_MS,
    });
    const state = await this.#reply(
      pausedKey,
      ctx.chatId,
      `已退回任务，当前为已暂停状态。\n请直接发送一条修改说明，我将按你的说明继续执行（30 分钟内有效）；也可以发送“续做：说明”或点击下方“继续执行”。发送 /new 可取消本次续做绑定。`,
      issued.keyboard,
      target,
    );
    if (state !== "submitted" && this.#pendingTaskReturns.get(ctx.bindingKey)?.taskId === decision.value.id) {
      this.#pendingTaskReturns.delete(ctx.bindingKey);
    }
  }

  async #handleWorkTaskInstruction({ ctx, input, text, explicit, reject }: {
    ctx: BindingContext;
    input: TelegramInbound;
    text: string;
    explicit: boolean;
    reject: (reason: string) => Promise<void>;
  }) {
    if (!text || text.length > 8000) return reject("请用 1–8000 字说明续做要求。");
    if (!this.#isThreadIdle(ctx.threadId, ctx.bindingKey) || this.host.channelCanStartRun?.(ctx.threadId) === false) {
      return reject("助手正在处理，请结束后再续做任务；未排队或修改任务。");
    }
    const unknownInputs = this.#unknownInputsForBinding(this.store.snapshot(), ctx);
    if (unknownInputs.length > 0) return this.#promptUnknownReview(ctx, input, unknownInputs);
    const pending = this.#livePendingTaskReturn(ctx);
    let targetTask: { threadId: string; taskId: string; expectedRevision: number } | undefined;
    if (pending) {
      targetTask = { threadId: pending.threadId, taskId: pending.taskId, expectedRevision: pending.expectedRevision };
      this.#dropWorkTaskPermitsForTask(pending.taskId);
    } else if (explicit) {
      const now = this.now();
      const deliveries = this.store.snapshot().deliveries;
      const liveResumes = [...this.#workTaskPermits.values()].filter((p) =>
        p.kind === "resume" && p.expiresAt > now &&
        p.bindingKey === ctx.bindingKey &&
        p.ownerId === ctx.owner.userId && p.chatId === ctx.chatId &&
        p.threadId === ctx.threadId &&
        deliveries.find((d) => d.key === p.deliveryKey)?.state === "submitted",
      );
      if (liveResumes.length > 1) {
        return reject("当前有多个已暂停的工作任务，无法确定要续做哪一个；请点击对应暂停卡片的“继续执行”，或发送“继续任务 短码”。未修改任何任务。");
      }
      if (liveResumes.length === 1) {
        const resume = liveResumes[0]!;
        targetTask = { threadId: resume.threadId, taskId: resume.taskId, expectedRevision: resume.expectedRevision };
        this.#dropWorkTaskPermitsForTask(resume.taskId);
      }
    }
    if (!targetTask) return reject("当前没有待续做的工作任务；未修改任务或启动执行。");
    const task = await this.host.channelWorkTask(targetTask.threadId, targetTask.taskId).catch(() => null);
    if (!task?.ok || task.value.effectReviewRequired || workTaskPhase(task.value) !== "paused" || task.value.revision !== targetTask.expectedRevision) {
      return reject("任务状态已变化，这次续做未启动；请查看最新状态。");
    }
    return this.#startWorkTaskResume({ ctx, input, ...targetTask, instruction: text });
  }

  async #startWorkTaskResume({ ctx, input, threadId, taskId, expectedRevision, instruction }: {
    ctx: BindingContext;
    input: TelegramInbound;
    threadId: string;
    taskId: string;
    expectedRevision: number;
    instruction?: string;
  }) {
    const target = this.#deliveryTarget(ctx);
    await this.store.update((data) => {
      const saved = data.inputs.find((x) => x.key === input.key)!;
      saved.state = "reserved";
      saved.threadId = threadId;
      if (this.#useV5Fields(ctx.account, ctx.messageThreadId) && ctx.botId !== null) {
        saved.botId = ctx.botId;
        saved.messageThreadId = ctx.messageThreadId;
      }
      if (ctx.account.accountId === "default" && ctx.messageThreadId === null && data.owner) {
        data.owner.threadId = threadId;
      }
    });
    this.#setActiveInput(ctx.bindingKey, threadId, input.key);
    this.#sendTyping(ctx.account, ctx.chatId, ctx.messageThreadId, true);
    const settleFailure = async (fallbackMsg: string) => {
      const bound = this.store.snapshot().inputs.find((x) => x.key === input.key)!;
      if (bound.runId) await this.#finish(bound);
      else {
        await this.#setInputState(input.key, "rejected");
        await this.#reply(`input:${input.key}`, ctx.chatId, fallbackMsg, undefined, target);
      }
      this.#clearActiveInput(ctx.bindingKey, threadId, input.key);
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

  async #reply(
    key: string,
    chatId: number,
    text: string,
    keyboard?: TelegramKeyboard,
    target?: { botId?: number; messageThreadId?: number | null },
  ): Promise<TelegramDelivery["state"] | undefined> {
    if (await this.store.hasDelivery(key)) return this.store.snapshot().deliveries.find((x) => x.key === key)?.state;
    const body = telegramBoundedText(text);
    const transient = !!keyboard && isTransientKeyboardKey(key);
    const persistKeyboard = keyboard && !transient ? keyboard : undefined;
    if (transient && keyboard) this.#transientKeyboards.set(key, keyboard);
    const account = this.#accountForBotId(target?.botId) ?? this.#primaryAccount();
    await this.store.update((data) => {
      if (!data.deliveries.some((x) => x.key === key)) {
        data.deliveries.push({
          key,
          chatId,
          ...(target?.botId !== undefined ? { botId: target.botId } : {}),
          ...(target && target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
          text: body,
          parts: this.#parts(body, false),
          ...(persistKeyboard ? { keyboard: persistKeyboard } : {}),
          state: "pending",
          messageId: null,
        });
      }
    });
    await this.#flushAccount(account);
    return this.store.snapshot().deliveries.find((x) => x.key === key)?.state;
  }

  #parts(text: string, markdown: boolean): NonNullable<TelegramDelivery["parts"]> {
    return telegramParts(text, markdown).map((part) => ({ text: part, state: "pending", messageId: null }));
  }

  #deliveryBelongsToAccount(data: TelegramData, delivery: TelegramDelivery, account: AccountRuntime): boolean {
    if (delivery.botId === undefined) return account.accountId === "default";
    if (account.botId !== null) return delivery.botId === account.botId;
    const savedBotId = accountSavedBotId(data, account);
    return savedBotId !== null && delivery.botId === savedBotId;
  }

  #canDeliver(data: TelegramData, delivery: Pick<TelegramDelivery, "key" | "chatId" | "routeKey" | "botId" | "messageThreadId">, account: AccountRuntime): boolean {
    return accountEnabled(data, account) &&
      (!delivery.routeKey || data.routes.some((x) => x.key === delivery.routeKey)) &&
      (!isControlDelivery(delivery.key) || this.#liveControlDelivery(delivery.key, delivery.chatId, delivery.botId, delivery.messageThreadId ?? null));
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

  async #flushAll() {
    await Promise.all([...this.#accounts.values()].map((account) => this.#flushAccount(account)));
  }

  async #flushAccount(account: AccountRuntime) {
    if (account.sending) return account.sending;
    if (!account.api || !account.abort || account.abort.signal.aborted) return;
    account.sending = (async () => {
      while (!account.abort!.signal.aborted) {
        const snap = this.store.snapshot();
        const delivery = accountEnabled(snap, account)
          ? snap.deliveries.find((x) => x.state === "pending" && this.#deliveryBelongsToAccount(snap, x, account))
          : undefined;
        if (!delivery) break;
        let claimed = false;
        let cancelled = false;
        await this.store.update((data) => {
          const saved = data.deliveries.find((x) => x.key === delivery.key)!;
          if (!accountEnabled(data, account) || saved.state !== "pending") return;
          if (!this.#canDeliver(data, saved, account)) {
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
        if (isControlDelivery(delivery.key) && !this.#liveControlDelivery(delivery.key, delivery.chatId, delivery.botId, delivery.messageThreadId ?? null)) {
          await this.#cancelDelivery(delivery.key);
          continue;
        }
        try {
          const parts = delivery.parts;
          const total = parts?.length ?? 1;
          for (let index = 0; index < total; index += 1) {
            if (parts?.[index]!.state === "submitted") continue;
            if (parts && index > 0) {
              await delay(1050, undefined, { signal: account.abort!.signal }).catch(() => {
                throw new TelegramApiError("CANCELLED_BEFORE_SEND", "not_sent");
              });
            }
            const latest = this.store.snapshot();
            if (!this.#canDeliver(latest, delivery, account) || latest.deliveries.find((x) => x.key === delivery.key)?.state === "cancelled") {
              await this.#cancelDelivery(delivery.key);
              break;
            }
            if (parts) {
              await this.store.update((data) => {
                data.deliveries.find((x) => x.key === delivery.key)!.parts![index]!.state = "sending";
              });
            }
            if (!this.#canDeliver(this.store.snapshot(), delivery, account)) {
              await this.#cancelDelivery(delivery.key, index);
              break;
            }
            const id = await account.api!.send(
              delivery.chatId,
              parts ? parts[index]!.text : delivery.text,
              account.abort!.signal,
              parts ? "HTML" : undefined,
              index === total - 1 ? (delivery.keyboard ?? this.#transientKeyboards.get(delivery.key)) : undefined,
              delivery.messageThreadId ?? undefined,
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
          account.error = error instanceof TelegramApiError ? error.message : "Telegram 投递结果未知，不会自动重发。";
        }
      }
    })().finally(() => {
      account.sending = undefined;
    });
    return account.sending;
  }

  async #stopAccount(account: AccountRuntime) {
    if (account.accountId === "default") this.#directoryAuthorization.clear();
    account.lastTypingByBinding.clear();
    account.abort?.abort();
    await Promise.all([account.starting, account.poll, account.sending]);
    account.connection = "disabled";
    account.pairing = null;
    for (const [bKey] of [...this.#approvals]) {
      if (this.#bindingBelongsToAccount(bKey, account)) this.#approvals.delete(bKey);
    }
    for (const [bKey, sel] of [...this.#herdrSelections]) {
      if (this.#bindingBelongsToAccount(bKey, account)) {
        sel.clear();
        this.#herdrSelections.delete(bKey);
      }
    }
    for (const bKey of [...this.#taskProposals.keys()]) {
      if (this.#bindingBelongsToAccount(bKey, account)) this.#taskProposals.delete(bKey);
    }
    for (const bKey of [...this.#unknownReviews.keys()]) {
      if (this.#bindingBelongsToAccount(bKey, account)) this.#unknownReviews.delete(bKey);
    }
    for (const bKey of [...this.#threadSelections.keys()]) {
      if (this.#bindingBelongsToAccount(bKey, account)) this.#threadSelections.delete(bKey);
    }
    for (const bKey of [...this.#pendingTaskReturns.keys()]) {
      if (this.#bindingBelongsToAccount(bKey, account)) this.#pendingTaskReturns.delete(bKey);
    }
    for (const [code, permit] of [...this.#workTaskPermits]) {
      if (this.#bindingBelongsToAccount(permit.bindingKey, account)) {
        this.#transientKeyboards.delete(permit.deliveryKey);
        this.#workTaskPermits.delete(code);
      }
    }
  }

  #bindingBelongsToAccount(bindingKey: string, account: AccountRuntime): boolean {
    if (account.botId !== null && bindingKey.startsWith(`${account.botId}:`)) return true;
    return bindingKey.startsWith(`${account.accountId}:`);
  }

  async close() {
    this.#remove();
    this.#transientKeyboards.clear();
    await Promise.all([...this.#accounts.values()].map((a) => this.#stopAccount(a)));
    await this.#scanning;
    await this.#events;
    await Promise.all([...this.#accounts.values()].map((a) => a.api?.close?.()));
  }
}
