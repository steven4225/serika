import assert from "node:assert/strict";
import fs from "node:fs";
import { appendFile, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { UIMessage } from "ai";
import { JsonlAgentStore, type JsonlAgentStoreOptions } from "./jsonl-store.js";
import type { RunRecord, ThreadContextCompactionRecord } from "./store.js";
import { encodeTranscriptUpdate, MAX_TRANSCRIPT_RECORD_BYTES } from "./transcript-codec.js";

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runloom-jsonl-"));
  directories.push(dir);
  return dir;
}

async function createFixture(opts: Omit<JsonlAgentStoreOptions, "directory"> = {}) {
  const directory = await tempDir();
  const store = new JsonlAgentStore({ directory, ...opts });
  const firstFile = async () => join(directory, (await readdir(directory)).find((n) => n.endsWith(".jsonl"))!);
  return { directory, store, firstFile };
}

const transcript = (text: string): UIMessage[] => [
  { id: "user-1", role: "user", parts: [{ type: "text", text: "prompt" }] },
  { id: "assistant-1", role: "assistant", parts: [{ type: "text", text }] },
];

const makeRunRecord = (id = "run", threadId = "thread-1"): RunRecord => {
  const at = new Date(0).toISOString();
  return { id, threadId, agentId: "agent", agentVersion: "1", status: "created", version: 0, createdAt: at, updatedAt: at };
};

const hasAgentCode = (code: string) => (error: unknown) =>
  error instanceof Error && "data" in error && (error.data as { code?: string }).code === code;

afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("JsonlAgentStore", () => {
  it("reuses a read-only snapshot, decodes only appended deltas, and invalidates on atomic replacement", async (t) => {
    const { store, firstFile } = await createFixture();
    const messages = transcript("old history ".repeat(30_000));
    await store.save("thread-1", messages);
    await store.getMessages("thread-1");
    const path = await firstFile();
    const probe = await open(path, "r");
    const proto = Object.getPrototypeOf(probe);
    const original = proto.read;
    await probe.close();
    let bytes = 0;
    t.mock.method(proto, "read", async function (this: typeof probe, ...args: unknown[]) {
      const res = await original.apply(this, args);
      bytes += res.bytesRead;
      return res;
    });
    assert.deepEqual(await store.getMessages("thread-1"), messages);
    assert.equal(bytes, 0);
    const next: UIMessage[] = [...messages, { id: "u2", role: "user", parts: [{ type: "text", text: "new suffix" }] }];
    const delta = encodeTranscriptUpdate("thread-1", messages, next).join("");
    await appendFile(path, delta);
    assert.deepEqual(await store.getMessages("thread-1"), next);
    assert.equal(bytes, Buffer.byteLength(delta));
    const replacement = transcript("replacement");
    await writeFile(`${path}.replacement`, encodeTranscriptUpdate("thread-1", [], replacement).join(""));
    await rename(`${path}.replacement`, path);
    assert.deepEqual(await store.getMessages("thread-1"), replacement);
  });

  it("holds the append lease for the whole Run and releases it only at a terminal transition", async () => {
    let held = false, claims = 0;
    const { store } = await createFixture({
      acquireTranscriptLock: async () => {
        assert.equal(held, false);
        held = true; claims++;
        return { release: async () => { held = false; } };
      },
    });
    await store.create(makeRunRecord());
    assert.equal(held, true);
    await store.transition("run", 0, "running");
    await assert.rejects(store.compactThread("thread-1"), /active Run/);
    await store.appendContextCompaction({ v: 2, type: "thread.context.compacted", threadId: "thread-1" });
    await store.save("thread-1", transcript("same Run save"));
    assert.deepEqual({ claims, held }, { claims: 1, held: true });
    await store.transition("run", 1, "completed");
    assert.equal(held, false);
  });

  it("resumes pending chunks, uncommitted groups, and Unicode EOF tails while rejecting checksum/base corruption", async () => {
    const { store, firstFile } = await createFixture();
    const original = transcript("committed");
    await store.save("thread-1", original);
    const path = await firstFile();

    const next = transcript("新内容🙂".repeat(40_000));
    const lines = encodeTranscriptUpdate("thread-1", original, next);
    await appendFile(path, lines.slice(0, -1).join(""));
    const beforeCommit = await readFile(path);
    assert.deepEqual(await store.getMessages("thread-1"), original);
    assert.deepEqual(await readFile(path), beforeCommit);
    await appendFile(path, lines.at(-1)!);
    assert.deepEqual(await store.getMessages("thread-1"), next);

    const legacy = Buffer.from(`${JSON.stringify({ v: 1, type: "thread.messages.committed", threadId: "thread-1", messages: transcript("完整🙂来源") })}\n`);
    const split = legacy.indexOf(Buffer.from("🙂")) + 1;
    await appendFile(path, legacy.subarray(0, split));
    assert.deepEqual(await store.getMessages("thread-1"), next);
    await appendFile(path, legacy.subarray(split));
    assert.deepEqual(await store.getMessages("thread-1"), transcript("完整🙂来源"));

    await writeFile(path, encodeTranscriptUpdate("thread-1", [], original).join(""));
    assert.deepEqual(await store.getMessages("thread-1"), original);

    for (const field of ["payloadHash", "baseHash"] as const) {
      await writeFile(path, encodeTranscriptUpdate("thread-1", [], original).join(""));
      const damaged = encodeTranscriptUpdate("thread-1", original, transcript("tampered"));
      const commit = JSON.parse(damaged.at(-1)!);
      commit[field] = "wrong";
      await appendFile(path, `${damaged.slice(0, -1).join("")}${JSON.stringify(commit)}\n`);
      await assert.rejects(store.getMessages("thread-1"), hasAgentCode("STORAGE_CORRUPT"));
      await assert.rejects(store.save("thread-1", transcript("no overwrite")), hasAgentCode("STORAGE_CORRUPT"));
    }
  });

  it("cleans redundant snapshots under a host lock without altering messages or opaque/future companions", async () => {
    let held = false, claims = 0;
    const { directory, store, firstFile } = await createFixture({
      snapshotCleanupThresholdBytes: 512,
      acquireTranscriptLock: async () => {
        assert.equal(held, false);
        held = true; claims++;
        return { release: async () => { held = false; } };
      },
    });
    const compact: ThreadContextCompactionRecord = { v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "prefix", summary: { text: "原始摘要" } };
    const messages = transcript("内容".repeat(500));
    await store.save("thread-1", messages);
    await store.appendContextCompaction(compact);
    const path = await firstFile();
    const future = { v: 7, type: "future.record", payload: "保留未知数据" };
    await appendFile(path, `${JSON.stringify(future)}\n`);
    for (let i = 0; i < 6; i++) await store.save("thread-1", messages);
    const before = await stat(path);
    const reopened = new JsonlAgentStore({ directory });
    assert.deepEqual(await reopened.getMessages("thread-1"), messages);
    assert.deepEqual(await reopened.getContextCompactions("thread-1"), [compact]);
    assert.ok((await readFile(path, "utf8")).includes(JSON.stringify(future)));
    assert.ok(before.size < Buffer.byteLength(JSON.stringify(messages)) * 4);
    assert.deepEqual({ claims, held, mtime: (await stat(path)).mtimeMs }, { claims: 8, held: false, mtime: before.mtimeMs });
  });

  it("never replaces snapshots without a host lock, never erases corrupt history, and skips over-capacity checkpoints", async (t) => {
    const { directory, store: unprotected, firstFile } = await createFixture({ snapshotCleanupThresholdBytes: 1 });
    await unprotected.save("thread-1", transcript("first"));
    await unprotected.save("thread-1", transcript("latest"));
    const path = await firstFile();
    assert.equal((await readFile(path, "utf8")).trimEnd().split("\n").filter((l) => JSON.parse(l).type === "thread.messages.committed").length, 2);

    const serialized = JSON.stringify(transcript("latest"));
    const origByteLength = Buffer.byteLength;
    const locked = new JsonlAgentStore({ directory, snapshotCleanupThresholdBytes: 1, acquireTranscriptLock: async () => ({ release: async () => undefined }) });
    const injected = t.mock.method(Buffer, "byteLength", (val: Parameters<typeof origByteLength>[0], enc?: BufferEncoding) =>
      val === serialized ? MAX_TRANSCRIPT_RECORD_BYTES + 1 : origByteLength(val, enc),
    );
    const snapshotBefore = await readFile(path);
    try {
      await locked.compactThread("thread-1");
    } finally {
      injected.mock.restore();
    }
    assert.deepEqual(await readFile(path), snapshotBefore);

    await appendFile(path, "not-json\n");
    const corruptBefore = await readFile(path);
    await assert.rejects(locked.save("thread-1", transcript("do not mask")), hasAgentCode("STORAGE_CORRUPT"));
    assert.deepEqual(await readFile(path), corruptBefore);
  });

  it("freezes writes and Run admission on sync/truncate/close storage faults without losing committed messages", async (t) => {
    const syncFix = await createFixture();
    const probe = await open(join(syncFix.directory, "probe"), "w");
    const proto = Object.getPrototypeOf(probe);
    await probe.close();
    const syncMock = t.mock.method(proto, "sync", async () => { throw new Error("sync fault"); });
    await assert.rejects(syncFix.store.save("thread-1", transcript("unacked")), hasAgentCode("STORAGE_COMMIT_UNCERTAIN"));
    syncMock.mock.restore();
    await assert.rejects(syncFix.store.save("thread-1", transcript("no retry")), /restart/);
    await assert.rejects(syncFix.store.create(makeRunRecord("blocked")), /restart/);
    assert.equal(await syncFix.store.getRun("blocked"), undefined);
    assert.deepEqual(await new JsonlAgentStore({ directory: syncFix.directory }).getMessages("thread-1"), transcript("unacked"));

    const truncFix = await createFixture();
    await truncFix.store.save("thread-1", transcript("committed"));
    await appendFile(await truncFix.firstFile(), "pending tail");
    const truncMock = t.mock.method(proto, "truncate", async () => { throw new Error("repair failed"); });
    await assert.rejects(truncFix.store.save("thread-1", transcript("not written")), hasAgentCode("STORAGE_WRITE_FAILED"));
    truncMock.mock.restore();
    await assert.rejects(truncFix.store.create(makeRunRecord("blocked")), /restart/);
    assert.deepEqual(await new JsonlAgentStore({ directory: truncFix.directory }).getMessages("thread-1"), transcript("committed"));

    const closeFix = await createFixture();
    await closeFix.store.save("thread-1", transcript("before"));
    const closePath = await closeFix.firstFile();
    const origOpen = fs.promises.open;
    const openMock = t.mock.method(fs.promises, "open", async (...args: Parameters<typeof origOpen>) => {
      const handle = await origOpen(...args);
      if (args[0] === closePath && typeof args[1] === "number" && args[1] & fs.constants.O_APPEND) {
        const close = handle.close.bind(handle);
        t.mock.method(handle, "close", async () => { await close(); throw new Error("close ack failed"); });
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(closeFix.store.save("thread-1", transcript("after")), hasAgentCode("STORAGE_COMMIT_UNCERTAIN"));
    } finally {
      openMock.mock.restore();
      syncBuiltinESMExports();
    }
    await assert.rejects(closeFix.store.save("thread-1", transcript("no retry")), /restart/);
    assert.deepEqual(await new JsonlAgentStore({ directory: closeFix.directory }).getMessages("thread-1"), transcript("after"));
  });

  it("persists compactions, skips unknown/malformed companions, and restores only committed transcripts across reopen", async () => {
    const { directory, store, firstFile } = await createFixture();
    await store.create(makeRunRecord("run-1"));
    await store.append({ id: "event-1", type: "run.started", occurredAt: new Date(0).toISOString(), runId: "run-1", threadId: "thread-1", sequence: 1, data: { agentId: "agent", agentVersion: "1" } });
    await store.save("thread-1", transcript("first"));
    const messages = transcript("latest");
    await store.save("thread-1", messages);
    const record: ThreadContextCompactionRecord = { v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "compact-1", summary: { goal: "keep working" } };
    await store.appendContextCompaction(record);
    const path = await firstFile();
    await appendFile(path, `${JSON.stringify({ v: 2, type: "future.record", threadId: "thread-1" })}\n${JSON.stringify({ v: 1, type: "thread.context.compacted", threadId: 42 })}\n`);

    const reopened = new JsonlAgentStore({ directory });
    assert.deepEqual(await reopened.getMessages("thread-1"), messages);
    assert.deepEqual(await reopened.getContextCompactions("thread-1"), [record]);
    assert.equal(await reopened.getRun("run-1"), undefined);
    assert.deepEqual(await reopened.list("run-1"), []);
  });

  it("treats newline as the sole commit boundary without mutating torn tails on read, and repairs tails before append", async () => {
    const { directory, store, firstFile } = await createFixture();
    const reader = new JsonlAgentStore({ directory });
    await store.save("thread-1", transcript("committed"));
    const path = await firstFile();

    await appendFile(path, JSON.stringify({ v: 1, type: "thread.messages.committed", threadId: "thread-1", messages: transcript("uncommitted") }));
    const rawBefore = await readFile(path);
    assert.deepEqual(await reader.getMessages("thread-1"), transcript("committed"));
    assert.deepEqual(await readFile(path), rawBefore);
    await store.save("thread-1", transcript("repaired"));
    assert.deepEqual(await reader.getMessages("thread-1"), transcript("repaired"));

    const committedBytes = await readFile(path);
    await appendFile(path, `{"partial":"${"未完成".repeat(4_000)}`);
    const compact: ThreadContextCompactionRecord = { v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "c1" };
    await store.appendContextCompaction(compact);
    assert.deepEqual((await readFile(path)).subarray(0, committedBytes.length), committedBytes);
    const pendingCompact: ThreadContextCompactionRecord = { v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "c2" };
    await appendFile(path, JSON.stringify(pendingCompact));
    assert.deepEqual(await reader.getContextCompactions("thread-1"), [compact]);
    await appendFile(path, "\n");
    assert.deepEqual(await reader.getContextCompactions("thread-1"), [compact, pendingCompact]);

    const freshDir = await tempDir();
    const freshPath = join(freshDir, (await readdir(directory))[0]!);
    await appendFile(freshPath, '{"v":1,"type":');
    const freshStore = new JsonlAgentStore({ directory: freshDir });
    assert.deepEqual(await freshStore.getMessages("thread-1"), []);
    assert.equal(await readFile(freshPath, "utf8"), '{"v":1,"type":');
    await freshStore.save("thread-1", transcript("first commit"));
    assert.deepEqual(await freshStore.getMessages("thread-1"), transcript("first commit"));
  });

  it("serializes concurrent saves/compactions across instances and keeps >16 MiB conversations in bounded delta chunks", async () => {
    const { directory, store: first, firstFile } = await createFixture();
    const second = new JsonlAgentStore({ directory: join(directory, ".") });
    await first.save("thread-1", transcript("committed"));
    await appendFile(await firstFile(), '{"partial":"尾巴');
    const records: ThreadContextCompactionRecord[] = [];
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      const rec: ThreadContextCompactionRecord = { v: 2, type: "thread.context.compacted", threadId: "thread-1", id: `c-${i}` };
      records.push(rec);
      writes.push(first.save("thread-1", transcript(`snap-${i}`)), second.appendContextCompaction(rec));
    }
    const observed = second.getMessages("thread-1");
    await Promise.all(writes);
    assert.deepEqual(await observed, transcript("snap-19"));
    assert.deepEqual(await first.getContextCompactions("thread-1"), records);

    const largeFix = await createFixture();
    const large = transcript("中文🙂".repeat(1_800_000));
    await largeFix.store.save("thread-1", large);
    const largePath = await largeFix.firstFile();
    const sizeBefore = (await stat(largePath)).size;
    assert.ok(sizeBefore > 16 * 1024 * 1024);
    const appended: UIMessage[] = [...large, { id: "u2", role: "user", parts: [{ type: "text", text: "继续早期计划" }] }];
    await largeFix.store.save("thread-1", appended);
    assert.ok((await stat(largePath)).size - sizeBefore < 2048);
    assert.ok((await readFile(largePath, "utf8")).split("\n").every((l) => Buffer.byteLength(l) < 270_000));
    assert.deepEqual(await new JsonlAgentStore({ directory: largeFix.directory }).getMessages("thread-1"), appended);
  });

  it("preserves exclusion companions across locked cleanup and fails closed on corrupt exclusions", async () => {
    const { directory, firstFile } = await createFixture();
    const opts = { directory, snapshotCleanupThresholdBytes: 1, acquireTranscriptLock: async () => ({ release: async () => undefined }) };
    const store = new JsonlAgentStore(opts);
    const messages = transcript("secret reply");
    await store.save("t", messages);
    await store.excludeMessage({ threadId: "t", messageId: "assistant-1", at: "2026-10-21T00:00:00Z", reason: "privacy" });
    const rawBefore = await store.getMessages("t");
    await store.save("t", [...messages, { id: "next", role: "user", parts: [{ type: "text", text: "next" }] }]);
    const reopened = new JsonlAgentStore(opts);
    assert.deepEqual((await reopened.getMessages("t")).slice(0, 2), rawBefore);
    assert.equal((await reopened.getTranscriptExclusions("t")).length, 1);
    assert.doesNotMatch(JSON.stringify(await reopened.getModelMessages("t")), /secret reply/);
    await appendFile(await firstFile(), `${JSON.stringify({ v: 2, type: "thread.message.excluded", threadId: "t", messageId: "user-1", at: "bad", reason: "privacy" })}\n`);
    await assert.rejects(reopened.getModelMessages("t"), hasAgentCode("STORAGE_CORRUPT"));
  });
});
