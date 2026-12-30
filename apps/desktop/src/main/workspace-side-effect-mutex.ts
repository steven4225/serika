import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  SideEffectAcquireInput,
  SideEffectAcquireResult,
  SideEffectGuard,
  SideEffectLease,
  ThreadBackground,
} from "@serika/assistant";

export const MAX_CONCURRENT_FOREGROUND_RUNS = 2;

export const SIDE_EFFECT_LOCKED_BY_UNKNOWN_REASON =
  "SIDE_EFFECT_LOCKED_BY_UNKNOWN: 当前工作区或目标存在未核对的未知执行效果，请先核对回执后再执行写入或命令。";

export type ForegroundAcquireResult =
  | { ok: true; release(): void }
  | { ok: false; reason: "same_thread_busy" | "workspace_capacity" };

export interface UnknownLockRecord {
  domainKey: string;
  threadId: string;
  runId: string | null;
  toolCallId: string;
  toolName: string;
}

const EXEMPT_TOOLS = new Set([
  "task_write",
  "work_task_create",
  "memory_write",
  "pomodoro",
  "recipe_save",
  "recipe_manage",
  "thread_switch",
]);

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

function normalizePathKey(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

export function sideEffectDomainForTool(
  toolName: string,
  input: unknown,
  context: { projectDirectory?: string | undefined; workspaceRoot?: string | undefined },
): string {
  if (toolName === "shell_exec" || toolName === "recipe_run" || toolName === "terminal_exec") {
    return "workspace:*";
  }
  if (toolName === "write_file" || toolName === "edit_file") {
    const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;
    const rawPath = record?.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return "workspace:*";
    const expandedPath = expandHome(rawPath.trim());
    if (isAbsolute(expandedPath)) return `file:${normalizePathKey(resolve(expandedPath))}`;
    const rawDir = record?.directory;
    const base = typeof rawDir === "string" && rawDir.trim()
      ? expandHome(rawDir.trim())
      : (context.projectDirectory ?? context.workspaceRoot ?? process.cwd());
    return `file:${normalizePathKey(resolve(base, expandedPath))}`;
  }
  if (toolName.startsWith("herdr_")) return "herdr";
  if (toolName.startsWith("computer_")) return "computer";
  if (toolName.startsWith("mcp_")) {
    const match = /^mcp_(.+?)__/.exec(toolName);
    return match ? `mcp:${match[1]}` : "workspace:*";
  }
  return "workspace:*";
}

export function sideEffectDomainsConflict(a: string, b: string): boolean {
  if (a === b) return true;
  return (a === "workspace:*" && b.startsWith("file:")) || (b === "workspace:*" && a.startsWith("file:"));
}

interface ActiveHolder {
  id: symbol;
  domainKey: string;
  threadId: string;
  runId: string | null;
  toolCallId: string;
  toolName: string;
}

interface Waiter {
  domainKey: string;
  signal: AbortSignal;
  wake: () => void;
  aborted: boolean;
}

interface BackgroundEntry {
  bg: ThreadBackground;
  closed: boolean;
}

/**
 * Coordinates workspace-wide concurrency across pooled per-Thread bridges:
 * - At most MAX_CONCURRENT_FOREGROUND_RUNS distinct Threads may execute simultaneously.
 * - At most one Thread background pipeline runs at a time, preemptible by any foreground Run.
 * - Non-idempotent side-effect tools serialize by conflict domain and retain unknown-outcome latches.
 */
export class WorkspaceExecutionCoordinator implements SideEffectGuard {
  #activeForegroundThreads = new Set<string>();
  #backgrounds = new Map<string, BackgroundEntry>();
  #pendingIdleThreads = new Set<string>();
  #activeBackgroundThreadId: string | undefined;
  #shuttingDown = false;
  #holders = new Map<symbol, ActiveHolder>();
  #waiters: Waiter[] = [];
  #unknownLocks: UnknownLockRecord[] = [];

  get activeForegroundCount(): number {
    return this.#activeForegroundThreads.size;
  }

  isThreadActive(threadId: string): boolean {
    return this.#activeForegroundThreads.has(threadId);
  }

  hasActiveForegroundRuns(): boolean {
    return this.#activeForegroundThreads.size > 0;
  }

  canStartForegroundRun(threadId: string): boolean {
    if (this.#activeForegroundThreads.has(threadId)) return false;
    return this.#activeForegroundThreads.size < MAX_CONCURRENT_FOREGROUND_RUNS;
  }

  async tryAcquireForegroundRun(threadId: string): Promise<ForegroundAcquireResult> {
    if (this.#activeForegroundThreads.has(threadId)) {
      return { ok: false, reason: "same_thread_busy" };
    }
    if (this.#activeForegroundThreads.size >= MAX_CONCURRENT_FOREGROUND_RUNS) {
      return { ok: false, reason: "workspace_capacity" };
    }
    this.#activeForegroundThreads.add(threadId);
    this.#pendingIdleThreads.delete(threadId);
    try {
      await this.pauseActiveBackground(true);
    } catch (error) {
      this.#activeForegroundThreads.delete(threadId);
      this.#drainBackground();
      throw error;
    }
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.#activeForegroundThreads.delete(threadId);
        if (this.#activeForegroundThreads.size === 0) this.#drainBackground();
      },
    };
  }

  wrapThreadBackground(threadId: string, bg: ThreadBackground | undefined): ThreadBackground | undefined {
    if (!bg) return undefined;
    const entry: BackgroundEntry = { bg, closed: false };
    this.#backgrounds.set(threadId, entry);
    return {
      idle: () => {
        if (this.#shuttingDown || entry.closed) return;
        if (this.#activeForegroundThreads.size > 0 ||
          (this.#activeBackgroundThreadId !== undefined && this.#activeBackgroundThreadId !== threadId)) {
          this.#pendingIdleThreads.add(threadId);
          return;
        }
        this.#activeBackgroundThreadId = threadId;
        bg.idle();
      },
      pause: async () => {
        this.#pendingIdleThreads.delete(threadId);
        try {
          await bg.pause();
        } finally {
          if (this.#activeBackgroundThreadId === threadId) this.#activeBackgroundThreadId = undefined;
          this.#drainBackground();
        }
      },
      close: async () => {
        entry.closed = true;
        this.#pendingIdleThreads.delete(threadId);
        if (this.#backgrounds.get(threadId) === entry) this.#backgrounds.delete(threadId);
        try {
          await bg.close();
        } finally {
          if (this.#activeBackgroundThreadId === threadId) this.#activeBackgroundThreadId = undefined;
          this.#drainBackground();
        }
      },
    };
  }

  notifyBackgroundSettled(threadId: string): void {
    if (this.#activeBackgroundThreadId === threadId) this.#activeBackgroundThreadId = undefined;
    this.#drainBackground();
  }

  async pauseActiveBackground(requeue = false): Promise<void> {
    const activeId = this.#activeBackgroundThreadId;
    if (!activeId) return;
    const entry = this.#backgrounds.get(activeId);
    if (!entry) {
      this.#activeBackgroundThreadId = undefined;
      return;
    }
    if (requeue && !entry.closed && !this.#shuttingDown) {
      this.#pendingIdleThreads = new Set([activeId, ...this.#pendingIdleThreads]);
    } else {
      this.#pendingIdleThreads.delete(activeId);
    }
    try {
      await entry.bg.pause();
    } finally {
      if (this.#activeBackgroundThreadId === activeId) this.#activeBackgroundThreadId = undefined;
    }
  }

  async pauseAllBackground(): Promise<void> {
    this.#pendingIdleThreads.clear();
    await this.pauseActiveBackground(false);
  }

  beginShutdown(): void {
    this.#shuttingDown = true;
    this.#pendingIdleThreads.clear();
  }

  #drainBackground(): void {
    if (this.#shuttingDown || this.#activeForegroundThreads.size > 0 || this.#activeBackgroundThreadId !== undefined) {
      return;
    }
    while (this.#pendingIdleThreads.size > 0) {
      const nextId = this.#pendingIdleThreads.values().next().value!;
      this.#pendingIdleThreads.delete(nextId);
      const entry = this.#backgrounds.get(nextId);
      if (!entry || entry.closed) continue;
      this.#activeBackgroundThreadId = nextId;
      entry.bg.idle();
      return;
    }
  }

  #hasUnknownConflict(domainKey: string): boolean {
    return this.#unknownLocks.some((lock) => sideEffectDomainsConflict(lock.domainKey, domainKey));
  }

  #hasActiveConflict(domainKey: string): boolean {
    for (const holder of this.#holders.values()) {
      if (sideEffectDomainsConflict(holder.domainKey, domainKey)) return true;
    }
    return false;
  }

  #wakeWaiters(): void {
    const wokenDomains: string[] = [];
    for (const waiter of [...this.#waiters]) {
      if (waiter.aborted) continue;
      if (this.#hasUnknownConflict(waiter.domainKey)) {
        waiter.wake();
        continue;
      }
      if (
        !this.#hasActiveConflict(waiter.domainKey) &&
        !wokenDomains.some((domain) => sideEffectDomainsConflict(domain, waiter.domainKey))
      ) {
        wokenDomains.push(waiter.domainKey);
        waiter.wake();
      }
    }
  }

  async acquire(input: SideEffectAcquireInput): Promise<SideEffectAcquireResult> {
    if (EXEMPT_TOOLS.has(input.toolName)) {
      return {
        allow: true,
        lease: { markDispatched() {}, releaseClean() {}, latchUnknown() {}, releaseUndispatched() {} },
      };
    }
    const domainKey = sideEffectDomainForTool(input.toolName, input.input, {
      projectDirectory: input.projectDirectory,
      workspaceRoot: input.workspaceRoot,
    });
    const abortError = () =>
      input.signal.reason instanceof Error
        ? input.signal.reason
        : new DOMException("Aborted while waiting for side-effect lock", "AbortError");

    while (true) {
      if (this.#hasUnknownConflict(domainKey)) {
        return { allow: false, reason: SIDE_EFFECT_LOCKED_BY_UNKNOWN_REASON };
      }
      if (!this.#hasActiveConflict(domainKey)) break;
      if (input.signal.aborted) throw abortError();
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: Waiter = {
          domainKey,
          signal: input.signal,
          aborted: false,
          wake: () => {
            cleanup();
            resolveWait();
          },
        };
        const onAbort = () => {
          waiter.aborted = true;
          cleanup();
          rejectWait(abortError());
        };
        const cleanup = () => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          input.signal.removeEventListener("abort", onAbort);
        };
        this.#waiters.push(waiter);
        input.signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    if (input.signal.aborted) throw abortError();

    const holderId = Symbol(domainKey);
    const holder: ActiveHolder = {
      id: holderId,
      domainKey,
      threadId: input.threadId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
    };
    this.#holders.set(holderId, holder);

    let dispatched = false;
    let settled = false;
    const removeHolder = () => {
      if (this.#holders.delete(holderId)) this.#wakeWaiters();
    };
    const lease: SideEffectLease = {
      markDispatched: () => {
        dispatched = true;
      },
      releaseClean: () => {
        if (settled) return;
        settled = true;
        removeHolder();
      },
      latchUnknown: () => {
        if (settled) return;
        settled = true;
        this.#unknownLocks.push({
          domainKey,
          threadId: input.threadId,
          runId: input.runId,
          toolCallId: input.toolCallId,
          toolName: input.toolName,
        });
        removeHolder();
      },
      releaseUndispatched: () => {
        if (settled || dispatched) return;
        settled = true;
        removeHolder();
      },
    };
    return { allow: true, lease };
  }

  clearUnknownForRun(runId: string): boolean {
    const before = this.#unknownLocks.length;
    this.#unknownLocks = this.#unknownLocks.filter((lock) => lock.runId !== runId);
    if (this.#unknownLocks.length !== before) {
      this.#wakeWaiters();
      return true;
    }
    return false;
  }

  hasUnknownLocks(filter?: { threadId?: string; runId?: string }): boolean {
    if (!filter) return this.#unknownLocks.length > 0;
    return this.#unknownLocks.some(
      (lock) =>
        (filter.threadId === undefined || lock.threadId === filter.threadId) &&
        (filter.runId === undefined || lock.runId === filter.runId),
    );
  }
}
