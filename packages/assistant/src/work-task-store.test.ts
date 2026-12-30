import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { InMemoryAgentStore, type BeforeRunFinishInput } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { userWaitLabel as browserUserWaitLabel } from "./browser.js";
import { defaultContextBudget, type ContextBudgetConfig } from "./context-budget.js";
import { createDirectoryTaskReadApproval } from "./directory-task-read-policy.js";
import { createExecutionRecordStore, ExecutionRecordError, type ExecutionRecordStore, type ExecutionRunRecord, type ExecutionToolRecord } from "./execution-record-store.js";
import { createModuleHost, type ToolPermissionFacts } from "./module-host.js";
import { BUILTIN_RESERVED_TOOL_NAMES, createMcpModule } from "./modules/mcp-module.js";
import { executeShellCommand } from "./modules/shell-module.js";
import { createTaskModule } from "./modules/task-module.js";
import { recipeHash, RecipeStore } from "./recipe-store.js";
import { createTaskStore } from "./task-store.js";
import { createTaskTrust, fileAllowlistRoot, hostShellCwd, TASK_TRUST_IDLE_MS, userWaitLabel } from "./task-trust.js";
import { createTaskWorkerAgent } from "./task-worker-entry.js";
import { runTaskWorker } from "./task-worker.js";
import { createToolConfirmation } from "./tool-confirmation.js";
import { createWorkSummaryFromMessages, lookupTranscript, validateWorkSummary, WORK_SUMMARY_MAX_BYTES, WORK_SUMMARY_VERSION, workSummaryBytes, type WorkSummary } from "./work-summary.js";
import { readWorkTaskArtifact, workTaskDeliveryDraft, workTaskFileReceipts } from "./work-task-artifacts.js";
import { createWorkTaskFinishCheck } from "./work-task-completion.js";
import { createWorkTaskContextMessage } from "./work-task-context.js";
import { workTaskContinuation } from "./work-task-continuation.js";
import { classifyRecoveredWorkTask, recoverRunningWorkTasks } from "./work-task-recovery.js";
import { BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS, invalidatesTaskTest, workTaskTestBatch } from "./work-task-shell-evidence.js";
import { createWorkTaskStore, readStoredWorkTask, workTaskPhase, WorkTaskStoreError, type AcceptanceCriterion, type WorkTask, type WorkTaskEvidence, type WorkTaskResult, type WorkTaskStore } from "./work-task-store.js";
import { verifyAutomaticCriterion } from "./work-task-verification.js";

const CRASH_THREAD = "process-crash-fixture";
const CRASH_ARTIFACT = "notes/crash-note.md";
const CRASH_CONTENT = "# Crash fixture\n\n<!-- continue-here -->\n";
const at = "2026-10-04T00:00:00.000Z";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const unwrap = <T>(r: WorkTaskResult<T>): T => { assert.ok(r.ok, JSON.stringify(r)); return r.value; };
const errCode = <T>(r: WorkTaskResult<T>) => r.ok ? undefined : r.error.code;
const humanCrit = { id: "human", description: "User accepts", method: "human" as const, verification: { kind: "human" as const }, required: true };
const shellCrit = (id: string, command: string, cwd = "."): AcceptanceCriterion => ({
  id, description: id, required: true, method: "automatic", status: "not_run", evidenceRefs: [], note: null,
  verification: { kind: "shell_exit_zero", command, cwd },
});
const shellRec = (id: string, command: string): ExecutionToolRecord => ({
  toolCallId: id, toolName: "shell_exec", status: "completed", requestedAt: at, startedAt: at, finishedAt: at,
  inputPreview: JSON.stringify({ command, cwd: "." }), inputTruncated: false, resultPreview: "{}", resultTruncated: false,
  errorPreview: null, shell: { exitCode: 0, timedOut: false, cancelled: false },
});
const mockStream = (toolCall?: { id: string; name: string; input: unknown }, text = "done") => ({
  stream: simulateReadableStream({ chunks: [
    { type: "stream-start" as const, warnings: [] },
    ...(toolCall ? [{ type: "tool-call" as const, toolCallId: toolCall.id, toolName: toolCall.name, input: JSON.stringify(toolCall.input) }] : [
      { type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" },
    ]),
    { type: "finish" as const, finishReason: { unified: toolCall ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
  ] }),
});

async function runCrashChild(root: string, scenario: "before-dispatch" | "unrecorded-write" | "recorded-write", recovering: boolean): Promise<void> {
  const workspace = join(root, "workspace");
  const configPath = join(root, "config.json");
  let step = 0;
  const calls = recovering
    ? [{ name: "read_file", input: { path: CRASH_ARTIFACT } }]
    : [{ name: "write_file", input: { path: CRASH_ARTIFACT, content: CRASH_CONTENT } }];
  const model = new MockLanguageModelV3({ doStream: async () => {
    const c = calls[step++];
    return mockStream(c ? { id: `fx-${step}`, name: c.name, input: c.input } : undefined);
  } });
  const app = await createRuntimeApp({ directory: join(root, "transcripts"), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: CRASH_THREAD, configPath }, modelAlias: "scripted", model, env: process.env, output: new PassThrough(), cwd: root });
  let approvalReceipt = Promise.resolve();
  if (!recovering && scenario === "before-dispatch") {
    const orig = app.executionRecords.recordApprovalRequested.bind(app.executionRecords);
    app.executionRecords.recordApprovalRequested = (...args) => { approvalReceipt = orig(...args); return approvalReceipt; };
  }
  const controller = createAssistantController(app);
  let taskId = ""; let gated = false;
  const gate = async (runId: string) => {
    if (gated) return; gated = true;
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
  controller.subscribe((event) => {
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
  try {
    if (!recovering) {
      const created = unwrap(await controller.workTasks.create({
        goal: "Crash test", acceptance: [{ id: "artifact", description: "Saved", method: "automatic", required: true, verification: { kind: "artifact_exists", path: CRASH_ARTIFACT } }, humanCrit],
      }));
      taskId = created.id;
      const idle = new Promise<void>((r) => { const off = controller.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { off(); r(); } }); });
      assert.ok((await controller.workTasks.run({ id: created.id, expectedRevision: created.revision, instruction: "Write" })).ok);
      await idle;
      throw new Error("Expected SIGKILL");
    }
    const boundary = JSON.parse(await readFile(join(root, "boundary.json"), "utf8")) as { pid: number; taskId: string; runId: string; approvalAt: string | null };
    assert.notEqual(boundary.pid, process.pid);
    const current = unwrap(await controller.workTasks.get(boundary.taskId));
    const recovered = await controller.runs.get(boundary.runId); assert.ok(recovered);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.tools[0]?.status, scenario === "before-dispatch" ? "not_started" : scenario === "unrecorded-write" ? "unknown" : "completed");
    assert.equal(workTaskPhase(current), scenario === "unrecorded-write" ? "needs_review" : "paused");
    if (scenario === "before-dispatch") await assert.rejects(lstat(join(workspace, CRASH_ARTIFACT)), { code: "ENOENT" });
    if (scenario === "unrecorded-write") {
      assert.equal((await controller.workTasks.run({ id: current.id, expectedRevision: current.revision })).ok, false);
      assert.equal((await controller.workTasks.reconcile({ id: current.id, expectedRevision: current.revision, observedOutcome: "still_unknown", decision: "continue", note: "u" })).ok, false);
      const cont = unwrap(await controller.workTasks.reconcile({ id: current.id, expectedRevision: current.revision, observedOutcome: "applied", decision: "continue", note: "ok" }));
      assert.equal(workTaskPhase(cont), "paused");
    }
  } finally { await controller.shutdown(); }
}

if (process.argv[2] === "--child") {
  await runCrashChild(process.argv[3]!, process.argv[4] as "before-dispatch" | "unrecorded-write" | "recorded-write", process.argv[5] === "recover");
} else {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
  const makeDir = async (prefix = "serika-wt-") => { const d = await realpath(await mkdtemp(join(tmpdir(), prefix))); dirs.push(d); return d; };
  const baseInput = () => ({
    threadId: "thread-1", goal: "Create a verified report", constraints: ["Do not edit source files"],
    acceptance: [
      { id: "artifact", description: "Report exists", method: "automatic" as const, required: true, verification: { kind: "artifact_exists" as const, path: "report.md" } },
      humanCrit,
    ],
  });
  const waitIdle = (c: ReturnType<typeof createAssistantController>) => new Promise<void>((res) => {
    const off = c.subscribe((e) => { if (e.type === "state" && e.state.kind === "idle") { off(); res(); } });
  });

  describe("WorkTaskStore invariants & lifecycle", () => {
    it("blocks execution on beginRun sync failure and enforces CAS, symlink, aggregate limits, and legacy reads", async (t) => {
      const root = await makeDir();
      const tasksFile = join(root, ".runloom/tasks.json");
      const store = createWorkTaskStore(createTaskStore(tasksFile), { workspace: root, generateId: () => "wt-1" });
      const created = unwrap(await store.create(baseInput()));
      const before = await readFile(tasksFile);
      const probe = await open(tasksFile, "r"); const proto = Object.getPrototypeOf(probe); await probe.close();
      const mockSync = t.mock.method(proto, "sync", async () => { throw new Error("begin sync fault"); });
      assert.equal(errCode(await store.beginRun(created.id, { expectedRevision: 1, runId: "blocked" })), "WORK_TASK_WRITE_FAILED");
      mockSync.mock.restore();
      assert.equal(errCode(await store.beginRun(created.id, { expectedRevision: 1, runId: "still" })), "WORK_TASK_WRITE_FAILED");
      assert.deepEqual(await readFile(tasksFile), before);

      // Reopen and verify lifecycle, CAS requestChanges, replacement delivery clearing acceptance
      const s2 = createWorkTaskStore(createTaskStore(tasksFile), { workspace: root, generateId: () => "wt-2" });
      assert.equal(errCode(await s2.requestChanges("wt-1", 1)), "WORK_TASK_INVALID_STATE");
      assert.ok((await s2.beginRun("wt-1", { expectedRevision: 1, runId: "r1" })).ok);
      assert.ok((await s2.pause("wt-1", 2)).ok);
      assert.ok((await s2.submitDelivery("wt-1", { expectedRevision: 3, delivery: { summary: "v1", artifactRefs: [], evidence: [], unresolved: [] } })).ok);
      const acc = unwrap(await s2.recordAcceptance("wt-1", { expectedRevision: 4, criterionId: "human", actor: "human", status: "passed", evidence: [{ id: "h1", kind: "human", criterionId: "human", acceptedAt: at }] }));
      const [c1, c2] = await Promise.all([s2.requestChanges("wt-1", acc.revision), s2.requestChanges("wt-1", acc.revision)]);
      assert.equal(Number(c1.ok) + Number(c2.ok), 1);
      assert.equal([c1, c2].some((r) => errCode(r) === "WORK_TASK_REVISION_CONFLICT"), true);

      // Aggregate limits & forged evidence rejected before writing
      assert.equal(errCode(await s2.create({ threadId: "t1", goal: "big", constraints: Array.from({ length: 24 }, () => "x".repeat(1024)), acceptance: Array.from({ length: 24 }, (_, i) => ({ ...humanCrit, id: `c-${i}`, description: "y".repeat(1024), required: i === 0 })) })), "WORK_TASK_LIMIT_EXCEEDED");
      assert.equal(errCode(await s2.create({ ...baseInput(), acceptance: [{ ...baseInput().acceptance[0]!, required: false }] })), "WORK_TASK_INVALID_INPUT");

      // Malformed & symlinked storage fail closed
      const badRoot = await makeDir(); await mkdir(join(badRoot, ".runloom")); await writeFile(join(badRoot, ".runloom/tasks.json"), "bad");
      const badStore = createWorkTaskStore(createTaskStore(join(badRoot, ".runloom/tasks.json")), { workspace: badRoot });
      assert.equal(errCode(await badStore.list()), "WORK_TASK_FILE_INVALID");
      assert.equal(await readFile(join(badRoot, ".runloom/tasks.json"), "utf8"), "bad");

      const symRoot = await makeDir(); const tgt = await makeDir(); await mkdir(join(tgt, ".runloom")); await symlink(join(tgt, ".runloom"), join(symRoot, ".runloom"));
      const symStore = createWorkTaskStore(createTaskStore(join(symRoot, ".runloom/tasks.json")), { workspace: symRoot });
      assert.equal(errCode(await symStore.list()), "WORK_TASK_FILE_INVALID");
      assert.equal(errCode(await symStore.create(baseInput())), "WORK_TASK_WRITE_FAILED");
    });

    it("verifies artifact SHA-256, rejects forged evidence, and prevents reopening completed tasks", async () => {
      const root = await makeDir();
      const content = "report\n";
      await writeFile(join(root, "report.md"), content);
      const digest = sha(content);
      const store = createWorkTaskStore(createTaskStore(join(root, ".runloom/tasks.json")), {
        workspace: root, generateId: () => "life-1",
        executionRecords: { getRun: async () => ({
          runId: "run-1", threadId: "thread-1", workTaskId: "life-1", phase: "primary", status: "completed",
          startedAt: at, finishedAt: at, resultTextPreview: "", resultTextTruncated: false, errorPreview: null,
          tools: [{ toolCallId: "w1", toolName: "write_file", status: "completed", requestedAt: at, startedAt: at, finishedAt: at,
            inputPreview: JSON.stringify({ path: "report.md" }), inputTruncated: false, resultPreview: JSON.stringify({ ok: true, path: "report.md" }), resultTruncated: false, errorPreview: null, shell: null }],
        }) },
      });
      unwrap(await store.create(baseInput()));
      unwrap(await store.beginRun("life-1", { expectedRevision: 1, runId: "run-1" }));
      unwrap(await store.pause("life-1", 2));
      assert.equal(errCode(await store.submitDelivery("life-1", { expectedRevision: 3, delivery: { summary: "bad", artifactRefs: [], unresolved: [], evidence: [{ id: "fake", kind: "human", criterionId: "human", acceptedAt: at }] } })), "WORK_TASK_INVALID_INPUT");
      unwrap(await store.submitDelivery("life-1", { expectedRevision: 3, delivery: { summary: "ok", artifactRefs: ["report.md"], unresolved: [], evidence: [] } }));
      assert.equal(errCode(await store.recordAcceptance("life-1", { expectedRevision: 4, criterionId: "artifact", actor: "automatic", status: "passed", evidence: [{ id: "e1", kind: "artifact", runId: "run-1", toolCallId: "w1", path: "report.md", sha256: "0".repeat(64), verifiedAt: at }] })), "WORK_TASK_INVALID_INPUT");
      unwrap(await store.recordAcceptance("life-1", { expectedRevision: 4, criterionId: "artifact", actor: "automatic", status: "passed", evidence: [{ id: "e1", kind: "artifact", runId: "run-1", toolCallId: "w1", path: "report.md", sha256: digest, verifiedAt: at }] }));
      const done = unwrap(await store.recordAcceptance("life-1", { expectedRevision: 5, criterionId: "human", actor: "human", status: "passed", evidence: [{ id: "h1", kind: "human", criterionId: "human", acceptedAt: at }] }));
      assert.equal(done.status, "completed");
      assert.equal(errCode(await store.requestChanges("life-1", done.revision)), "WORK_TASK_INVALID_STATE");
      // Legacy record missing reconciliations still loads
      const file = join(root, ".runloom/tasks.json");
      const doc = JSON.parse(await readFile(file, "utf8")) as { tasks: Record<string, unknown>[] };
      delete doc.tasks[0]!.reconciliations;
      await writeFile(file, `${JSON.stringify(doc)}\n`);
      const reopened = unwrap(await createWorkTaskStore(createTaskStore(file), { workspace: root }).get("life-1"));
      assert.deepEqual(reopened.reconciliations, []);
    });
  });

  describe("WorkTask shell evidence, readback, completion & rework", () => {
    it("invalidates shell_exit_zero receipts after any non-read-only dispatched tool while preserving denied and read-only calls", async () => {
      const root = await makeDir();
      await mkdir(join(root, "transcripts"), { recursive: true });
      const records = createExecutionRecordStore(join(root, "transcripts"));
      const store = createWorkTaskStore(createTaskStore(join(root, "tasks.json")), { workspace: root, executionRecords: records, generateId: () => "task" });
      const cInput = (c: AcceptanceCriterion) => ({ id: c.id, description: c.description, required: c.required, method: c.method, verification: c.verification });
      unwrap(await store.create({ threadId: "thread", goal: "mutators", acceptance: [cInput(shellCrit("test", "node check.mjs"))] }));
      let seq = 0;
      const runWith = async (toolName: string, dispatched: boolean, outcome: "completed" | "failed" | "superseded") => {
        const runId = `r-${++seq}`;
        const cur = unwrap(await store.get("task"));
        const started = unwrap(await store.beginRun("task", { expectedRevision: cur.revision, runId }));
        await records.startRun({ runId, threadId: "thread", workTaskId: "task", phase: "primary", startedAt: at });
        await records.recordToolEvent(runId, { id: `${runId}-1`, type: "tool.call.requested", runId, threadId: "thread", sequence: 1, occurredAt: at, data: { toolCallId: "pass", toolName: "shell_exec", input: { command: "node check.mjs", cwd: "." } } });
        await records.recordToolEvent(runId, { id: `${runId}-2`, type: "tool.call.started", runId, threadId: "thread", sequence: 2, occurredAt: at, data: { toolCallId: "pass", toolName: "shell_exec" } });
        await records.recordToolEvent(runId, { id: `${runId}-3`, type: "tool.call.completed", runId, threadId: "thread", sequence: 3, occurredAt: at, data: { toolCallId: "pass", toolName: "shell_exec", output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, stdout: "", stderr: "" } } });
        await records.recordToolEvent(runId, { id: `${runId}-4`, type: "tool.call.requested", runId, threadId: "thread", sequence: 4, occurredAt: at, data: { toolCallId: "after", toolName, input: {} } });
        if (outcome === "superseded") {
          await records.recordToolEvent(runId, { id: `${runId}-5`, type: "tool.call.superseded", runId, threadId: "thread", sequence: 5, occurredAt: at, data: { toolCallId: "after", toolName, reason: "steer" } });
        } else {
          if (dispatched) await records.recordToolEvent(runId, { id: `${runId}-5`, type: "tool.call.started", runId, threadId: "thread", sequence: 5, occurredAt: at, data: { toolCallId: "after", toolName } });
          await records.recordToolEvent(runId, outcome === "completed"
            ? { id: `${runId}-6`, type: "tool.call.completed", runId, threadId: "thread", sequence: 6, occurredAt: at, data: { toolCallId: "after", toolName, output: { ok: true } } }
            : { id: `${runId}-6`, type: "tool.call.failed", runId, threadId: "thread", sequence: 6, occurredAt: at, data: { toolCallId: "after", toolName, error: { code: dispatched ? "TOOL_EXECUTION_FAILED" : "TOOL_DENIED", message: "f", retryable: false, phase: "tool" } } });
        }
        await records.finishRun(runId, { runId, threadId: "thread", status: "completed", text: "done", steps: 2, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
        const persisted = await records.getRun("thread", runId); assert.ok(persisted);
        const paused = unwrap(await store.pause("task", started.revision));
        const sub = unwrap(await store.submitDelivery("task", { expectedRevision: paused.revision, delivery: { summary: "s", artifactRefs: [], evidence: [], unresolved: [] } }));
        const ver = await verifyAutomaticCriterion({ workspaceRoot: root, executionRecords: records }, sub, sub.acceptance[0]!);
        unwrap(await store.requestChanges("task", sub.revision));
        return { invalidates: invalidatesTaskTest(persisted.tools[1]!), status: ver.status };
      };
      for (const name of ["terminal_exec", "recipe_run", "herdr_pi_control", "mcp__write", "custom_future", "task_write"]) {
        const res = await runWith(name, true, "failed");
        assert.equal(res.invalidates, true, name);
        assert.equal(res.status, "failed", name);
      }
      for (const [name, disp, out] of [["terminal_exec", false, "failed"], ["recipe_run", false, "superseded"], ["herdr_pi_read", true, "completed"], ["memory_read", true, "completed"], ["task_read", true, "completed"]] as const) {
        const res = await runWith(name, disp, out);
        assert.equal(res.invalidates, false, name);
        assert.equal(res.status, "passed", name);
      }
      assert.equal(invalidatesTaskTest(shellRec("c", ""), () => ({ risk: "read", idempotent: false })), true);
      assert.equal(invalidatesTaskTest(shellRec("c", ""), () => ({ risk: "write", idempotent: true })), true);
      assert.equal(invalidatesTaskTest(shellRec("c", ""), () => undefined), true);
      assert.equal(workTaskTestBatch({ acceptance: [shellCrit("a", "t", "x"), shellCrit("b", "t", "y")] }), null);
      assert.equal(workTaskTestBatch({ acceptance: [shellCrit("a", "a".repeat(900)), shellCrit("b", "b".repeat(900))] }), null);
    });

    it("enforces fail-fast multi-test batch, readback SHA-256, and finish-check rejection of unknown/foreign receipts", async () => {
      const root = await makeDir();
      const acceptance = [shellCrit("a", "printf '%s' \"it's literal\""), shellCrit("b", "node -e 'process.exit(0)'")];
      const batch = workTaskTestBatch({ acceptance })!;
      assert.ok(batch);
      const ran = await executeShellCommand(root, batch);
      assert.equal(ran.ok && ran.exitCode === 0, true);
      const failBatch = workTaskTestBatch({ acceptance: [shellCrit("a", "exit 7"), shellCrit("b", "printf x > nope")] })!;
      const failRun = await executeShellCommand(root, failBatch);
      assert.equal(failRun.ok && failRun.exitCode === 7, true);
      await assert.rejects(readFile(join(root, "nope")), { code: "ENOENT" });

      // Explicit readback criteria
      const content = "current artifact\n"; await writeFile(join(root, "plan.md"), content);
      const digest = sha(content);
      const w: ExecutionToolRecord = { toolCallId: "w", toolName: "write_file", status: "completed", requestedAt: at, startedAt: at, finishedAt: at, inputPreview: "{}", inputTruncated: true, resultPreview: null, resultTruncated: true, errorPreview: null, shell: null, fileInput: { path: "plan.md", sha256: digest }, fileWrite: { path: "plan.md", bytes: Buffer.byteLength(content), sha256: digest } };
      const { fileWrite: _fw, ...wBase } = w;
      const r: ExecutionToolRecord = { ...wBase, toolCallId: "r", toolName: "read_file", fileInput: { path: "plan.md" }, fileRead: { path: "plan.md", bytes: Buffer.byteLength(content), sha256: digest } };
      const wt: WorkTask = { id: "t", revision: 2, threadId: "th", goal: "g", constraints: [], kind: "work", status: "running", effectReviewRequired: false, acceptanceOpen: false, runIds: ["run"], delivery: null, reconciliations: [], createdAt: at, updatedAt: at, acceptance: [{ id: "f", description: "f", required: true, method: "automatic", status: "not_run", note: null, evidenceRefs: [], verification: { kind: "artifact_exists", path: "plan.md", requireReadback: true } }] };
      const rec: ExecutionRunRecord = { runId: "run", threadId: "th", workTaskId: "t", phase: "primary", status: "completed", startedAt: at, finishedAt: at, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [w] };
      const env = { workspaceRoot: root, executionRecords: { getRun: async () => rec } as unknown as ExecutionRecordStore };
      assert.equal((await verifyAutomaticCriterion(env, wt, wt.acceptance[0]!)).status, "failed");
      rec.tools = [r, w]; assert.equal((await verifyAutomaticCriterion(env, wt, wt.acceptance[0]!)).status, "failed");
      rec.tools = [w, r]; assert.equal((await verifyAutomaticCriterion(env, wt, wt.acceptance[0]!)).status, "passed");

      const finish = createWorkTaskFinishCheck({ executionRecords: env.executionRecords, workTasks: { get: async () => ({ ok: true, value: wt }) } as unknown as WorkTaskStore, workspaceRoot: root });
      const finIn: BeforeRunFinishInput = { runId: "run", threadId: "th", context: { workTaskId: "t" }, definition: { id: "p", version: "1", model: "m", instructions: "", tools: ["shell_exec"], limits: { maxSteps: 4, totalTimeoutMs: 1000, stepTimeoutMs: 1000 } }, messages: [], text: "done", steps: 1, remainingSteps: 3, corrections: 0, signal: new AbortController().signal };
      rec.tools = [{ ...shellRec("s", "x"), status: "unknown" }];
      assert.deepEqual(await finish(finIn), { kind: "stop", reason: "needs_review" });
      rec.tools = []; rec.workTaskId = "foreign";
      assert.deepEqual(await finish(finIn), { kind: "stop", reason: "needs_review" });
    });

    it("keeps tool metadata aligned, blocks auto-closure on terminal_exec mutation, and isolates rework Runs", async () => {
      const root = await makeDir(); const home = join(root, "home"); const ws = join(root, "workspace");
      await mkdir(home); await mkdir(ws);
      await writeFile(join(ws, "value.txt"), "good");
      await writeFile(join(ws, "check.mjs"), "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; assert.equal(readFileSync('value.txt','utf8'),'good');\n");
      const cfg = join(root, "config.json");
      await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { "read-file": { enabled: true }, shell: { enabled: true }, terminal: { enabled: true }, task: { enabled: true } }, run: { maxSteps: 3 } }));
      let step = 0;
      const model = new MockLanguageModelV3({ doStream: async () => {
        step++;
        if (step === 1) return mockStream({ id: "c1", name: "shell_exec", input: { command: "node check.mjs", cwd: "." } });
        if (step === 2) return mockStream({ id: "c2", name: "terminal_exec", input: { command: "printf bad > value.txt", cwd: "." } });
        return mockStream(undefined, "passed");
      } });
      const out = new PassThrough(); out.resume();
      const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(home, "data"), threadId: "th", configPath: cfg }, desktopAutonomyHost: { home }, cwd: root, env: { SERIKA_TEST_HOME: home }, modelAlias: "mock", model, demoTools: true, output: out });
      const c = createAssistantController(app);
      try {
        for (const name of BUILTIN_RESERVED_TOOL_NAMES) {
          const meta = app.toolMetadata?.(name);
          if (meta) assert.equal(meta.risk === "read" && meta.idempotent === true, BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS.has(name), name);
        }
        const mcpTools: { name: string; risk: string; idempotent: boolean }[] = [];
        createMcpModule([{ config: { id: "d", command: "node", args: [], envKeys: [], enabled: true, timeoutMs: 1000 }, client: { serverId: "d", listTools: async () => [], callTool: async () => ({ ok: true, content: [], text: "", truncated: false, untrusted: true as const, note: "u" }), isClosed: () => false, dispose() {} }, tools: [{ name: "mutate", description: "m", inputSchema: { type: "object" } }] }]).setup({ registerTool(r) { mcpTools.push({ name: r.metadata.name, risk: r.metadata.risk, idempotent: r.metadata.idempotent }); }, addInstructions() {}, isAssembled: () => false, registerCommand() {}, notify() {} });
        assert.equal(invalidatesTaskTest({ ...shellRec("m", ""), toolName: mcpTools[0]!.name }, () => mcpTools[0]), true);

        const seen = new Set<string>();
        c.subscribe((e) => { if (e.type === "approval" && e.approval.preview.trim() && !seen.has(e.approval.approvalId)) { seen.add(e.approval.approvalId); c.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); } });
        const created = unwrap(await c.workTasks.create({ goal: "check", acceptance: [{ id: "test", description: "test", required: true, method: "automatic", verification: { kind: "shell_exit_zero", command: "node check.mjs", cwd: "." } }] }));
        const done = waitIdle(c);
        assert.ok((await c.workTasks.run({ id: created.id, expectedRevision: created.revision }, { desktopEntry: true })).ok);
        await done;
        assert.equal(await readFile(join(ws, "value.txt"), "utf8"), "bad");
        assert.notEqual(c.getSnapshot().lastPrimaryResult?.completion?.reason, "delivered");
      } finally { await c.shutdown(); }
    });
  });

  describe("WorkTask create, artifacts, context, continuation & work summary", () => {
    it("saves pending work tasks with idempotency, rejects denied/ungrounded/foreign/forged saves, and hides from workers", async () => {
      const root = await makeDir(); const proj = join(root, "project"); const other = join(root, "other");
      await mkdir(proj); await mkdir(other);
      const project = { id: "proj-a", directory: proj, name: "p", kind: "folder" as const };
      const cfg = join(root, "config.json");
      await writeFile(cfg, JSON.stringify({ version: 2, projectDirectory: proj, authorizedDirectories: [{ path: proj, access: "readwrite" }, { path: other, access: "readwrite" }], modules: { task: { enabled: true }, "read-file": { enabled: true }, shell: { enabled: true } } }));
      const proposal = { goal: "Fix slug", constraints: ["keep behavior"], acceptance: [
        { id: "file", description: "src/slug.ts", method: "automatic" as const, required: true, verification: { kind: "artifact_exists" as const, path: "src/slug.ts", requireReadback: true } },
        { id: "test", description: "test", method: "automatic" as const, required: true, verification: { kind: "shell_exit_zero" as const, command: "node --test slug.test.js", cwd: "." } },
        humanCrit,
      ] };
      let plan: { name: string; input: unknown }[] = []; let idx = 0; let offered: string[] = [];
      const model = new MockLanguageModelV3({ doStream: async (opts) => {
        offered = (opts.tools ?? []).flatMap((t) => t.type === "function" ? [t.name] : []);
        const step = plan[idx++];
        return mockStream(step ? { id: `c-${idx}`, name: step.name, input: step.input } : undefined);
      } });
      const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(root, "data"), threadId: "chat-1", configPath: cfg }, modelAlias: "s", model, output: new PassThrough(), env: {}, cwd: root, project });
      app.enableExecutionRecords();
      let allow = true;
      const off = app.toolConfirmation!.subscribePending((p) => { if (p?.preview.trim()) app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: allow ? "allow" : "deny" }); });
      const run = async (id: string, text: string, steps: typeof plan, exp = "completed") => {
        plan = steps; idx = 0; app.toolConfirmation!.beginRun();
        try {
          const h = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id, role: "user", parts: [{ type: "text", text }] }] });
          assert.equal((await h.result).status, exp);
        } finally { app.toolConfirmation!.endRun(); }
      };
      const userText = "记录一个任务：Fix slug。约束：keep behavior。交付 src/slug.ts。人工项：User accepts。\nnode --test slug.test.js";
      try {
        await run("m1", userText, [{ name: "work_task_create", input: proposal }]);
        const tasks = unwrap(await app.workTasks!.list());
        assert.equal(tasks.length, 1); assert.equal(workTaskPhase(tasks[0]!), "ready"); assert.deepEqual(tasks[0]!.runIds, []);
        await run("m1", userText, [{ name: "work_task_create", input: proposal }]);
        assert.equal(unwrap(await app.workTasks!.list()).length, 1);
        await run("m2", userText, [{ name: "work_task_create", input: { ...proposal, threadId: "forged" } }]);
        await run("m3", userText, [{ name: "work_task_create", input: { ...proposal, acceptance: [{ ...proposal.acceptance[0]!, verification: { kind: "artifact_exists", path: "../other/secret" } }, humanCrit] } }]);
        allow = false;
        await run("m4", userText, [{ name: "work_task_create", input: proposal }]);
        assert.equal(unwrap(await app.workTasks!.list()).length, 1);
        app.workTaskContext.begin(tasks[0]!, undefined);
        await run("m5", "bound", [{ name: "work_task_create", input: proposal }], "completed");
        assert.equal(offered.includes("work_task_create"), true);
        assert.equal(unwrap(await app.workTasks!.list()).length, 1);
        const m5Run = (await app.executionRecords.listRuns(app.threadId, 10)).find((r) => r.tools.some((t) => t.toolName === "work_task_create" && (t.errorPreview ?? "").includes("WORK_TASK_ORDINARY_CHAT_ONLY")));
        assert.equal(m5Run?.tools.find((t) => t.toolName === "work_task_create")?.startedAt, null);
      } finally { off(); app.workTaskContext.end(); app.dispose(); }

      let wTools: string[] = [];
      const wAgent = createTaskWorkerAgent({ modelAlias: "w", store: new InMemoryAgentStore(), model: new MockLanguageModelV3({ doStream: async (o) => { wTools = (o.tools ?? []).flatMap((t) => t.type === "function" ? [t.name] : []); return mockStream(); } }) });
      try {
        const h = await wAgent.runtime.run({ agentId: "scheduled-responder", threadId: "w", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "go" }] }] });
        assert.equal((await h.result).status, "completed");
        assert.equal(wTools.includes("work_task_create"), false);
      } finally { wAgent.dispose(); }
    });

    it("guards artifact display, context/continuation framing, and work summary bounds", async () => {
      const root = await makeDir(); await mkdir(join(root, "notes"));
      const content = "结论：先验证。\n"; await writeFile(join(root, "notes/plan.md"), content);
      const digest = sha(content);
      const wt: WorkTask = { id: "task", revision: 2, threadId: "thread", goal: "写文档", constraints: [], acceptance: [], kind: "work", status: "pending", effectReviewRequired: false, acceptanceOpen: false, runIds: ["old", "run"], delivery: { summary: "First draft", artifactRefs: ["plan.md"], unresolved: ["check source"], evidence: [] }, reconciliations: [{ id: "r1", runId: "old", actor: "human", observedOutcome: "partially_applied", decision: "continue", note: "half", confirmedAt: at }], createdAt: at, updatedAt: at };
      const toolRec: ExecutionToolRecord = { toolCallId: "w", toolName: "write_file", status: "completed", requestedAt: at, startedAt: at, finishedAt: at, inputPreview: "{}", inputTruncated: true, resultPreview: null, resultTruncated: true, errorPreview: null, shell: null, fileInput: { path: "notes/plan.md", sha256: digest }, fileWrite: { path: "notes/plan.md", bytes: Buffer.byteLength(content), sha256: digest } };
      const runRec: ExecutionRunRecord = { runId: "run", threadId: "thread", workTaskId: "task", phase: "primary", status: "completed", startedAt: at, finishedAt: at, resultTextPreview: "ok", resultTextTruncated: false, errorPreview: null, tools: [toolRec] };

      assert.equal(workTaskDeliveryDraft(wt, { ...runRec, runId: "old" }).summary, "");
      assert.deepEqual(workTaskFileReceipts(wt, { ...runRec, workTaskId: "other" }), []);
      const preview = await readWorkTaskArtifact(root, wt, runRec, "notes/plan.md");
      assert.equal(preview.ok && preview.value.matchesReceipt, true);
      assert.equal((await readWorkTaskArtifact(root, wt, runRec, "../outside.txt")).ok, false);
      await rm(join(root, "notes/plan.md")); await symlink(join(root, "outside.md"), join(root, "notes/plan.md"));
      assert.equal((await readWorkTaskArtifact(root, wt, runRec, "notes/plan.md")).ok ? "" : (await readWorkTaskArtifact(root, wt, runRec, "notes/plan.md") as { error: { code: string } }).error.code, "SYMLINK_NOT_ALLOWED");

      const ctxMsg = createWorkTaskContextMessage(wt, workTaskContinuation(wt, runRec));
      const ctxText = ctxMsg?.parts[0]?.type === "text" ? ctxMsg.parts[0].text : "";
      assert.match(ctxText, /grants no tool permission/);
      assert.match(ctxText, /Human-reported observation only/);
      assert.match(ctxText, /Never replay an old tool/);
      assert.equal(createWorkTaskContextMessage({ ...wt, goal: "x".repeat(30 * 1024) }), undefined);

      const s: WorkSummary = { version: WORK_SUMMARY_VERSION, coveredThrough: { messageId: "m3", messageIndex: 3, turn: 1 }, goal: "g", constraints: [], completed: [{ text: "d", evidenceMessageIds: ["m2"] }], unresolved: [], failures: [], unknowns: [], nextStep: null };
      assert.equal(validateWorkSummary(s).ok, true);
      assert.equal(validateWorkSummary({ ...s, coveredThrough: { messageId: "m2", messageIndex: 2, turn: 1 } }, s).ok, false);
      assert.equal(validateWorkSummary({ ...s, constraints: ["x".repeat(512)] }, undefined, 128).ok, false);
      const fromMsgs = createWorkSummaryFromMessages([
        { id: "u0", role: "user", parts: [{ type: "text", text: "Keep docs/report.md" }] },
        { id: "t0", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "shell_exec", toolCallId: "c1", state: "output-error", input: {}, errorText: "TOOL_OUTCOME_UNKNOWN: lost" }] },
        ...Array.from({ length: 12 }, (_, i) => ({ id: `x${i}`, role: "user" as const, parts: [{ type: "text" as const, text: "A".repeat(2000) }] })),
      ], Array.from({ length: 14 }, (_, i) => i));
      assert.ok(fromMsgs);
      assert.equal(workSummaryBytes(fromMsgs) <= WORK_SUMMARY_MAX_BYTES, true);
      assert.equal(fromMsgs.unknowns.length, 1);
      assert.deepEqual(lookupTranscript([], "turn:0"), { ok: false, error: "TURN_NOT_FOUND" });
    });
  });

  describe("WorkTask recovery, step6c unknown cleanup, trust & workspace read policy", () => {
    it("classifies recovery receipts, enforces human reconciliation rules, and survives real SIGKILL", { timeout: 30_000, skip: !["darwin", "linux"].includes(process.platform) }, async () => {
      const root = await makeDir("serika-wt-rec-");
      const store = createWorkTaskStore(createTaskStore(join(root, ".runloom/tasks.json")), { workspace: root });
      const lease = await store.claimThread("t1");
      await assert.rejects(createWorkTaskStore(createTaskStore(join(root, ".runloom/tasks.json")), { workspace: root }).claimThread("t1"), /already controlled/);
      await lease.release();

      const wt: WorkTask = { id: "t", revision: 2, threadId: "t1", goal: "g", constraints: [], acceptance: [{ ...humanCrit, status: "not_run", evidenceRefs: [], note: null }], kind: "work", status: "running", effectReviewRequired: false, acceptanceOpen: false, runIds: ["r1"], delivery: null, reconciliations: [], createdAt: at, updatedAt: at };
      const rBase: ExecutionRunRecord = { runId: "r1", threadId: "t1", workTaskId: "t", phase: "primary", status: "interrupted", startedAt: at, finishedAt: at, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [] };
      assert.equal(classifyRecoveredWorkTask(wt, [null]), "needs_review");
      assert.equal(classifyRecoveredWorkTask(wt, [{ ...rBase, tools: [{ toolCallId: "1", toolName: "write_file", status: "unknown", requestedAt: at, startedAt: at, finishedAt: null, inputPreview: "{}", inputTruncated: false, resultPreview: null, resultTruncated: false, errorPreview: null, shell: null }] }]), "needs_review");
      assert.equal(classifyRecoveredWorkTask(wt, [{ ...rBase, status: "completed" }]), "paused");

      const oldest = unwrap(await store.create({ threadId: "t1", goal: "old", acceptance: [humanCrit] }));
      unwrap(await store.beginRun(oldest.id, { expectedRevision: 1, runId: "r-old" }));
      const rec = await recoverRunningWorkTasks({ threadId: "t1", workTasks: store, executionRecords: { getRun: async (_t, id) => ({ ...rBase, runId: id, workTaskId: oldest.id }) } });
      assert.equal(rec.length, 1); assert.equal(workTaskPhase(rec[0]!), "paused");

      const u = unwrap(await store.create({ threadId: "t1", goal: "unk", acceptance: [humanCrit] }));
      unwrap(await store.beginRun(u.id, { expectedRevision: 1, runId: "r-u" }));
      const rev = unwrap(await store.markNeedsReview(u.id, 2));
      assert.equal(errCode(await store.reconcile(u.id, { expectedRevision: rev.revision, observedOutcome: "still_unknown", decision: "continue", note: "n" })), "WORK_TASK_INVALID_INPUT");
      assert.equal(unwrap(await store.reconcile(u.id, { expectedRevision: rev.revision, observedOutcome: "still_unknown", decision: "cancel", note: "c" })).status, "cancelled");

      // Real SIGKILL for unrecorded-write & before-dispatch
      for (const scenario of ["before-dispatch", "unrecorded-write"] as const) {
        const dir = join(root, scenario);
        await mkdir(join(dir, "workspace/notes"), { recursive: true });
        await writeFile(join(dir, "config.json"), JSON.stringify({ version: 2, authorizedDirectories: [{ path: join(dir, "workspace"), access: "readwrite" }], modules: { "read-file": { enabled: true } } }));
        const { NODE_TEST_CONTEXT: _n, ...env } = process.env;
        const p1 = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", dir, scenario, "crash"], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
        await new Promise<void>((res, rej) => { p1.on("message", (m) => { if (m && typeof m === "object" && "type" in m && m.type === "gate") res(); }); p1.once("error", rej); p1.once("close", (code) => rej(new Error(`early ${code}`))); });
        p1.kill("SIGKILL"); await new Promise((res) => p1.once("close", res));
        for (let i = 0; i < 60; i++) {
          let wl; let el;
          try {
            wl = await createWorkTaskStore(createTaskStore(join(dir, "workspace/.runloom/tasks.json")), { workspace: join(dir, "workspace") }).claimThread(CRASH_THREAD);
            el = await createExecutionRecordStore(join(dir, "transcripts")).claimThread(CRASH_THREAD);
            break;
          } catch (e) { if (i === 59) throw e; await new Promise((r) => setTimeout(r, 20)); }
          finally { await el?.release(); await wl?.release(); }
        }
        const p2 = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", dir, scenario, "recover"], { env, stdio: ["ignore", "pipe", "pipe"] });
        let logs = ""; p2.stderr?.on("data", (c) => { logs += String(c); });
        const exitCode = await new Promise<number | null>((res) => p2.once("close", res));
        assert.equal(exitCode, 0, logs);
      }
    });

    it("step6c: unknown cleanup locks task across reopen, worker leaves foreground task alone, and small window fits", async (t) => {
      const root = await makeDir("serika-6c-"); const ws = join(root, "project"); await mkdir(ws);
      const target = join(ws, "note.txt");
      let calls = 0;
      const model = new MockLanguageModelV3({ doStream: async () => mockStream(++calls === 1 ? { id: "w1", name: "write_file", input: { path: "note.txt", content: "p" } } : undefined) });
      const origOpen = fs.promises.open; const origUnlink = fs.promises.unlink;
      t.mock.method(fs.promises, "open", async (...args: Parameters<typeof origOpen>) => {
        const h = await origOpen(...args);
        if (args[0] === target) {
          const w = h.writeFile.bind(h);
          t.mock.method(h, "writeFile", async () => { await w("p"); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
        }
        return h;
      });
      t.mock.method(fs.promises, "unlink", async (...args: Parameters<typeof origUnlink>) => {
        if (args[0] === target) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return origUnlink(...args);
      });
      syncBuiltinESMExports();
      const budget: ContextBudgetConfig = { enabled: true, contextWindowTokens: 32_768, maxOutputTokens: 4_096, safetyMarginTokens: 2_048, keepRecentTokens: 8_192, summaryMaxOutputTokens: 2_048 };
      const cfg = join(root, "config.json");
      await writeFile(cfg, JSON.stringify({ version: 2, projectDirectory: ws, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true }, "read-file": { enabled: true }, shell: { enabled: true }, memory: { enabled: false } }, contextCompaction: budget, modelContextWindows: [{ provider: "mock-provider", modelId: "mock-model-id", contextWindowTokens: budget.contextWindowTokens }] }));
      const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(root, "data"), threadId: "th", configPath: cfg }, cwd: root, env: {}, modelAlias: "mock", model, output: new PassThrough(), project: { id: "p", directory: ws, name: "p", kind: "folder" } });
      const c = createAssistantController(app);
      try {
        c.subscribe((e) => { if (e.type === "approval" && e.approval.preview.trim()) c.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); });
        const created = unwrap(await c.workTasks.create({ goal: "write", acceptance: [humanCrit] }));
        const done = waitIdle(c); assert.ok((await c.workTasks.run({ id: created.id, expectedRevision: created.revision })).ok); await done;
        const review = unwrap(await c.workTasks.get(created.id));
        assert.equal(workTaskPhase(review), "needs_review");
        assert.equal((await c.workTasks.run({ id: review.id, expectedRevision: review.revision })).ok, false);
        assert.equal((await app.executionRecords.getRun("th", review.runIds[0]!))?.tools[0]?.status, "unknown");
      } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await c.shutdown(); }

      // Worker leaves foreground running work task alone
      const wRoot = await makeDir(); const tasks = createTaskStore(join(wRoot, "tasks.json"));
      const wStore = createWorkTaskStore(tasks, { workspace: wRoot });
      const fg = unwrap(await wStore.create({ threadId: "fg", goal: "g", acceptance: [humanCrit] }));
      unwrap(await wStore.beginRun(fg.id, { expectedRevision: 1, runId: "fg-run" }));
      const fgLease = await wStore.claimThread("fg");
      const stop = new AbortController(); stop.abort();
      await runTaskWorker({ store: tasks, signal: stop.signal, runtime: { run: () => { throw new Error("no run"); } } });
      assert.equal(unwrap(await wStore.get(fg.id)).status, "running");
      await assert.rejects(wStore.claimThread("fg"), WorkTaskStoreError);
      await fgLease.release();
    });

    it("enforces task trust scoping/expiry and workspace task read symlink/identity policy", async () => {
      assert.equal(userWaitLabel({ herdr: true, toolName: "terminal_exec" }), "在等你：选 Pi 目标");
      assert.equal(userWaitLabel({ toolName: "terminal_exec" }), "等你确认：主机命令");
      assert.equal(browserUserWaitLabel({ toolName: "write_file" }), "等你确认：写入文件");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "create" } }), "等你确认：创建提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "reschedule" } }), "等你确认：调整提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "cancel" } }), "等你确认：取消提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "ack" } }), "等你确认：确认提醒结果");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "repeat_create" } }), "等你确认：重复提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "repeat_pause" } }), "等你确认：暂停重复提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "repeat_resume" } }), "等你确认：恢复重复提醒");
      assert.equal(userWaitLabel({ toolName: "task_write", toolInput: { action: "repeat_cancel" } }), "等你确认：取消重复提醒");
      assert.equal(userWaitLabel({ toolName: "task_write" }), "等你确认：这次操作");
      assert.equal(userWaitLabel({ toolName: "task_read" }), "等你确认：查看提醒");
      assert.equal(userWaitLabel({}), null);
      let now = 0;
      const trust = createTaskTrust(() => now);
      const key = trust.noteRunStart({ threadId: "thread" });
      const facts = new Map<string, ToolPermissionFacts>([["write_file", { scope: { kind: "directoryPath", argument: "path" }, defaults: { remember: "never" } }], ["terminal_exec", { defaults: { remember: "never" } }]]);
      const gate = createToolConfirmation(new PassThrough(), { directory: "/work", prompt: () => "p", toolPermissions: facts, taskTrust: { trust, directoryRoots: ["/work"], isHostShell: (n) => n === "terminal_exec" } });
      const p1 = gate.beforeToolExecute({ toolName: "write_file", toolCallId: "1", input: { path: "a.txt" }, definition: { id: "c" }, signal: new AbortController().signal } as never);
      gate.resolveApproval({ approvalId: gate.getPending()!.approvalId, decision: "allow" });
      assert.deepEqual(await p1, { allow: true });
      assert.deepEqual(await gate.beforeToolExecute({ toolName: "write_file", toolCallId: "2", input: { path: "b.txt" }, definition: { id: "c" }, signal: new AbortController().signal } as never), { allow: true });
      assert.equal(fileAllowlistRoot(["/work"], { path: "a.txt" }, "/work", { kind: "directoryPath", argument: "path" }), "/work");
      assert.equal(hostShellCwd({ cwd: "~/Desktop" }, "/work", "/home/u"), "/home/u/Desktop");
      trust.noteRunEnd(key); now = TASK_TRUST_IDLE_MS + 1;
      trust.grantHostShell(trust.noteRunStart({ threadId: "thread", workTaskId: "task" }), "terminal_exec", "/work");
      assert.equal(trust.allowsHostShell(trust.key({ threadId: "thread" }), "terminal_exec", "/work"), false);

      const policy = createDirectoryTaskReadApproval("/trusted/ws", "personal");
      const host = createModuleHost([policy.captureBuiltinModule(createTaskModule(createTaskStore("/trusted/ws/.runloom/tasks.json")))], { notify() {} });
      try {
        const readTool = host.tools.find((r) => r.metadata.name === "task_read")!;
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "list" }, registeredTool: readTool }), true);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "get", id: "t1" }, registeredTool: readTool }), true);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "repeat_list" }, registeredTool: readTool }), false);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "repeat_get", id: "r1" }, registeredTool: readTool }), false);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", registeredTool: readTool }), false);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "list" }, registeredTool: { ...readTool } }), false);
        assert.equal(policy.allows({ agentId: "personal", directory: "/other", toolName: "task_read", toolInput: { action: "list" }, registeredTool: readTool }), false);
        assert.equal(policy.allows({ agentId: "personal", directory: "/trusted/ws", toolName: "task_read", toolInput: { action: "list" }, registeredTool: { metadata: { ...readTool.metadata, risk: "read" }, tool: tool({ inputSchema: z.object({}), execute: async () => "fake" }) } }), false);
      } finally { host.dispose(); }

      // Symlinked .runloom cannot expose foreign workspace tasks
      const root = await makeDir(); const ws = join(root, "ws"); const foreign = join(root, "foreign");
      await mkdir(ws); await mkdir(foreign);
      await createTaskStore(join(ws, ".runloom/tasks.json")).create({ prompt: "own", runAt: new Date(Date.now() + 60_000).toISOString() });
      await createTaskStore(join(foreign, ".runloom/tasks.json")).create({ prompt: "SECRET", runAt: new Date(Date.now() + 60_000).toISOString() });
      const cfg = join(root, "config.json");
      await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true } } }));
      let step = 0; let seen = "";
      const model = new MockLanguageModelV3({ doStream: async (o) => { if (step++ === 0) return mockStream({ id: "q", name: "task_read", input: { action: "list" } }); seen = JSON.stringify(o.prompt); return mockStream(); } });
      const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "r", configPath: cfg }, modelAlias: "s", model, output: new PassThrough(), env: {}, cwd: root, allowDirectoryTaskReads: true });
      try {
        await rename(join(ws, ".runloom"), join(ws, ".runloom-orig"));
        await symlink(join(foreign, ".runloom"), join(ws, ".runloom"), "dir");
        const h = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "list" }] }] });
        const r = await h.result;
        assert.equal(r.status, "failed");
        assert.doesNotMatch(seen, /SECRET/);
      } finally { app.dispose(); }
    });

    it("reuses receipts across contiguous clean Runs, verifies pinned recipe_run, and fails closed on mutations, boundaries, tampering, and forged recipes", async () => {
      const root = await makeDir();
      const artifactContent = "verified artifact content\n";
      const artifactDigest = sha(artifactContent);
      await writeFile(join(root, "plan.md"), artifactContent);

      const recipeCatalogPath = join(root, ".serika/recipes.json");
      const recipes = new RecipeStore(root, recipeCatalogPath);
      const def = { id: "check-suite", description: "run suite", command: "node check.mjs", cwd: "." };
      const goodHash = recipeHash(def);
      const forgedHash = "f".repeat(64);
      const sig = new AbortController().signal;
      await recipes.save(def, { threadId: "th", runId: "seed", toolCallId: "seed-call" }, 0, sig);
      const resolveRecipeCommand = async ({ id, expectedHash }: { id: string; expectedHash: string }) => {
        try {
          const entry = (await recipes.list(sig)).find((item) => item.id === id);
          const version = entry?.versions.find((item) => item.id === id && item.hash === expectedHash);
          return version ? { command: version.command, cwd: version.cwd } : null;
        } catch {
          return null;
        }
      };

      const makeRun = (runId: string, tools: ExecutionToolRecord[], overrides: Partial<ExecutionRunRecord> = {}): ExecutionRunRecord => ({
        runId, threadId: "th", workTaskId: "wt-suffix", phase: "primary", status: "completed",
        startedAt: at, finishedAt: at, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools, ...overrides,
      });
      const writeRec = (toolCallId: string, text: string): ExecutionToolRecord => ({
        toolCallId, toolName: "write_file", status: "completed", requestedAt: at, startedAt: at, finishedAt: at,
        inputPreview: JSON.stringify({ path: "plan.md", content: text }), inputTruncated: false,
        resultPreview: JSON.stringify({ ok: true, path: "plan.md", bytes: Buffer.byteLength(text), sha256: sha(text) }), resultTruncated: false,
        errorPreview: null, shell: null,
        fileInput: { path: "plan.md", sha256: sha(text) },
        fileWrite: { path: "plan.md", bytes: Buffer.byteLength(text), sha256: sha(text) },
      });
      const readRec = (toolCallId: string, text: string): ExecutionToolRecord => ({
        toolCallId, toolName: "read_file", status: "completed", requestedAt: at, startedAt: at, finishedAt: at,
        inputPreview: JSON.stringify({ path: "plan.md" }), inputTruncated: false,
        resultPreview: "{}", resultTruncated: false, errorPreview: null, shell: null,
        fileInput: { path: "plan.md" },
        fileRead: { path: "plan.md", bytes: Buffer.byteLength(text), sha256: sha(text) },
      });
      const recipeRec = (toolCallId: string, id: string, expectedHash: string, extra: Partial<ExecutionToolRecord> = {}): ExecutionToolRecord => ({
        toolCallId, toolName: "recipe_run", status: "completed", requestedAt: at, startedAt: at, finishedAt: at,
        inputPreview: JSON.stringify({ id, expectedHash }), inputTruncated: false,
        resultPreview: "{}", resultTruncated: false, errorPreview: null,
        shell: { exitCode: 0, timedOut: false, cancelled: false }, ...extra,
      });

      const runMap = new Map<string, ExecutionRunRecord>();
      const records = { getRun: async (threadId: string, runId: string) => threadId === "th" ? (runMap.get(runId) ?? null) : null } as unknown as ExecutionRecordStore;
      const tasksFile = join(root, "tasks.json");
      const store = createWorkTaskStore(createTaskStore(tasksFile), {
        workspace: root, executionRecords: records, resolveRecipeCommand, generateId: () => "wt-suffix",
      });
      const testCrit = { id: "test", description: "run check", method: "automatic" as const, required: true, verification: { kind: "shell_exit_zero" as const, command: "node check.mjs", cwd: "." } };
      const artCrit = { id: "art", description: "plan.md", method: "automatic" as const, required: true, verification: { kind: "artifact_exists" as const, path: "plan.md", requireReadback: true } };
      const env = { workspaceRoot: root, executionRecords: records, resolveRecipeCommand };

      const setupTask = async (runEntries: ExecutionRunRecord[], runIds = runEntries.map((r) => r.runId)) => {
        runMap.clear();
        for (const r of runEntries) runMap.set(r.runId, r);
        await rm(tasksFile, { force: true });
        let cur = unwrap(await store.create({ threadId: "th", goal: "g", acceptance: [testCrit, artCrit] }));
        for (const runId of runIds) {
          cur = unwrap(await store.beginRun(cur.id, { expectedRevision: cur.revision, runId }));
          cur = unwrap(await store.pause(cur.id, cur.revision));
        }
        return unwrap(await store.submitDelivery(cur.id, { expectedRevision: cur.revision, delivery: { summary: "s", artifactRefs: [], evidence: [], unresolved: [] } }));
      };

      // Positive: pinned recipe_run + write in Run 1, matching read_file in Run 2 -> both pass and persist with run-1 + recipe_run.
      const cleanTask = await setupTask([
        makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]),
        makeRun("r2", [readRec("rd2", artifactContent)]),
      ]);
      const testVer = await verifyAutomaticCriterion(env, cleanTask, cleanTask.acceptance[0]!);
      assert.equal(testVer.status, "passed");
      assert.equal(testVer.evidence[0]?.kind, "tool");
      assert.equal(testVer.evidence[0]?.runId, "r1");
      assert.equal(testVer.evidence[0]?.toolName, "recipe_run");
      const artVer = await verifyAutomaticCriterion(env, cleanTask, cleanTask.acceptance[1]!);
      assert.equal(artVer.status, "passed");
      assert.equal(artVer.evidence[0]?.kind, "artifact");
      assert.equal(artVer.evidence[0]?.runId, "r1");

      // Spoofing toolName: "shell_exec" for a recipe_run receipt is rejected.
      const spoofed: WorkTaskEvidence = { ...testVer.evidence[0]!, toolName: "shell_exec" } as WorkTaskEvidence;
      assert.equal(errCode(await store.recordAcceptance(cleanTask.id, {
        expectedRevision: cleanTask.revision, criterionId: "test", actor: "automatic", status: "passed", evidence: [spoofed],
      })), "WORK_TASK_INVALID_INPUT");

      // Valid automatic acceptance for both criteria completes and round-trips through readStoredWorkTask.
      const afterTest = unwrap(await store.recordAcceptance(cleanTask.id, {
        expectedRevision: cleanTask.revision, criterionId: "test", actor: "automatic", status: "passed", evidence: testVer.evidence,
      }));
      const completed = unwrap(await store.recordAcceptance(afterTest.id, {
        expectedRevision: afterTest.revision, criterionId: "art", actor: "automatic", status: "passed", evidence: artVer.evidence,
      }));
      assert.equal(completed.status, "completed");
      const persisted = JSON.parse(await readFile(tasksFile, "utf8")) as { tasks: unknown[] };
      const reloaded = readStoredWorkTask(persisted.tasks[0]);
      assert.equal(reloaded.delivery?.evidence.some((e) => e.kind === "tool" && e.toolName === "recipe_run" && e.runId === "r1"), true);

      // Invalid toolName on persisted tool evidence fails closed.
      const badPersisted = structuredClone(persisted.tasks[0]) as { delivery: { evidence: Record<string, unknown>[] } };
      const toolIdx = badPersisted.delivery.evidence.findIndex((e) => e.kind === "tool");
      badPersisted.delivery.evidence[toolIdx]!.toolName = "terminal_exec";
      assert.throws(() => readStoredWorkTask(badPersisted), WorkTaskStoreError);

      // Negative: mutation in Run 2 invalidates Run 1 recipe_run receipt.
      const mutatedTask = await setupTask([
        makeRun("r1", [recipeRec("rr1", "check-suite", goodHash)]),
        makeRun("r2", [writeRec("w2", artifactContent)]),
      ]);
      assert.equal((await verifyAutomaticCriterion(env, mutatedTask, mutatedTask.acceptance[0]!)).status, "failed");
      assert.equal(errCode(await store.recordAcceptance(mutatedTask.id, {
        expectedRevision: mutatedTask.revision, criterionId: "test", actor: "automatic", status: "passed",
        evidence: [{ id: "ev-mut", kind: "tool", runId: "r1", toolCallId: "rr1", toolName: "recipe_run", command: "node check.mjs", cwd: ".", verifiedAt: at, outcome: "succeeded" }],
      })), "WORK_TASK_INVALID_INPUT");

      // Negative: unknown / interrupted / missing / foreign Run boundaries stop reuse of earlier clean receipts.
      const boundaries: Array<{ name: string; runs: ExecutionRunRecord[]; runIds: string[] }> = [
        { name: "unknown", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r2", [{ ...recipeRec("u2", "check-suite", goodHash), status: "unknown" }]), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
        { name: "interrupted", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r2", [], { status: "interrupted" }), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
        { name: "missing", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
        { name: "foreign", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r2", [], { workTaskId: "other-task" }), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
        { name: "skill-phase", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r2", [], { phase: "skill" }), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
        { name: "prior-running", runs: [makeRun("r1", [writeRec("w1", artifactContent), recipeRec("rr1", "check-suite", goodHash)]), makeRun("r2", [], { status: "running" }), makeRun("r3", [])], runIds: ["r1", "r2", "r3"] },
      ];
      for (const b of boundaries) {
        const task = await setupTask(b.runs, b.runIds);
        assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "failed", `${b.name}:test`);
        assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[1]!)).status, "failed", `${b.name}:art`);
        assert.equal(errCode(await store.recordAcceptance(task.id, {
          expectedRevision: task.revision, criterionId: "test", actor: "automatic", status: "passed",
          evidence: [{ id: `ev-${b.name}`, kind: "tool", runId: "r1", toolCallId: "rr1", toolName: "recipe_run", command: "node check.mjs", cwd: ".", verifiedAt: at, outcome: "succeeded" }],
        })), "WORK_TASK_INVALID_INPUT", `${b.name}:record-test`);
      }

      // Negative: latest Run itself unknown or interrupted stays blocked.
      for (const latest of [
        makeRun("r2", [{ ...recipeRec("u2", "check-suite", goodHash), status: "unknown" }]),
        makeRun("r2", [], { status: "interrupted" }),
      ]) {
        const task = await setupTask([makeRun("r1", [recipeRec("rr1", "check-suite", goodHash)]), latest]);
        assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "blocked");
      }

      // Negative: forged, missing-id, truncated, timedOut, cancelled, and nonzero recipe_run all fail closed.
      const badRecipes: Array<[string, ExecutionToolRecord]> = [
        ["bad-hash", recipeRec("b1", "check-suite", forgedHash)],
        ["missing-id", recipeRec("b2", "does-not-exist", goodHash)],
        ["input-truncated", recipeRec("b3", "check-suite", goodHash, { inputTruncated: true })],
        ["result-truncated", recipeRec("b4", "check-suite", goodHash, { resultTruncated: true })],
        ["timed-out", recipeRec("b5", "check-suite", goodHash, { shell: { exitCode: 0, timedOut: true, cancelled: false } })],
        ["cancelled", recipeRec("b6", "check-suite", goodHash, { shell: { exitCode: 0, timedOut: false, cancelled: true } })],
        ["exit-nonzero", recipeRec("b7", "check-suite", goodHash, { shell: { exitCode: 2, timedOut: false, cancelled: false } })],
        ["failed-status", recipeRec("b8", "check-suite", goodHash, { status: "failed", shell: null })],
      ];
      for (const [label, badRec] of badRecipes) {
        const task = await setupTask([makeRun("r1", [badRec])]);
        assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "failed", label);
        assert.equal(errCode(await store.recordAcceptance(task.id, {
          expectedRevision: task.revision, criterionId: "test", actor: "automatic", status: "passed",
          evidence: [{ id: `ev-${label}`, kind: "tool", runId: "r1", toolCallId: badRec.toolCallId, toolName: "recipe_run", command: "node check.mjs", cwd: ".", verifiedAt: at, outcome: "succeeded" }],
        })), "WORK_TASK_INVALID_INPUT", `${label}:record`);
      }

      // Negative: corrupted recipe catalog fails closed.
      const originalCatalog = await readFile(recipeCatalogPath, "utf8");
      await writeFile(recipeCatalogPath, "{corrupt");
      const corruptTask = await setupTask([makeRun("r1", [recipeRec("rr1", "check-suite", goodHash)])]);
      assert.equal((await verifyAutomaticCriterion(env, corruptTask, corruptTask.acceptance[0]!)).status, "failed");
      await writeFile(recipeCatalogPath, originalCatalog);

      // Negative: disk tampering (same byte length, different SHA-256) and different byte length invalidate reused artifact_exists.
      const reuseTask = await setupTask([
        makeRun("r1", [writeRec("w1", artifactContent)]),
        makeRun("r2", [readRec("rd2", artifactContent)]),
      ]);
      await writeFile(join(root, "plan.md"), artifactContent.replace("v", "V"));
      assert.equal((await verifyAutomaticCriterion(env, reuseTask, reuseTask.acceptance[1]!)).status, "failed");
      assert.equal(errCode(await store.recordAcceptance(reuseTask.id, {
        expectedRevision: reuseTask.revision, criterionId: "art", actor: "automatic", status: "passed",
        evidence: [{ id: "ev-tamper-sha", kind: "artifact", runId: "r1", toolCallId: "w1", path: "plan.md", sha256: artifactDigest, verifiedAt: at }],
      })), "WORK_TASK_INVALID_INPUT");
      await writeFile(join(root, "plan.md"), `${artifactContent}extra`);
      assert.equal((await verifyAutomaticCriterion(env, reuseTask, reuseTask.acceptance[1]!)).status, "failed");
      assert.equal(errCode(await store.recordAcceptance(reuseTask.id, {
        expectedRevision: reuseTask.revision, criterionId: "art", actor: "automatic", status: "passed",
        evidence: [{ id: "ev-tamper-len", kind: "artifact", runId: "r1", toolCallId: "w1", path: "plan.md", sha256: artifactDigest, verifiedAt: at }],
      })), "WORK_TASK_INVALID_INPUT");
    });
  });
}
