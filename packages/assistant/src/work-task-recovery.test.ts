import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { createExecutionRecordStore, ExecutionRecordError, type ExecutionRunRecord, type ExecutionToolRecord } from "./execution-record-store.js";
import { createTaskStore } from "./task-store.js";
import { classifyRecoveredWorkTask, recoverRunningWorkTasks } from "./work-task-recovery.js";
import { createWorkTaskStore, workTaskPhase, type WorkTask, type WorkTaskResult, type WorkTaskStore } from "./work-task-store.js";

const CRASH_SCENARIOS = ["before-dispatch", "unrecorded-write", "recorded-write"] as const;
type CrashScenario = (typeof CRASH_SCENARIOS)[number];
const CRASH_THREAD = "process-crash-fixture";
const CRASH_ARTIFACT = "notes/crash-note.md";
const CRASH_CONTENT = "# Crash fixture\n\n<!-- continue-here -->\n";
const CRASH_RESUMED = "RESUMED_AFTER_REVIEW\n";
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const unwrap = <T>(r: WorkTaskResult<T>): T => { assert.ok(r.ok, JSON.stringify(r)); return r.value; };

function scriptedCrashModel(recovering: boolean) {
  let step = 0;
  const calls = recovering
    ? [
        { name: "read_file", input: { path: CRASH_ARTIFACT } },
        { name: "edit_file", input: { path: CRASH_ARTIFACT, oldText: "<!-- continue-here -->\n", newText: `${CRASH_RESUMED}<!-- continue-here -->\n` } },
        { name: "read_file", input: { path: CRASH_ARTIFACT } },
      ]
    : [{ name: "write_file", input: { path: CRASH_ARTIFACT, content: CRASH_CONTENT } }];
  return new MockLanguageModelV3({
    doStream: async () => {
      const call = calls[step++];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(call
              ? [{ type: "tool-call" as const, toolCallId: `fixture-${step}`, toolName: call.name, input: JSON.stringify(call.input) }]
              : [{ type: "text-start" as const, id: "a" }, { type: "text-delta" as const, id: "a", delta: "done" }, { type: "text-end" as const, id: "a" }]),
            { type: "finish" as const, finishReason: { unified: call ? "tool-calls" as const : "stop" as const, raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } } },
          ],
        }),
      };
    },
  });
}

async function runCrashChild(root: string, scenario: CrashScenario, recovering: boolean): Promise<void> {
  const workspace = join(root, "workspace");
  const configPath = join(root, "config.json");
  const app = await createRuntimeApp({
    directory: join(root, "transcripts"),
    assistant: { dataDirectory: join(workspace, ".runloom"), threadId: CRASH_THREAD, configPath },
    modelAlias: "scripted-fixture", model: scriptedCrashModel(recovering), env: process.env, output: new PassThrough(), cwd: root,
  });
  let approvalReceipt = Promise.resolve();
  if (!recovering && scenario === "before-dispatch") {
    const orig = app.executionRecords.recordApprovalRequested.bind(app.executionRecords);
    app.executionRecords.recordApprovalRequested = (...args) => { approvalReceipt = orig(...args); return approvalReceipt; };
  }
  const controller = createAssistantController(app);
  let taskId = "", gated = false;
  const gate = async (runId: string) => {
    assert.ok(!gated); gated = true;
    const receipt = await controller.runs.get(runId); assert.ok(receipt);
    await writeFile(join(root, "boundary.json"), JSON.stringify({ pid: process.pid, taskId, runId, approvalAt: receipt.tools[0]?.approvalRequestedAt ?? null }));
    process.send!({ type: "gate" });
  };
  if (!recovering) {
    const orig = app.executionRecords.recordToolEvent.bind(app.executionRecords);
    app.executionRecords.recordToolEvent = async (runId, event) => {
      if (event.type === "tool.call.completed" && event.data.toolName === "write_file" && scenario !== "before-dispatch") {
        if (scenario === "recorded-write") await orig(runId, event);
        await gate(runId);
        await new Promise<void>(() => {});
        return;
      }
      await orig(runId, event);
    };
  }
  const seen = new Set<string>();
  controller.subscribe(event => {
    if (event.type !== "approval" || !event.approval.preview.trim() || seen.has(event.approval.approvalId)) return;
    seen.add(event.approval.approvalId);
    if (!recovering && scenario === "before-dispatch") {
      const st = controller.getSnapshot().state;
      assert.ok(st.kind === "running" && st.runId !== null);
      void approvalReceipt.then(() => gate(st.runId!));
      return;
    }
    controller.confirm({ approvalId: event.approval.approvalId, decision: "allow" });
  });
  const runToIdle = async (id: string, expectedRevision: number, instruction: string) => {
    let off = () => {};
    const idle = new Promise<void>(r => { off = controller.subscribe(e => { if (e.type === "state" && e.state.kind === "idle") r(); }); });
    try { assert.ok((await controller.workTasks.run({ id, expectedRevision, instruction })).ok); await idle; } finally { off(); }
  };
  try {
    if (!recovering) {
      const created = unwrap(await controller.workTasks.create({
        goal: "Crash boundary test", constraints: [],
        acceptance: [
          { id: "artifact", description: "Saved file", method: "automatic", required: true, verification: { kind: "artifact_exists", path: CRASH_ARTIFACT } },
          { id: "quality", description: "Human quality", method: "human", required: true, verification: { kind: "human" } },
        ],
      }));
      taskId = created.id;
      await runToIdle(created.id, created.revision, "Write crash note");
      throw new Error("Expected SIGKILL before completion");
    }
    const boundary = JSON.parse(await readFile(join(root, "boundary.json"), "utf8")) as { pid: number; taskId: string; runId: string; approvalAt: string | null };
    assert.notEqual(boundary.pid, process.pid);
    let current = unwrap(await controller.workTasks.get(boundary.taskId));
    const recovered = await controller.runs.get(boundary.runId); assert.ok(recovered);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.tools[0]?.status, scenario === "before-dispatch" ? "not_started" : scenario === "unrecorded-write" ? "unknown" : "completed");
    assert.equal(workTaskPhase(current), scenario === "unrecorded-write" ? "needs_review" : "paused");
    assert.deepEqual(await controller.getHistory(), []);
    if (scenario === "before-dispatch") {
      assert.ok(boundary.approvalAt);
      assert.equal(recovered.tools[0]?.approvalRequestedAt, boundary.approvalAt);
      await assert.rejects(lstat(join(workspace, CRASH_ARTIFACT)), { code: "ENOENT" });
    }
    if (scenario === "unrecorded-write") {
      assert.equal((await controller.workTasks.run({ id: current.id, expectedRevision: current.revision })).ok, false);
      assert.equal((await controller.workTasks.reconcile({ id: current.id, expectedRevision: current.revision, observedOutcome: "still_unknown", decision: "continue", note: "unknown" })).ok, false);
      current = unwrap(await controller.workTasks.reconcile({ id: current.id, expectedRevision: current.revision, observedOutcome: "applied", decision: "continue", note: "checked disk" }));
      assert.equal(workTaskPhase(current), "paused");
      assert.equal((await controller.runs.get(boundary.runId))?.tools[0]?.status, "unknown");
    }
    current = unwrap(await controller.workTasks.submitDelivery({ id: current.id, expectedRevision: current.revision, summary: "Interrupted check", artifactRefs: [CRASH_ARTIFACT] }));
    assert.equal(current.acceptance.find(c => c.id === "artifact")?.status, "blocked");
    current = unwrap(await controller.workTasks.requestChanges({ id: current.id, expectedRevision: current.revision }));
    if (scenario === "unrecorded-write") {
      await runToIdle(current.id, current.revision, "Read, edit and read back");
      current = unwrap(await controller.workTasks.get(boundary.taskId));
      current = unwrap(await controller.workTasks.submitDelivery({ id: current.id, expectedRevision: current.revision, summary: "Verified", artifactRefs: [CRASH_ARTIFACT] }));
      assert.equal(current.acceptance.find(c => c.id === "artifact")?.status, "passed");
      assert.equal(current.acceptance.find(c => c.id === "quality")?.status, "not_run");
      const disk = await readFile(join(workspace, CRASH_ARTIFACT));
      const latest = await controller.runs.get(current.runIds.at(-1)!);
      assert.equal(latest?.tools[1]?.fileWrite?.sha256, sha(disk));
      assert.equal((await controller.runs.get(boundary.runId))?.tools[0]?.status, "unknown");
    }
  } finally {
    await controller.shutdown();
  }
}

if (process.argv[2] === "--child") {
  await runCrashChild(process.argv[3]!, process.argv[4] as CrashScenario, process.argv[5] === "recover");
} else {
  const directories: string[] = [];
  const at = "2026-09-30T00:00:00.000Z";
  const humanCriterion = { id: "human", description: "User accepts", method: "human" as const, verification: { kind: "human" as const }, required: true };

  afterEach(async () => {
    await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
  });

  const makeStore = async (opts: { generateId?: () => string; now?: () => Date } = {}): Promise<{ workspace: string; store: WorkTaskStore }> => {
    const workspace = await mkdtemp(join(tmpdir(), "serika-wt-recovery-"));
    directories.push(workspace);
    return { workspace, store: createWorkTaskStore(createTaskStore(join(workspace, ".runloom/tasks.json")), { workspace, ...opts }) };
  };

  const sampleTask = (overrides: Partial<WorkTask> = {}): WorkTask => ({
    id: "task-1", revision: 2, threadId: "thread-1", goal: "Finish", constraints: [],
    acceptance: [{ ...humanCriterion, status: "not_run", evidenceRefs: [], note: null }],
    status: "running", runIds: ["run-1"], delivery: null, reconciliations: [], createdAt: at, updatedAt: at,
    ...overrides, kind: "work", effectReviewRequired: overrides.effectReviewRequired ?? false, acceptanceOpen: overrides.acceptanceOpen ?? false,
  });

  const sampleTool = (status: ExecutionToolRecord["status"]): ExecutionToolRecord => ({
    toolCallId: "tool-1", toolName: "write_file", status, requestedAt: at,
    startedAt: status === "requested" || status === "not_started" ? null : at,
    finishedAt: status === "completed" || status === "failed" ? at : null,
    inputPreview: "{}", inputTruncated: false, resultPreview: status === "completed" ? "{\"ok\":true}" : null,
    resultTruncated: false, errorPreview: status === "failed" ? "failed" : null, shell: null,
  });

  const sampleRun = (overrides: Partial<ExecutionRunRecord> = {}): ExecutionRunRecord => ({
    runId: "run-1", threadId: "thread-1", workTaskId: "task-1", phase: "primary", status: "interrupted",
    startedAt: at, finishedAt: at, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [], ...overrides,
  });

  describe("WorkTask restart recovery", () => {
    it("enforces exclusive Thread lease per workspace", async () => {
      const { workspace, store: first } = await makeStore();
      const second = createWorkTaskStore(createTaskStore(join(workspace, ".runloom/tasks.json")), { workspace });
      const lease = await first.claimThread("thread-1");
      try {
        await assert.rejects(second.claimThread("thread-1"), /already controlled/);
        await (await second.claimThread("thread-2")).release();
      } finally { await lease.release(); }
      await (await second.claimThread("thread-1")).release();
    });

    it("classifies latest Run receipts into needs_review, running or paused", () => {
      const current = sampleTask();
      for (const bad of [[null], [sampleRun({ workTaskId: "other" })], [sampleRun({ phase: "consolidation" })], [sampleRun({ tools: [sampleTool("unknown")] })]]) {
        assert.equal(classifyRecoveredWorkTask(current, bad), "needs_review");
      }
      assert.equal(classifyRecoveredWorkTask(current, [sampleRun({ status: "running", finishedAt: null })]), "running");
      for (const status of ["completed", "failed", "cancelled", "timed_out", "interrupted"] as const) {
        assert.equal(classifyRecoveredWorkTask(current, [sampleRun({ status })]), "paused");
      }
      assert.equal(classifyRecoveredWorkTask(current, [sampleRun({ tools: [sampleTool("not_started")] })]), "paused");
      const multi = sampleTask({ revision: 6, runIds: ["run-1", "run-2"] });
      const oldUnknown = sampleRun({ tools: [sampleTool("unknown")] });
      assert.equal(classifyRecoveredWorkTask(multi, [oldUnknown, sampleRun({ runId: "run-2", status: "completed", tools: [sampleTool("completed")] })]), "paused");
      assert.equal(classifyRecoveredWorkTask(multi, [oldUnknown, null]), "needs_review");
    });

    it("recovers running tasks across pages, scopes to Thread, checks CAS and retries after write failure", async () => {
      let nextId = 0;
      const { store } = await makeStore({ generateId: () => `task-${++nextId}` });
      const oldest = unwrap(await store.create({ threadId: "thread-1", goal: "Oldest", acceptance: [humanCriterion] }));
      assert.ok((await store.beginRun(oldest.id, { expectedRevision: 1, runId: "run-oldest" })).ok);
      for (let i = 0; i < 20; i += 1) unwrap(await store.create({ threadId: "thread-1", goal: `Newer ${i}`, acceptance: [humanCriterion] }));
      const other = unwrap(await store.create({ threadId: "thread-2", goal: "Other", acceptance: [humanCriterion] }));
      assert.ok((await store.beginRun(other.id, { expectedRevision: 1, runId: "run-other" })).ok);

      const stale = await store.settleRecoveredRun(oldest.id, { expectedRevision: 2, latestRunId: "wrong-run", disposition: "paused" });
      assert.equal(!stale.ok && stale.error.code, "WORK_TASK_REVISION_CONFLICT");

      const failing = { ...store, list: store.list.bind(store), settleRecoveredRun: async () => ({ ok: false as const, error: { code: "WORK_TASK_WRITE_FAILED" as const, message: "injected" } }) } as WorkTaskStore;
      const executionRecords = { getRun: async (_t: string, id: string) => sampleRun({ runId: id, workTaskId: oldest.id }) };
      await assert.rejects(recoverRunningWorkTasks({ threadId: "thread-1", workTasks: failing, executionRecords }), /WORK_TASK_WRITE_FAILED/);

      const recovered = await recoverRunningWorkTasks({ threadId: "thread-1", workTasks: store, executionRecords });
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0]?.id, oldest.id);
      assert.equal(workTaskPhase(recovered[0]!), "paused");
      assert.deepEqual(await recoverRunningWorkTasks({ threadId: "thread-1", workTasks: store, executionRecords }), []);
      assert.equal(unwrap(await store.get(other.id)).status, "running");
    });

    it("enforces human reconciliation rules for continue vs cancel on still_unknown", async () => {
      let nextId = 0;
      const { store } = await makeStore({ generateId: () => `id-${++nextId}`, now: () => new Date(at) });
      const t1 = unwrap(await store.create({ threadId: "thread-1", goal: "Reconcile", acceptance: [humanCriterion] }));
      assert.ok((await store.beginRun(t1.id, { expectedRevision: 1, runId: "run-1" })).ok);
      const review = unwrap(await store.markNeedsReview(t1.id, 2));
      assert.equal((await store.cancel(t1.id, review.revision)).ok, false);
      const rejected = await store.reconcile(t1.id, { expectedRevision: review.revision, observedOutcome: "still_unknown", decision: "continue", note: "unknown" });
      assert.equal(!rejected.ok && rejected.error.code, "WORK_TASK_INVALID_INPUT");
      const cont = unwrap(await store.reconcile(t1.id, { expectedRevision: review.revision, observedOutcome: "applied", decision: "continue", note: "verified" }));
      assert.equal(workTaskPhase(cont), "paused");
      assert.equal(cont.reconciliations[0]?.actor, "human");

      const t2 = unwrap(await store.create({ threadId: "thread-1", goal: "Cancel unknown", acceptance: [humanCriterion] }));
      assert.ok((await store.beginRun(t2.id, { expectedRevision: 1, runId: "run-2" })).ok);
      unwrap(await store.markNeedsReview(t2.id, 2));
      const cancelled = unwrap(await store.reconcile(t2.id, { expectedRevision: 3, observedOutcome: "still_unknown", decision: "cancel", note: "cannot check" }));
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.reconciliations[0]?.observedOutcome, "still_unknown");
    });

    it("real SIGKILL preserves not_started/unknown/completed receipts, blocks contender takeover and never replays",
      { timeout: 30_000, skip: !["darwin", "linux"].includes(process.platform) }, async () => {
        const root = await mkdtemp(join(tmpdir(), "serika-wt-crash-"));
        directories.push(root);
        for (const scenario of CRASH_SCENARIOS) {
          const dir = join(root, scenario);
          await mkdir(join(dir, "workspace/notes"), { recursive: true });
          await writeFile(join(dir, "config.json"), JSON.stringify({
            version: 2, authorizedDirectories: [{ path: join(dir, "workspace"), access: "readwrite" }], modules: { "read-file": { enabled: true } },
          }));
          const spawnPhase = async (recovering: boolean) => {
            const { NODE_TEST_CONTEXT: _ntc, ...childEnv } = process.env;
            const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", dir, scenario, recovering ? "recover" : "crash"],
              { env: childEnv, stdio: ["ignore", "pipe", "pipe", "ipc"] });
            let logs = "";
            for (const s of [proc.stdout!, proc.stderr!]) s.on("data", (c: Buffer) => { logs = (logs + c.toString()).slice(-2048); });
            const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res, rej) => {
              proc.once("error", rej); proc.once("close", (code, signal) => res({ code, signal }));
            });
            const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
            try {
              if (!recovering) {
                await new Promise<void>((res, rej) => {
                  proc.on("message", m => { if (m && typeof m === "object" && "type" in m && m.type === "gate") res(); });
                  closed.then(e => rej(new Error(`Exited early: ${JSON.stringify(e)} ${logs}`)), rej);
                });
                const contenderApp = await createRuntimeApp({
                  directory: join(dir, "contender-transcripts"),
                  assistant: { dataDirectory: join(dir, "workspace/.runloom"), threadId: CRASH_THREAD, configPath: join(dir, "config.json") },
                  modelAlias: "mock", model: new MockLanguageModelV3({ doStream: async () => { throw new Error("never"); } }),
                  env: {}, output: new PassThrough(), cwd: dir,
                });
                const contender = createAssistantController(contenderApp);
                try {
                  const tasks = JSON.parse(await readFile(join(dir, "workspace/.runloom/tasks.json"), "utf8")) as { tasks: { id: string }[] };
                  const blocked = await contender.workTasks.get(tasks.tasks[0]!.id);
                  assert.equal(blocked.ok, false);
                  assert.ok(!blocked.ok && blocked.error.message.includes("already controlled"));
                } finally { await contender.shutdown(); }
                proc.kill("SIGKILL");
                assert.equal((await closed).signal, "SIGKILL");
              } else {
                const exit = await closed;
                assert.equal(exit.code, 0, logs);
              }
            } finally {
              clearTimeout(timer);
            }
          };
          await spawnPhase(false);
          for (let attempt = 0; attempt < 100; attempt += 1) {
            let wLease, eLease;
            try {
              wLease = await createWorkTaskStore(createTaskStore(join(dir, "workspace/.runloom/tasks.json")), { workspace: join(dir, "workspace") }).claimThread(CRASH_THREAD);
              eLease = await createExecutionRecordStore(join(dir, "transcripts")).claimThread(CRASH_THREAD);
              break;
            } catch (err) {
              const busy = (err instanceof Error && "code" in err && err.code === "WORK_TASK_INVALID_STATE") || (err instanceof ExecutionRecordError && err.code === "CONFLICT");
              if (!busy || attempt === 99) throw err;
            } finally { await eLease?.release(); await wLease?.release(); }
            await new Promise(r => setTimeout(r, 20));
          }
          await spawnPhase(true);
        }
      });
  });
}
