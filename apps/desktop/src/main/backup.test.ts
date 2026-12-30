import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { EXECUTION_RECORD_MAX_BYTES, acquireFlock, createTaskStore, tryAcquireFlock } from "@serika/assistant";
import { createExecutionRecordStore, createMemoryStore } from "@serika/assistant/testing";
import { JsonlAgentStore } from "@serika/core";
import { exportBackup, previewBackup, restoreBackup } from "./backup.js";
import { inspectThread } from "./desktop-identity.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-backup-unit-")));
  const workspace = join(root, "workspace");
  const transcripts = join(root, "transcripts");
  const destination = join(root, "saved.serika-backup");
  await mkdir(join(workspace, "data"), { recursive: true });
  await mkdir(transcripts);
  const record = (threadId: string, text: string) =>
    JSON.stringify({ v: 1, threadId, type: "thread.messages.committed", messages: [{ id: "user", role: "user", parts: [{ type: "text", text }] }] });
  const compact = JSON.stringify({ v: 2, type: "thread.context.compacted", threadId: "daily", id: "summary", summary: { text: "saved compact summary" } });
  await writeFile(join(transcripts, `${digest("daily")}.jsonl`), `${record("daily", "old")}\n${compact}\n${record("daily", "latest")}\n{`);
  await writeFile(join(transcripts, `${digest("foreign")}.jsonl`), `${record("foreign", "PRIVATE-FOREIGN")}\n`);
  await writeFile(join(workspace, ".env"), "API_KEY=PRIVATE-CONFIG");
  await writeFile(join(workspace, "project.txt"), "PROJECT-FILE");
  assert.equal((await createMemoryStore(join(workspace, "data/memory.json"), null).add({ scope: { kind: "user" }, text: "saved memory" })).ok, true);
  const records = createExecutionRecordStore(transcripts);
  for (const threadId of ["daily", "foreign"]) {
    await records.startRun({ runId: `run-${threadId}`, threadId, phase: "primary", startedAt: new Date(0).toISOString() });
  }
  return { root, home: workspace, workspace, transcripts, destination, threads: [{ threadId: "daily", transcriptDirectory: transcripts }] };
}

describe("assistant backup export, preview, and offline recovery", () => {
  it("exports registered data only, preserves lock inodes and v3 delta chains, and restores offline copies safely", async () => {
    const f = await fixture();
    let heldLock: Awaited<ReturnType<typeof acquireFlock>> | undefined;
    try {
      let now = Date.parse("2026-10-10T00:00:00Z");
      const tasks = createTaskStore(join(f.workspace, "data/tasks.json"), { now: () => now });
      const future = await tasks.create({ prompt: "future", runAt: "2026-10-12T00:00:00Z" });
      const running = await tasks.create({ prompt: "pending", runAt: "2026-10-10T00:01:00Z" });
      const recurring = await tasks.createRecurring({ prompt: "recurring", recurrence: { kind: "daily", time: "08:00", utcOffset: "+08:00" } });
      assert.equal(future.ok && running.ok && recurring.ok, true);
      if (!future.ok || !running.ok || !recurring.ok) return;
      now += 60_000;
      await tasks.claimNextDue();
      await tasks.recordRunId(running.value.id, "saved-run");
      await tasks.recordOutcome(running.value.id, { status: "completed", runId: "saved-run", resultText: "persisted", notification: true });

      const store = new JsonlAgentStore({ directory: f.transcripts });
      const prevMsgs = await store.getMessages("daily");
      const nextMsgs = [...prevMsgs, { id: "new", role: "user" as const, parts: [{ type: "text" as const, text: "新的已提交消息" }] }];
      await store.save("daily", nextMsgs);

      heldLock = await acquireFlock(join(f.workspace, "data", "memory.json.lock"));
      await assert.rejects(exportBackup(f), /正在写入/);
      await heldLock.release();
      heldLock = undefined;

      const saved = await exportBackup(f);
      assert.equal(saved.threads, 1);
      const lockPath = join(f.workspace, "data", "memory.json.lock");
      const lockStatBefore = await lstat(lockPath);
      const archiveText = gunzipSync(await readFile(f.destination)).toString();
      const archive = JSON.parse(archiveText) as { createdAt: string; entries: Array<{ path: string; text: string; sha256: string }> };
      assert.equal(archive.entries.every((e) => !e.path.includes(".lock")), true);
      for (const excluded of ["PRIVATE-FOREIGN", "PRIVATE-CONFIG", "PROJECT-FILE", "run-foreign"]) {
        assert.equal(archiveText.includes(excluded), false);
      }
      assert.equal(archiveText.includes("run-daily") && archiveText.includes("saved compact summary"), true);

      const secondDest = join(f.root, "second.serika-backup");
      const probeLock = await tryAcquireFlock(lockPath);
      assert.ok(probeLock);
      await probeLock.release();
      await exportBackup({ ...f, destination: secondDest });
      assert.equal((await lstat(lockPath)).ino, lockStatBefore.ino);

      const preview = await previewBackup(f.destination);
      const restored = await restoreBackup(f.destination, f.root, preview.fingerprint);
      assert.notEqual(restored.path, f.workspace);
      const reopened = new JsonlAgentStore({ directory: restored.transcriptDirectory });
      assert.deepEqual(await reopened.getMessages("daily"), nextMsgs);
      await reopened.save("daily", [...nextMsgs, { id: "after", role: "assistant", parts: [{ type: "text", text: "恢复后继续" }] }]);
      assert.equal((await inspectThread({ threadId: "daily", transcriptDirectory: restored.transcriptDirectory })).messageCount, 3);

      const recoveredTasks = createTaskStore(join(restored.path, "data/tasks.json"), { now: () => Date.parse("2026-10-20T00:00:00Z") });
      const one = await recoveredTasks.get(future.value.id);
      const interrupted = await recoveredTasks.get(running.value.id);
      const series = await recoveredTasks.getRecurring(recurring.value.id);
      assert.equal(one.ok && one.value.status === "cancelled", true);
      assert.equal(interrupted.ok && interrupted.value.status === "pending" && interrupted.value.error?.code === "RESTORED_INTERRUPTED", true);
      assert.equal(series.ok && series.value?.recurringTask.status === "paused", true);
      assert.equal((await readdir(restored.path)).includes("config.json"), false);

      archive.createdAt = "2026-10-11T00:00:00Z";
      await writeFile(f.destination, gzipSync(JSON.stringify(archive)));
      await assert.rejects(restoreBackup(f.destination, f.root, preview.fingerprint), /预览后已变化/);
    } finally {
      await heldLock?.release();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects unsafe export sources/destinations, filters excluded payloads, and blocks tampered or oversized archives", async () => {
    const f = await fixture();
    try {
      await assert.rejects(exportBackup({ ...f, destination: join(f.workspace, "..not-outside") }), /工作区之外/);
      await assert.rejects(exportBackup({ ...f, threads: [...f.threads, ...f.threads] }), /清单无效/);
      await createMemoryStore(join(f.workspace, "data/memory.json"), null).add({ scope: { kind: "user" }, text: "短凭据 k!3x" });
      await assert.rejects(exportBackup({ ...f, knownSecrets: ["k!3x"] }), /凭据/);

      const transcriptPath = join(f.transcripts, `${digest("daily")}.jsonl`);
      const validTranscript = await readFile(transcriptPath, "utf8");
      await writeFile(transcriptPath, validTranscript.replace('"v":2,"type":"thread.context.compacted"', '"v":1,"type":"thread.context.compacted"'));
      await assert.rejects(exportBackup(f), /对话记录无效/);
      await writeFile(transcriptPath, `${JSON.stringify({ v: 1, threadId: "daily", type: "thread.messages.committed", messages: [null] })}\n`);
      await assert.rejects(exportBackup(f), /对话归属或类型无效/);
      await writeFile(transcriptPath, validTranscript);

      const largeRuns = Array.from({ length: 20 }, (_, i) => ({
        runId: `large-${i}`, threadId: "daily", phase: "primary" as const, status: "completed" as const,
        startedAt: "2026-10-10T00:00:00.000Z", finishedAt: "2026-10-10T00:00:00.000Z",
        resultTextPreview: "ok", resultTextTruncated: false, errorPreview: null,
        tools: Array.from({ length: 10 }, (__, j) => ({
          toolCallId: `c-${i}-${j}`, toolName: "shell_exec", status: "completed" as const,
          requestedAt: "2026-10-10T00:00:00.000Z", startedAt: "2026-10-10T00:00:00.000Z", finishedAt: "2026-10-10T00:00:00.000Z",
          inputPreview: "x".repeat(1200), inputTruncated: false, resultPreview: "y".repeat(1200), resultTruncated: false, errorPreview: null,
          shell: { exitCode: 0, timedOut: false, cancelled: false },
        })),
      }));
      await rm(join(f.transcripts, "execution-records.sqlite"), { force: true });
      await writeFile(join(f.transcripts, "execution-records.json"), JSON.stringify({ version: 1, runs: largeRuns }));
      await exportBackup(f);
      await assert.rejects(exportBackup(f), /已存在/);
      const baseArchive = JSON.parse(gunzipSync(await readFile(f.destination)).toString());
      const largeRestored = await restoreBackup(f.destination, f.root);
      assert.equal((await createExecutionRecordStore(largeRestored.transcriptDirectory).listRuns("daily")).length, 20);

      const entriesBefore = await readdir(f.root);
      // Valid legacy checkpoint.json in old archives is accepted and ignored on restore.
      const withLegacyCheckpoint = structuredClone(baseArchive);
      const legacyCpText = JSON.stringify({ schemaVersion: 1, current: null, history: [] });
      withLegacyCheckpoint.entries.push({ path: "workspace/.runloom/checkpoint.json", text: legacyCpText, sha256: digest(legacyCpText) });
      await writeFile(f.destination, gzipSync(JSON.stringify(withLegacyCheckpoint)));
      const legacyPreview = await previewBackup(f.destination);
      assert.equal(legacyPreview.stores.includes("checkpoint.json" as never), false);
      assert.equal(legacyPreview.files, baseArchive.entries.length);
      const legacyRestored = await restoreBackup(f.destination, f.root, legacyPreview.fingerprint);
      assert.equal(legacyRestored.files, baseArchive.entries.length);
      assert.equal((await readdir(join(legacyRestored.path, "data"))).includes("checkpoint.json"), false);
      assert.equal((await readdir(join(legacyRestored.path, "data"))).includes("memory.json"), true);
      await rm(legacyRestored.path, { recursive: true, force: true });

      for (const mutation of ["hash", "path", "identity", "date", "receipt", "messages", "memory.json", "checkpoint-limit", "checkpoint-corrupt", "checkpoint-hash", "oversized-receipt"] as const) {
        const tampered = structuredClone(baseArchive);
        if (mutation === "hash") tampered.entries[0].sha256 = "bad";
        else if (mutation === "path") tampered.entries[0].path = "../escaped.json";
        else if (mutation === "identity") {
          const e = tampered.entries.find((x: { path: string }) => x.path.endsWith(".jsonl"));
          e.text = e.text.replace('"threadId":"daily"', '"threadId":"foreign"');
          e.sha256 = digest(e.text);
        } else if (mutation === "date") tampered.createdAt = "not-a-date";
        else if (mutation === "receipt") {
          const e = tampered.entries.find((x: { path: string }) => x.path.startsWith("receipts/"));
          e.text = JSON.stringify({ version: 1, runs: [{ threadId: "daily", runId: "bad", status: "completed" }] });
          e.sha256 = digest(e.text);
        } else if (mutation === "messages") {
          const e = tampered.entries.find((x: { path: string }) => x.path.endsWith(".jsonl"));
          e.text = `${JSON.stringify({ v: 1, type: "thread.messages.committed", threadId: "daily", messages: [null] })}\n`;
          e.sha256 = digest(e.text);
        } else if (mutation === "memory.json") {
          tampered.entries = tampered.entries.filter((x: { path: string }) => x.path !== "workspace/.runloom/memory.json");
          const text = JSON.stringify({ version: 4, bogus: true });
          tampered.entries.push({ path: "workspace/.runloom/memory.json", text, sha256: digest(text) });
        } else if (mutation === "checkpoint-limit") {
          const text = JSON.stringify({ schemaVersion: 1, current: null, history: [] }) + " ".repeat(128 * 1024);
          tampered.entries.push({ path: "workspace/.runloom/checkpoint.json", text, sha256: digest(text) });
        } else if (mutation === "checkpoint-corrupt") {
          const text = "{not-json";
          tampered.entries.push({ path: "workspace/.runloom/checkpoint.json", text, sha256: digest(text) });
        } else if (mutation === "checkpoint-hash") {
          const text = JSON.stringify({ schemaVersion: 1, current: null, history: [] });
          tampered.entries.push({ path: "workspace/.runloom/checkpoint.json", text, sha256: "bad" });
        } else {
          const e = tampered.entries.find((x: { path: string }) => x.path.startsWith("receipts/"));
          const base = JSON.stringify({ version: 1, runs: [] });
          e.text = base + " ".repeat(EXECUTION_RECORD_MAX_BYTES - Buffer.byteLength(base) + 1);
          e.sha256 = digest(e.text);
        }
        await writeFile(f.destination, gzipSync(JSON.stringify(tampered)));
        if (!["hash", "path", "identity", "checkpoint-hash"].includes(mutation)) await assert.rejects(previewBackup(f.destination));
        await assert.rejects(restoreBackup(f.destination, f.root));
        assert.deepEqual(await readdir(f.root), entriesBefore);
      }

      const secret = "PRIVATE-EXCLUDED-PAYLOAD";
      await rm(join(f.workspace, "data/memory.json"));
      const memory = createMemoryStore(join(f.workspace, "data/memory.json"), null);
      await memory.writeV7!([{ operation: "add", scope: { kind: "user" }, text: secret, category: "note", source: { kind: "conversation", threadId: "daily", messageId: "user", quote: secret, sentAt: null } }]);
      const store = new JsonlAgentStore({ directory: f.transcripts });
      await store.save("daily", [
        { id: "user", role: "user", parts: [{ type: "text", text: secret }] },
        { id: "tool", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "priv", state: "output-error", input: { path: "priv.txt", content: secret }, errorText: "TOOL_OUTCOME_UNKNOWN" }] },
      ]);
      const records = createExecutionRecordStore(f.transcripts);
      await records.startRun({ runId: "ex-run", threadId: "daily", phase: "primary" });
      await records.recordToolEvent("ex-run", { id: "req", sequence: 1, type: "tool.call.requested", runId: "ex-run", threadId: "daily", occurredAt: new Date().toISOString(), data: { toolCallId: "priv", toolName: "write_file", input: { path: "priv.txt", content: secret } } });
      await records.recordToolEvent("ex-run", { id: "st", sequence: 2, type: "tool.call.started", runId: "ex-run", threadId: "daily", occurredAt: new Date().toISOString(), data: { toolCallId: "priv", toolName: "write_file" } });
      await records.recoverInterrupted("daily");
      for (const id of ["user", "tool"]) await store.excludeMessage({ threadId: "daily", messageId: id, at: new Date().toISOString(), reason: "privacy" });
      const cleanDest = join(f.root, "clean.serika-backup");
      await assert.rejects(exportBackup({ ...f, destination: cleanDest }), /清理尚未完成/);
      await memory.excludeSources!("daily", ["user", "tool"]);
      await exportBackup({ ...f, destination: cleanDest });
      const cleanRaw = gunzipSync(await readFile(cleanDest)).toString();
      assert.doesNotMatch(cleanRaw, /PRIVATE-EXCLUDED-PAYLOAD|priv\.txt/);
      assert.match(cleanRaw, /unknown/);

      const baseJson = JSON.stringify({ version: 1, runs: [] });
      await writeFile(join(f.transcripts, "execution-records.json"), baseJson + " ".repeat(EXECUTION_RECORD_MAX_BYTES - Buffer.byteLength(baseJson) + 1));
      await assert.rejects(exportBackup({ ...f, destination: join(f.root, "over.backup") }), /超过限额/);

      // SQLite export -> restore -> reopen round-trip (no legacy JSON dual-write) and corrupt SQLite rejection
      const sqDir = join(f.root, "sq-transcripts");
      await mkdir(sqDir, { recursive: true });
      const sqTranscript = join(sqDir, `${digest("daily")}.jsonl`);
      await writeFile(sqTranscript, validTranscript);
      const sqRec = createExecutionRecordStore(sqDir);
      await sqRec.startRun({ runId: "sq-run-1", threadId: "daily", phase: "primary", startedAt: "2026-10-10T00:00:00.000Z" });
      await sqRec.finishRun("sq-run-1", { runId: "sq-run-1", threadId: "daily", status: "completed", text: "done", steps: 1, usage: {} });
      const sqDest = join(f.root, "sq.serika-backup");
      await exportBackup({ ...f, destination: sqDest, threads: [{ threadId: "daily", transcriptDirectory: sqDir }] });
      const sqRestored = await restoreBackup(sqDest, f.root);
      const restoredFiles = await readdir(sqRestored.transcriptDirectory);
      assert.equal(restoredFiles.includes("execution-records.sqlite"), true);
      assert.equal(restoredFiles.includes("execution-records.json"), false);
      assert.equal((await createExecutionRecordStore(sqRestored.transcriptDirectory).getRun("daily", "sq-run-1"))?.status, "completed");

      await writeFile(join(sqDir, "execution-records.sqlite"), "not a valid sqlite database header");
      await assert.rejects(exportBackup({ ...f, destination: join(f.root, "sq-bad.serika-backup"), threads: [{ threadId: "daily", transcriptDirectory: sqDir }] }), /invalid SQLite data/);

      await rm(join(f.workspace, "data/memory.json"));
      await symlink(join(f.workspace, ".env"), join(f.workspace, "data/memory.json"));
      await assert.rejects(exportBackup({ ...f, destination: join(f.root, "sym.backup") }));
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
