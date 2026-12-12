import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { createExecutionRecordStore, type ExecutionRecordStore, type ExecutionRunRecord, type ExecutionToolRecord } from "./execution-record-store.js";
import { createWorkTaskStore, workTaskPhase, type AcceptanceCriterion, type WorkTask } from "./work-task-store.js";
import { createTaskStore } from "./task-store.js";
import { BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS, invalidatesTaskTest, workTaskTestBatch } from "./work-task-shell-evidence.js";
import { createWorkTaskFinishCheck } from "./work-task-completion.js";
import { verifyAutomaticCriterion } from "./work-task-verification.js";
import { executeShellCommand } from "./modules/shell-module.js";
import { createWorkTaskContextMessage } from "./work-task-context.js";
import { BUILTIN_RESERVED_TOOL_NAMES, createMcpModule } from "./modules/mcp-module.js";

const time = "2026-10-04T00:00:00.000Z";
function criterion(id: string, command: string, cwd = "."): AcceptanceCriterion {
  return { id, description: id, required: true, method: "automatic", status: "not_run", evidenceRefs: [], note: null,
    verification: { kind: "shell_exit_zero", command, cwd } };
}
function shell(id: string, command: string): ExecutionToolRecord {
  return { toolCallId: id, toolName: "shell_exec", status: "completed", requestedAt: time, startedAt: time, finishedAt: time,
    inputPreview: JSON.stringify({ command, cwd: "." }), inputTruncated: false, resultPreview: "{}", resultTruncated: false,
    errorPreview: null, shell: { exitCode: 0, timedOut: false, cancelled: false } };
}
const task: WorkTask = { id: "task", revision: 1, threadId: "thread", goal: "verify", constraints: [], acceptance: [criterion("test", "node check.mjs")],
  kind: "work", status: "pending", effectReviewRequired: false, acceptanceOpen: false, runIds: ["run"], delivery: null, reconciliations: [], createdAt: time, updatedAt: time };
const run: ExecutionRunRecord = { runId: "run", threadId: "thread", workTaskId: "task", phase: "primary", status: "completed",
  startedAt: time, finishedAt: time, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [] };

it("invalidates old test receipts after dispatched Shell, file or computer effects, even failed Shell", async () => {
  const record = { ...run, tools: [shell("test", "node check.mjs")] };
  const env = { executionRecords: { getRun: async () => record } as unknown as ExecutionRecordStore, workspaceRoot: undefined };
  for (const tool of [shell("edit", "node mutate.mjs"), { ...shell("failed", "node mutate.mjs"), status: "failed" as const },
    { ...shell("ui", ""), toolName: "computer_action" }, { ...shell("file", ""), toolName: "edit_file" }]) {
    record.tools = [shell("test", "node check.mjs"), tool];
    assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "failed");
  }
  for (const tool of [{ ...shell("denied", "node mutate.mjs"), status: "not_started" as const, startedAt: null },
    { ...shell("invalid", ""), status: "failed" as const, startedAt: null }, { ...shell("read", ""), toolName: "read_file" }]) {
    assert.equal(invalidatesTaskTest(tool), false);
    record.tools = [shell("test", "node check.mjs"), tool];
    assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "passed");
  }
});

it("checks real Shell mutations and rechecks direct store acceptance instead of trusting supplied evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "runloom-shell-freshness-"));
  try {
    await writeFile(join(root, "value.txt"), "good");
    await writeFile(join(root, "check.mjs"), "import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.equal(readFileSync('value.txt','utf8'),'good');\n");
    assert.equal((await executeShellCommand(root, { command: "node check.mjs" })).ok, true);
    const record = { ...run, tools: [shell("test", "node check.mjs")] };
    const records = { getRun: async () => record } as unknown as ExecutionRecordStore;
    const env = { executionRecords: records, workspaceRoot: root };
    const evidence = await verifyAutomaticCriterion(env, task, task.acceptance[0]!);
    assert.equal(evidence.status, "passed");
    const mutate = "printf bad > value.txt";
    assert.equal((await executeShellCommand(root, { command: mutate })).ok, true);
    assert.equal(await readFile(join(root, "value.txt"), "utf8"), "bad");
    record.tools.push(shell("mutate", mutate));
    assert.equal((await verifyAutomaticCriterion(env, task, task.acceptance[0]!)).status, "failed");
    const store = createWorkTaskStore(createTaskStore(join(dirname(join(root, ".runloom/work-tasks.json")), "tasks.json")), { workspace: root,  executionRecords: records, generateId: () => "task"  });
    assert.ok((await store.create({ threadId: "thread", goal: "test", acceptance: task.acceptance.map(({ id, description, required, method, verification }) => ({ id, description, required, method, verification })) })).ok);
    assert.ok((await store.beginRun("task", { expectedRevision: 1, runId: "run" })).ok);
    assert.ok((await store.pause("task", 2)).ok);
    assert.ok((await store.submitDelivery("task", { expectedRevision: 3, delivery: { summary: "test", artifactRefs: [], evidence: [], unresolved: [] } })).ok);
    assert.equal((await store.recordAcceptance("task", { expectedRevision: 4, criterionId: "test", actor: "automatic", status: "passed", evidence: evidence.evidence })).ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("runs a fail-fast multi-test batch with literal quoting, persists matching evidence and restores both criteria", async () => {
  const root = await mkdtemp(join(tmpdir(), "runloom-test-batch-"));
  try {
    const acceptance = [criterion("a", "printf '%s' \"it's literal\""), criterion("b", "node -e 'process.exit(0)'")];
    const both = { ...task, acceptance };
    const batch = workTaskTestBatch(both)!; assert.ok(batch);
    const executed = await executeShellCommand(root, batch);
    assert.ok(executed.ok); assert.equal(executed.exitCode, 0);
    const record = { ...run, tools: [shell("batch", batch.command)] };
    const records = { getRun: async () => record } as unknown as ExecutionRecordStore;
    const store = createWorkTaskStore(createTaskStore(join(dirname(join(root, ".runloom/work-tasks.json")), "tasks.json")), { workspace: root,  executionRecords: records, generateId: () => "task"  });
    assert.ok((await store.create({ threadId: "thread", goal: "two checks", acceptance: acceptance.map(({ id, description, required, method, verification }) => ({ id, description, required, method, verification })) })).ok);
    assert.ok((await store.beginRun("task", { expectedRevision: 1, runId: "run" })).ok);
    assert.ok((await store.pause("task", 2)).ok);
    assert.ok((await store.submitDelivery("task", { expectedRevision: 3, delivery: { summary: "both", artifactRefs: [], evidence: [], unresolved: [] } })).ok);
    for (const [index, item] of acceptance.entries()) {
      const result = await verifyAutomaticCriterion({ executionRecords: records, workspaceRoot: root }, both, item);
      assert.equal(result.status, "passed");
      assert.equal((result.evidence[0] as { command: string }).command, batch.command);
      assert.ok((await store.recordAcceptance("task", { expectedRevision: 4 + index, criterionId: item.id, actor: "automatic", status: "passed", evidence: result.evidence })).ok);
    }
    const reopened = await createWorkTaskStore(createTaskStore(join(dirname(join(root, ".runloom/work-tasks.json")), "tasks.json")), { workspace: root, }).get("task"); assert.ok(reopened.ok);
    assert.equal(reopened.value.status, "completed");
    assert.deepEqual(reopened.value.acceptance.map(item => item.status), ["passed", "passed"]);
    assert.match(JSON.stringify(createWorkTaskContextMessage(both)), /testBatch/);
    const failed = workTaskTestBatch({ acceptance: [criterion("a", "exit 7"), criterion("b", "printf unexpected > should-not-exist")] })!;
    const failure = await executeShellCommand(root, failed); assert.ok(failure.ok); assert.equal(failure.exitCode, 7);
    await assert.rejects(readFile(join(root, "should-not-exist")), { code: "ENOENT" });
    for (const patch of [{ inputTruncated: true }, { resultTruncated: true }, { shell: { exitCode: 1, timedOut: false, cancelled: false } }]) {
      record.tools = [{ ...shell("batch", batch.command), ...patch }];
      assert.equal((await verifyAutomaticCriterion({ executionRecords: records, workspaceRoot: root }, both, acceptance[0]!)).status, "failed");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("does not invent a combined command across cwd boundaries or exceed the evidence size limit", () => {
  assert.equal(workTaskTestBatch({ acceptance: [criterion("a", "test", "a"), criterion("b", "test", "b")] }), null);
  assert.equal(workTaskTestBatch({ acceptance: [criterion("a", "a".repeat(900)), criterion("b", "b".repeat(900))] }), null);
  assert.equal(workTaskTestBatch({ acceptance: [criterion("a", "test"), criterion("duplicate", "test")] }), null);
});

it("invalidates shell_exit_zero receipts after terminal_exec, recipe_run, herdr_pi_control, mcp__* or any non-read-only tool while preserving denied and read-only calls", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-shell-mutators-")));
  try {
    const records = createExecutionRecordStore(join(root, "transcripts"));
    await mkdir(join(root, "transcripts"), { recursive: true });
    const acceptance = [criterion("test", "node check.mjs")];
    const store = createWorkTaskStore(createTaskStore(join(root, "tasks.json")), {
      workspace: root,
      executionRecords: records,
      generateId: () => "task",
    });
    assert.ok((await store.create({
      threadId: "thread",
      goal: "verify mutator invalidation",
      acceptance: acceptance.map(({ id, description, required, method, verification }) => ({ id, description, required, method, verification })),
    })).ok);

    const recordRun = async (runId: string, afterTest?: {
      toolName: string;
      dispatched: boolean;
      outcome: "completed" | "failed" | "superseded";
      output?: unknown;
    }) => {
      await records.startRun({ runId, threadId: "thread", workTaskId: "task", phase: "primary", startedAt: time });
      await records.recordToolEvent(runId, {
        id: `${runId}-e1`, type: "tool.call.requested", runId, threadId: "thread", sequence: 1, occurredAt: time,
        data: { toolCallId: "pass-test", toolName: "shell_exec", input: { command: "node check.mjs", cwd: "." } },
      });
      await records.recordToolEvent(runId, {
        id: `${runId}-e2`, type: "tool.call.started", runId, threadId: "thread", sequence: 2, occurredAt: time,
        data: { toolCallId: "pass-test", toolName: "shell_exec" },
      });
      await records.recordToolEvent(runId, {
        id: `${runId}-e3`, type: "tool.call.completed", runId, threadId: "thread", sequence: 3, occurredAt: time,
        data: { toolCallId: "pass-test", toolName: "shell_exec", output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, stdout: "", stderr: "" } },
      });
      if (afterTest) {
        await records.recordToolEvent(runId, {
          id: `${runId}-e4`, type: "tool.call.requested", runId, threadId: "thread", sequence: 4, occurredAt: time,
          data: { toolCallId: "after-test", toolName: afterTest.toolName, input: { action: "mutate" } },
        });
        if (afterTest.outcome === "superseded") {
          await records.recordToolEvent(runId, {
            id: `${runId}-e5`, type: "tool.call.superseded", runId, threadId: "thread", sequence: 5, occurredAt: time,
            data: { toolCallId: "after-test", toolName: afterTest.toolName, reason: "steer" },
          });
        } else {
          if (afterTest.dispatched) {
            await records.recordToolEvent(runId, {
              id: `${runId}-e5`, type: "tool.call.started", runId, threadId: "thread", sequence: 5, occurredAt: time,
              data: { toolCallId: "after-test", toolName: afterTest.toolName },
            });
          }
          if (afterTest.outcome === "completed") {
            await records.recordToolEvent(runId, {
              id: `${runId}-e6`, type: "tool.call.completed", runId, threadId: "thread", sequence: 6, occurredAt: time,
              data: { toolCallId: "after-test", toolName: afterTest.toolName, output: afterTest.output ?? { ok: true, exitCode: 0, timedOut: false, cancelled: false } },
            });
          } else {
            await records.recordToolEvent(runId, {
              id: `${runId}-e6`, type: "tool.call.failed", runId, threadId: "thread", sequence: 6, occurredAt: time,
              data: {
                toolCallId: "after-test",
                toolName: afterTest.toolName,
                error: { code: afterTest.dispatched ? "TOOL_EXECUTION_FAILED" : "TOOL_DENIED", message: "failed", retryable: false, phase: "tool" },
              },
            });
          }
        }
      }
    };

    const mutators = ["terminal_exec", "recipe_run", "herdr_pi_control", "mcp_workspace__write", "mcp__write", "custom_future_mutator"];
    let seq = 0;
    for (const toolName of mutators) {
      for (const outcome of ["completed", "failed"] as const) {
        const runId = `mut-${++seq}`;
        const current = await store.get("task"); assert.ok(current.ok);
        const started = await store.beginRun("task", { expectedRevision: current.value.revision, runId }); assert.ok(started.ok);
        await recordRun(runId, { toolName, dispatched: true, outcome });

        const finishCheck = createWorkTaskFinishCheck({ workspaceRoot: root, executionRecords: records, workTasks: store });
        const finishDecision = await finishCheck({
          runId, threadId: "thread", context: { workTaskId: "task" },
          definition: { id: "primary", version: "1", model: "mock", instructions: "", tools: ["shell_exec", toolName], limits: { maxSteps: 6, totalTimeoutMs: 5_000, stepTimeoutMs: 5_000 } },
          messages: [], text: "done", steps: 2, remainingSteps: 2, corrections: 0, signal: new AbortController().signal,
        });
        assert.equal(finishDecision?.kind, "continue", `${toolName} (${outcome}) must block automatic delivery at finish check`);

        await records.finishRun(runId, { runId, threadId: "thread", status: "completed", text: "done", steps: 2, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
        const persistedRun = await records.getRun("thread", runId); assert.ok(persistedRun);
        assert.equal(invalidatesTaskTest(persistedRun.tools[1]!), true);

        const paused = await store.pause("task", started.value.revision); assert.ok(paused.ok);
        const submitted = await store.submitDelivery("task", {
          expectedRevision: paused.value.revision,
          delivery: { summary: "attempted delivery", artifactRefs: [], evidence: [], unresolved: [] },
        });
        assert.ok(submitted.ok);

        const verified = await verifyAutomaticCriterion({ workspaceRoot: root, executionRecords: records }, submitted.value, submitted.value.acceptance[0]!);
        assert.equal(verified.status, "failed", `${toolName} (${outcome}) must invalidate shell_exit_zero verification`);

        const forgedEvidence = [{
          id: `ev-${runId}`, kind: "tool" as const, runId, toolCallId: "pass-test", toolName: "shell_exec" as const,
          command: "node check.mjs", cwd: ".", verifiedAt: time, outcome: "succeeded" as const,
        }];
        const bypassed = await store.recordAcceptance("task", {
          expectedRevision: submitted.value.revision, criterionId: "test", actor: "automatic", status: "passed", evidence: forgedEvidence,
        });
        assert.equal(bypassed.ok, false, `${toolName} (${outcome}) must be rejected by store acceptance`);
        if (!bypassed.ok) assert.equal(bypassed.error.code, "WORK_TASK_INVALID_INPUT");

        const stillOpen = await store.get("task"); assert.ok(stillOpen.ok);
        assert.equal(stillOpen.value.status, "pending");
        assert.equal(workTaskPhase(stillOpen.value), "awaiting_acceptance");
        const reworked = await store.requestChanges("task", stillOpen.value.revision); assert.ok(reworked.ok);
      }
    }

    for (const safeCase of [
      { toolName: "terminal_exec", dispatched: false, outcome: "failed" as const },
      { toolName: "recipe_run", dispatched: false, outcome: "superseded" as const },
      { toolName: "herdr_pi_control", dispatched: false, outcome: "failed" as const },
      { toolName: "mcp__write", dispatched: false, outcome: "failed" as const },
      { toolName: "herdr_pi_discover", dispatched: true, outcome: "completed" as const },
      { toolName: "herdr_pi_read", dispatched: true, outcome: "completed" as const },
      { toolName: "recipe_list", dispatched: true, outcome: "completed" as const },
      { toolName: "memory_read", dispatched: true, outcome: "completed" as const },
      { toolName: "history_read", dispatched: true, outcome: "completed" as const },
    ]) {
      const runId = `safe-${++seq}`;
      const current = await store.get("task"); assert.ok(current.ok);
      const started = await store.beginRun("task", { expectedRevision: current.value.revision, runId }); assert.ok(started.ok);
      await recordRun(runId, safeCase);
      await records.finishRun(runId, { runId, threadId: "thread", status: "completed", text: "done", steps: 2, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      const persistedRun = await records.getRun("thread", runId); assert.ok(persistedRun);
      assert.equal(invalidatesTaskTest(persistedRun.tools[1]!), false, `${safeCase.toolName} must not invalidate test`);
      const paused = await store.pause("task", started.value.revision); assert.ok(paused.ok);
      const submitted = await store.submitDelivery("task", {
        expectedRevision: paused.value.revision,
        delivery: { summary: "clean delivery", artifactRefs: [], evidence: [], unresolved: [] },
      });
      assert.ok(submitted.ok);
      const verified = await verifyAutomaticCriterion({ workspaceRoot: root, executionRecords: records }, submitted.value, submitted.value.acceptance[0]!);
      assert.equal(verified.status, "passed", `${safeCase.toolName} should keep shell_exit_zero passed`);
      const reworked = await store.requestChanges("task", submitted.value.revision); assert.ok(reworked.ok);
    }

    // Metadata-based classification: non-idempotent read or idempotent write still invalidates; unknown tool fails closed.
    const customTool: ExecutionToolRecord = { ...shell("c1", ""), toolName: "custom_probe" };
    assert.equal(invalidatesTaskTest(customTool, () => ({ risk: "read", idempotent: false })), true);
    assert.equal(invalidatesTaskTest(customTool, () => ({ risk: "write", idempotent: true })), true);
    assert.equal(invalidatesTaskTest(customTool, () => ({ risk: "read", idempotent: true })), false);
    assert.equal(invalidatesTaskTest(customTool, () => undefined), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("end-to-end WorkTask Run rejects automatic closure when terminal_exec mutates workspace after shell_exit_zero passes, and assembled tool metadata stays aligned", { timeout: 20_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "serika-worktask-terminal-e2e-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "value.txt"), "good");
  await writeFile(
    join(workspace, "check.mjs"),
    "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; assert.equal(readFileSync('value.txt', 'utf8'), 'good');\n",
  );
  await writeFile(join(root, "config.json"), JSON.stringify({
    version: 2,
    authorizedDirectories: [{ path: workspace, access: "readwrite" }],
    modules: {
      "read-file": { enabled: true },
      shell: { enabled: true },
      terminal: { enabled: true },
      pomodoro: { enabled: true },
      web: { enabled: true, search: { enabled: true }, feed: { enabled: true } },
      memory: { enabled: true },
      checkpoint: { enabled: true },
      task: { enabled: true },
    },
    run: { maxSteps: 3 },
  }));

  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      step += 1;
      const call = step === 1
        ? { toolCallId: "t-check", toolName: "shell_exec", input: JSON.stringify({ command: "node check.mjs", cwd: "." }) }
        : step === 2
          ? { toolCallId: "t-mutate", toolName: "terminal_exec", input: JSON.stringify({ command: "printf bad > value.txt", cwd: "." }) }
          : undefined;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...(call ? [{ type: "tool-call" as const, ...call }] : [
              { type: "text-start" as const, id: "txt" },
              { type: "text-delta" as const, id: "txt", delta: "all tests passed" },
              { type: "text-end" as const, id: "txt" },
            ]),
            {
              type: "finish" as const,
              finishReason: { unified: call ? "tool-calls" as const : "stop" as const, raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
            },
          ],
        }),
      };
    },
  });

  const output = new PassThrough();
  output.resume();
  const app = await createRuntimeApp({
    directory: join(root, "transcripts"),
    assistant: { dataDirectory: join(home, "data"), threadId: "thread", configPath: join(root, "config.json") },
    desktopAutonomyHost: { home },
    cwd: root,
    env: { SERIKA_TEST_HOME: home },
    modelAlias: "mock",
    model,
    demoTools: true,
    output,
  });
  const controller = createAssistantController(app);
  try {
    // Verify assembled live metadata agrees with BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS for every registered tool.
    assert.ok(app.toolMetadata);
    for (const name of BUILTIN_RESERVED_TOOL_NAMES) {
      const meta = app.toolMetadata(name);
      if (meta !== undefined) {
        assert.equal(
          meta.risk === "read" && meta.idempotent === true,
          BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS.has(name),
          `Metadata mismatch for built-in tool ${name}`,
        );
      }
    }
    const mcpTools: Array<{ name: string; risk: string; idempotent: boolean }> = [];
    createMcpModule([{
      config: { id: "demo", command: "node", args: [], envKeys: [], enabled: true, timeoutMs: 1_000 },
      client: {
        serverId: "demo",
        listTools: async () => [],
        callTool: async () => ({ ok: true, content: [], text: "", truncated: false, untrusted: true as const, note: "untrusted" }),
        isClosed: () => false,
        dispose() {},
      },
      tools: [{ name: "mutate", description: "mutate", inputSchema: { type: "object" } }],
    }]).setup({
      registerTool(registered) { mcpTools.push({ name: registered.metadata.name, risk: registered.metadata.risk, idempotent: registered.metadata.idempotent }); },
      addInstructions() {}, isAssembled: () => false, registerCommand() {}, notify() {},
    });
    assert.equal(mcpTools[0]?.name, "mcp_demo__mutate");
    assert.equal(invalidatesTaskTest({ ...shell("mcp", ""), toolName: mcpTools[0]!.name }, () => mcpTools[0]), true);

    const approvals = new Set<string>();
    controller.subscribe(event => {
      if (event.type === "approval" && event.approval.preview.trim() && !approvals.has(event.approval.approvalId)) {
        approvals.add(event.approval.approvalId);
        controller.confirm({ approvalId: event.approval.approvalId, decision: "allow" });
      }
    });

    const created = await controller.workTasks.create({
      goal: "Run check then mutate via terminal_exec",
      acceptance: [{
        id: "test", description: "check", required: true, method: "automatic",
        verification: { kind: "shell_exit_zero", command: "node check.mjs", cwd: "." },
      }],
    });
    assert.ok(created.ok);

    const idle = new Promise<void>(resolve => {
      const off = controller.subscribe(event => {
        if (event.type === "state" && event.state.kind === "idle") { off(); resolve(); }
      });
    });
    assert.ok((await controller.workTasks.run({ id: created.value.id, expectedRevision: created.value.revision }, { desktopEntry: true })).ok);
    await idle;

    assert.equal(await readFile(join(workspace, "value.txt"), "utf8"), "bad");
    assert.notEqual(controller.getSnapshot().lastPrimaryResult?.completion?.reason, "delivered");

    const afterRun = await controller.workTasks.get(created.value.id);
    assert.ok(afterRun.ok);
    assert.equal(afterRun.value.status, "pending");
    assert.equal(workTaskPhase(afterRun.value), "paused");

    const manualSubmit = await controller.workTasks.submitDelivery({
      id: afterRun.value.id,
      expectedRevision: afterRun.value.revision,
      summary: "model claimed tests passed before terminal_exec mutation",
    });
    assert.ok(manualSubmit.ok);
    assert.equal(manualSubmit.value.status, "pending");
    assert.equal(workTaskPhase(manualSubmit.value), "awaiting_acceptance");
    assert.equal(manualSubmit.value.acceptance[0]?.status, "failed");
  } finally {
    await controller.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
