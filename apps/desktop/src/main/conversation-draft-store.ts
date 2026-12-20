import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  MAX_CONVERSATION_DRAFT_BYTES, draftScope, emptyTaskDrafts, sameDraftScope,
  type AppInfo, type ConversationDraft, type ConversationDraftScope, type ConversationDraftState,
  type DesktopSteerInput, type DesktopSteerResponse, type TaskCreationDraft, type TaskDrafts,
  type TaskDraftUpdate, type UncertainSteer,
} from "../shared/ui-contract.js";
import type { RuntimeBridge } from "./runtime-bridge.js";
export type { ConversationDraft, ConversationDraftScope, ConversationDraftState, UncertainSteer } from "../shared/ui-contract.js";

interface StoredConversation extends ConversationDraftState { scope: ConversationDraftScope }
interface DraftRegistry { version: 1; conversations: Record<string, StoredConversation> }

const MAX_DRAFT_BYTES = MAX_CONVERSATION_DRAFT_BYTES;
const MAX_STEER_BYTES = 4 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CONVERSATIONS = 100;
const queues = new Map<string, Promise<unknown>>();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const boundedString = (v: unknown, bytes: number, nonempty = false): v is string =>
  typeof v === "string" && Buffer.byteLength(v, "utf8") <= bytes && (!nonempty || v.trim().length > 0);
const validTaskId = (v: unknown): v is string => boundedString(v, 256, true) && !["__proto__", "constructor", "prototype"].includes(v);
const validScope = (v: unknown): v is ConversationDraftScope =>
  isObject(v) && (v.workspaceRoot === null || (boundedString(v.workspaceRoot, 4096, true) && isAbsolute(v.workspaceRoot))) &&
  boundedString(v.directory, 4096, true) && isAbsolute(v.directory) && boundedString(v.threadId, 256, true);
const validDraft = (v: unknown): v is ConversationDraft =>
  isObject(v) && boundedString(v.text, MAX_DRAFT_BYTES) && typeof v.excludeFromMemory === "boolean" && (v.createTask === undefined || v.createTask === true);
const validSteer = (v: unknown): v is UncertainSteer =>
  isObject(v) && boundedString(v.id, 256, true) && boundedString(v.runId, 256, true) && boundedString(v.text, MAX_STEER_BYTES, true) && (v.taskId === undefined || validTaskId(v.taskId));
const validCreation = (v: unknown): v is TaskCreationDraft =>
  isObject(v) && ["goal", "constraints", "artifacts", "human", "commands", "testCwd"].every((k) => boundedString(v[k], MAX_DRAFT_BYTES)) && (v.template === null || boundedString(v.template, 256, true));
const validTaskDrafts = (v: unknown): v is TaskDrafts =>
  isObject(v) && (v.creation === null || validCreation(v.creation)) && isObject(v.instructions) &&
  Object.keys(v.instructions).length <= 100 && Object.entries(v.instructions).every(([id, text]) => validTaskId(id) && boundedString(text, MAX_DRAFT_BYTES)) &&
  (v.composerTaskId === null || validTaskId(v.composerTaskId));

function normalizeScope(scope: ConversationDraftScope): ConversationDraftScope {
  if (!validScope(scope)) throw new Error("Invalid conversation draft identity");
  return {
    workspaceRoot: scope.workspaceRoot === null ? null : resolve(scope.workspaceRoot),
    directory: resolve(scope.directory),
    threadId: scope.threadId,
  };
}
const scopeKey = (s: ConversationDraftScope) => createHash("sha256").update(JSON.stringify([s.workspaceRoot, s.directory, s.threadId])).digest("hex");
const emptyState = (): ConversationDraftState => ({ draft: { text: "", excludeFromMemory: false }, uncertainSteer: null });

export class ConversationDraftStore {
  readonly path: string;
  constructor(userData: string) {
    if (!isAbsolute(userData)) throw new Error("Conversation draft userData must be an absolute path");
    this.path = join(resolve(userData), "conversation-drafts.json");
  }

  async flush(): Promise<void> {
    while (queues.has(this.path)) await queues.get(this.path);
  }

  async hasSavedContent(scope: ConversationDraftScope): Promise<boolean> {
    const normalized = normalizeScope(scope);
    return this.#serialized(async () => Object.hasOwn((await this.#read()).conversations, scopeKey(normalized)));
  }

  async load(scope: ConversationDraftScope): Promise<ConversationDraftState> {
    const normalized = normalizeScope(scope);
    return this.#serialized(async () => {
      const stored = (await this.#read()).conversations[scopeKey(normalized)];
      return stored ? structuredClone({ draft: stored.draft, uncertainSteer: stored.uncertainSteer, ...(stored.taskDrafts ? { taskDrafts: stored.taskDrafts } : {}) }) : emptyState();
    });
  }

  async saveDraft(scope: ConversationDraftScope, draft: ConversationDraft): Promise<void> {
    if (typeof draft?.text === "string" && Buffer.byteLength(draft.text) > MAX_DRAFT_BYTES) throw new Error("内容太长，请分段。已有草稿未被覆盖。");
    if (!validDraft(draft)) throw new Error("Invalid conversation draft or draft exceeds 64 KiB");
    const captured: ConversationDraft = { text: draft.text, excludeFromMemory: draft.excludeFromMemory, ...(draft.createTask ? { createTask: true } : {}) };
    await this.#update(scope, (state) => {
      state.draft = captured;
    });
  }

  async saveTaskDraft(scope: ConversationDraftScope, update: TaskDraftUpdate): Promise<void> {
    const captured = structuredClone(update);
    if (!isObject(captured) || !["creation", "instruction", "composer", "created"].includes(captured.kind)) throw new Error("Invalid task draft update");
    if (captured.kind === "creation" && captured.value !== null && !validCreation(captured.value)) throw new Error("Invalid task creation draft");
    if (captured.kind === "instruction" && (!validTaskId(captured.taskId) || !boundedString(captured.text, MAX_DRAFT_BYTES) || (captured.expectedText !== undefined && !boundedString(captured.expectedText, MAX_DRAFT_BYTES)))) throw new Error("Invalid task instruction draft");
    if (captured.kind === "created" && (!validTaskId(captured.taskId) || !boundedString(captured.expectedGoal, MAX_DRAFT_BYTES, true))) throw new Error("Invalid created task binding");
    if (captured.kind === "composer" && captured.taskId !== null && !validTaskId(captured.taskId)) throw new Error("Invalid task composer target");
    await this.#update(scope, (state) => {
      const tasks = state.taskDrafts ?? emptyTaskDrafts();
      if (captured.kind === "created") {
        if (tasks.composerTaskId === captured.taskId && !state.draft.createTask && state.draft.text === "") return;
        if (state.draft.createTask !== true || state.draft.text.trim() !== captured.expectedGoal.trim()) throw new Error("Task draft changed before binding");
        tasks.composerTaskId = captured.taskId;
        state.draft = { text: "", excludeFromMemory: false };
      } else if (captured.kind === "creation") tasks.creation = captured.value;
      else if (captured.kind === "composer") tasks.composerTaskId = captured.taskId;
      else {
        if (captured.expectedText !== undefined && (tasks.instructions[captured.taskId] ?? "").trim() !== captured.expectedText.trim()) return;
        if (captured.text) tasks.instructions[captured.taskId] = captured.text;
        else delete tasks.instructions[captured.taskId];
      }
      if (!validTaskDrafts(tasks)) throw new Error("Task draft storage is full; existing drafts were not removed");
      if (!tasks.creation && !tasks.composerTaskId && !Object.keys(tasks.instructions).length) delete state.taskDrafts;
      else state.taskDrafts = tasks;
    });
  }

  async saveUncertainSteer(scope: ConversationDraftScope, steer: UncertainSteer): Promise<void> {
    if (!validSteer(steer)) throw new Error("Invalid uncertain Steer request or text exceeds 4 KiB");
    const captured = { id: steer.id, runId: steer.runId, text: steer.text, ...(steer.taskId === undefined ? {} : { taskId: steer.taskId }) };
    await this.#update(scope, (state) => {
      if (state.uncertainSteer && (state.uncertainSteer.id !== captured.id || state.uncertainSteer.runId !== captured.runId || state.uncertainSteer.text !== captured.text || state.uncertainSteer.taskId !== captured.taskId)) {
        throw new Error("An uncertain Steer request must be reconciled before another request is saved");
      }
      state.uncertainSteer = captured;
      if (captured.taskId) {
        const tasks = state.taskDrafts ?? emptyTaskDrafts();
        if (!tasks.instructions[captured.taskId]) tasks.instructions[captured.taskId] = captured.text;
        tasks.composerTaskId = captured.taskId;
        if (!validTaskDrafts(tasks)) throw new Error("Task draft storage is full; existing drafts were not removed");
        state.taskDrafts = tasks;
      }
    });
  }

  clearUncertainSteer(scope: ConversationDraftScope, expectedId: string): Promise<boolean> {
    return this.acknowledgeSteer(scope, expectedId);
  }

  async acknowledgeSteer(scope: ConversationDraftScope, expectedId: string, options: { clearMatchingDraft?: boolean } = {}): Promise<boolean> {
    if (!boundedString(expectedId, 256, true)) throw new Error("Invalid uncertain Steer request id");
    let cleared = false;
    await this.#update(scope, (state) => {
      if (state.uncertainSteer?.id !== expectedId) return;
      if (options.clearMatchingDraft) {
        const pending = state.uncertainSteer;
        if (pending.taskId && state.taskDrafts) {
          if (state.taskDrafts.instructions[pending.taskId]?.trim() === pending.text.trim()) delete state.taskDrafts.instructions[pending.taskId];
        } else if (state.draft.text.trim() === pending.text.trim()) {
          state.draft = { text: "", excludeFromMemory: false };
        }
      }
      state.uncertainSteer = null;
      cleared = true;
    });
    return cleared;
  }

  async #update(scope: ConversationDraftScope, update: (state: StoredConversation) => void): Promise<void> {
    const normalized = normalizeScope(scope);
    await this.#serialized(async () => {
      const registry = await this.#read();
      const key = scopeKey(normalized);
      const state = registry.conversations[key] ?? { scope: normalized, ...emptyState() };
      update(state);
      if (state.draft.text === "" && !state.draft.createTask && !state.draft.excludeFromMemory && state.uncertainSteer === null && !state.taskDrafts) {
        delete registry.conversations[key];
      } else {
        registry.conversations[key] = state;
      }
      if (Object.keys(registry.conversations).length > MAX_CONVERSATIONS) {
        throw new Error("Conversation draft storage is full (100 conversations); existing drafts were not removed");
      }
      await this.#write(registry);
    });
  }

  async #serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = (queues.get(this.path) ?? Promise.resolve()).catch(() => undefined).then(operation);
    queues.set(this.path, next);
    try {
      return await next;
    } finally {
      if (queues.get(this.path) === next) queues.delete(this.path);
    }
  }

  async #read(): Promise<DraftRegistry> {
    try {
      if ((await stat(this.path)).size > MAX_FILE_BYTES) throw new Error("Draft file exceeds 2 MiB");
      const text = await readFile(this.path, "utf8");
      if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error("Draft file exceeds 2 MiB");
      const registry: unknown = JSON.parse(text);
      if (!isObject(registry) || registry.version !== 1 || !isObject(registry.conversations) || Object.keys(registry.conversations).length > MAX_CONVERSATIONS) {
        throw new Error("Invalid draft registry");
      }
      for (const [key, value] of Object.entries(registry.conversations)) {
        if (!isObject(value) || !validScope(value.scope) || !validDraft(value.draft) ||
          (value.uncertainSteer !== null && !validSteer(value.uncertainSteer)) ||
          (value.taskDrafts !== undefined && !validTaskDrafts(value.taskDrafts)) ||
          key !== scopeKey(normalizeScope(value.scope))) {
          throw new Error("Invalid stored conversation draft");
        }
      }
      return registry as unknown as DraftRegistry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, conversations: {} };
      throw new Error(`Cannot read conversation drafts ${this.path}; refusing to reset saved input`, { cause: error });
    }
  }

  async #write(registry: DraftRegistry): Promise<void> {
    const text = `${JSON.stringify(registry)}\n`;
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error("Conversation draft storage exceeds 2 MiB; existing drafts were not removed");
    const parent = resolve(this.path, "..");
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    await mkdir(parent, { recursive: true });
    try {
      const file = await open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(text, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporaryPath, this.path);
      const directory = await open(parent, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await unlink(temporaryPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
    }
  }
}

export class ConversationDraftSession {
  constructor(
    private host: { info(): AppInfo; current: Pick<RuntimeBridge, "snapshot" | "steer" | "getRun"> },
    private store: ConversationDraftStore,
  ) {}

  #scope(expected: ConversationDraftScope) {
    const scope = draftScope(this.host.info());
    if (!expected || !sameDraftScope(scope, expected)) throw new Error("会话已切换，旧草稿没有写入当前对话");
    return scope;
  }

  load(expected: ConversationDraftScope) { return this.store.load(this.#scope(expected)); }
  save(expected: ConversationDraftScope, draft: ConversationDraft) { return this.store.saveDraft(this.#scope(expected), draft); }
  saveTask(expected: ConversationDraftScope, update: TaskDraftUpdate) { return this.store.saveTaskDraft(this.#scope(expected), update); }
  flush() { return this.store.flush(); }

  async steer(input: DesktopSteerInput): Promise<DesktopSteerResponse> {
    const scope = this.#scope(input?.scope);
    let pending: UncertainSteer | null;
    try {
      pending = (await this.store.load(scope)).uncertainSteer;
    } catch {
      return { ok: false, reason: "storage" };
    }
    if (pending) return { ok: false, reason: "unresolved" };
    try {
      await this.store.saveUncertainSteer(scope, { id: input.id, runId: input.expectedRunId, text: input.text, ...(input.taskId ? { taskId: input.taskId } : {}) });
    } catch {
      return { ok: false, reason: "storage" };
    }
    if (!sameDraftScope(scope, this.host.info())) {
      await this.store.clearUncertainSteer(scope, input.id);
      throw new Error("会话已切换，补充未发送");
    }
    const result = await this.host.current.steer(input);
    if (!result.ok && result.reason !== "failed") await this.store.clearUncertainSteer(scope, input.id);
    return result;
  }

  async acknowledge(expected: ConversationDraftScope, id: string) {
    const scope = this.#scope(expected);
    const pending = (await this.store.load(scope)).uncertainSteer;
    if (!pending || pending.id !== id) return null;
    const result = await this.host.current.getRun(pending.runId);
    this.#scope(expected);
    if (!result.ok) throw new Error("接收凭证暂不可用，草稿保持锁定");
    const run = result.run;
    if (!run || run.runId !== pending.runId || run.threadId !== scope.threadId || run.phase !== "primary") return null;
    const receipt = run.steers?.find((r) => r.id === id && r.runId === pending.runId && r.text === pending.text);
    if (!receipt) return null;
    await this.store.acknowledgeSteer(scope, id, { clearMatchingDraft: receipt.status !== "not_applied" });
    return receipt;
  }

  async release(expected: ConversationDraftScope, id: string) {
    const scope = this.#scope(expected);
    if (this.host.current.snapshot().state.kind !== "idle") throw new Error("本轮还在运行，请先核对接收状态");
    const state = await this.store.load(scope);
    if (!state.uncertainSteer) return true;
    if (state.uncertainSteer.id !== id) return false;
    if (state.uncertainSteer.taskId) {
      const pending = state.uncertainSteer;
      const existing = state.taskDrafts?.instructions[pending.taskId!];
      if (existing?.trim() && existing.trim() !== pending.text.trim()) throw new Error("原任务另有新草稿，请先保存两份内容；本次没有清除任何内容。");
      if (!existing) await this.store.saveTaskDraft(scope, { kind: "instruction", taskId: pending.taskId!, text: pending.text });
      await this.store.saveTaskDraft(scope, { kind: "composer", taskId: pending.taskId! });
      return this.store.clearUncertainSteer(scope, id);
    }
    if (state.draft.text.trim() && state.draft.text.trim() !== state.uncertainSteer.text.trim()) {
      throw new Error("输入框另有一份草稿。请先复制保存它，再把待核对补充移回输入框；本次没有清除任何内容。");
    }
    if (!state.draft.text) await this.store.saveDraft(scope, { text: state.uncertainSteer.text, excludeFromMemory: false });
    return this.store.clearUncertainSteer(scope, id);
  }
}
