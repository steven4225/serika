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

interface ActiveNavigationRun {
  runId: string;
  sourceThreadId: string;
  sourceTranscriptDirectory: string;
  blocked: boolean;
  staged?: ThreadSwitchTarget | undefined;
}

interface ArmedThreadSwitch {
  runId: string;
  sourceThreadId: string;
  sourceTranscriptDirectory: string;
  target: ThreadSwitchTarget;
}

const forbidden = (): ThreadNavigationResult<never> => ({
  ok: false,
  error: {
    code: "THREAD_NAVIGATION_FORBIDDEN",
    message: "仅本人直接发起的普通前台对话可查找或切换对话；转发消息、工作任务与后台执行不可调用。",
  },
});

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
  #applying: Promise<void> | undefined;

  constructor(private readonly deps: {
    currentIdentity: () => { threadId: string; transcriptDirectory: string };
    listThreads: (query?: string) => Promise<ThreadSummary[]>;
    isIdle: () => boolean;
    applySwitch: (target: ThreadSwitchTarget) => Promise<void>;
    settleWithoutSwitch: (error?: string) => void;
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
    const identity = this.deps.currentIdentity();
    const channel = this.#pendingChannel;
    this.#pendingChannel = undefined;
    this.#active = {
      runId: record.id,
      sourceThreadId: identity.threadId,
      sourceTranscriptDirectory: identity.transcriptDirectory,
      blocked: record.threadId !== identity.threadId || channel?.task === true || channel?.forwarded === true,
    };
  }

  isSwitching(): boolean {
    return this.#armed !== undefined || this.#applying !== undefined;
  }

  async settle(): Promise<void> {
    await this.#applying?.catch(() => undefined);
  }

  canNavigate(): boolean {
    return this.#active !== undefined && !this.#active.blocked &&
      this.#active.sourceThreadId === this.deps.currentIdentity().threadId;
  }

  async list(input: { query?: string | undefined }): Promise<ThreadNavigationResult<{
    currentTitle: string;
    threads: readonly ThreadNavigationEntry[];
  }>> {
    if (!this.canNavigate()) return forbidden();
    const query = input.query?.trim();
    if (query !== undefined && query.length > 200) {
      return { ok: false, error: { code: "THREAD_INVALID_QUERY", message: "搜索词请保持在 200 字以内。" } };
    }
    const currentId = this.#active!.sourceThreadId;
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
    if (!this.canNavigate()) return forbidden();
    const active = this.#active!;
    if (target.action === "create") {
      active.staged = { action: "create" };
      return {
        ok: true,
        value: {
          action: "create",
          deferred: true,
          message: "已登记在本轮回复完成后新建并切换到新对话；请简短告知用户下一条消息将进入新对话。",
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
    if (found.threadId === active.sourceThreadId) {
      delete active.staged;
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
    active.staged = { action: "select", threadId: found.threadId };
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
        if (!active.blocked && active.staged && message.result.status === "completed") {
          this.#armed = {
            runId: active.runId,
            sourceThreadId: active.sourceThreadId,
            sourceTranscriptDirectory: active.sourceTranscriptDirectory,
            target: active.staged,
          };
        }
      }
      return false;
    }
    if (message.type === "state" && message.state.kind === "idle" && this.#armed) {
      const armed = this.#armed;
      this.#armed = undefined;
      this.#applying = this.#executeArmed(armed).finally(() => {
        this.#applying = undefined;
      });
      return true;
    }
    return false;
  }

  async #executeArmed(armed: ArmedThreadSwitch): Promise<void> {
    const receipt = await new ExecutionRecordStore(armed.sourceTranscriptDirectory)
      .getRun(armed.sourceThreadId, armed.runId)
      .catch(() => null);
    const cleanCompletion =
      receipt !== null &&
      receipt.status === "completed" &&
      receipt.workTaskId === undefined &&
      !receipt.tools.some((item) => item.status === "unknown" || item.status === "started");
    if (!cleanCompletion || this.deps.currentIdentity().threadId !== armed.sourceThreadId || !this.deps.isIdle()) {
      this.deps.settleWithoutSwitch();
      return;
    }
    try {
      await this.deps.applySwitch(armed.target);
    } catch (error) {
      this.deps.settleWithoutSwitch(error instanceof Error ? error.message : "对话切换未完成");
    }
  }
}
