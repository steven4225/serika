import {
  ExecutionRecordStore,
  MODEL_TIME_ZONE,
  formatLocalTaskTime,
  type ThreadNavigationEntry,
  type ThreadNavigationHost,
  type ThreadNavigationResult,
  type ThreadSwitchTarget,
} from "@serika/assistant";
import type { RunRecord } from "@serika/core";
import { threadTitle, visibleThreads } from "../shared/thread-list.js";
import type { MainToRenderer, ThreadSummary } from "../shared/ui-contract.js";
import type { DesktopThread } from "./desktop-identity.js";

interface ActiveNavigationRun {
  runId: string;
  source: DesktopThread;
  origin?: "desktop" | "telegram" | undefined;
  blocked: boolean;
  stagedThreadId?: string | undefined;
  createdThread?: DesktopThread | undefined;
}

interface ArmedThreadSwitch {
  runId: string;
  source: DesktopThread;
  origin?: "desktop" | "telegram" | undefined;
  targetThreadId: string;
}

function formatActivityTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? formatLocalTaskTime(new Date(parsed), MODEL_TIME_ZONE) : undefined;
}

/** Coordinates workspace-scoped foreground thread lookup and post-Run deferred switching. */
export class DesktopThreadNavigation implements ThreadNavigationHost {
  #pendingChannel: { task: boolean; forwarded: boolean } | undefined;
  #active: ActiveNavigationRun | undefined;
  #armed: ArmedThreadSwitch | undefined;
  #preparing = false;
  #applying: Promise<void> | undefined;

  constructor(private readonly deps: {
    currentIdentity: () => DesktopThread;
    currentOrigin?: () => "desktop" | "telegram" | undefined;
    listThreads: (query?: string) => Promise<ThreadSummary[]>;
    createThreadTarget: () => Promise<DesktopThread>;
    isIdle: () => boolean;
    preemptBackground: () => Promise<void>;
    beginSwitchState: () => void;
    applySwitch: (threadId: string, origin?: "desktop" | "telegram", runId?: string) => Promise<void>;
    settleWithoutSwitch: (error: string, runId: string, origin?: "desktop" | "telegram") => void;
  }) {}

  async withChannelContext<T>(context: { task: boolean; forwarded: boolean }, fn: () => Promise<T>): Promise<T> {
    this.#pendingChannel = context;
    try {
      return await fn();
    } finally {
      this.#pendingChannel = undefined;
    }
  }

  onPrimaryRunCreate(record: RunRecord): void {
    const source = this.deps.currentIdentity();
    const channel = this.#pendingChannel;
    this.#pendingChannel = undefined;
    this.#active = {
      runId: record.id,
      source: { threadId: source.threadId, transcriptDirectory: source.transcriptDirectory },
      origin: this.deps.currentOrigin?.(),
      blocked: record.threadId !== source.threadId || channel?.task === true || channel?.forwarded === true,
    };
  }

  /** True from primary Run completion until #replace takes ownership via #changing (or aborts). */
  isPreparingSwitch(): boolean {
    return this.#armed !== undefined || this.#preparing;
  }

  isSwitching(): boolean {
    return this.#armed !== undefined || this.#preparing || this.#applying !== undefined;
  }

  async settle(): Promise<void> {
    await this.#applying?.catch(() => undefined);
  }

  canNavigate(): boolean {
    return this.#active !== undefined && !this.#active.blocked &&
      this.#active.source.threadId === this.deps.currentIdentity().threadId;
  }

  #requireActive(): ActiveNavigationRun {
    if (!this.canNavigate()) throw new Error("Thread navigation called outside an active foreground Run");
    return this.#active!;
  }

  async list(input: { query?: string | undefined }): Promise<ThreadNavigationResult<{
    currentTitle: string;
    threads: readonly ThreadNavigationEntry[];
  }>> {
    const active = this.#requireActive();
    const currentId = active.source.threadId;
    const query = input.query;
    const summaries = await this.deps.listThreads(query);
    const current = summaries.find((item) => item.threadId === currentId);
    const currentTitle = current ? threadTitle(current) : "当前对话";
    const threads: ThreadNavigationEntry[] = visibleThreads(summaries, currentId)
      .filter((item) => !item.error && (!query || item.matchesQuery === true))
      .map((item) => {
        const activityAt = formatActivityTime(item.activityAt ?? item.savedAt);
        return {
          threadId: item.threadId,
          title: threadTitle(item),
          current: item.threadId === currentId,
          ...(activityAt ? { activityAt } : {}),
          ...(item.preview ? { preview: item.preview } : {}),
          ...(item.messageCount !== undefined ? { messageCount: item.messageCount } : {}),
          ...(item.taskCount !== undefined ? { taskCount: item.taskCount } : {}),
        };
      });
    return { ok: true, value: { currentTitle, threads } };
  }

  async requestSwitch(target: ThreadSwitchTarget): Promise<ThreadNavigationResult<{
    action: "create" | "select";
    deferred: true;
    alreadyCurrent?: boolean | undefined;
    title?: string | undefined;
    message: string;
  }>> {
    const active = this.#requireActive();
    const liveReceipt = await new ExecutionRecordStore(active.source.transcriptDirectory)
      .getRun(active.source.threadId, active.runId)
      .catch(() => null);
    if (liveReceipt?.tools.some((item) => item.status === "unknown")) {
      return {
        ok: false,
        error: {
          code: "THREAD_NAVIGATION_FORBIDDEN",
          message: "本轮存在结果未知的操作，请先在当前对话核对回执后再切换对话。",
        },
      };
    }
    if (target.action === "create") {
      let created = active.createdThread;
      if (!created) {
        try {
          created = await this.deps.createThreadTarget();
        } catch {
          return {
            ok: false,
            error: {
              code: "THREAD_CREATE_FAILED",
              message: "当前工作区对话数量已达上限或无法创建新对话，未切换对话。",
            },
          };
        }
        active.createdThread = created;
      }
      active.stagedThreadId = created.threadId;
      return {
        ok: true,
        value: {
          action: "create",
          deferred: true,
          message: "已准备新对话并将在本轮回复完成后切换；请简短告知用户下一条消息将进入新对话。",
        },
      };
    }
    const summaries = await this.deps.listThreads();
    const found = summaries.find((item) => item.threadId === target.threadId);
    if (!found) {
      return { ok: false, error: { code: "THREAD_NOT_FOUND", message: "目标对话未登记在当前工作区，未切换对话。" } };
    }
    if (found.error) {
      return { ok: false, error: { code: "THREAD_CORRUPT", message: "目标对话记录不可读或损坏，未切换对话。" } };
    }
    const title = threadTitle(found);
    if (found.threadId === active.source.threadId) {
      delete active.stagedThreadId;
      return {
        ok: true,
        value: {
          action: "select",
          deferred: true,
          alreadyCurrent: true,
          title,
          message: `当前已在《${title}》中，无需切换。`,
        },
      };
    }
    active.stagedThreadId = found.threadId;
    return {
      ok: true,
      value: {
        action: "select",
        deferred: true,
        title,
        message: `已登记在本轮回复完成后切换到《${title}》；请简短告知用户下一条消息将进入该对话（不要暴露内部 ID）。`,
      },
    };
  }

  interceptBridgeMessage(message: MainToRenderer): boolean {
    if (message.type === "result" && message.phase === "primary") {
      if (this.#active?.runId === message.result.runId) {
        const active = this.#active;
        this.#active = undefined;
        if (!active.blocked && active.stagedThreadId && message.result.status === "completed") {
          this.#armed = {
            runId: active.runId,
            source: active.source,
            origin: active.origin,
            targetThreadId: active.stagedThreadId,
          };
        }
      }
      return false;
    }
    if (message.type === "state") {
      if (this.#preparing) return true;
      if (message.state.kind === "idle") {
        this.#active = undefined;
        if (this.#armed) {
          const armed = this.#armed;
          this.#armed = undefined;
          this.#preparing = true;
          this.deps.beginSwitchState();
          this.#applying = this.#executeArmed(armed).finally(() => {
            this.#applying = undefined;
          });
          return true;
        }
      }
    }
    return false;
  }

  async #executeArmed(armed: ArmedThreadSwitch): Promise<void> {
    try {
      const receipt = await new ExecutionRecordStore(armed.source.transcriptDirectory)
        .getRun(armed.source.threadId, armed.runId)
        .catch(() => null);
      const cleanCompletion =
        receipt !== null &&
        receipt.status === "completed" &&
        receipt.workTaskId === undefined &&
        !receipt.tools.some((item) => item.status === "unknown" || item.status === "started");
      if (!cleanCompletion) {
        this.#preparing = false;
        this.deps.settleWithoutSwitch("本轮存在结果未知或未完成的操作，已保留在当前对话以便核对。", armed.runId, armed.origin);
        return;
      }
      await this.deps.preemptBackground();
      if (this.deps.currentIdentity().threadId !== armed.source.threadId || !this.deps.isIdle()) {
        this.#preparing = false;
        this.deps.settleWithoutSwitch("会话状态已变化，未自动切换对话。", armed.runId, armed.origin);
        return;
      }
      this.#preparing = false;
      const transition = this.deps.applySwitch(armed.targetThreadId, armed.origin, armed.runId);
      await transition;
    } catch (error) {
      this.#preparing = false;
      this.deps.settleWithoutSwitch(error instanceof Error ? error.message : "对话切换未完成", armed.runId, armed.origin);
    }
  }
}
