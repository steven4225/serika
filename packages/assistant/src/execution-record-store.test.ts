import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { InMemoryAgentStore, JsonlAgentStore, type AgentEvent, type RunRecord, type RunResult } from "@serika/core";
import {
  CHECKPOINT_FILE_MAX_BYTES,
  CHECKPOINT_HISTORY_MAX_ENTRIES,
  createCheckpointStore,
  type CheckpointDraft,
  type CheckpointGitPin,
} from "./checkpoint-store.js";
import { toolCommitResult } from "./commit-outcome.js";
import { compactPrefixHash } from "./context-compaction.js";
import { DEFAULT_CONTEXT_BUDGET_CONFIG } from "./context-budget.js";
import { readContextDiagnostics } from "./context-compactor.js";
import { createExecutionRecordAdapter } from "./execution-record-adapter.js";
import {
  createExecutionRecordStore,
  EXECUTION_RECORD_FILE,
  EXECUTION_RECORD_MAX_TOOLS,
  ExecutionRecordError,
  ExecutionRecordStore,
  LEGACY_EXECUTION_RECORD_BACKUP_FILE,
  LEGACY_EXECUTION_RECORD_FILE,
  readFileWriteReceipt,
} from "./execution-record-store.js";
import { compactTraceEvent, TRACE_MAX_EVENTS, validTrace } from "./execution-trace.js";
import { acquireFlock } from "./flock.js";
import { inspectGitReality, reconcileGitReality } from "./git-reality.js";
import { createMemoryStore } from "./memory-v7-store.js";
import { createTaskStore } from "./task-store.js";
import { createWorkTaskStore, workTaskPhase } from "./work-task-store.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const makeDir = async (prefix = "serika-rec-") => { const d = await mkdtemp(join(tmpdir(), prefix)); dirs.push(d); return d; };
const at = "2026-09-29T01:00:00.000Z";
const nowFn = () => new Date(at);
const runResult = (status: RunResult["status"] = "completed"): RunResult => ({ runId: "run-1", threadId: "thread-1", status, text: "done", steps: 1, usage: {} });
const toolEv = (type: "tool.call.requested" | "tool.call.started" | "tool.call.completed" | "tool.call.failed", data: Record<string, unknown>, runId = "run-1", sequence = 1) =>
  ({ id: `${type}-${sequence}`, type, runId, threadId: "thread-1", sequence, occurredAt: at, data }) as Extract<AgentEvent, { type: typeof type }>;
const traceEv = (type: string, data: unknown, sequence = 1): AgentEvent =>
  ({ id: `ev-${sequence}`, type, runId: "run-1", threadId: "thread-1", occurredAt: at, sequence, data }) as AgentEvent;
async function recCode(op: () => Promise<unknown>): Promise<string | undefined> {
  try { await op(); return undefined; } catch (err) { assert.ok(err instanceof ExecutionRecordError); return err.code; }
}

const cpDraft = (overrides: Partial<CheckpointDraft> = {}): CheckpointDraft => ({
  status: "active", goal: "Complete Serika M5", currentPhase: "Store", summary: "Working",
  completed: [], inProgress: [], nextActions: ["Verify"], blockers: [],
  artifacts: [{ label: "Plan", path: "docs/plan.md" }], ...overrides,
});
const gitPin: CheckpointGitPin = { head: "a".repeat(40), branch: "main", dirty: false, observedAt: at };
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

describe("ExecutionRecordStore, adapter, trace & durability", () => {
  it("persists Run errors, structured tool errors, bounded capacity, compact file/readback hashes, and shell outcomes", async () => {
    const dir = await makeDir(); const file = join(dir, EXECUTION_RECORD_FILE);
    const store = createExecutionRecordStore(dir, { now: nowFn });
    assert.deepEqual(await store.listRuns("thread-1"), []);
    await assert.rejects(readFile(file), { code: "ENOENT" });

    await store.startRun({ runId: "run-1", threadId: "thread-1", phase: "primary" });
    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "bad-out", toolName: "read_file", input: {} }));
    await store.recordToolEvent("run-1", toolEv("tool.call.started", { toolCallId: "bad-out", toolName: "read_file" }));
    await store.recordToolEvent("run-1", toolEv("tool.call.completed", { toolCallId: "bad-out", toolName: "read_file", output: { padding: "x".repeat(3000), ok: false, error: { code: "PATH_OUTSIDE_WORKSPACE" } } }));

    const content = "资料🧩".repeat(800);
    const digest = createHash("sha256").update(content).digest("hex");
    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "write", toolName: "write_file", input: { path: "report.md", content } }));
    await store.recordToolEvent("run-1", toolEv("tool.call.started", { toolCallId: "write", toolName: "write_file" }));
    await store.recordToolEvent("run-1", toolEv("tool.call.completed", { toolCallId: "write", toolName: "write_file", output: { ok: true, path: "report.md", bytes: Buffer.byteLength(content), sha256: digest } }));

    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "read", toolName: "read_file", input: { path: "report.md" } }));
    await store.recordToolEvent("run-1", toolEv("tool.call.started", { toolCallId: "read", toolName: "read_file" }));
    await store.recordToolEvent("run-1", toolEv("tool.call.completed", { toolCallId: "read", toolName: "read_file", output: { ok: true, path: "report.md", content, bytes: Buffer.byteLength(content) } }));

    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "sh", toolName: "shell_exec", input: { command: "exit 7" } }));
    await store.recordToolEvent("run-1", toolEv("tool.call.started", { toolCallId: "sh", toolName: "shell_exec" }));
    await store.recordToolEvent("run-1", toolEv("tool.call.completed", { toolCallId: "sh", toolName: "shell_exec", output: { ok: true, exitCode: 7, timedOut: false, cancelled: false } }));

    await store.finishRun("run-1", { ...runResult("failed"), error: { code: "MODEL_TIMEOUT", message: "timeout", retryable: true, phase: "model" } });
    const reopened = await createExecutionRecordStore(dir).getRun("thread-1", "run-1");
    assert.equal(reopened?.errorCode, "MODEL_TIMEOUT");
    assert.equal(reopened?.tools[0]?.errorCode, "PATH_OUTSIDE_WORKSPACE");
    assert.deepEqual(readFileWriteReceipt(reopened!.tools[1]!, "report.md"), { sha256: digest, bytes: Buffer.byteLength(content) });
    assert.deepEqual(reopened!.tools[2]!.fileRead, { path: "report.md", bytes: Buffer.byteLength(content), sha256: digest });
    assert.deepEqual(reopened!.tools[3]!.shell, { exitCode: 7, timedOut: false, cancelled: false });
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    // Capacity overflow rejected before dispatch
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT payload FROM runs WHERE run_id = ?").get("run-1") as { payload: string };
    const runDoc = JSON.parse(row.payload);
    runDoc.status = "running";
    runDoc.finishedAt = null;
    runDoc.tools = Array.from({ length: EXECUTION_RECORD_MAX_TOOLS }, (_, i) => ({ ...runDoc.tools[0], toolCallId: `c-${i}` }));
    db.prepare("UPDATE runs SET status = ?, payload = ? WHERE run_id = ?").run("running", JSON.stringify(runDoc), "run-1");
    db.close();
    assert.equal(await recCode(() => createExecutionRecordStore(dir).recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "over", toolName: "shell_exec", input: {} }))), "LIMIT_EXCEEDED");

    // Corrupt SQLite payload, invalid error code & symlink fail closed without overwrite
    const db2 = new DatabaseSync(file);
    runDoc.errorCode = "INVALID_CODE";
    db2.prepare("UPDATE runs SET payload = ? WHERE run_id = ?").run(JSON.stringify(runDoc), "run-1");
    db2.close();
    assert.equal(await recCode(() => createExecutionRecordStore(dir).getRun("thread-1", "run-1")), "FILE_INVALID");
    await writeFile(file, "{broken");
    assert.equal(await recCode(() => createExecutionRecordStore(dir).startRun({ runId: "r2", threadId: "thread-1", phase: "primary" })), "FILE_INVALID");
    assert.equal(await readFile(file, "utf8"), "{broken");
    await rm(file); const target = join(dir, "tgt"); await writeFile(target, "keep"); await symlink(target, file);
    assert.equal(await recCode(() => createExecutionRecordStore(dir).listRuns("thread-1")), "SYMLINK_NOT_ALLOWED");
  });

  it("isolates Thread recovery/leases, preserves unknown tool outcomes, and enforces sync barriers", async (t) => {
    const dir = await makeDir();
    const store = createExecutionRecordStore(dir, { now: nowFn });
    await store.startRun({ runId: "run-1", threadId: "thread-1", phase: "primary" });
    await store.startRun({ runId: "run-2", threadId: "thread-2", phase: "primary" });
    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "started", toolName: "write_file", input: { path: "a" } }));
    await store.recordToolEvent("run-1", toolEv("tool.call.started", { toolCallId: "started", toolName: "write_file" }));
    await store.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "waiting", toolName: "shell_exec", input: {} }));
    assert.equal(await store.recoverInterrupted("thread-1"), 1);
    const r1 = await store.getRun("thread-1", "run-1");
    assert.equal(r1?.tools[0]?.status, "unknown");
    assert.equal(r1?.tools[1]?.status, "not_started");
    assert.equal((await store.getRun("thread-2", "run-2"))?.status, "running");
    assert.equal(await store.getRun("thread-1", "run-2"), null);

    const lease = await store.claimThread("thread-1");
    assert.equal(await recCode(() => createExecutionRecordStore(dir).claimThread("thread-1")), "CONFLICT");
    await lease.release();

    // Explicit unknown failure code stays unknown across reopen
    await store.startRun({ runId: "unk", threadId: "thread-1", phase: "primary" });
    await store.recordToolEvent("unk", toolEv("tool.call.requested", { toolCallId: "c1", toolName: "computer_action", input: {} }, "unk"));
    await store.recordToolEvent("unk", toolEv("tool.call.started", { toolCallId: "c1", toolName: "computer_action" }, "unk"));
    await store.recordToolEvent("unk", toolEv("tool.call.failed", { toolCallId: "c1", toolName: "computer_action", error: { code: "TOOL_OUTCOME_UNKNOWN", message: "lost", retryable: false, phase: "tool" } }, "unk"));
    await store.finishRun("unk", { ...runResult("failed"), runId: "unk" });
    assert.equal((await createExecutionRecordStore(dir).getRun("thread-1", "unk"))?.tools[0]?.status, "unknown");

    // File and directory sync failures stop dispatch and preserve unknown boundary
    for (const boundary of ["file", "directory"] as const) {
      if (boundary === "directory" && process.platform === "win32") continue;
      const sDir = await makeDir();
      const sRec = createExecutionRecordStore(sDir);
      const adapter = createExecutionRecordAdapter(new InMemoryAgentStore(), sRec); adapter.enable();
      await adapter.store.create({ id: "run", threadId: "thread", agentId: "p", agentVersion: "1", status: "created", version: 0, createdAt: at, updatedAt: at });
      const probe = await open(join(sDir, "probe"), "w"); const proto = Object.getPrototypeOf(probe); const origSync = proto.sync; await probe.close();
      let armed = false; let executions = 0;
      const fault = t.mock.method(proto, "sync", async function (this: FileHandle) {
        const st = await this.stat();
        if (armed && (boundary === "file" ? st.isFile() : st.isDirectory())) throw new Error("sync fault");
        return origSync.call(this);
      });
      const model = new MockLanguageModelV3({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] }, { type: "tool-call" as const, toolCallId: "call", toolName: "write", input: "{}" },
        { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } },
      ] }) }) });
      const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry([{ metadata: { name: "write", version: "1", risk: "write", timeoutMs: 500, idempotent: false }, tool: tool({ inputSchema: z.object({}), execute: () => { executions++; return { ok: true }; } }) }]) });
      let seq = 0;
      await assert.rejects(loop.execute({ definition: { id: "p", version: "1", instructions: "w", model: "test", tools: ["write"], limits: { maxSteps: 2, totalTimeoutMs: 30_000, stepTimeoutMs: 10_000 } }, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "w" }] }], signal: new AbortController().signal, generateId: () => `id-${++seq}`, beforeToolExecute: async () => ({ allow: true }), emit: async (type, data) => { if (type === "tool.call.started") armed = true; await adapter.store.append({ id: `${++seq}`, type, data, runId: "run", threadId: "thread", sequence: seq, occurredAt: at } as AgentEvent); } }));
      fault.mock.restore();
      assert.equal(executions, 0);
      const reopened = createExecutionRecordStore(sDir); await reopened.recoverInterrupted("thread");
      assert.equal((await reopened.getRun("thread", "run"))?.tools[0]?.status, boundary === "file" ? "not_started" : "unknown");
    }

    for (const code of ["COMMIT_UNCERTAIN", "CHECKPOINT_COMMIT_UNCERTAIN"]) {
      await assert.rejects(toolCommitResult(Promise.resolve({ ok: false, error: { code } })), (e: unknown) => e instanceof Error && "data" in e && (e.data as { code: string }).code === "TOOL_OUTCOME_UNKNOWN");
    }
    assert.deepEqual(await toolCommitResult(Promise.resolve({ ok: false, error: { code: "WRITE_FAILED" } })), { ok: false, error: { code: "WRITE_FAILED" } });
  });

  it("binds WorkTasks at create barrier, records bounded trace without raw payloads, and blocks corrupt optional traces", async () => {
    const dir = await makeDir();
    const records = createExecutionRecordStore(dir);
    const base = new InMemoryAgentStore();
    const workTasks = createWorkTaskStore(createTaskStore(join(dir, "tasks.json")), { workspace: dir, generateId: () => "wt-1" });
    const created = await workTasks.create({ threadId: "thread-1", goal: "g", acceptance: [{ id: "h", description: "h", method: "human", verification: { kind: "human" }, required: true }] });
    assert.equal(created.ok, true);
    const adapter = createExecutionRecordAdapter(base, records, workTasks); adapter.enable();
    const runRec: RunRecord = { id: "run-1", threadId: "thread-1", agentId: "calc", agentVersion: "1", status: "created", version: 0, createdAt: at, updatedAt: at };
    adapter.bindNextWorkTask({ id: "wt-1", expectedRevision: 99 });
    await assert.rejects(adapter.store.create(runRec), /WORK_TASK_REVISION_CONFLICT/);
    assert.equal(workTaskPhase((await workTasks.get("wt-1") as { ok: true; value: Parameters<typeof workTaskPhase>[0] }).value), "ready");

    adapter.bindNextWorkTask({ id: "wt-1", expectedRevision: 1 });
    await adapter.store.create(runRec);
    assert.equal((await records.getRun("thread-1", "run-1"))?.workTaskId, "wt-1");
    await adapter.store.append(traceEv("step.started", { stepNumber: 1 }, 1));
    await adapter.store.append(traceEv("model.retry.scheduled", { stepNumber: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 250, error: { code: "MODEL_TIMEOUT", message: "SECRET" } }, 2));
    await adapter.store.append(traceEv("message.delta", { text: "SECRET_REASONING" }, 3));
    const traceRun = await records.getRun("thread-1", "run-1");
    assert.equal(traceRun?.trace?.events.length, 2);
    assert.equal(JSON.stringify(traceRun?.trace).includes("SECRET"), false);
    assert.equal(compactTraceEvent(traceEv("tool.call.completed", { output: "secret" })), null);
    assert.equal(validTrace({ version: 1, events: [{ ...compactTraceEvent(traceEv("step.started", { stepNumber: 1 })), prompt: "secret" }], truncated: false, incomplete: false }), false);

    // Truncation of trace events never blocks receipts
    for (let i = 1; i <= TRACE_MAX_EVENTS + 1; i++) await records.recordTraceEvent(traceEv("step.started", { stepNumber: i }, i + 10));
    assert.equal((await records.getRun("thread-1", "run-1"))?.trace?.truncated, true);

    // Approval requested recorded once per active Thread
    await records.recordToolEvent("run-1", toolEv("tool.call.requested", { toolCallId: "c1", toolName: "read_file", input: {} }));
    await records.recordApprovalRequested("foreign", "c1", "read_file");
    assert.equal((await records.getRun("thread-1", "run-1"))?.tools[0]?.approvalRequestedAt, undefined);
    await records.recordApprovalRequested("thread-1", "c1", "read_file");
    const firstAt = (await records.getRun("thread-1", "run-1"))?.tools[0]?.approvalRequestedAt;
    assert.ok(firstAt);
    await records.recordApprovalRequested("thread-1", "c1", "read_file");
    assert.equal((await records.getRun("thread-1", "run-1"))?.tools[0]?.approvalRequestedAt, firstAt);

    // Corrupt file blocks optional trace barrier
    await writeFile(join(dir, EXECUTION_RECORD_FILE), "{broken");
    await assert.rejects(adapter.store.append(traceEv("step.started", { stepNumber: 2 }, 999)), /invalid SQLite data/);
  });

  it("migrates legacy v1 JSON to SQLite atomically, preserves all fields, and rolls back cleanly", async () => {
    const dir = await makeDir();
    const legacyPath = join(dir, LEGACY_EXECUTION_RECORD_FILE);
    const bakPath = join(dir, LEGACY_EXECUTION_RECORD_BACKUP_FILE);
    const sqlitePath = join(dir, EXECUTION_RECORD_FILE);
    const legacyDoc = {
      version: 1,
      runs: [{
        runId: "legacy-run-1",
        threadId: "thread-legacy",
        phase: "primary",
        status: "completed",
        startedAt: at,
        finishedAt: at,
        resultTextPreview: "ok",
        resultTextTruncated: false,
        errorPreview: null,
        tools: [{
          toolCallId: "t-1",
          toolName: "shell_exec",
          status: "completed",
          requestedAt: at,
          startedAt: at,
          finishedAt: at,
          inputPreview: "{\"command\":\"true\"}",
          inputTruncated: false,
          resultPreview: "{\"ok\":true}",
          resultTruncated: false,
          errorPreview: null,
          shell: { exitCode: 0, timedOut: false, cancelled: false },
        }],
        steers: [{ id: "st-1", runId: "legacy-run-1", text: "keep going", status: "applied", receivedAt: at, appliedAt: at, messageId: "m-1" }],
        trace: { version: 1, events: [{ sequence: 1, type: "step.started", occurredAt: at, stepNumber: 1 }], truncated: false, incomplete: false },
      }],
      modelUsage: {
        calls: [{
          id: "mc-1",
          threadId: "thread-legacy",
          purpose: "chat",
          provider: "test",
          modelId: "mock",
          status: "returned",
          startedAt: at,
          finishedAt: at,
          usage: { inputTokens: 12, outputTokens: 4 },
        }],
        droppedCount: 3,
      },
    };
    const rawLegacy = JSON.stringify(legacyDoc);
    await writeFile(legacyPath, rawLegacy);

    const store = createExecutionRecordStore(dir, { now: nowFn });
    const migratedRun = await store.getRun("thread-legacy", "legacy-run-1");
    assert.deepEqual(migratedRun, legacyDoc.runs[0]);
    const usage = await store.listModelUsage("thread-legacy");
    assert.equal(usage.droppedCount, 3);
    assert.deepEqual(usage.calls, legacyDoc.modelUsage.calls);
    assert.equal((await stat(sqlitePath)).mode & 0o777, 0o600);
    assert.equal(await readFile(bakPath, "utf8"), rawLegacy);
    await assert.rejects(readFile(legacyPath), { code: "ENOENT" });

    // Add a new run on SQLite, then rollback restores original v1 backup (removing sqlite + bak)
    await store.startRun({ runId: "new-sqlite-run", threadId: "thread-legacy", phase: "primary" });
    const rolledBack = await ExecutionRecordStore.rollbackToLegacyJson(dir);
    assert.equal(rolledBack.restoredRuns, 1);
    assert.equal(await readFile(legacyPath, "utf8"), rawLegacy);
    await assert.rejects(stat(sqlitePath), { code: "ENOENT" });
    await assert.rejects(stat(bakPath), { code: "ENOENT" });

    // Rollback without .v1.bak exports live SQLite back to valid v1 JSON
    const exportDir = await makeDir();
    const exportStore = createExecutionRecordStore(exportDir, { now: nowFn });
    await exportStore.startRun({ runId: "only-sqlite", threadId: "t-exp", phase: "primary" });
    await exportStore.finishRun("only-sqlite", { ...runResult("completed"), runId: "only-sqlite", threadId: "t-exp" });
    const exported = await ExecutionRecordStore.rollbackToLegacyJson(exportDir);
    assert.equal(exported.restoredRuns, 1);
    const exportedJson = JSON.parse(await readFile(join(exportDir, LEGACY_EXECUTION_RECORD_FILE), "utf8"));
    assert.equal(exportedJson.version, 1);
    assert.equal(exportedJson.runs[0].runId, "only-sqlite");
    await assert.rejects(stat(join(exportDir, EXECUTION_RECORD_FILE)), { code: "ENOENT" });
  });

  it("fails closed on corrupt legacy JSON, bad SQLite header, corrupt row payload, symlinks, and unknown schema_version", async () => {
    // 1. Corrupt legacy JSON does not create .sqlite
    const dLegacy = await makeDir();
    await writeFile(join(dLegacy, LEGACY_EXECUTION_RECORD_FILE), "{not-json");
    assert.equal(await recCode(() => createExecutionRecordStore(dLegacy).listRuns("t")), "FILE_INVALID");
    await assert.rejects(stat(join(dLegacy, EXECUTION_RECORD_FILE)), { code: "ENOENT" });

    // 2. Truncated & non-SQLite header rejected before DatabaseSync
    const dHdr = await makeDir();
    const hdrFile = join(dHdr, EXECUTION_RECORD_FILE);
    await writeFile(hdrFile, "short");
    assert.equal(await recCode(() => createExecutionRecordStore(dHdr).listRuns("t")), "FILE_INVALID");
    await writeFile(hdrFile, "not a sqlite file header at all");
    assert.equal(await recCode(() => createExecutionRecordStore(dHdr).listRuns("t")), "FILE_INVALID");

    // 3. Corrupted row payload JSON inside valid SQLite table
    const dRow = await makeDir();
    const sRow = createExecutionRecordStore(dRow, { now: nowFn });
    await sRow.startRun({ runId: "r-bad", threadId: "t", phase: "primary" });
    const dbRow = new DatabaseSync(join(dRow, EXECUTION_RECORD_FILE));
    dbRow.prepare("UPDATE runs SET payload = ? WHERE run_id = ?").run("{bad-json", "r-bad");
    dbRow.close();
    assert.equal(await recCode(() => createExecutionRecordStore(dRow).listRuns("t")), "FILE_INVALID");

    // 4. Symlinks on .sqlite, -wal, and .json are rejected
    const dSym = await makeDir();
    const tgt = join(dSym, "tgt");
    await writeFile(tgt, "keep");
    await symlink(tgt, join(dSym, `${EXECUTION_RECORD_FILE}-wal`));
    assert.equal(await recCode(() => createExecutionRecordStore(dSym).listRuns("t")), "SYMLINK_NOT_ALLOWED");
    await rm(join(dSym, `${EXECUTION_RECORD_FILE}-wal`));
    await symlink(tgt, join(dSym, LEGACY_EXECUTION_RECORD_FILE));
    assert.equal(await recCode(() => createExecutionRecordStore(dSym).listRuns("t")), "SYMLINK_NOT_ALLOWED");

    // 5. Unsupported schema_version rejected
    const dVer = await makeDir();
    const sVer = createExecutionRecordStore(dVer, { now: nowFn });
    await sVer.startRun({ runId: "r-ver", threadId: "t", phase: "primary" });
    const dbVer = new DatabaseSync(join(dVer, EXECUTION_RECORD_FILE));
    dbVer.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    dbVer.close();
    assert.equal(await recCode(() => createExecutionRecordStore(dVer).listRuns("t")), "VERSION_UNSUPPORTED");

    // 6. Corrupt .v1.bak refuses rollback without deleting .sqlite
    const dBak = await makeDir();
    const sBak = createExecutionRecordStore(dBak, { now: nowFn });
    await sBak.startRun({ runId: "r-keep", threadId: "t", phase: "primary" });
    await writeFile(join(dBak, LEGACY_EXECUTION_RECORD_BACKUP_FILE), "{corrupt-bak");
    assert.equal(await recCode(() => ExecutionRecordStore.rollbackToLegacyJson(dBak)), "FILE_INVALID");
    assert.equal((await sBak.getRun("t", "r-keep"))?.runId, "r-keep");
  });
});

describe("CheckpointStore, Git reality & transcript maintenance/storage", () => {
  it("manages checkpoint versioning, Git pins, concurrency, size caps, corrupt files & cancellation", async () => {
    const root = await makeDir(); const file = join(root, ".runloom/checkpoint.json");
    let tick = 0;
    const store = createCheckpointStore(file, { now: () => new Date(Date.UTC(2026, 0, 1, 0, tick++)), generateId: () => "cp-1" });
    assert.deepEqual(await store.getCurrent(), { ok: true, current: null });
    const v1 = await store.saveNextVersion({ expectedVersion: null, draft: cpDraft(), sourceThreadId: "ta", realityPins: { git: gitPin } });
    assert.equal(v1.ok && v1.checkpoint.version === 1, true);
    const v2 = await store.saveNextVersion({ expectedVersion: 1, draft: cpDraft({ status: "paused" }), sourceThreadId: "tb" });
    assert.equal(v2.ok && v2.checkpoint.realityPins === undefined, true);
    const [r1, r2] = await Promise.all([
      store.saveNextVersion({ expectedVersion: 2, draft: cpDraft({ summary: "A" }), sourceThreadId: "ta" }),
      store.saveNextVersion({ expectedVersion: 2, draft: cpDraft({ summary: "B" }), sourceThreadId: "tb" }),
    ]);
    assert.equal(Number(r1.ok) + Number(r2.ok), 1);
    assert.equal([r1, r2].some((x) => !x.ok && x.error.code === "CHECKPOINT_VERSION_CONFLICT"), true);

    const large = await store.saveNextVersion({ expectedVersion: 3, draft: cpDraft({ summary: "界".repeat(700) }), sourceThreadId: "ta" });
    assert.equal(!large.ok && large.error.code === "CHECKPOINT_TOO_LARGE", true);
    const ac = new AbortController(); ac.abort(new Error("cancelled"));
    await assert.rejects(store.saveNextVersion({ expectedVersion: 3, draft: cpDraft(), sourceThreadId: "ta" }, ac.signal), /cancelled/);

    // History cap eviction
    const hRoot = await makeDir(); const hStore = createCheckpointStore(join(hRoot, ".runloom/checkpoint.json"));
    for (let v = 0; v <= CHECKPOINT_HISTORY_MAX_ENTRIES + 1; v++) {
      assert.equal((await hStore.saveNextVersion({ expectedVersion: v === 0 ? null : v, draft: cpDraft({ summary: `v${v + 1}` }), sourceThreadId: "t" })).ok, true);
    }
    assert.equal((await hStore.getVersion(1)).ok, false);
    assert.equal((await hStore.getVersion(2)).ok, true);

    // Corrupt & oversized files fail closed without overwrite
    await writeFile(file, "{bad");
    assert.equal(!(await store.getCurrent()).ok && await readFile(file, "utf8") === "{bad", true);
    await writeFile(file, "x".repeat(CHECKPOINT_FILE_MAX_BYTES + 1));
    const over = await store.getCurrent();
    assert.equal(!over.ok && over.error.code === "CHECKPOINT_TOO_LARGE", true);
  });

  it("inspects & reconciles Git reality, rejects symlinked .git, and accepts linked worktrees", async () => {
    const root = await makeDir();
    git(root, "init", "--quiet", "--initial-branch=main");
    git(root, "config", "user.email", "t@example.invalid");
    git(root, "config", "user.name", "Test");
    await writeFile(join(root, "note.txt"), "init\n"); git(root, "add", "."); git(root, "commit", "--quiet", "-m", "init");

    const clean = await inspectGitReality(root); assert.ok(clean.ok);
    assert.equal(clean.pin.branch, "main"); assert.equal(clean.pin.dirty, false);
    assert.equal((await reconcileGitReality(root, clean.pin)).status, "consistent");
    await writeFile(join(root, "dirty.txt"), "1");
    assert.equal((await reconcileGitReality(root, clean.pin)).status, "diverged");
    const dirty = await inspectGitReality(root); assert.ok(dirty.ok && dirty.pin.dirty);
    assert.equal((await reconcileGitReality(root, dirty.pin)).reason, "dirty_unverifiable");

    const linked = await makeDir("serika-wt-"); const sym = await makeDir("serika-sym-");
    git(root, "worktree", "add", "--detach", linked);
    try { assert.equal((await inspectGitReality(linked)).ok, true); } finally { git(root, "worktree", "remove", "--force", linked); }
    await symlink(join(root, ".git"), join(sym, ".git"));
    assert.deepEqual(await inspectGitReality(sym), { ok: false, reason: "symlink" });
    const ac = new AbortController(); ac.abort();
    assert.deepEqual(await inspectGitReality(root, ac.signal), { ok: false, reason: "cancelled" });
  });

  it("compacts physical transcripts safely without touching memory cursors and locks cross-process appends", async () => {
    const root = await makeDir(); const trDir = join(root, "transcripts"); await mkdir(trDir);
    const tid = "maint"; const file = join(trDir, `${createHash("sha256").update(tid).digest("hex")}.jsonl`);
    const msgs = [
      { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "复盘先给结论" }] },
      { id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "旧 ".repeat(8_000) }] },
    ];
    const rec = { v: 2, type: "thread.context.compacted", threadId: tid, id: "s1", previousCompactionId: null, firstKeptMessageIndex: 1, firstKeptMessageId: "a1", sourcePrefixHash: compactPrefixHash(msgs, 1), summary: { version: 2, goal: { text: "g", evidenceMessageIds: ["u1"] }, constraints: [], decisions: [], actions: [], pending: [], files: [], nextStep: null }, strategyVersion: "summary-json/v2", modelId: "m", createdAt: at, metrics: { estimatedInputBefore: 100, estimatedInputAfter: 50, durationMs: 1, attempts: 1 } };
    const snap = JSON.stringify({ v: 1, type: "thread.messages.committed", threadId: tid, messages: msgs }) + "\n";
    for (let i = 0; i < 6; i++) await appendFile(file, snap);
    await appendFile(file, JSON.stringify(rec) + "\n");
    const store = new JsonlAgentStore({ directory: trDir, snapshotCleanupThresholdBytes: 1, acquireTranscriptLock: (p) => acquireFlock(`${p}.append.lock`) });
    const mem = createMemoryStore(join(root, "memory.json"), null);
    assert.ok((await mem.writeV7!([{ operation: "add", scope: { kind: "user" }, text: "复盘先给结论", category: "preference", source: { kind: "conversation", threadId: tid, messageId: "u1", quote: "复盘先给结论", sentAt: null } }])).ok);
    const memBefore = await readFile(join(root, "memory.json"));
    const sizeBefore = (await stat(file)).size;
    await store.compactThread(tid);
    assert.equal((await stat(file)).size < sizeBefore, true);
    assert.deepEqual(await new JsonlAgentStore({ directory: trDir }).getMessages(tid), msgs);
    assert.deepEqual(await readFile(join(root, "memory.json")), memBefore);
    const diag = await readContextDiagnostics(store, tid, { ...DEFAULT_CONTEXT_BUDGET_CONFIG, enabled: true });
    assert.ok(diag.ok && diag.value.latestValidCompaction?.id === "s1");
  });
});
