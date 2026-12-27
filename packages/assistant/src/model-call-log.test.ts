import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ModelCallLog,
  modelInputSegments,
  readModelCallLogSummary,
  type ModelInputSegment,
} from "./model-call-log.js";
import type { ModelCallRecord } from "./model-usage.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "serika-model-call-log-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const NOW = new Date("2026-10-21T04:00:00.000Z"); // 2026-10-21 12:00 +08:00; cutoff is 2026-09-22

function callRecord(overrides: Partial<ModelCallRecord> & Pick<ModelCallRecord, "id" | "threadId" | "purpose" | "startedAt">): ModelCallRecord {
  return {
    provider: "anthropic",
    modelId: "claude-test",
    finishedAt: null,
    status: "pending",
    usage: {},
    ...overrides,
  };
}

function segs(tools: unknown, prompt: readonly { role: string; content: string }[]): ModelInputSegment[] {
  return modelInputSegments({ tools, prompt });
}

describe("readModelCallLogSummary & ModelCallLog.summarize", () => {
  it("returns an all-zero valid summary when the directory does not exist", async () => {
    const missing = join(await makeTempDir(), "does-not-exist");
    const summary = await readModelCallLogSummary(missing, { now: NOW });
    assert.deepEqual(summary, {
      windowDays: 30,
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
    });
  });

  it("aggregates multi-day logs written by ModelCallLog, ignores >30d files, computes hit ratios and percentiles", async () => {
    const dir = await makeTempDir();
    // Outside 30-day window (2026-09-21 < cutoff 2026-09-22) — must be ignored entirely.
    await writeFile(
      join(dir, "model-calls-2026-09-21.jsonl"),
      [
        JSON.stringify({
          version: 1, event: "started", id: "old-1", threadId: "t1", purpose: "chat",
          provider: "p", modelId: "m", startedAt: "2026-09-21T02:00:00.000Z", segments: [],
        }),
        JSON.stringify({
          version: 1, event: "finished", id: "old-1", status: "returned",
          usage: { inputTokens: 99999, outputTokens: 9999, cacheReadTokens: 99999 },
          durationMs: 10, firstOutput: { kind: "text", ms: 99999 }, finishedAt: "2026-09-21T02:00:01.000Z",
        }),
      ].join("\n") + "\n",
    );
    // Unrelated file name — must be ignored.
    await writeFile(join(dir, "notes.jsonl"), "{not json\n");

    const boundaryLog = new ModelCallLog(dir, () => new Date("2026-09-22T02:00:00.000Z"));
    await boundaryLog.start(callRecord({ id: "c-boundary", threadId: "t1", purpose: "chat", startedAt: "2026-09-22T02:00:00.000Z" }), segs(["t"], [{ role: "system", content: "s" }]));
    await boundaryLog.finish({
      id: "c-boundary",
      status: "returned",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 10 },
      durationMs: 500,
      firstOutput: { kind: "text", ms: 400 },
    });

    const todayLog = new ModelCallLog(dir, () => NOW);
    // Second chat call with cacheReadTokens: 0 (valid 0-hit sample).
    await todayLog.start(callRecord({ id: "c-2", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T03:00:00.000Z" }), segs(["t"], [{ role: "system", content: "s" }]));
    await todayLog.finish({
      id: "c-2",
      status: "returned",
      usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 5 },
      durationMs: 300,
      firstOutput: { kind: "tool_call", ms: 100 },
    });
    // Chat call missing cacheReadTokens: counts in inputTokens total, excluded from cacheHitRatio denominator.
    await todayLog.start(callRecord({ id: "c-nocache", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T03:01:00.000Z" }), segs(["t"], [{ role: "system", content: "s" }]));
    await todayLog.finish({
      id: "c-nocache",
      status: "returned",
      usage: { inputTokens: 1000, outputTokens: 10 },
      durationMs: 150,
      firstOutput: { kind: "text", ms: 200 },
    });
    // Non-chat call (no cacheReadTokens -> byPurpose ratio must be null).
    await todayLog.start(callRecord({ id: "c-mem", threadId: "t1", purpose: "memory_consolidation", startedAt: "2026-10-21T03:02:00.000Z" }), []);
    await todayLog.finish({
      id: "c-mem",
      status: "failed",
      usage: { inputTokens: 50 },
      durationMs: 80,
      firstOutput: { kind: "text", ms: 300 },
    });
    // Cancelled call.
    await todayLog.start(callRecord({ id: "c-cancel", threadId: "t1", purpose: "skill", startedAt: "2026-10-21T03:03:00.000Z" }), []);
    await todayLog.finish({
      id: "c-cancel",
      status: "cancelled",
      usage: {},
      durationMs: 20,
      firstOutput: null,
    });
    // In-flight call (no finished record).
    await todayLog.start(callRecord({ id: "c-inflight", threadId: "t1", purpose: "skill", startedAt: "2026-10-21T03:04:00.000Z" }), []);

    // Round events (unsorted) plus one null firstVisibleTextMs (tool_only).
    for (const [i, ms] of [500, 100, 300, 200, 400, 900, 600, 700, 800, 1000].entries()) {
      await todayLog.round({
        threadId: "t1",
        messageId: `m-${i}`,
        receivedAt: NOW.toISOString(),
        firstVisibleTextMs: ms,
        outcome: "text",
      });
    }
    await todayLog.round({
      threadId: "t1",
      messageId: "m-tool",
      receivedAt: NOW.toISOString(),
      firstVisibleTextMs: null,
      outcome: "tool_only",
    });

    const summary = await todayLog.summarize();
    assert.equal(summary.windowDays, 30);
    assert.equal(summary.corruptFiles, 0);
    assert.equal(summary.corruptLines, 0);
    assert.equal(summary.totalCalls, 6);
    assert.equal(summary.completedCalls, 3);
    assert.equal(summary.failedCalls, 1);
    assert.equal(summary.cancelledCalls, 1);
    assert.equal(summary.inFlightCalls, 1);
    assert.equal(summary.inputTokens, 1450);
    assert.equal(summary.outputTokens, 80);
    assert.equal(summary.cacheReadTokens, 80);
    assert.equal(summary.cacheWriteTokens, 15);
    // Hit ratio uses only c-boundary (80/100) and c-2 (0/300) => 80/400 = 0.2.
    assert.equal(summary.cacheHitRatio, 0.2);
    assert.deepEqual(summary.byPurpose, {
      chat: { calls: 3, inputTokens: 1400, cacheReadTokens: 80, cacheHitRatio: 0.2 },
      memory_consolidation: { calls: 1, inputTokens: 50, cacheReadTokens: 0, cacheHitRatio: null },
      skill: { calls: 2, inputTokens: 0, cacheReadTokens: 0, cacheHitRatio: null },
    });
    // firstOutputMs sorted = [100, 200, 300, 400] => p50=200, p95=400.
    assert.deepEqual(summary.firstOutputMs, { count: 4, p50: 200, p95: 400 });
    // firstVisibleTextMs sorted = [100..1000] (10 items) => p50=500, p95=1000.
    assert.deepEqual(summary.firstVisibleTextMs, { count: 10, p50: 500, p95: 1000 });
  });

  it("attributes first changed segment across consecutive primary calls and isolates threadId filter", async () => {
    const dir = await makeTempDir();
    const log = new ModelCallLog(dir, () => NOW);

    const baseTools = [{ name: "read" }];
    const changedTools = [{ name: "read" }, { name: "write" }];
    const sysA = { role: "system", content: "sys-a" };
    const sysB = { role: "system", content: "sys-b" };
    const user1 = { role: "user", content: "u1" };
    const assistant1 = { role: "assistant", content: "a1" };
    const user2 = { role: "user", content: "u2" };

    // Deliberately write call 2 before call 1 to verify startedAt sorting.
    await log.start(
      callRecord({ id: "t1-2", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:01:00.000Z" }),
      segs(baseTools, [sysA, user1, assistant1, user2]), // multi-turn append -> full prefix match
    );
    await log.start(
      callRecord({ id: "t1-1", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:00:00.000Z" }),
      segs(baseTools, [sysA, user1]),
    );
    // Interleaved non-chat call must not disrupt consecutive chat prefix attribution.
    await log.start(
      callRecord({ id: "t1-bg", threadId: "t1", purpose: "memory_consolidation", startedAt: "2026-10-21T01:01:30.000Z" }),
      segs(changedTools, [sysB]),
    );
    await log.start(
      callRecord({ id: "t1-3", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:02:00.000Z" }),
      segs(changedTools, [sysA, user1, assistant1, user2]), // tools changed -> 0:tools
    );
    await log.start(
      callRecord({ id: "t1-4", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:03:00.000Z" }),
      segs(changedTools, [sysB, user1, assistant1, user2]), // system changed -> 1:system
    );
    await log.start(
      callRecord({ id: "t1-5", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:04:00.000Z" }),
      segs(changedTools, [sysB, user1]), // prefix truncated at index 3 (assistant)
    );

    // Separate thread t2 calls & round timing — must be excluded when filtering threadId: "t1".
    await log.start(
      callRecord({ id: "t2-1", threadId: "t2", purpose: "chat", startedAt: "2026-10-21T01:00:00.000Z" }),
      segs(baseTools, [sysA]),
    );
    await log.start(
      callRecord({ id: "t2-2", threadId: "t2", purpose: "chat", startedAt: "2026-10-21T01:01:00.000Z" }),
      segs(baseTools, [sysA]), // exact match in t2
    );
    await log.finish({
      id: "t2-1", status: "returned", usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 500 },
      durationMs: 100, firstOutput: { kind: "text", ms: 50 },
    });
    await log.round({
      threadId: "t2", messageId: "m-t2", receivedAt: NOW.toISOString(), firstVisibleTextMs: 999, outcome: "text",
    });
    await log.round({
      threadId: "t1", messageId: "m-t1", receivedAt: NOW.toISOString(), firstVisibleTextMs: 120, outcome: "text",
    });

    const t1 = await readModelCallLogSummary(dir, { now: NOW, threadId: "t1" });
    assert.equal(t1.totalCalls, 6);
    assert.equal(t1.inputTokens, 0);
    assert.equal(t1.cacheHitRatio, null);
    assert.equal(t1.prefixComparisons, 4);
    assert.equal(t1.fullPrefixMatches, 1);
    assert.deepEqual(t1.firstChangedSegmentCounts, {
      "0:tools": 1,
      "1:system": 1,
      "3:assistant": 1,
    });
    assert.deepEqual(t1.firstOutputMs, { count: 0, p50: null, p95: null });
    assert.deepEqual(t1.firstVisibleTextMs, { count: 1, p50: 120, p95: 120 });

    const all = await readModelCallLogSummary(dir, { now: NOW });
    assert.equal(all.totalCalls, 8);
    assert.equal(all.prefixComparisons, 5);
    assert.equal(all.fullPrefixMatches, 2);
    assert.equal(all.inputTokens, 500);
    assert.equal(all.cacheHitRatio, 1);
    assert.deepEqual(all.firstVisibleTextMs, { count: 2, p50: 120, p95: 999 });
  });

  it("skips symlinks and non-regular files without reading targets, and survives torn/malformed lines and orphan finishes", async () => {
    const dir = await makeTempDir();
    const externalDir = await makeTempDir();
    const secretFile = join(externalDir, "secret.jsonl");
    await writeFile(
      secretFile,
      [
        JSON.stringify({
          version: 1, event: "started", id: "leaked", threadId: "t1", purpose: "chat",
          provider: "p", modelId: "m", startedAt: "2026-10-20T00:00:00.000Z", segments: [],
        }),
        JSON.stringify({
          version: 1, event: "finished", id: "leaked", status: "returned",
          usage: { inputTokens: 77777, outputTokens: 777, cacheReadTokens: 77777 }, durationMs: 1, finishedAt: "2026-10-20T00:00:01.000Z",
        }),
      ].join("\n") + "\n",
    );
    await symlink(secretFile, join(dir, "model-calls-2026-10-20.jsonl"));
    await mkdir(join(dir, "model-calls-2026-10-19.jsonl"));

    const lines = [
      // Truncated / half-written JSON from crash
      '{"version":1,"event":"started","id":"torn',
      // Non-object / wrong version / unknown event
      "42",
      "[]",
      JSON.stringify({ version: 2, event: "started", id: "v2", threadId: "t1", purpose: "chat", startedAt: NOW.toISOString() }),
      JSON.stringify({ version: 1, event: "mystery", id: "m1" }),
      // Malformed started (missing fields / bad segments)
      JSON.stringify({ version: 1, event: "started", id: "", threadId: "t1", purpose: "chat", startedAt: NOW.toISOString() }),
      JSON.stringify({ version: 1, event: "started", id: "bad-seg", threadId: "t1", purpose: "chat", startedAt: NOW.toISOString(), segments: "nope" }),
      // Valid started followed by malformed finished records (negative token, "NaN", non-object usage, bad firstOutput)
      JSON.stringify({ version: 1, event: "started", id: "good-1", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T02:00:00.000Z", segments: [] }),
      JSON.stringify({ version: 1, event: "finished", id: "good-1", status: "returned", usage: { inputTokens: -5, outputTokens: 10 }, durationMs: 1 }),
      JSON.stringify({ version: 1, event: "finished", id: "good-1", status: "returned", usage: { inputTokens: "NaN" }, durationMs: 1 }),
      JSON.stringify({ version: 1, event: "finished", id: "good-1", status: "returned", usage: [], durationMs: 1 }),
      JSON.stringify({ version: 1, event: "finished", id: "good-1", status: "returned", usage: { inputTokens: 10 }, firstOutput: { kind: "text", ms: -3 } }),
      // Malformed round (negative ms)
      JSON.stringify({ version: 1, event: "round", threadId: "t1", messageId: "m-bad", receivedAt: NOW.toISOString(), firstVisibleTextMs: -1, outcome: "text" }),
      // Orphan finished with no matching started
      JSON.stringify({ version: 1, event: "finished", id: "orphan-id", status: "returned", usage: { inputTokens: 888, outputTokens: 88, cacheReadTokens: 888 }, durationMs: 1 }),
      // Valid finished for good-1 immediately after all corruption — must still be recovered!
      JSON.stringify({ version: 1, event: "finished", id: "good-1", status: "returned", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 }, durationMs: 10, firstOutput: { kind: "text", ms: 25 } }),
      "",
    ];
    await writeFile(join(dir, "model-calls-2026-10-21.jsonl"), lines.join("\n"));

    const summary = await readModelCallLogSummary(dir, { now: NOW });
    assert.equal(summary.corruptFiles, 2);
    assert.equal(summary.corruptLines, 12);
    assert.equal(summary.totalCalls, 1);
    assert.equal(summary.completedCalls, 1);
    assert.equal(summary.inFlightCalls, 0);
    assert.equal(summary.inputTokens, 100);
    assert.equal(summary.outputTokens, 20);
    assert.equal(summary.cacheReadTokens, 0);
    assert.equal(summary.cacheHitRatio, 0);
    assert.deepEqual(summary.firstOutputMs, { count: 1, p50: 25, p95: 25 });
    assert.deepEqual(summary.firstVisibleTextMs, { count: 0, p50: null, p95: null });

    const filtered = await readModelCallLogSummary(dir, { now: NOW, threadId: "other-thread" });
    assert.equal(filtered.totalCalls, 0);
    assert.equal(filtered.inputTokens, 0);
    assert.equal(filtered.cacheHitRatio, null);
  });

  it("returns null cacheHitRatio when inputTokens is 0", async () => {
    const dir = await makeTempDir();
    const log = new ModelCallLog(dir, () => NOW);
    await log.start(callRecord({ id: "zero", threadId: "t1", purpose: "chat", startedAt: NOW.toISOString() }), []);
    await log.finish({
      id: "zero",
      status: "returned",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      durationMs: 5,
    });
    const summary = await log.summarize({ threadId: "t1" });
    assert.equal(summary.totalCalls, 1);
    assert.equal(summary.completedCalls, 1);
    assert.equal(summary.cacheHitRatio, null);
    assert.equal(summary.byPurpose.chat?.cacheHitRatio, null);
  });

  it("keeps strict transitive sort order when valid ISO timestamps mix with malformed NaN timestamps", async () => {
    const dir = await makeTempDir();
    const log = new ModelCallLog(dir, () => NOW);
    const tools = [{ name: "read" }];
    const sysA = { role: "system", content: "sys-a" };
    const sysB = { role: "system", content: "sys-b" };
    const user1 = { role: "user", content: "u1" };

    // Deliberately interleave a later valid timestamp, malformed timestamp, and earlier valid timestamp.
    // Valid timestamps must sort chronologically ahead of invalid timestamps (preserving insertion order for invalid ones).
    await log.start(
      callRecord({ id: "later", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T02:00:00.000Z" }),
      segs(tools, [sysA, user1]),
    );
    await log.start(
      callRecord({ id: "bad-1", threadId: "t1", purpose: "chat", startedAt: "not-a-timestamp" }),
      segs(tools, [sysB]),
    );
    await log.start(
      callRecord({ id: "earlier", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:00:00.000Z" }),
      segs(tools, [sysA]),
    );
    await log.start(
      callRecord({ id: "bad-2", threadId: "t1", purpose: "chat", startedAt: "also-invalid" }),
      segs(tools, [sysB]),
    );

    // Expected order: earlier ([tools, sysA]) -> later ([tools, sysA, user1]) -> bad-1 ([tools, sysB]) -> bad-2 ([tools, sysB])
    // Pair 1: earlier -> later = full match
    // Pair 2: later -> bad-1 = changed at 1:system
    // Pair 3: bad-1 -> bad-2 = full match
    const summary = await log.summarize({ threadId: "t1" });
    assert.equal(summary.totalCalls, 4);
    assert.equal(summary.prefixComparisons, 3);
    assert.equal(summary.fullPrefixMatches, 2);
    assert.deepEqual(summary.firstChangedSegmentCounts, { "1:system": 1 });
  });

  it("counts not_dispatched and unknown finished statuses without dropping them or conflating with failed/cancelled", async () => {
    const dir = await makeTempDir();
    const log = new ModelCallLog(dir, () => NOW);
    await log.start(callRecord({ id: "nd-1", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:00:00.000Z" }), []);
    await log.finish({ id: "nd-1", status: "not_dispatched", usage: {}, durationMs: 0 });
    await log.start(callRecord({ id: "unk-1", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:01:00.000Z" }), []);
    await log.finish({ id: "unk-1", status: "unknown", usage: { inputTokens: 12 }, durationMs: 100 });
    await log.start(callRecord({ id: "ok-1", threadId: "t1", purpose: "chat", startedAt: "2026-10-21T01:02:00.000Z" }), []);
    await log.finish({ id: "ok-1", status: "returned", usage: { inputTokens: 20, outputTokens: 5 }, durationMs: 50 });

    const summary = await log.summarize({ threadId: "t1" });
    assert.equal(summary.totalCalls, 3);
    assert.equal(summary.completedCalls, 1);
    assert.equal(summary.failedCalls, 0);
    assert.equal(summary.cancelledCalls, 0);
    assert.equal(summary.inFlightCalls, 0);
    assert.equal(summary.notDispatchedCalls, 1);
    assert.equal(summary.unknownCalls, 1);
    assert.equal(summary.inputTokens, 32);
    assert.equal(summary.outputTokens, 5);
  });

  it("rejects unrecognized finished status strings as corrupt lines without affecting valid accounting", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "model-calls-2026-10-21.jsonl"),
      [
        JSON.stringify({
          version: 1, event: "started", id: "s-1", threadId: "t1", purpose: "chat",
          provider: "p", modelId: "m", startedAt: "2026-10-21T01:00:00.000Z", segments: [],
        }),
        JSON.stringify({
          version: 1, event: "finished", id: "s-1", status: "bogus_status",
          usage: { inputTokens: 999 }, durationMs: 1, finishedAt: NOW.toISOString(),
        }),
      ].join("\n") + "\n",
    );
    const summary = await readModelCallLogSummary(dir, { now: NOW });
    assert.equal(summary.corruptLines, 1);
    assert.equal(summary.totalCalls, 1);
    assert.equal(summary.inFlightCalls, 1);
    assert.equal(summary.completedCalls, 0);
    assert.equal(summary.failedCalls, 0);
    assert.equal(summary.notDispatchedCalls, undefined);
    assert.equal(summary.unknownCalls, undefined);
    assert.equal(summary.inputTokens, 0);
  });
});
