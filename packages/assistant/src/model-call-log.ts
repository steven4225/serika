import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { hashCanonicalJson, type CanonicalJsonValue } from "@serika/core";
import { estimateSerializedTokens } from "./context-budget.js";
import { acquireFlock } from "./flock.js";
import type { ModelCallRecord } from "./model-usage.js";

export interface ModelInputSegment {
  part: string;
  index: number;
  hash: string;
  bytes: number;
  estimatedTokens: number;
}

export interface FirstOutputTiming { kind: "text" | "tool_call"; ms: number }

export interface LatencySummary {
  count: number;
  p50: number | null;
  p95: number | null;
}

export interface PurposeCallSummary {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitRatio: number | null;
}

export interface ModelCallLogSummary {
  windowDays: 30;
  corruptFiles: number;
  corruptLines: number;
  totalCalls: number;
  completedCalls: number;
  failedCalls: number;
  cancelledCalls: number;
  inFlightCalls: number;
  notDispatchedCalls?: number;
  unknownCalls?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRatio: number | null;
  byPurpose: Record<string, PurposeCallSummary>;
  prefixComparisons: number;
  fullPrefixMatches: number;
  firstChangedSegmentCounts: Record<string, number>;
  firstOutputMs: LatencySummary;
  firstVisibleTextMs: LatencySummary;
}

/** Fingerprint the provider input, before any transport-specific encoding. */
export function modelInputSegments(input: { tools?: unknown; prompt: readonly { role: string }[] }): ModelInputSegment[] {
  return [{ part: "tools", value: input.tools ?? [] }, ...input.prompt.map(value => ({ part: value.role, value }))]
    .map(({ part, value }, index) => {
      const serialized = JSON.stringify(value);
      const json = JSON.parse(serialized) as CanonicalJsonValue;
      return { part, index, hash: hashCanonicalJson(json), bytes: Buffer.byteLength(serialized), estimatedTokens: estimateSerializedTokens(json) };
    });
}

const WINDOW_DAYS = 30;
const day = (at: Date) => new Date(at.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const windowCutoff = (today: Date) => day(new Date(today.getTime() - (WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000));
const filePattern = /^model-calls-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const CALL_STATUSES = new Set<ModelCallRecord["status"]>(["pending", "not_dispatched", "returned", "failed", "cancelled", "unknown"]);
const USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

type UsageKey = (typeof USAGE_KEYS)[number];
type SegmentKey = { part: string; index: number; hash: string };
type ParsedStarted = {
  id: string;
  threadId: string;
  purpose: string;
  startedAt: string;
  order: number;
  segments?: SegmentKey[];
};
type ParsedFinished = {
  status: ModelCallRecord["status"];
  usage: Partial<Record<UsageKey, number>>;
  firstOutputMs?: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function parseSegments(value: unknown): SegmentKey[] | null {
  if (!Array.isArray(value)) return null;
  const out: SegmentKey[] = [];
  for (const item of value) {
    if (!isRecord(item) || !isNonEmptyString(item.part) || !isFiniteNonNegative(item.index) || typeof item.hash !== "string") {
      return null;
    }
    out.push({ part: item.part, index: item.index, hash: item.hash });
  }
  return out;
}

function summarizeLatency(values: readonly number[]): LatencySummary {
  if (values.length === 0) return { count: 0, p50: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
  return { count: sorted.length, p50: pick(50), p95: pick(95) };
}

function emptySummary(): ModelCallLogSummary {
  return {
    windowDays: WINDOW_DAYS,
    corruptFiles: 0,
    corruptLines: 0,
    totalCalls: 0,
    completedCalls: 0,
    failedCalls: 0,
    cancelledCalls: 0,
    inFlightCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitRatio: null,
    byPurpose: {},
    prefixComparisons: 0,
    fullPrefixMatches: 0,
    firstChangedSegmentCounts: {},
    firstOutputMs: { count: 0, p50: null, p95: null },
    firstVisibleTextMs: { count: 0, p50: null, p95: null },
  };
}

async function readRegularFileNoFollow(filePath: string): Promise<"missing" | "corrupt" | string> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return "corrupt";
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return "corrupt";
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "corrupt";
  }
}

/** Read-only 30-day JSONL aggregation for cache, latency, and corruption diagnostics. */
export async function readModelCallLogSummary(
  directory: string,
  options?: { now?: Date; threadId?: string },
): Promise<ModelCallLogSummary> {
  const summary = emptySummary();
  const cutoff = windowCutoff(options?.now ?? new Date());
  const filterThreadId = options?.threadId;

  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return summary;
    throw error;
  }

  const files = entries
    .filter(name => {
      const match = filePattern.exec(name);
      return match !== null && match[1]! >= cutoff;
    })
    .sort((a, b) => a.localeCompare(b));

  const startedById = new Map<string, ParsedStarted>();
  const finishedById = new Map<string, ParsedFinished>();
  const visibleTextSamples: number[] = [];
  let order = 0;

  for (const name of files) {
    const content = await readRegularFileNoFollow(join(directory, name));
    if (content === "missing") continue;
    if (content === "corrupt") { summary.corruptFiles++; continue; }

    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        summary.corruptLines++;
        continue;
      }
      if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.event !== "string") {
        summary.corruptLines++;
        continue;
      }

      if (parsed.event === "started") {
        if (!isNonEmptyString(parsed.id) || !isNonEmptyString(parsed.threadId) ||
          !isNonEmptyString(parsed.purpose) || !isNonEmptyString(parsed.startedAt)) {
          summary.corruptLines++;
          continue;
        }
        let segments: SegmentKey[] | undefined;
        if (parsed.segments !== undefined) {
          const valid = parseSegments(parsed.segments);
          if (valid === null) { summary.corruptLines++; continue; }
          segments = valid;
        }
        if (!startedById.has(parsed.id)) {
          startedById.set(parsed.id, {
            id: parsed.id,
            threadId: parsed.threadId,
            purpose: parsed.purpose,
            startedAt: parsed.startedAt,
            order: order++,
            ...(segments !== undefined ? { segments } : {}),
          });
        }
      } else if (parsed.event === "finished") {
        if (!isNonEmptyString(parsed.id) || typeof parsed.status !== "string" ||
          !CALL_STATUSES.has(parsed.status as ModelCallRecord["status"]) || !isRecord(parsed.usage)) {
          summary.corruptLines++;
          continue;
        }
        const usage: Partial<Record<UsageKey, number>> = {};
        let invalid = false;
        for (const key of USAGE_KEYS) {
          const value = parsed.usage[key];
          if (value === undefined) continue;
          if (!isFiniteNonNegative(value)) { invalid = true; break; }
          usage[key] = value;
        }
        let firstOutputMs: number | undefined;
        if (!invalid && parsed.firstOutput !== undefined && parsed.firstOutput !== null) {
          const fo = parsed.firstOutput;
          if (!isRecord(fo) || (fo.kind !== "text" && fo.kind !== "tool_call") || !isFiniteNonNegative(fo.ms)) {
            invalid = true;
          } else {
            firstOutputMs = fo.ms;
          }
        }
        if (invalid) { summary.corruptLines++; continue; }
        if (!finishedById.has(parsed.id)) {
          finishedById.set(parsed.id, {
            status: parsed.status as ModelCallRecord["status"],
            usage,
            ...(firstOutputMs !== undefined ? { firstOutputMs } : {}),
          });
        }
      } else if (parsed.event === "round") {
        if (!isNonEmptyString(parsed.threadId)) { summary.corruptLines++; continue; }
        const ms = parsed.firstVisibleTextMs;
        if (ms !== undefined && ms !== null && !isFiniteNonNegative(ms)) {
          summary.corruptLines++;
          continue;
        }
        if (filterThreadId !== undefined && parsed.threadId !== filterThreadId) continue;
        if (typeof ms === "number") visibleTextSamples.push(ms);
      } else {
        summary.corruptLines++;
      }
    }
  }

  let ratioInput = 0;
  let ratioCacheRead = 0;
  const purposeStats = new Map<string, { calls: number; inputTokens: number; cacheReadTokens: number; ratioInput: number; ratioCacheRead: number }>();
  const primaryByThread = new Map<string, ParsedStarted[]>();
  const firstOutputSamples: number[] = [];

  for (const started of startedById.values()) {
    if (filterThreadId !== undefined && started.threadId !== filterThreadId) continue;
    summary.totalCalls++;
    let bucket = purposeStats.get(started.purpose);
    if (!bucket) {
      bucket = { calls: 0, inputTokens: 0, cacheReadTokens: 0, ratioInput: 0, ratioCacheRead: 0 };
      purposeStats.set(started.purpose, bucket);
    }
    bucket.calls++;

    if (started.purpose === "chat" && started.segments !== undefined) {
      let threadCalls = primaryByThread.get(started.threadId);
      if (!threadCalls) {
        threadCalls = [];
        primaryByThread.set(started.threadId, threadCalls);
      }
      threadCalls.push(started);
    }

    const finished = finishedById.get(started.id);
    if (!finished || finished.status === "pending") {
      summary.inFlightCalls++;
      continue;
    }
    if (finished.status === "returned") summary.completedCalls++;
    else if (finished.status === "failed") summary.failedCalls++;
    else if (finished.status === "cancelled") summary.cancelledCalls++;
    else if (finished.status === "not_dispatched") summary.notDispatchedCalls = (summary.notDispatchedCalls ?? 0) + 1;
    else if (finished.status === "unknown") summary.unknownCalls = (summary.unknownCalls ?? 0) + 1;

    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = finished.usage;
    if (inputTokens !== undefined) {
      summary.inputTokens += inputTokens;
      bucket.inputTokens += inputTokens;
    }
    if (outputTokens !== undefined) summary.outputTokens += outputTokens;
    if (cacheReadTokens !== undefined) {
      summary.cacheReadTokens += cacheReadTokens;
      bucket.cacheReadTokens += cacheReadTokens;
    }
    if (cacheWriteTokens !== undefined) summary.cacheWriteTokens += cacheWriteTokens;

    if (inputTokens !== undefined && inputTokens > 0 && cacheReadTokens !== undefined && cacheReadTokens >= 0) {
      ratioInput += inputTokens;
      ratioCacheRead += cacheReadTokens;
      bucket.ratioInput += inputTokens;
      bucket.ratioCacheRead += cacheReadTokens;
    }
    if (finished.firstOutputMs !== undefined) firstOutputSamples.push(finished.firstOutputMs);
  }

  summary.cacheHitRatio = ratioInput > 0 ? ratioCacheRead / ratioInput : null;
  summary.byPurpose = Object.fromEntries(
    [...purposeStats.entries()].map(([purpose, stat]) => [
      purpose,
      {
        calls: stat.calls,
        inputTokens: stat.inputTokens,
        cacheReadTokens: stat.cacheReadTokens,
        cacheHitRatio: stat.ratioInput > 0 ? stat.ratioCacheRead / stat.ratioInput : null,
      },
    ]),
  );

  const changedCounts = new Map<string, number>();
  for (const calls of primaryByThread.values()) {
    calls.sort((a, b) => {
      const ta = Date.parse(a.startedAt);
      const tb = Date.parse(b.startedAt);
      const fa = Number.isFinite(ta) ? 0 : 1;
      const fb = Number.isFinite(tb) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      if (fa === 0 && ta !== tb) return ta - tb;
      return a.order - b.order;
    });
    for (let idx = 1; idx < calls.length; idx++) {
      const prev = calls[idx - 1]!.segments!;
      const curr = calls[idx]!.segments!;
      if (prev.length === 0 && curr.length === 0) continue;
      summary.prefixComparisons++;
      const minLen = Math.min(prev.length, curr.length);
      let firstChangedKey: string | null = null;
      for (let i = 0; i < minLen; i++) {
        if (prev[i]!.part !== curr[i]!.part || prev[i]!.hash !== curr[i]!.hash) {
          firstChangedKey = `${i}:${curr[i]!.part}`;
          break;
        }
      }
      if (firstChangedKey === null && curr.length < prev.length) {
        firstChangedKey = `${minLen}:${prev[minLen]!.part}`;
      }
      if (firstChangedKey === null) {
        summary.fullPrefixMatches++;
      } else {
        changedCounts.set(firstChangedKey, (changedCounts.get(firstChangedKey) ?? 0) + 1);
      }
    }
  }
  summary.firstChangedSegmentCounts = Object.fromEntries(changedCounts.entries());
  summary.firstOutputMs = summarizeLatency(firstOutputSamples);
  summary.firstVisibleTextMs = summarizeLatency(visibleTextSamples);

  return summary;
}

/** Content-free daily accounting, independent of the bounded execution journal. */
export class ModelCallLog {
  #writeFailures = 0;
  constructor(readonly directory: string, readonly now: () => Date = () => new Date()) {}

  get writeFailures(): number { return this.#writeFailures; }

  summarize(options?: { threadId?: string }): Promise<ModelCallLogSummary> {
    return readModelCallLogSummary(this.directory, { now: this.now(), ...options });
  }

  async start(call: ModelCallRecord, segments: ModelInputSegment[]): Promise<void> {
    const { id, threadId, runId, purpose, provider, modelId, startedAt } = call;
    await this.#append({ version: 1, event: "started", id, threadId, runId, purpose, provider, modelId, startedAt,
      estimator: "char-half/v1", segments });
  }

  async finish(input: { id: string; status: ModelCallRecord["status"]; usage: ModelCallRecord["usage"]; durationMs: number; firstOutput?: FirstOutputTiming | null }): Promise<void> {
    await this.#append({ version: 1, event: "finished", ...input, finishedAt: this.now().toISOString() });
  }

  async round(input: { threadId: string; messageId: string; runId?: string; receivedAt: string;
    firstVisibleTextMs: number | null; outcome: "text" | "tool_only" | "no_output" }): Promise<void> {
    await this.#append({ version: 1, event: "round", ...input, finishedAt: this.now().toISOString() });
  }

  async #append(event: object): Promise<void> {
    try {
      const today = this.now();
      await mkdir(this.directory, { recursive: true });
      const lock = await acquireFlock(join(this.directory, ".model-calls.lock"));
      try {
        const cutoff = windowCutoff(today);
        for (const name of await readdir(this.directory)) {
          const match = filePattern.exec(name);
          if (match && match[1]! < cutoff) await unlink(join(this.directory, name));
        }
        const handle = await open(join(this.directory, `model-calls-${day(today)}.jsonl`),
          constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
        try {
          const { size } = await handle.stat();
          const tail = Buffer.alloc(1);
          if (size > 0) {
            await handle.read(tail, 0, 1, size - 1);
            // Preserve a crash-torn record while keeping the next event separately readable.
            if (tail[0] !== 10) await handle.writeFile("\n");
          }
          await handle.writeFile(`${JSON.stringify(event)}\n`); await handle.sync();
        }
        finally { await handle.close(); }
        const directory = await open(this.directory, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } finally { await lock.release(); }
    } catch { this.#writeFailures++; }
  }
}
