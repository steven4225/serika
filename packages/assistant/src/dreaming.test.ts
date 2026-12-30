import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { DefaultAgentRuntime, InMemoryAgentCatalog, InMemoryAgentStore, JsonlAgentStore, type BeforeToolExecute } from "@serika/core";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { createRuntimeApp, type RuntimeApp } from "./app.js";
import { createAssistantController, type AssistantController } from "./assistant-controller.js";
import { scheduleRegisteredSkill } from "./automation-scheduling.js";
import { DirectoryAccess } from "./directory-access.js";
import { createDreamingRunner } from "./dreaming-runner.js";
import { createDreamingService, isExperienceProcessed, rollbackDreamingToV2, validateDreamingDocument, type DreamingBatch, type DreamingResult } from "./dreaming.js";
import { createThreadBackground } from "./thread-background.js";
import type { ContextCompactor } from "./context-compactor.js";
import type { MemoryExtraction } from "./memory-extraction.js";
import { createExecutionRecordStore, type ExecutionRecordStore, type ExecutionRunRecord } from "./execution-record-store.js";
import { createMemoryStore } from "./memory-v7-store.js";
import type { MemoryEntry, ScopedMemoryStore } from "./memory-types.js";
import { createModuleHost, type ToolPermissionFacts } from "./module-host.js";
import { createReadFileModule } from "./modules/read-file-module.js";
import { createRecipeModule } from "./modules/recipe-module.js";
import { createTodoistModule } from "./modules/todoist-module.js";
import { RecipeError, recipeHash, RecipeStore } from "./recipe-store.js";
import { latestOccurrence, nextOccurrence } from "./recurrence.js";
import { formatOnceWhen, formatReminderConfirmation, reminderConfirmation, reminderConfirmationText, reminderReadback, reminderWhen } from "./reminder-speech.js";
import { loadScheduledSkillAutomation, prepareScheduledSkillTask } from "./scheduled-skill.js";
import { createBuiltinSkill, loadSkillPackages, SKILL_INSTRUCTIONS_MAX_BYTES, SKILL_PACKAGE_MAX_COUNT, skillAgentDefinition } from "./skill-catalog.js";
import { arrangementSettlement } from "./task-lifecycle.js";
import { createTaskStore, validateTaskArrangement, type TaskRecord } from "./task-store.js";
import { createTaskWorkerAgent } from "./task-worker-entry.js";
import { runTaskWorker } from "./task-worker.js";
import { todoistPlanSaveInstructions } from "./todoist-plan-save-instructions.js";
import { createToolConfirmation } from "./tool-confirmation.js";
import type { WorkTask, WorkTaskStore } from "./work-task-store.js";

const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function makeDir(prefix = "serika-dream-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
const sig = () => new AbortController().signal;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const streamOf = (call?: { name: string; id: string; input: unknown }, text = "完成。") => ({ stream: simulateReadableStream({ chunks: [
  { type: "stream-start" as const, warnings: [] },
  ...(call ? [{ type: "tool-call" as const, toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input) }] : [{ type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" }]),
  { type: "finish" as const, finishReason: { unified: call ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
] }) });
async function settle(controller: AssistantController, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (controller.getSnapshot().state.kind !== "idle") {
    assert.ok(Date.now() < deadline, "Controller did not settle");
    await delay(5);
  }
}

describe("host-managed dreaming experience skills", () => {
  function okVal<T>(r: DreamingResult<T>): T { assert.ok(r.ok, r.ok ? "" : r.error.message); return r.value; }
  async function dreamFixture() {
    const root = await makeDir("serika-dreaming-");
    const tasks: WorkTask[] = []; const runs = new Map<string, ExecutionRunRecord>();
    const add = (id: string) => {
      const runId = `run-${id}`, stamp = "2026-10-01T00:00:00.000Z";
      tasks.push({ id, revision: 5, threadId: `th-${id}`, goal: "整理项目复盘", constraints: [], kind: "work", status: "completed", effectReviewRequired: false, acceptanceOpen: false, runIds: [runId], reconciliations: [], createdAt: stamp, updatedAt: stamp,
        acceptance: [{ id: "q", description: "简明", method: "human", verification: { kind: "human" }, required: true, status: "passed", evidenceRefs: [`h-${id}`], note: "ok" }],
        delivery: { summary: "先结论再步骤", artifactRefs: [], evidence: [{ id: `h-${id}`, kind: "human", criterionId: "q", acceptedAt: stamp }], unresolved: [] } });
      runs.set(runId, { runId, threadId: `th-${id}`, workTaskId: id, phase: "primary", status: "completed", startedAt: stamp, finishedAt: stamp, resultTextPreview: "done", resultTextTruncated: false, errorPreview: null, tools: [] });
    };
    add("ta"); add("tb");
    const workTasks = { list: async () => ({ ok: true, value: structuredClone(tasks) }), get: async (id: string) => { const t = tasks.find((x) => x.id === id); return t ? { ok: true, value: structuredClone(t) } : { ok: false, error: { code: "WORK_TASK_NOT_FOUND", message: "missing" } }; } } as WorkTaskStore;
    const executionRecords: Pick<ExecutionRecordStore, "getRun"> = { getRun: async (_t, id) => structuredClone(runs.get(id) ?? null) };
    const filePath = join(root, ".runloom/dreaming.json");
    const service = createDreamingService({ filePath, workTasks, executionRecords });
    return { root, filePath, tasks, runs, add, service, workTasks, executionRecords, reopen: () => createDreamingService({ filePath, workTasks, executionRecords }) };
  }
  const resp = (batch: DreamingBatch, extra: Record<string, unknown> = {}) => JSON.stringify({ skills: [{ key: "recap", title: "项目复盘", description: "复盘用", recallTerms: ["复盘"], instructions: "先结论再列两条可执行步骤。", sourceTaskIds: batch.experiences.map((e) => e.source.taskId), ...extra }] });

  it("learns without creating on read, replays, preserves uncertain dir sync commit, and enforces human acceptance & bounds", async (t) => {
    const f = await dreamFixture();
    assert.equal(okVal(await f.service.overview()).pendingExperiences, 2);
    await assert.rejects(readFile(f.filePath), { code: "ENOENT" });
    const batch = okVal(await f.service.prepare()); assert.ok(batch);
    assert.deepEqual(batch.message.metadata, { source: "dreaming", memoryConsolidation: "exclude" });

    // Invalid/fabricated/cancelled batches never consume
    assert.equal((await f.service.commit(batch, "bad json")).ok, false);
    assert.equal((await f.service.commit(batch, resp(batch, { sourceTaskIds: ["ta", "invented"] }))).ok, false);
    const ac = new AbortController(); ac.abort(new Error("yield"));
    await assert.rejects(f.service.commit(batch, resp(batch), ac.signal), /yield/);
    assert.equal(okVal(await f.service.overview()).processedExperiences, 0);

    // Uncertain commit on post-rename directory sync failure, then idempotent replay
    const probe = await open(join(f.root, "probe"), "w"), proto = Object.getPrototypeOf(probe), orig = proto.sync;
    await probe.close();
    const fg = new AbortController();
    const injected = t.mock.method(proto, "sync", async function (this: typeof probe) {
      if ((await this.stat()).isDirectory()) { fg.abort(new Error("fg")); throw new Error("dir sync fault"); }
      return orig.call(this);
    });
    const unc = await f.service.commit(batch, resp(batch), fg.signal);
    injected.mock.restore();
    assert.equal(!unc.ok && unc.error.code, "DREAMING_COMMIT_UNCERTAIN");
    assert.equal(okVal(await f.service.commit(batch, resp(batch))).replayed, true);
    assert.equal(okVal(await f.service.index()).length, 1);

    // Archive survives receipt pruning; withdrawing live acceptance suppresses skill
    const id = okVal(await f.service.overview()).skills[0]!.id;
    f.runs.clear();
    assert.equal(okVal(await f.reopen().index()).length, 1);
    f.tasks[0]!.revision++; f.tasks[0]!.acceptance[0]!.status = "not_run";
    assert.deepEqual(okVal(await f.reopen().index()), []);
    assert.equal(okVal(await f.reopen().overview()).skills[0]!.needsReview, true);
    assert.equal((await f.reopen().change({ id, expectedRevision: 1, action: "enable" })).ok, false);

    // Rejects corrupt file, mixed memory revisions, and instruction/tool escalation
    await writeFile(f.filePath, "{bad");
    assert.equal((await f.reopen().overview()).ok, false);

    const fm = await dreamFixture();
    let mem: MemoryEntry = { id: "m1", revision: 1, text: "pref", enabled: true, status: "active" };
    for (const r of fm.runs.values()) r.memoryReferences = [{ id: mem.id, revision: 1 }];
    const ms = createDreamingService({ filePath: fm.filePath, workTasks: fm.workTasks, executionRecords: fm.executionRecords, memoryStore: { get: async () => ({ ok: true, entry: structuredClone(mem) }) } as unknown as ScopedMemoryStore });
    const bm = okVal(await ms.prepare()); assert.ok(bm);
    assert.equal((await ms.commit(bm, resp(bm, { tools: ["shell_exec"] }))).ok, false);
    assert.equal((await ms.commit(bm, resp(bm, { instructions: "x".repeat(3073) }))).ok, false);
    const sid = okVal(await ms.commit(bm, resp(bm))).skillIds[0]!;
    mem = { ...mem, revision: 2, enabled: false };
    assert.deepEqual(okVal(await ms.index()), []);
    assert.equal((await ms.change({ id: sid, expectedRevision: 1, action: "enable" })).ok, false);
    // Serialized reflection commits
    const fs = await dreamFixture(), other = fs.reopen();
    const [b1, b2] = [okVal(await fs.service.prepare())!, okVal(await other.prepare())!];
    const both = await Promise.all([fs.service.commit(b1, resp(b1)), other.commit(b2, resp(b2))]);
    assert.equal(both.filter((r) => r.ok && r.value.replayed).length, 1);
  });

  it("handles CAS disable/restore when history is full and rejects defective experiences", async () => {
    const f = await dreamFixture();
    const first = okVal(await f.service.prepare())!;
    const id = okVal(await f.service.commit(first, resp(first))).skillIds[0]!;
    for (let i = 1; i <= 8; i++) {
      f.add(`v${i}a`); f.add(`v${i}b`);
      const b = okVal(await f.service.prepare())!;
      okVal(await f.service.commit(b, resp(b, { instructions: `第${i}版` })));
    }
    const dis = okVal(await f.service.change({ id, expectedRevision: 9, action: "disable" }));
    assert.equal(dis.enabled, false); assert.equal(dis.versions.length, 8);
    assert.equal((await f.service.change({ id, expectedRevision: 9, action: "enable" })).ok, false);

    const fd = await dreamFixture();
    fd.runs.get("run-ta")!.tools.push({ toolCallId: "u", toolName: "write_file", status: "unknown", requestedAt: "2026-10-01T00:00:00.000Z", startedAt: "2026-10-01T00:00:00.000Z", finishedAt: null, inputPreview: "{}", inputTruncated: false, resultPreview: null, resultTruncated: false, errorPreview: null, shell: null });
    assert.equal(okVal(await fd.service.overview()).pendingExperiences, 1);
    assert.equal(okVal(await fd.service.prepare()), null);
  });

  it("upgrades v2 store to v3 losslessly with .v2.bak backup, rejects v1, and rolls back cleanly", async () => {
    const f = await dreamFixture();
    const initial = okVal(await f.service.prepare())!;
    const legacyHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const legacyProcessed = initial.experiences.map((e) => legacyHash(e.source));
    const legacyFp = legacyHash(initial.experiences.map((e) => e.source));
    const v2Doc = {
      version: 2,
      skills: [{
        id: "learned-v2", key: "recap-v2", revision: 1, title: "旧复盘", description: "旧方法",
        recallTerms: ["复盘"], instructions: "先结论再步骤。",
        sources: initial.experiences.map((e) => e.source), memoryDependencies: [],
        createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
        enabled: true, needsReview: false, versions: [],
      }],
      processed: legacyProcessed,
      batches: [{ fingerprint: legacyFp, skillIds: ["learned-v2"] }],
      archive: [],
    };
    await mkdir(join(f.root, ".runloom"), { recursive: true });
    await writeFile(f.filePath, JSON.stringify(v2Doc));
    assert.equal(await rollbackDreamingToV2(f.filePath), false);

    // v2 reads cleanly in-memory, rejects v1 and unknown versions
    assert.throws(() => validateDreamingDocument({ version: 1, skills: [], processed: [], batches: [] }), /Unsupported/);
    assert.throws(() => validateDreamingDocument({ version: 4, skills: [], processed: [], batches: [], archive: [], failedBatches: [] }), /Unsupported/);
    const upgradedMem = validateDreamingDocument(v2Doc);
    assert.equal(upgradedMem.version, 3);
    assert.deepEqual(upgradedMem.failedBatches, []);
    assert.equal(isExperienceProcessed(upgradedMem, initial.experiences[0]!.source), true);

    // Already-processed v2 experiences are NEVER re-prepared
    const reopened = f.reopen();
    assert.equal(okVal(await reopened.overview()).pendingExperiences, 0);
    assert.equal(okVal(await reopened.prepare()), null);

    // First write creates .v2.bak (0o600) and upgrades file on disk to v3
    const changed = okVal(await reopened.change({ id: "learned-v2", expectedRevision: 1, action: "disable" }));
    assert.equal(changed.enabled, false);
    const onDisk = JSON.parse(await readFile(f.filePath, "utf8")) as { version: number; failedBatches: unknown[] };
    assert.equal(onDisk.version, 3);
    assert.deepEqual(onDisk.failedBatches, []);
    const bakRaw = await readFile(`${f.filePath}.v2.bak`, "utf8");
    assert.deepEqual(JSON.parse(bakRaw), v2Doc);
    if (process.platform !== "win32") {
      assert.equal((await stat(`${f.filePath}.v2.bak`)).mode & 0o777, 0o600);
    }

    // Rollback restores exact v2 bytes
    assert.equal(await rollbackDreamingToV2(f.filePath), true);
    assert.deepEqual(JSON.parse(await readFile(f.filePath, "utf8")), v2Doc);

    // Adversarial: symlink backup refused
    const symRoot = await makeDir("serika-dream-sym-");
    const symTarget = join(symRoot, "dreaming.json");
    await writeFile(symTarget, JSON.stringify({ ...v2Doc, version: 3, failedBatches: [] }));
    await writeFile(join(symRoot, "evil.json"), JSON.stringify(v2Doc));
    await symlink(join(symRoot, "evil.json"), `${symTarget}.v2.bak`);
    await assert.rejects(rollbackDreamingToV2(symTarget), /Symbolic links/);

    // Adversarial: corrupt backup refused without clobbering v3 file
    await rm(`${symTarget}.v2.bak`, { force: true });
    await writeFile(`${symTarget}.v2.bak`, "{not-json");
    await assert.rejects(rollbackDreamingToV2(symTarget), /not valid JSON/);
  });

  it("seals batch after 2 consecutive failures, unseals on new task, and rejects forged batches", async () => {
    const f = await dreamFixture();
    const b1 = okVal(await f.service.prepare())!;
    assert.match(b1.fingerprint, /^jcs-sha256:v1:[0-9a-f]{64}$/);

    // Forged batch rejected by recordFailure
    const forged: DreamingBatch = { ...b1, fingerprint: `jcs-sha256:v1:${"a".repeat(64)}` };
    const forgedRes = await f.service.recordFailure(forged, "FORGED");
    assert.equal(forgedRes.ok, false);
    if (!forgedRes.ok) assert.equal(forgedRes.error.code, "DREAMING_BATCH_INVALID");

    // First failure does not seal
    let calls = 0;
    const runner = createDreamingRunner({
      service: f.service,
      enabled: true,
      budget: { enabled: true, contextWindowTokens: 200_000, maxOutputTokens: 4_096, safetyMarginTokens: 8_192, keepRecentTokens: 8_192, summaryMaxOutputTokens: 2_048 },
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          calls += 1;
          return { content: [{ type: "text", text: calls <= 2 ? "not-json" : resp(okVal(await f.service.prepare())!) }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } }, warnings: [] };
        },
      }),
    });
    assert.equal((await runner.runOnce()).ok, false);
    assert.equal((await runner.runOnce()).ok, false);
    assert.equal(calls, 2);

    // 3rd attempt sees sealed fingerprint and skips without calling model
    const third = await runner.runOnce();
    assert.equal(third.ok, true);
    if (third.ok) assert.equal(third.value.skipped, true);
    assert.equal(calls, 2);
    assert.equal(okVal(await f.service.prepare()), null);

    // Adding a new accepted task produces a new jcs-sha256:v1 fingerprint and succeeds
    f.add("tc");
    const freshBatch = okVal(await f.service.prepare())!;
    assert.notEqual(freshBatch.fingerprint, b1.fingerprint);
    assert.match(freshBatch.fingerprint, /^jcs-sha256:v1:[0-9a-f]{64}$/);
    const unsealed = await runner.runOnce();
    assert.equal(unsealed.ok, true);
    if (unsealed.ok) {
      assert.equal(unsealed.value.skipped, false);
      assert.equal(unsealed.value.skillIds.length, 1);
    }
    assert.equal(calls, 3);
    const saved = JSON.parse(await readFile(f.filePath, "utf8")) as { failedBatches: { fingerprint: string; failures: number }[] };
    assert.equal(saved.failedBatches.some((x) => x.fingerprint === b1.fingerprint && x.failures === 2), true);
  });

  it("serializes ThreadBackground idle pipeline and preempts dreaming without calling recordFailure", async () => {
    const f = await dreamFixture();
    const events: string[] = [];
    let overlap = false;
    let active: string | null = null;
    const enter = (name: string) => { if (active !== null) overlap = true; active = name; events.push(`${name}:start`); };
    const exit = (name: string) => { if (active === name) active = null; events.push(`${name}:end`); };

    let compPending = true;
    const compactor = {
      get pending() { return compPending; },
      runPending: async () => { enter("compaction"); await delay(15); compPending = false; exit("compaction"); },
      pause: async () => {},
      close: async () => {},
    } as unknown as ContextCompactor;

    const extListeners = new Set<() => void>();
    let extRunning = false;
    let extTimer: ReturnType<typeof setTimeout> | undefined;
    const extraction = {
      idle: () => {
        if (extRunning) return;
        extRunning = true;
        enter("extraction");
        extTimer = setTimeout(() => { extRunning = false; exit("extraction"); for (const l of extListeners) l(); }, 20);
      },
      pause: async () => { clearTimeout(extTimer); extRunning = false; if (active === "extraction") active = null; },
      close: async () => { clearTimeout(extTimer); extRunning = false; if (active === "extraction") active = null; },
      subscribe: (l: () => void) => { extListeners.add(l); return () => extListeners.delete(l); },
      diagnostics: () => ({ running: extRunning }),
    } as unknown as MemoryExtraction;

    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        enter("dreaming");
        await delay(10);
        const batch = okVal(await f.service.prepare())!;
        exit("dreaming");
        return { content: [{ type: "text", text: resp(batch) }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } }, warnings: [] };
      },
    });
    const runner = createDreamingRunner({
      service: f.service, enabled: true, model,
      budget: { enabled: true, contextWindowTokens: 200_000, maxOutputTokens: 4_096, safetyMarginTokens: 8_192, keepRecentTokens: 8_192, summaryMaxOutputTokens: 2_048 },
    });
    const bg = createThreadBackground(compactor, extraction, runner);
    bg.idle();
    const deadline = Date.now() + 5_000;
    while (okVal(await f.service.overview()).skills.length === 0 && Date.now() < deadline) await delay(10);
    await bg.close();
    assert.equal(overlap, false);
    assert.deepEqual(events, ["compaction:start", "compaction:end", "extraction:start", "extraction:end", "dreaming:start", "dreaming:end"]);

    // Preemption during in-flight dreaming must NOT call recordFailure
    const fp = await dreamFixture();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    let recordFailureCalls = 0;
    const wrapped: typeof fp.service = {
      ...fp.service,
      recordFailure: async (...args) => { recordFailureCalls += 1; return fp.service.recordFailure(...args); },
    };
    const slowRunner = createDreamingRunner({
      service: wrapped, enabled: true,
      budget: { enabled: true, contextWindowTokens: 200_000, maxOutputTokens: 4_096, safetyMarginTokens: 8_192, keepRecentTokens: 8_192, summaryMaxOutputTokens: 2_048 },
      model: new MockLanguageModelV3({
        doGenerate: async ({ abortSignal }) => {
          startedResolve();
          await new Promise<void>((_resolve, reject) => {
            abortSignal?.addEventListener("abort", () => reject(abortSignal.reason ?? new Error("aborted")), { once: true });
          });
          throw new Error("unreachable");
        },
      }),
    });
    const slowBg = createThreadBackground(undefined, undefined, slowRunner);
    slowBg.idle();
    await started;
    await slowBg.pause();
    await slowBg.close();
    assert.equal(recordFailureCalls, 0);
    await assert.rejects(readFile(fp.filePath), { code: "ENOENT" });
  });

  it("enforces 32K vs 200K context window budgets without crashing or failing batches", async () => {
    const f = await dreamFixture();
    f.tasks[0]!.delivery!.summary = "复盘总结".repeat(120);
    f.tasks[1]!.delivery!.summary = "步骤说明".repeat(120);
    let modelCalls = 0;
    const makeRunner = (contextWindowTokens: number) => createDreamingRunner({
      service: f.service, enabled: true,
      budget: { enabled: true, contextWindowTokens, maxOutputTokens: 4_096, safetyMarginTokens: 2_048, keepRecentTokens: 4_096, summaryMaxOutputTokens: 2_048 },
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          modelCalls += 1;
          const batch = okVal(await f.service.prepare())!;
          return { content: [{ type: "text", text: resp(batch) }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } }, warnings: [] };
        },
      }),
    });

    // Tight 32K budget where reserved output leaves insufficient room -> skips cleanly with 0 model calls
    const tight32k = createDreamingRunner({
      service: f.service, enabled: true,
      budget: { enabled: true, contextWindowTokens: 32_768, maxOutputTokens: 20_000, safetyMarginTokens: 10_000, keepRecentTokens: 1_024, summaryMaxOutputTokens: 2_000 },
      model: new MockLanguageModelV3({
        doGenerate: async () => { modelCalls += 1; throw new Error("should not call model at oversized 32K"); },
      }),
    });
    const skipped = await tight32k.runOnce();
    assert.equal(skipped.ok, true);
    if (skipped.ok) assert.equal(skipped.value.skipped, true);
    assert.equal(modelCalls, 0);

    // 200K budget succeeds cleanly
    const wide = makeRunner(200_000);
    const learned = await wide.runOnce();
    assert.equal(learned.ok, true);
    if (learned.ok) {
      assert.equal(learned.value.skipped, false);
      assert.equal(learned.value.skillIds.length, 1);
    }
    assert.equal(modelCalls, 1);

    // Pre-aborted signal returns DREAMING_CANCELLED without calling model or recordFailure
    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    const cancelRes = await wide.runOnce(preAborted.signal);
    assert.equal(cancelRes.ok, false);
    if (!cancelRes.ok) assert.equal(cancelRes.error.code, "DREAMING_CANCELLED");
    assert.equal(modelCalls, 1);
  });

  it("wires dreamingEnabled in createRuntimeApp and enforces disabled/enabled/preempted controller controls", async () => {
    const root = await makeDir("serika-dream-app-"), ws = join(root, "ws");
    await mkdir(ws);
    const cfg = join(root, "config.json");
    const model = new MockLanguageModelV3({ doStream: async () => streamOf() });

    // Disabled via automation.dreaming.enabled: false
    await writeFile(cfg, JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: ws, access: "readwrite" }],
      modules: { task: { enabled: true } },
      automation: { dreaming: { enabled: false } },
    }));
    const disabledApp = await createRuntimeApp({
      directory: join(root, "tr-off"),
      assistant: { dataDirectory: join(ws, ".runloom"), threadId: "t-off", configPath: cfg },
      modelAlias: "s", model, env: {}, cwd: root, output: new PassThrough().resume(),
    });
    const disabledCtrl = createAssistantController(disabledApp);
    try {
      assert.equal(disabledApp.dreamingEnabled, false);
      const ov = await disabledCtrl.dreaming.getOverview();
      assert.equal(ov.ok, true);
      if (ov.ok) assert.equal(ov.value.enabled, false);
      const d = await disabledCtrl.dreaming.dream();
      assert.equal(d.ok, false);
      if (!d.ok) assert.equal(d.error.code, "DREAMING_DISABLED");
    } finally { await disabledCtrl.shutdown(); }

    // Default enabled when omitted
    await writeFile(cfg, JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: ws, access: "readwrite" }],
      modules: { task: { enabled: true } },
    }));
    const enabledApp = await createRuntimeApp({
      directory: join(root, "tr-on"),
      assistant: { dataDirectory: join(ws, ".runloom"), threadId: "t-on", configPath: cfg },
      modelAlias: "s", model, env: {}, cwd: root, output: new PassThrough().resume(),
    });
    const enabledCtrl = createAssistantController(enabledApp);
    try {
      assert.equal(enabledApp.dreamingEnabled, true);
      const ov = await enabledCtrl.dreaming.getOverview();
      assert.equal(ov.ok, true);
      if (ov.ok) assert.equal(ov.value.enabled, true);
      const d = await enabledCtrl.dreaming.dream();
      assert.equal(d.ok, true);
      if (d.ok) assert.equal(d.value.runId, "skipped");
    } finally { await enabledCtrl.shutdown(); }

    // Immediate pause before extraction runs never invokes dreaming
    let dreamingCalled = false;
    const fakeExt = {
      idle: () => {},
      pause: async () => {},
      close: async () => {},
      subscribe: () => () => {},
      diagnostics: () => ({ running: true }),
    } as unknown as MemoryExtraction;
    const fakeRunner = {
      runOnce: async () => { dreamingCalled = true; return { ok: true as const, value: { skillIds: [], skipped: true } }; },
      idle: () => {},
      pause: async () => {},
      close: async () => {},
    };
    const bg = createThreadBackground(undefined, fakeExt, fakeRunner);
    bg.idle();
    await bg.pause();
    await bg.close();
    assert.equal(dreamingCalled, false);
  });
});

describe("recipe store & end-to-end acceptance", () => {
  const def = { id: "summary", description: "Summary", command: "printf summary", cwd: "." };
  const proof = { threadId: "t", runId: "r", toolCallId: "c" };

  it("serializes CAS, fails closed on symlink/tamper/corrupt/sync faults, and never remembers recipe cards", async (t) => {
    const root = await makeDir("serika-rec-"), ws = join(root, "ws"); await mkdir(ws);
    const file = join(ws, ".runloom/recipes.json");
    const store = new RecipeStore(ws, file);
    const raced = await Promise.allSettled([store.save(def, proof, 0, sig()), new RecipeStore(ws, file).save(def, proof, 0, sig())]);
    assert.equal(raced.filter((r) => r.status === "fulfilled").length, 1);
    const saved = (await store.list(sig()))[0]!;
    // Non-idempotent, stale hash refused, never-remember cards
    const host = createModuleHost([createRecipeModule({ store, records: createExecutionRecordStore(root), threadId: "t", currentRun: () => undefined, shell: {} })], { notify() {} });
    try {
      const runTool = host.tools.find((x) => x.metadata.name === "recipe_run")!;
      assert.equal(runTool.metadata.idempotent, false);
      assert.equal((await runTool.tool.execute!({ id: def.id, expectedHash: "f".repeat(64) } as never, { toolCallId: "x", messages: [], context: undefined, abortSignal: sig() }) as { ok: boolean }).ok, false);
      for (const p of host.toolPermissions.values()) assert.equal(p.defaults?.remember, "never");
      const card = await host.toolPermissions.get("recipe_run")!.confirmation!({ toolName: "recipe_run", input: { id: def.id, expectedHash: saved.activeHash }, toolCallId: "c", signal: sig() } as Parameters<NonNullable<ToolPermissionFacts["confirmation"]>>[0]);
      assert.match(String(card), /主机命令/);
    } finally { host.dispose(); }

    // Dir sync fault -> uncertain
    const probe = await open(file, "r"), proto = Object.getPrototypeOf(probe), orig = proto.sync; await probe.close();
    const inj = t.mock.method(proto, "sync", async function (this: typeof probe) {
      if ((await this.stat()).isDirectory()) throw new Error("sync fault");
      return orig.call(this);
    });
    await assert.rejects(store.change(def.id, 1, "disable", undefined, sig()), /acknowledgement uncertain/);
    inj.mock.restore();
    await assert.rejects(store.change(def.id, 2, "enable", undefined, sig()), /uncertain/);

    // Tamper & symlink fail closed
    const badRoot = await makeDir("serika-rec-bad-"), bWs = join(badRoot, "ws"); await mkdir(bWs);
    await symlink(badRoot, join(bWs, ".runloom"));
    await assert.rejects(new RecipeStore(bWs, join(bWs, ".runloom/recipes.json")).list(sig()), /catalog|storage/);
  });

  it("tests real Shell -> receipt-checked save -> reopen in new Thread -> fresh approval, and refuses bad/stale/denied recipes", async () => {
    const root = await makeDir("serika-rec-acc-"), ws = join(root, "ws"); await mkdir(ws);
    const cfg = join(root, "config.json");
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { shell: { enabled: true } } }));
    const d = { id: "ps", description: "Sum", cwd: ".", command: "printf tested > out.txt" };
    let step = 0;
    const openApp = async (thread: string, next: () => ReturnType<typeof streamOf>) => {
      let out = "";
      const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: thread, configPath: cfg }, modelAlias: "scripted", model: new MockLanguageModelV3({ doStream: async () => next() }), env: {}, cwd: root, output: new Writable({ write(c, _e, cb) { out += String(c); cb(); } }) });
      const ctrl = createAssistantController(app); const approvals: string[] = []; const seen = new Set<string>();
      ctrl.subscribe((e) => { if (e.type === "approval" && e.approval.preview.trim() && !seen.has(e.approval.approvalId)) { seen.add(e.approval.approvalId); approvals.push(e.approval.toolName); ctrl.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); } });
      return { app, ctrl, approvals, out: () => out, close: async () => { await ctrl.shutdown(); app.dispose(); } };
    };
    const first = await openApp("build", () => ++step === 1 ? streamOf({ name: "shell_exec", id: "tested", input: { command: d.command, cwd: "." } }) : step === 2 ? streamOf({ name: "recipe_save", id: "save", input: { ...d, testCallId: "tested", expectedRevision: 0 } }) : streamOf());
    try {
      assert.ok((await first.ctrl.run("save")).ok); await settle(first.ctrl);
      assert.deepEqual(first.approvals, ["shell_exec", "recipe_save"]);
      assert.equal(await readFile(join(ws, "out.txt"), "utf8"), "tested");
    } finally { await first.close(); }

    step = 0;
    const second = await openApp("reuse", () => ++step === 1 ? streamOf({ name: "recipe_run", id: "run", input: { id: d.id, expectedHash: recipeHash(d) } }) : streamOf());
    try {
      assert.equal((await second.ctrl.command("/recipes")).ok, true);
      assert.match(second.out(), /ps/);
      assert.ok((await second.ctrl.run("reuse")).ok); await settle(second.ctrl);
      assert.ok(second.approvals.includes("recipe_run"));
    } finally { await second.close(); }

    // Mismatched test receipt refused
    const bRoot = await makeDir("serika-rec-bad-acc-"), bWs = join(bRoot, "ws"); await mkdir(bWs);
    const bCfg = join(bRoot, "cfg.json");
    await writeFile(bCfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: bWs, access: "readwrite" }], modules: { shell: { enabled: true } } }));
    let bs = 0;
    const badCtrl = createAssistantController(await createRuntimeApp({ directory: join(bRoot, "tr"), assistant: { dataDirectory: join(bWs, ".runloom"), threadId: "g", configPath: bCfg }, modelAlias: "scripted", model: new MockLanguageModelV3({ doStream: async () => ++bs === 1 ? streamOf({ name: "recipe_save", id: "s", input: { ...d, testCallId: "fake", expectedRevision: 0 } }) : streamOf() }), env: {}, cwd: bRoot, output: new PassThrough().resume() }));
    badCtrl.subscribe((e) => { if (e.type === "approval") badCtrl.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); });
    try {
      assert.ok((await badCtrl.run("bad")).ok); await settle(badCtrl);
      assert.deepEqual(await new RecipeStore(bWs, join(bWs, ".runloom/recipes.json")).list(sig()), []);
    } finally { await badCtrl.shutdown(); }
  });

  it("supports desktop default projectDirectory: null, canonicalizes absolute/home cwd, enforces directoryAccess, and rejects adversarial inputs", async () => {
    const root = await makeDir("serika-rec-d10-");
    const wsA = await realpath(join(root, "wsA").trim()).catch(async () => { await mkdir(join(root, "wsA")); return realpath(join(root, "wsA")); });
    const sub = join(wsA, "sub"); await mkdir(sub);
    const wsB = join(root, "wsB"); await mkdir(wsB);
    const dataDir = join(root, "data"); await mkdir(dataDir);
    const cfg = join(root, "config.json");
    const writeCfg = (body: Record<string, unknown>) => writeFile(cfg, JSON.stringify({ version: 2, ...body }));

    // 1. Authorized directory list empty -> recipes withheld even if projectDirectory is set
    await writeCfg({ projectDirectory: wsA, authorizedDirectories: [], modules: { shell: { enabled: true } } });
    const emptyCtrl = createAssistantController(await createRuntimeApp({ directory: join(root, "tr-empty"), assistant: { dataDirectory: dataDir, threadId: "empty", configPath: cfg }, modelAlias: "s", model: new MockLanguageModelV3({ doStream: async () => streamOf() }), env: {}, cwd: root, output: new PassThrough().resume() }));
    try {
      const listed = await emptyCtrl.recipes.list();
      assert.equal(listed.ok, false);
      if (!listed.ok) { assert.equal(listed.error.code, "RECIPE_UNAVAILABLE"); assert.match(listed.error.message, /授权目录/); }
    } finally { await emptyCtrl.shutdown(); }

    // 2. Multiple authorized directories with projectDirectory: null -> recipes withheld with clear message
    await writeCfg({ projectDirectory: null, authorizedDirectories: [{ path: wsA, access: "readwrite" }, { path: wsB, access: "readwrite" }], modules: { shell: { enabled: true } } });
    const multiCtrl = createAssistantController(await createRuntimeApp({ directory: join(root, "tr-multi"), assistant: { dataDirectory: dataDir, threadId: "multi", configPath: cfg }, modelAlias: "s", model: new MockLanguageModelV3({ doStream: async () => streamOf() }), env: {}, cwd: root, output: new PassThrough().resume() }));
    try {
      const listed = await multiCtrl.recipes.list();
      assert.equal(listed.ok, false);
      if (!listed.ok) { assert.equal(listed.error.code, "RECIPE_UNAVAILABLE"); assert.match(listed.error.message, /多个目录/); }
    } finally { await multiCtrl.shutdown(); }

    // 3. Desktop default Home mode (projectDirectory: null + single authorized directory): absolute cwd save + canonical storage + live directoryAccess enforcement
    await writeCfg({ projectDirectory: null, authorizedDirectories: [{ path: wsA, access: "readwrite" }], modules: { shell: { enabled: true } } });
    const cmd = "printf ok > ran.txt";
    let step = 0;
    const app1 = await createRuntimeApp({
      directory: join(root, "tr-abs"), assistant: { dataDirectory: dataDir, threadId: "abs", configPath: cfg },
      modelAlias: "s", env: {}, cwd: root, output: new PassThrough().resume(),
      model: new MockLanguageModelV3({ doStream: async () => {
        step += 1;
        if (step === 1) return streamOf({ name: "shell_exec", id: "tested-abs", input: { command: cmd, cwd: sub } });
        if (step === 2) return streamOf({ name: "recipe_save", id: "save-abs", input: { id: "sub-check", description: "Sub check", command: cmd, cwd: "sub", testCallId: "tested-abs", expectedRevision: 0 } });
        return streamOf();
      } }),
    });
    const ctrl1 = createAssistantController(app1);
    ctrl1.subscribe((e) => { if (e.type === "approval") ctrl1.confirm({ approvalId: e.approval.approvalId, decision: "allow" }); });
    try {
      assert.ok((await ctrl1.run("save abs")).ok); await settle(ctrl1);
      assert.equal(await readFile(join(sub, "ran.txt"), "utf8"), "ok");
      const listed = await ctrl1.recipes.list();
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.equal(listed.value.length, 1);
        assert.equal(listed.value[0]!.versions[0]!.cwd, "sub");
      }
      // Stale revision CAS reports RECIPE_CHANGED clearly instead of unconfirmed write
      const stale = await ctrl1.recipes.change({ id: "sub-check", expectedRevision: 99, action: "disable" });
      assert.equal(stale.ok, false);
      if (!stale.ok) {
        assert.equal(stale.error.code, "RECIPE_CHANGED");
        assert.doesNotMatch(stale.error.message, /未确认/);
      }
    } finally { await ctrl1.shutdown(); }

    // 4. Removing wsA from config.json denies recipe_run via live directoryAccess (no host fallback)
    const runHash = recipeHash({ id: "sub-check", description: "Sub check", command: cmd, cwd: "sub" });
    await rm(join(sub, "ran.txt"), { force: true });
    let runStep = 0;
    const runOutputs: unknown[] = [];
    const app2 = await createRuntimeApp({
      directory: join(root, "tr-revoke"), assistant: { dataDirectory: dataDir, threadId: "revoke", configPath: cfg },
      modelAlias: "s", env: {}, cwd: root, output: new PassThrough().resume(),
      model: new MockLanguageModelV3({ doStream: async () => ++runStep === 1 ? streamOf({ name: "recipe_run", id: "rr1", input: { id: "sub-check", expectedHash: runHash } }) : streamOf() }),
    });
    const ctrl2 = createAssistantController(app2);
    ctrl2.subscribe((e) => {
      if (e.type === "approval") {
        void writeCfg({ projectDirectory: null, authorizedDirectories: [{ path: wsB, access: "readwrite" }], modules: { shell: { enabled: true } } }).then(() => {
          ctrl2.confirm({ approvalId: e.approval.approvalId, decision: "allow" });
        });
      }
      if (e.type === "run-event" && e.event.type === "tool.call.completed" && e.event.data.toolName === "recipe_run") runOutputs.push(e.event.data.output);
    });
    try {
      assert.ok((await ctrl2.run("run revoked")).ok); await settle(ctrl2);
      assert.deepEqual(runOutputs[0], { ok: false, error: { code: "PATH_OUTSIDE_WORKSPACE", message: "Selected directory is not authorized" } });
      await assert.rejects(readFile(join(sub, "ran.txt"), "utf8"));
    } finally { await ctrl2.shutdown(); }

    // 5. Direct module checks: ~/ expansion, cross-directory mismatch, traversal/NUL/outside cwd, post-test terminal_exec/herdr_pi_control invalidation
    await mkdir(join(root, "direct-rec"));
    const records = createExecutionRecordStore(join(root, "direct-rec"));
    const directStore = new RecipeStore(wsA, join(root, "direct-recipes.json"));
    const directDirs = new DirectoryAccess({ load: async () => [{ path: wsA, access: "readwrite" }, { path: wsB, access: "readwrite" }], protectedPaths: [] });
    const host = createModuleHost([createRecipeModule({ store: directStore, records, threadId: "t", currentRun: () => ({ runId: "r", phase: "primary" }), shell: { directories: directDirs, home: root } })], { notify() {} });
    const saveTool = host.tools.find((t) => t.metadata.name === "recipe_save")!.tool;
    const callSave = (input: Record<string, unknown>) => saveTool.execute!({ id: "neg", description: "Neg", command: "true", cwd: ".", testCallId: "ok-call", expectedRevision: 0, ...input } as never, { toolCallId: "sv", messages: [], context: undefined, abortSignal: sig() }) as Promise<{ ok: boolean; error?: { code: string } }>;
    const seedRun = async (runId: string, tools: { id: string; name: string; input: Record<string, unknown>; shell?: boolean }[]) => {
      await records.startRun({ runId, threadId: "t", phase: "primary" });
      for (const item of tools) {
        await records.recordToolEvent(runId, { id: `${item.id}-1`, runId, threadId: "t", sequence: 1, occurredAt: "2026-10-01T00:00:00.000Z", type: "tool.call.requested", data: { toolCallId: item.id, toolName: item.name, input: item.input } });
        await records.recordToolEvent(runId, { id: `${item.id}-2`, runId, threadId: "t", sequence: 2, occurredAt: "2026-10-01T00:00:01.000Z", type: "tool.call.started", data: { toolCallId: item.id, toolName: item.name } });
        await records.recordToolEvent(runId, { id: `${item.id}-3`, runId, threadId: "t", sequence: 3, occurredAt: "2026-10-01T00:00:02.000Z", type: "tool.call.completed", data: { toolCallId: item.id, toolName: item.name, output: item.shell ? { ok: true, exitCode: 0, termination: "exited", signal: null, cancelled: false, timedOut: false, output: "", truncated: false } : { ok: true } } });
      }
    };
    try {
      // Cross-dir shell_exec({ directory: wsB }) refused in wsA
      await seedRun("r", [{ id: "cross", name: "shell_exec", input: { command: "true", directory: wsB }, shell: true }]);
      assert.equal((await callSave({ testCallId: "cross", cwd: "." })).error?.code, "RECIPE_TEST_MISMATCH");
      assert.equal((await callSave({ testCallId: "cross", cwd: wsB })).error?.code, "RECIPE_INVALID_INPUT");
      assert.equal((await callSave({ testCallId: "cross", cwd: "../evil" })).error?.code, "RECIPE_INVALID_INPUT");
      assert.equal((await callSave({ testCallId: "cross", cwd: "sub\0x" })).error?.code, "RECIPE_INVALID_INPUT");
      assert.deepEqual(await directStore.list(sig()), []);

      // ~/wsA/sub canonicalizes cleanly to "sub"
      const homeHost = createModuleHost([createRecipeModule({ store: directStore, records, threadId: "t", currentRun: () => ({ runId: "r-home", phase: "primary" }), shell: { directories: directDirs, home: root } })], { notify() {} });
      try {
        await seedRun("r-home", [{ id: "tilde", name: "shell_exec", input: { command: "true", cwd: "~/wsA/sub" }, shell: true }]);
        const saved = await homeHost.tools.find((t) => t.metadata.name === "recipe_save")!.tool.execute!({ id: "tilde-ok", description: "Tilde", command: "true", cwd: "~/wsA/sub", testCallId: "tilde", expectedRevision: 0 } as never, { toolCallId: "sv2", messages: [], context: undefined, abortSignal: sig() }) as { ok: boolean; recipe?: { versions: { cwd: string }[] } };
        assert.equal(saved.ok, true);
        assert.equal(saved.recipe?.versions[0]?.cwd, "sub");
      } finally { homeHost.dispose(); }

      // Post-test terminal_exec and herdr_pi_control invalidate earlier shell test
      for (const mutator of ["terminal_exec", "herdr_pi_control"] as const) {
        const staleRunId = `r-stale-${mutator}`;
        await seedRun(staleRunId, [
          { id: "ok", name: "shell_exec", input: { command: "true", cwd: "." }, shell: true },
          { id: "later", name: mutator, input: {} },
        ]);
        const staleHost = createModuleHost([createRecipeModule({ store: directStore, records, threadId: "t", currentRun: () => ({ runId: staleRunId, phase: "primary" }), shell: { directories: directDirs, home: root } })], { notify() {} });
        try {
          const res = await staleHost.tools.find((t) => t.metadata.name === "recipe_save")!.tool.execute!({ id: "stale", description: "Stale", command: "true", cwd: ".", testCallId: "ok", expectedRevision: 0 } as never, { toolCallId: "sv3", messages: [], context: undefined, abortSignal: sig() }) as { ok: boolean; error?: { code: string } };
          assert.equal(res.error?.code, "RECIPE_TEST_STALE");
        } finally { staleHost.dispose(); }
      }
    } finally { host.dispose(); }
  });

  it("evicts oldest non-active version on 9th save while preserving active rollback target and 32-recipe catalog cap", async () => {
    const root = await makeDir("serika-rec-rot-"), ws = join(root, "ws"); await mkdir(ws);
    const file = join(ws, ".runloom/recipes.json");
    const store = new RecipeStore(ws, file);
    const versionDef = (n: number) => ({ ...def, command: `printf v${n}` });
    const hashes: string[] = [];

    for (let i = 1; i <= 8; i++) {
      const d = versionDef(i);
      const saved = await store.save(d, { ...proof, toolCallId: `c-${i}` }, i - 1, sig());
      hashes.push(recipeHash(d));
      assert.equal(saved.versions.length, i);
    }
    const [v1Hash, v2Hash, ...restHashes] = hashes;

    // Roll back activeHash to v1 before saving v9 so v2 (oldest non-active) must be evicted
    const rolled = await store.change(def.id, 8, "rollback", v1Hash, sig());
    assert.equal(rolled.activeHash, v1Hash);
    assert.equal(rolled.revision, 9);

    const v9Def = versionDef(9);
    const v9Hash = recipeHash(v9Def);
    const afterV9 = await store.save(v9Def, { ...proof, toolCallId: "c-9" }, 9, sig());
    assert.equal(afterV9.versions.length, 8);
    assert.equal(afterV9.activeHash, v9Hash);
    assert.deepEqual(afterV9.versions.map((v) => v.hash), [v1Hash, ...restHashes, v9Hash]);
    assert.equal(afterV9.versions.some((v) => v.hash === v2Hash), false);

    // Reopen fresh RecipeStore and verify raw disk JSON matches
    const reopened = new RecipeStore(ws, file);
    const diskDoc = JSON.parse(await readFile(file, "utf8")) as { version: number; recipes: { id: string; revision: number; activeHash: string; versions: { hash: string }[] }[] };
    assert.equal(diskDoc.version, 1);
    assert.equal(diskDoc.recipes[0]!.versions.length, 8);
    assert.deepEqual(diskDoc.recipes[0]!.versions.map((v) => v.hash), [v1Hash, ...restHashes, v9Hash]);
    const listed = await reopened.list(sig());
    assert.equal(listed[0]!.versions.length, 8);
    assert.equal(listed[0]!.activeHash, v9Hash);

    // v1 remains in history and can be rolled back to again
    const rolledAgain = await reopened.change(def.id, 10, "rollback", v1Hash, sig());
    assert.equal(rolledAgain.activeHash, v1Hash);
    assert.equal((await new RecipeStore(ws, file).list(sig()))[0]!.activeHash, v1Hash);

    // Negative: 33rd distinct recipe id still strictly rejects with RECIPE_CAPACITY without evicting others
    const capFile = join(ws, ".runloom/cap-recipes.json");
    const capStore = new RecipeStore(ws, capFile);
    const expectedIds: string[] = [];
    for (let i = 0; i < 32; i++) {
      const id = `r-${String(i).padStart(2, "0")}`;
      expectedIds.push(id);
      await capStore.save({ id, description: `Recipe ${i}`, command: `printf ${i}`, cwd: "." }, proof, 0, sig());
    }
    await assert.rejects(
      capStore.save({ id: "r-32", description: "Recipe 32", command: "printf 32", cwd: "." }, proof, 0, sig()),
      (err: unknown) => err instanceof RecipeError && err.code === "RECIPE_CAPACITY" && /Recipe catalog is full/.test(err.message),
    );
    const capListed = await new RecipeStore(ws, capFile).list(sig());
    assert.equal(capListed.length, 32);
    assert.deepEqual(capListed.map((r) => r.id), expectedIds);
  });
});

describe("skill catalog, hooks, scheduled skills & plan-save", () => {
  async function skillFixture(kind: "text" | "memory-consolidate" = "text", hooks: { id: string; event: "primary.completed"; handler: { type: "skill"; id: string } }[] = []) {
    const root = await makeDir("serika-skill-"), ws = join(root, "ws"), dir = join(root, "skill");
    await Promise.all([mkdir(ws), mkdir(dir)]);
    const id = kind === "text" ? "brief" : "memory-custom";
    await writeFile(join(dir, "skill.json"), JSON.stringify({ version: 1, id, description: "Skill", kind, tools: kind === "text" ? [] : ["memory_prepare_consolidation", "memory_stage_candidates"], limits: { maxSteps: kind === "text" ? 1 : 3 } }));
    await writeFile(join(dir, "SKILL.md"), "SKILL_MARKER: Summarize supplied text only.");
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true }, memory: { enabled: true, autoConsolidate: true } }, automation: { skills: [{ id, directory: dir }], hooks } }));
    return { root, ws, dir, id, configPath };
  }

  it("validates skill packages (hashes, symlinks, workspace escapes, limits) and blocks escalation", async () => {
    const f = await skillFixture();
    const [skill] = await loadSkillPackages([{ id: f.id, directory: f.dir }], f.ws);
    assert.ok(skill && skill.tools.length === 0 && Object.isFrozen(skill));
    assert.equal(skillAgentDefinition(skill, "m").id, "skill:brief");
    await writeFile(join(f.dir, "SKILL.md"), "changed");
    await assert.rejects(loadSkillPackages([{ id: f.id, directory: f.dir, expectedHash: skill.hash }], f.ws), /hash mismatch/);
    await assert.rejects(loadSkillPackages([{ id: f.id, directory: f.ws }], f.ws), /outside the workspace/);
    const link = join(f.root, "skill-link"); await symlink(f.dir, link, "dir");
    await assert.rejects(loadSkillPackages([{ id: f.id, directory: link }], f.ws), /non-symlink/);
    await assert.rejects(loadSkillPackages(Array.from({ length: SKILL_PACKAGE_MAX_COUNT + 1 }, (_, i) => ({ id: `s-${i}`, directory: f.dir })), f.ws));
    await writeFile(join(f.dir, "SKILL.md"), "x".repeat(SKILL_INSTRUCTIONS_MAX_BYTES + 1));
    await assert.rejects(loadSkillPackages([{ id: f.id, directory: f.dir }], f.ws), /exceeds/);
    await writeFile(join(f.dir, "SKILL.md"), "ok");
    await writeFile(join(f.dir, "skill.json"), JSON.stringify({ version: 1, id: f.id, description: "d", kind: "text", tools: ["read_file"] }));
    await assert.rejects(loadSkillPackages([{ id: f.id, directory: f.dir }], f.ws));
    assert.throws(() => createBuiltinSkill({ id: "t", description: "d", kind: "text", instructions: "i", tools: ["memory_stage_candidates"] }), /additional tools/);
  });

  it("dispatches hook Skill without private context, rejects changed hash before Run, and schedules pinned Skills cleanly", async () => {
    const f = await skillFixture("text", [{ id: "h1", event: "primary.completed", handler: { type: "skill", id: "brief" } }]);
    const obs: Parameters<MockLanguageModelV3["doStream"]>[0][] = [];
    const model = new MockLanguageModelV3({ doStream: async (o) => { obs.push(o); return streamOf(); } });
    const app = await createRuntimeApp({ directory: join(f.root, "tr"), assistant: { dataDirectory: join(f.ws, ".runloom"), threadId: "o", configPath: f.configPath }, modelAlias: "s", model, output: new PassThrough().resume(), env: {}, cwd: f.root });
    const ctrl = createAssistantController(app);
    try {
      await ctrl.runs.list();
      assert.ok((await app.memoryStore!.add({ scope: { kind: "user" }, text: "MEM_PRIV", pinned: true })).ok);
      await app.store.save("o", [{ id: "h", role: "user", parts: [{ type: "text", text: "HIST_PRIV" }] }]);
      assert.ok((await ctrl.run("chat")).ok); await settle(ctrl);
      assert.equal(obs.length, 2);
      const sp = JSON.stringify(obs[1]!.prompt);
      assert.match(sp, /SKILL_MARKER/);
      assert.doesNotMatch(sp, /MEM_PRIV|HIST_PRIV/);
      assert.deepEqual(obs[1]!.tools ?? [], []);

      // Schedule pinned Skill + verify replay, validation & worker execution without global data
      const sk = ctrl.automation.getDiagnostics().skills.find((x) => x.id === "brief")!;
      assert.equal((await ctrl.automation.runSkill({ id: "brief", expectedHash: "0".repeat(64), input: "x" })).ok, false);
      const due = Date.now() + 10_000;
      const saved = await ctrl.automation.scheduleSkill({ id: "brief", expectedHash: sk.hash, input: "读书", runAt: new Date(due).toISOString() });
      assert.ok(saved.ok && saved.value.task);
      const automation = await loadScheduledSkillAutomation({ configPath: f.configPath, directory: f.ws });
      const op1 = await scheduleRegisteredSkill({ automation, store: createTaskStore(join(f.ws, ".runloom/tasks.json")), input: { id: "brief", expectedHash: sk.hash, input: "r", runAt: "2099-01-01T00:00:00Z", operationId: "op" }, signal: sig() });
      const op2 = await scheduleRegisteredSkill({ automation, store: createTaskStore(join(f.ws, ".runloom/tasks.json")), input: { id: "brief", expectedHash: sk.hash, input: "r", runAt: "2099-01-01T00:00:00Z", operationId: "op" }, signal: sig() });
      assert.ok(op1.ok && op2.ok && op1.value.task!.id === op2.value.task!.id);
      assert.throws(() => validateTaskArrangement({ kind: "skill", source: "none", notification: "always", declarationVersion: 1, skillId: "brief", skillHash: "newest" }));
      assert.equal(arrangementSettlement({ status: "pending", error: { code: "SKILL_CHANGED" } } as TaskRecord), "failed");

      // Worker executes scheduled task with zero global data
      const ts = createTaskStore(join(f.ws, ".runloom/tasks.json"), { now: () => due + 1 });
      const agent = createTaskWorkerAgent({ modelAlias: "s", model, store: new JsonlAgentStore({ directory: join(f.root, "wt") }), skills: automation.skills, workspaceContext: true });
      try {
        const stop = new AbortController();
        await runTaskWorker({ store: ts, runtime: agent.runtime, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]), now: () => due + 1, prepareSkillTask: (t) => prepareScheduledSkillTask(automation, t), loadWorkspaceContext: async () => { throw new Error("no global"); }, onTaskFinished: () => stop.abort() });
        const done = await ts.get(saved.value.task.id);
        assert.ok(done.ok && done.value.status === "completed");
      } finally { agent.dispose(); }

      // Changed SKILL.md fails before Run
      await writeFile(join(f.dir, "SKILL.md"), "tampered");
      assert.equal((await ctrl.automation.runSkill({ id: "brief", expectedHash: sk.hash, input: "x" })).ok, false);
    } finally { await ctrl.shutdown(); }
  });

  it("connects Todoist query to confirmed write_file and turns denied write into TOOL_DENIED", async () => {
    for (const denyWrite of [false, true]) {
      const root = await makeDir("serika-plan-"); await mkdir(join(root, "notes"));
      const out = new PassThrough(); out.resume();
      const host = createModuleHost([
        createTodoistModule({ apiToken: "tok", timeZone: "Asia/Shanghai", now: () => new Date("2026-09-11T01:00:00.000Z"), fetch: async (inp) => {
          const url = String(inp);
          return new Response(JSON.stringify(url.endsWith("/api/v1/user") ? { id: "u1" } : { results: [{ id: "t1", project_id: "p1", responsible_uid: null, checked: false, is_deleted: false, content: "周报", priority: 3, due: { date: "2026-09-11", is_recurring: false, timezone: null }, deadline: null }], next_cursor: null }), { headers: { "content-type": "application/json" } });
        } }),
        createReadFileModule(new DirectoryAccess({ load: async () => [{ path: root, access: "readwrite" }], protectedPaths: [] })),
      ], { notify() {} });
      const conf = createToolConfirmation(out, { toolPermissions: host.toolPermissions });
      let step = 0;
      const model = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
        assert.ok(JSON.stringify(prompt).includes(todoistPlanSaveInstructions.slice(0, 30)));
        if (++step === 1) return streamOf({ name: "todoist_list_tasks", id: "t", input: { view: "planning" } });
        if (step === 2) return streamOf({ name: "write_file", id: "w", input: { path: "notes/plan.md", content: "plan\n" } });
        return streamOf(undefined, "done");
      } });
      const before: BeforeToolExecute = (i) => { const d = conf.beforeToolExecute(i); queueMicrotask(() => conf.handleLine(denyWrite && i.toolName === "write_file" ? "n" : "y")); return d; };
      const store = new InMemoryAgentStore();
      const rt = new DefaultAgentRuntime({ store, catalog: new InMemoryAgentCatalog([{ id: "dp", version: "1", model: "m", instructions: todoistPlanSaveInstructions, tools: ["todoist_list_tasks", "write_file"], limits: { maxSteps: 4, totalTimeoutMs: 5_000, stepTimeoutMs: 1_000 } }]), loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ m: model }), tools: new ToolRegistry(host.tools) }), beforeToolExecute: before });
      try {
        assert.equal((await (await rt.run({ agentId: "dp", threadId: "t", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "plan" }] }] })).result).status, "completed");
        if (denyWrite) {
          await assert.rejects(readFile(join(root, "notes/plan.md")), { code: "ENOENT" });
          assert.match(JSON.stringify(await store.getMessages("t")), /TOOL_DENIED/);
        } else {
          assert.equal(await readFile(join(root, "notes/plan.md"), "utf8"), "plan\n");
        }
      } finally { host.dispose(); }
    }
  });
});

describe("reminder loop, speech & recurrence", () => {
  it("formats Chinese reminder speech/cards and calculates daily/weekly recurrences across offsets", async () => {
    const clock = { now: new Date("2026-10-10T04:00:00.000Z"), timeZone: "Asia/Shanghai" };
    assert.equal(formatOnceWhen("2027-10-20T01:00:00.000Z", clock), "2027年10月20日 9:00");
    assert.equal(formatOnceWhen("2026-10-11T01:00:00.000Z", clock), "明天 9:00");
    assert.equal(reminderReadback("schedule", { prompt: "开会", runAt: "2026-10-11T01:00:00.000Z", clock }), "已定：明天 9:00 提醒开会");
    const moved = reminderConfirmation({ action: "reschedule", prompt: "请提醒我 开会", runAt: "2026-10-11T02:00:00.000Z", previousRunAt: "2026-10-11T01:00:00.000Z", clock, footnote: "核对" });
    assert.equal(moved.text, reminderConfirmationText(moved.reminder));
    assert.equal(formatReminderConfirmation({ action: "pause", prompt: "喝水", recurrence: { kind: "weekly", weekday: 1, time: "09:00", utcOffset: "+08:00" }, clock }).includes("每周一"), true);

    assert.equal(latestOccurrence({ kind: "daily", time: "09:00", utcOffset: "+08:00" }, "2026-10-06T00:30:00Z"), "2026-10-05T01:00:00.000Z");
    assert.equal(nextOccurrence({ kind: "daily", time: "09:00", utcOffset: "+08:00" }, "2026-09-10T01:00:00.000Z"), "2026-09-11T01:00:00.000Z");
    assert.equal(nextOccurrence({ kind: "weekly", weekday: 1, time: "09:00", utcOffset: "+08:00" }, "2026-09-13T02:00:00.000Z"), "2026-09-14T01:00:00.000Z");
    assert.throws(() => nextOccurrence({ kind: "daily", time: "24:00", utcOffset: "+00:00" }, "2026-01-01T00:00:00Z"), /valid HH:mm/);
    assert.throws(() => nextOccurrence({ kind: "weekly", weekday: 8, time: "12:00", utcOffset: "+00:00" }, "2026-01-01T00:00:00Z"), /1 to 7/);

    // End-to-end natural-language reminder loop (create -> reschedule -> cancel)
    const root = await makeDir("serika-rem-loop-"), ws = join(root, "ws"); await mkdir(ws);
    const cfg = join(root, "cfg.json");
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { task: { enabled: true } } }));
    const reminder = { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } as const;
    const runAt = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString();
    let script: { tool: string; input: unknown } = { tool: "task_write", input: { action: "create", prompt: "开会", runAt, arrangement: reminder } };
    let seq = 0;
    const findRb = (v: unknown): string | undefined => {
      if (typeof v === "string") { try { return v.includes("readback") ? findRb(JSON.parse(v)) : undefined; } catch { return /"readback":"([^"]*)"/.exec(v)?.[1]; } }
      if (!v || typeof v !== "object") return undefined;
      if ("readback" in v && typeof v.readback === "string") return v.readback;
      for (const c of Object.values(v)) { const f = findRb(c); if (f) return f; }
      return undefined;
    };
    const app: RuntimeApp = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "r", configPath: cfg }, modelAlias: "s", output: new PassThrough(), env: {}, cwd: root, model: new MockLanguageModelV3({ doStream: async ({ prompt }) => {
      const rb = findRb(Array.isArray(prompt) ? prompt.at(-1) : prompt);
      return rb !== undefined ? streamOf(undefined, rb) : streamOf({ name: script.tool, id: `c-${++seq}`, input: script.input });
    } }) });
    const conf = app.toolConfirmation!;
    const store = createTaskStore(join(ws, ".runloom/tasks.json"));
    const drive = async (id: string, text: string) => {
      const h = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id, role: "user", parts: [{ type: "text", text }] }] });
      const dl = Date.now() + 10_000;
      while (!conf.getPending()?.preview.includes("时间：") && Date.now() < dl) await delay(10);
      const p = conf.getPending(); assert.ok(p);
      assert.equal(conf.resolveApproval({ approvalId: p.approvalId, decision: "allow" }), true);
      return h.result;
    };
    try {
      const expected = reminderWhen({ runAt, clock: { now: new Date(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
      const r1 = await drive("u1", "明早提醒我开会");
      assert.equal(r1.status, "completed"); assert.ok(expected.time.length > 0);
      const list = await store.list({}); assert.ok(list.ok && list.value.tasks.length === 1);
      const tid = list.value.tasks[0]!.id;
      script = { tool: "task_write", input: { action: "reschedule", id: tid, runAt: new Date(Date.parse(runAt) + 3_600_000).toISOString() } };
      assert.equal((await drive("u2", "改期")).status, "completed");
      script = { tool: "task_write", input: { action: "cancel", id: tid } };
      assert.equal((await drive("u3", "取消")).status, "completed");
      const fin = await store.get(tid); assert.ok(fin.ok && fin.value.status === "cancelled");
    } finally { app.dispose(); }
  });
});
