import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { UIMessage } from "ai";
import { isCanonicalJsonValue } from "./canonical-hash.js";
import { AgentError, type AgentErrorCode } from "./errors.js";
import { terminalStatuses, type AgentEvent } from "./events.js";
import {
  InMemoryAgentStore,
  type AgentStore,
  type ContextCompactionStore,
  type RunRecord,
  type ThreadContextCompactionRecord,
} from "./store.js";
import type { RunResult, RunStatus } from "./types.js";
import {
  createThreadTranscriptReader,
  encodeTranscriptUpdate,
  MAX_TRANSCRIPT_RECORD_BYTES,
  readThreadTranscript,
} from "./transcript-codec.js";

export interface JsonlAgentStoreOptions {
  directory: string;
  /** Host-owned cross-process lock; without it, automatic snapshot replacement is disabled. */
  acquireTranscriptLock?: (path: string) => Promise<{ release(): Promise<void> }>;
  snapshotCleanupThresholdBytes?: number;
}

export interface TranscriptExclusion {
  v: 2;
  type: "thread.message.excluded";
  threadId: string;
  messageId: string;
  at: string;
  reason: "privacy" | "user_requested";
}

const transcriptOperations = new Map<string, Promise<void>>();
const EXCLUSION_KEYS = new Set(["v", "type", "threadId", "messageId", "at", "reason"]);

function serializeTranscriptOperation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = transcriptOperations.get(path) ?? Promise.resolve();
  const result = previous.then(operation);
  const settled = result.then(() => undefined, () => undefined);
  transcriptOperations.set(path, settled);
  void settled.then(() => {
    if (transcriptOperations.get(path) === settled) transcriptOperations.delete(path);
  });
  return result;
}

function storageError(code: AgentErrorCode, message: string, cause?: unknown): AgentError {
  return new AgentError({ code, message, retryable: false, phase: "storage" }, cause !== undefined ? { cause } : undefined);
}

function storageCorrupt(threadId: string): AgentError {
  return storageError("STORAGE_CORRUPT", `Stored transcript is corrupt for thread: ${threadId}`);
}

function parseLine(line: string, threadId: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw storageCorrupt(threadId);
  }
}

function isContextCompactionRecord(value: unknown): value is ThreadContextCompactionRecord {
  if (typeof value !== "object" || value === null || !isCanonicalJsonValue(value)) return false;
  const r = value as Record<string, unknown>;
  return typeof r.v === "number" && Number.isInteger(r.v) && r.v > 0 && r.type === "thread.context.compacted" && typeof r.threadId === "string";
}

function isCommittedMessagesRecord(value: unknown): value is { v: 1; type: string; threadId: string; messages: UIMessage[] } {
  const r = value as Record<string, unknown> | null;
  return typeof r === "object" && r !== null && r.v === 1 && r.type === "thread.messages.committed" && typeof r.threadId === "string" && Array.isArray(r.messages);
}

export function transcriptExclusions(lines: readonly string[], threadId: string): TranscriptExclusion[] {
  return lines.flatMap((line) => {
    const v = parseLine(line, threadId) as Record<string, unknown>;
    if (v.type !== "thread.message.excluded") return [];
    const valid =
      v.v === 2 &&
      v.threadId === threadId &&
      typeof v.messageId === "string" &&
      v.messageId.length > 0 &&
      typeof v.at === "string" &&
      Number.isFinite(Date.parse(v.at)) &&
      (v.reason === "privacy" || v.reason === "user_requested") &&
      Object.keys(v).every((key) => EXCLUSION_KEYS.has(key));
    if (!valid) throw storageCorrupt(threadId);
    return [v as unknown as TranscriptExclusion];
  });
}

export function excludedTranscriptView(
  messages: readonly UIMessage[],
  exclusions: readonly Pick<TranscriptExclusion, "messageId">[],
): UIMessage[] {
  if (!exclusions.length) return [...messages];
  const ids = new Set(exclusions.map((item) => item.messageId));
  return messages.map((msg) =>
    ids.has(msg.id)
      ? { id: msg.id, role: msg.role, metadata: { transcriptExcluded: true }, parts: [{ type: "text", text: `[Message ${msg.id} excluded.]` }] }
      : { ...msg, metadata: Object.fromEntries(Object.entries(msg.metadata ?? {}).filter(([k]) => k !== "contextReferences" && k !== "contextSnapshot")) },
  );
}

export class JsonlAgentStore implements AgentStore, ContextCompactionStore {
  readonly #directory: string;
  readonly #memory = new InMemoryAgentStore();
  readonly #acquireLock: JsonlAgentStoreOptions["acquireTranscriptLock"];
  readonly #cleanupThreshold: number;
  readonly #readTranscript = createThreadTranscriptReader();
  readonly #runLeases = new Map<string, { runId: string; release(): Promise<void> }>();
  #commitUncertain = false;
  #writeFailed = false;

  constructor(options: JsonlAgentStoreOptions) {
    this.#directory = resolve(options.directory);
    this.#acquireLock = options.acquireTranscriptLock;
    this.#cleanupThreshold = options.snapshotCleanupThresholdBytes ?? 8 * 1024 * 1024;
    if (!Number.isSafeInteger(this.#cleanupThreshold) || this.#cleanupThreshold < 1) {
      throw new Error("Invalid transcript cleanup threshold");
    }
  }

  async create(record: RunRecord): Promise<void> {
    this.#assertWritable();
    if (!this.#acquireLock) return this.#memory.create(record);
    const path = this.#pathFor(record.threadId);
    const rejectConflict = () =>
      new AgentError({ code: "RUN_CONFLICT", message: "Thread already has an active transcript owner", retryable: false, phase: "runtime" });
    if (this.#runLeases.has(path)) throw rejectConflict();
    await this.#ensureDirectory();
    const lease = await this.#acquireLock(path);
    try {
      await serializeTranscriptOperation(path, async () => {
        this.#assertWritable();
        if (this.#runLeases.has(path)) throw rejectConflict();
        await this.#cleanupSnapshots(record.threadId, path);
        await this.#memory.create(record);
        this.#runLeases.set(path, { runId: record.id, release: () => lease.release() });
      });
    } catch (error) {
      await lease.release();
      throw error;
    }
  }

  getRun(runId: string): Promise<RunRecord | undefined> {
    return this.#memory.getRun(runId);
  }

  async transition(runId: string, expectedVersion: number, status: RunStatus, result?: RunResult): Promise<RunRecord> {
    const updated = await this.#memory.transition(runId, expectedVersion, status, result);
    if (terminalStatuses.has(status)) {
      const path = this.#pathFor(updated.threadId);
      const lease = this.#runLeases.get(path);
      if (lease?.runId === runId) {
        await serializeTranscriptOperation(path, async () => {
          await lease.release();
          this.#runLeases.delete(path);
        });
      }
    }
    return updated;
  }

  async save(threadId: string, messages: UIMessage[]): Promise<void> {
    const next = structuredClone(messages);
    await this.#appendRecord(threadId, (previous) => encodeTranscriptUpdate(threadId, previous, next).join(""));
  }

  async appendContextCompaction(record: ThreadContextCompactionRecord): Promise<void> {
    await this.#appendRecord(record.threadId, () => `${JSON.stringify(record)}\n`);
  }

  async getContextCompactions(threadId: string): Promise<ThreadContextCompactionRecord[]> {
    const path = this.#pathFor(threadId);
    const records: ThreadContextCompactionRecord[] = [];
    await serializeTranscriptOperation(path, async () => {
      const transcript = await this.#readMessages(path, threadId, true);
      transcriptExclusions(transcript.companions, threadId);
      for (const line of transcript.companions) {
        const value = parseLine(line, threadId) as Record<string, unknown> | null;
        if (value?.type === "thread.message.excluded") continue;
        if (typeof value === "object" && value !== null && value.type === "thread.context.compacted") {
          if (isContextCompactionRecord(value) && value.threadId === threadId && value.v === 2) records.push(value);
          continue;
        }
        if (typeof value === "object" && value !== null && "v" in value && value.v !== 1) continue;
        if (!isCommittedMessagesRecord(value) || value.threadId !== threadId) throw storageCorrupt(threadId);
      }
    });
    return structuredClone(records);
  }

  async getTranscriptExclusions(threadId: string): Promise<TranscriptExclusion[]> {
    const path = this.#pathFor(threadId);
    return serializeTranscriptOperation(path, async () =>
      transcriptExclusions((await this.#readMessages(path, threadId, true)).companions, threadId),
    );
  }

  async excludeMessage(input: { threadId: string; messageId: string; reason: TranscriptExclusion["reason"]; at: string }): Promise<void> {
    if (!input.messageId || !["privacy", "user_requested"].includes(input.reason) || !Number.isFinite(Date.parse(input.at))) {
      throw new Error("Invalid transcript exclusion");
    }
    await this.#appendRecord(input.threadId, (messages) => {
      if (!messages.some((message) => message.id === input.messageId)) {
        throw new Error("Exclusion target must be a committed message in this Thread");
      }
      return `${JSON.stringify({ v: 2, type: "thread.message.excluded", ...input })}\n`;
    });
  }

  async getModelMessages(threadId: string): Promise<UIMessage[]> {
    const path = this.#pathFor(threadId);
    return serializeTranscriptOperation(path, async () => {
      const read = await this.#readMessages(path, threadId, true);
      return excludedTranscriptView(read.messages, transcriptExclusions(read.companions, threadId));
    });
  }

  async getMessages(threadId: string): Promise<UIMessage[]> {
    const path = this.#pathFor(threadId);
    return serializeTranscriptOperation(path, async () => structuredClone((await this.#readMessages(path, threadId)).messages));
  }

  async compactThread(threadId: string): Promise<void> {
    if (!this.#acquireLock) {
      throw storageError("STORAGE_WRITE_FAILED", "Transcript cleanup requires the host cross-process append lease");
    }
    const path = this.#pathFor(threadId);
    this.#assertWritable();
    if (this.#runLeases.has(path)) throw storageError("RUN_CONFLICT", "Cannot compact a Thread during an active Run");
    await this.#ensureDirectory();
    const lease = await this.#acquireLock(path);
    try {
      await serializeTranscriptOperation(path, async () => {
        this.#assertWritable();
        await this.#cleanupSnapshots(threadId, path);
      });
    } finally {
      await lease.release();
    }
  }

  append(event: AgentEvent): Promise<void> {
    return this.#memory.append(event);
  }

  list(runId: string, afterSequence?: number): Promise<AgentEvent[]> {
    return this.#memory.list(runId, afterSequence);
  }

  #pathFor(threadId: string): string {
    return join(this.#directory, `${createHash("sha256").update(threadId).digest("hex")}.jsonl`);
  }

  async #readMessages(path: string, threadId: string, companions = false) {
    try {
      return await this.#readTranscript(path, threadId, { companions });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { messages: [] as UIMessage[], companions: [] as string[], incompleteTail: false };
    }
  }

  async #cleanupSnapshots(threadId: string, path: string): Promise<void> {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (size < this.#cleanupThreshold) return;
    const transcript = await readThreadTranscript(path, threadId, { companions: true });
    if (Buffer.byteLength(JSON.stringify(transcript.messages)) > MAX_TRANSCRIPT_RECORD_BYTES) return;
    const checkpoint = [...encodeTranscriptUpdate(threadId, [], transcript.messages, true), ...transcript.companions.map((l) => `${l}\n`)];
    if (checkpoint.reduce((bytes, line) => bytes + Buffer.byteLength(line), 0) > size * 0.75) return;
    const temporary = `${path}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      const target = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        for (const line of checkpoint) await target.writeFile(line, "utf8");
        await target.sync();
      } finally {
        await target.close();
      }
      await rename(temporary, path);
      renamed = true;
      await this.#syncDirectory();
    } catch (error) {
      this.#writeFailed = true;
      if (renamed) this.#commitUncertain = true;
      throw storageError(
        renamed ? "STORAGE_COMMIT_UNCERTAIN" : "STORAGE_WRITE_FAILED",
        renamed
          ? "Transcript cleanup acknowledgement is uncertain; reread after restart before continuing"
          : "Transcript cleanup failed before replacement; restart and reread before continuing",
        error,
      );
    } finally {
      if (!renamed) await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async #syncDirectory(): Promise<void> {
    if (process.platform === "win32") return;
    const directory = await open(this.#directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async #ensureDirectory(): Promise<void> {
    try {
      await mkdir(this.#directory, { recursive: true });
    } catch (error) {
      this.#writeFailed = true;
      throw storageError("STORAGE_WRITE_FAILED", "Transcript directory unavailable; restart and reread before further dispatch", error);
    }
  }

  #appendRecord(threadId: string, serialize: (previous: UIMessage[]) => string): Promise<void> {
    const path = this.#pathFor(threadId);
    const operation = async (lock?: { release(): Promise<void> }) => {
      this.#assertWritable();
      await this.#ensureDirectory();
      if (lock) await this.#cleanupSnapshots(threadId, path);
      const serialized = serialize((await this.#readMessages(path, threadId)).messages);
      let writeStarted = false;
      try {
        const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
        try {
          const { size } = await file.stat();
          for (let end = size; end > 0; ) {
            const start = Math.max(0, end - 8_192);
            const buffer = Buffer.alloc(end - start);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
            const newline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
            if (newline >= 0) {
              if (start + newline + 1 !== size) await file.truncate(start + newline + 1);
              break;
            }
            end = start;
            if (end === 0) await file.truncate(0);
          }
          writeStarted = true;
          await file.writeFile(serialized, "utf8");
          await file.sync();
          await this.#syncDirectory();
        } finally {
          await file.close();
        }
      } catch (error) {
        this.#writeFailed = true;
        if (writeStarted) this.#commitUncertain = true;
        throw storageError(
          writeStarted ? "STORAGE_COMMIT_UNCERTAIN" : "STORAGE_WRITE_FAILED",
          writeStarted ? "Transcript save acknowledgement is uncertain; reread before retrying" : "Transcript save failed before append",
          error,
        );
      }
    };
    if (!this.#acquireLock || this.#runLeases.has(path)) return serializeTranscriptOperation(path, () => operation());
    return (async () => {
      this.#assertWritable();
      await this.#ensureDirectory();
      const lock = await this.#acquireLock!(path);
      try {
        await serializeTranscriptOperation(path, () => operation(lock));
      } finally {
        await lock.release();
      }
    })();
  }

  #assertWritable(): void {
    if (this.#commitUncertain) {
      throw storageError("STORAGE_COMMIT_UNCERTAIN", "Transcript save acknowledgement is uncertain; restart and reread before further writes");
    }
    if (this.#writeFailed) {
      throw storageError("STORAGE_WRITE_FAILED", "Transcript storage failed; restart and reread before further dispatch");
    }
  }
}
