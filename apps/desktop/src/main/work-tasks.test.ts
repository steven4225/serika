import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  ComputerDriverUnavailableError, acquireFlock, createAssistantController, createDemoModel,
  createRuntimeApp, createTaskStore, resolveTuiModuleConfig, workTaskPhase,
} from "@serika/assistant";
import {
  TASK_WORKER_LOCK_FILE_NAME, createTaskWorkerHealthWriter, taskResultLink,
} from "@serika/assistant/testing";
import { JsonlAgentStore, readCommittedTranscriptLines } from "@serika/core";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { buildStatus, workerBuildStatus, type DesktopBuildManifest } from "../shared/build-identity.js";
import {
  IPC_FORWARDS, canSubmitComposer, forwardChannel, readSavedTaskNotice,
  type ConversationDraftScope, type DesktopSteerResponse, type GetRunResponse, type MainToRenderer,
} from "../shared/ui-contract.js";
import { sanitizeWorkTaskInput, type WorkTask, type WorkTaskInputs } from "../shared/work-tasks.js";
import { createLoadedBuildReader, fingerprintBackendDist } from "./build-identity.js";
import { ConversationDraftSession, ConversationDraftStore } from "./conversation-draft-store.js";
import { ComputerConnection, HerdrTargets, disableUnavailableComputer } from "./desktop-config.js";
import { inspectThread } from "./desktop-identity.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { ResidentClient, createResidentPaths, startResidentServer } from "./resident-transport.js";
import { RuntimeBridge, TeeOutput } from "./runtime-bridge.js";
import {
  configureBundledNotifications,
  createDesktopRssWorker,
  createNotificationReadiness,
  openSystemNotificationSettings,
  openTaskNotificationResult,
} from "./runtime-ownership.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const createInput: WorkTaskInputs["createWorkTask"] = {
  goal: "写报告并验收",
  acceptance: [
    { id: "file", description: "报告存在且有写入回执", method: "automatic", verification: { kind: "artifact_exists", path: "report.md" }, required: true },
    { id: "human", description: "我已核对报告内容", method: "human", verification: { kind: "human" }, required: true },
  ],
};

function scriptedModel(actions: Array<{ name: string; input: unknown }>, reply = "本轮结束，请另行验收。") {
  let step = 0;
  return {
    calls: () => step,
    model: new MockLanguageModelV3({
      doStream: async () => {
        const action = actions[step++];
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              ...(action
                ? [{ type: "tool-call" as const, toolCallId: `call-${step}`, toolName: action.name, input: JSON.stringify(action.input) }]
                : [{ type: "text-start" as const, id: "a" }, { type: "text-delta" as const, id: "a", delta: reply }, { type: "text-end" as const, id: "a" }]),
              { type: "finish" as const, finishReason: { unified: action ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage },
            ],
          }),
        };
      },
    }),
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for work-task test state");
    await delay(10);
  }
}

async function openWorkDesktop(root: string, model: LanguageModel, thread = "work-thread") {
  const messages: MainToRenderer[] = [];
  const send = (m: MainToRenderer) => { messages.push(m); };
  const output = new TeeOutput(send);
  const app = await createRuntimeApp({
    directory: join(root, "transcripts"),
    assistant: { dataDirectory: join(root, "workspace/.runloom"), threadId: thread, configPath: join(root, "config.json") },
    modelAlias: "mock",
    model,
    output,
    env: {},
    cwd: root,
  });
  const controller = createAssistantController(app);
  output.attach(controller);
  const bridge = new RuntimeBridge(app, controller, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, output, send);
  return { app, controller, bridge, messages };
}

describe("work task desktop lifecycle, verification proofs, and unknown reconciliation", () => {
  it("sanitizes inputs, deduplicates creation, verifies readback + Shell proofs, previews safe artifacts, and reworks cleanly", async () => {
    assert.deepEqual(sanitizeWorkTaskInput("createWorkTask", { ...createInput, threadId: "foreign", status: "completed", revision: 99 }), { ok: true, value: createInput });
    assert.equal(sanitizeWorkTaskInput("createWorkTask", { ...createInput, operationId: "bad id" }).ok, false);
    assert.equal(sanitizeWorkTaskInput("createWorkTask", { ...createInput, acceptance: [{ ...createInput.acceptance[0], verification: { kind: "shell_exit_zero", command: "true", cwd: "" } }] }).ok, false);
    assert.equal(sanitizeWorkTaskInput("reconcileWorkTask", { id: "t", expectedRevision: 1, observedOutcome: "passed", decision: "continue", note: "x" }).ok, false);

    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-worktask-suite-")));
    try {
      await mkdir(join(root, "workspace"));
      await mkdir(join(root, "transcripts"));
      await writeFile(join(root, "workspace", "check-plan.mjs"), 'import assert from "node:assert/strict"; import {readFileSync} from "node:fs"; assert.ok(readFileSync("report.md","utf8").includes("# Next"));');
      await writeFile(join(root, "config.json"), JSON.stringify({
        version: 2,
        authorizedDirectories: [{ path: join(root, "workspace"), access: "readwrite" }],
        modules: { "read-file": { enabled: true }, shell: { enabled: true, timeoutMs: 8_000 } },
      }));

      const s1 = scriptedModel([
        { name: "write_file", input: { path: "report.md", content: "# Goal\n# Next\nReview\n" } },
        { name: "read_file", input: { path: "report.md" } },
        { name: "shell_exec", input: { command: "node check-plan.mjs", cwd: "." } },
      ]);
      let activeDesk: Awaited<ReturnType<typeof openWorkDesktop>> | undefined;
      try {
        activeDesk = await openWorkDesktop(root, s1.model);
        let desk = activeDesk;
      const opInput: WorkTaskInputs["createWorkTask"] = {
        ...createInput,
        operationId: "op-replay-1",
        acceptance: [
          { ...createInput.acceptance[0]!, verification: { kind: "artifact_exists", path: "report.md", requireReadback: true } },
          { id: "test", description: "script passes", method: "automatic", required: true, verification: { kind: "shell_exit_zero", command: "node check-plan.mjs", cwd: "." } },
          createInput.acceptance[1]!,
        ],
      };
      const created = await desk.bridge.createWorkTask(opInput);
      assert.ok(created.ok);
      if (!created.ok) return;
      const replayed = await desk.bridge.createWorkTask(opInput);
      assert.equal(replayed.ok && replayed.value.id, created.value.id);
      assert.equal((await desk.bridge.createWorkTask({ ...opInput, goal: "different" })).ok, false);

      const runTask = async (task: WorkTask, decision: "allow" | "deny" = "allow") => {
        const off = desk.controller.subscribe((e) => {
          if (e.type === "approval" && e.approval.preview.trim()) desk.bridge.confirm({ approvalId: e.approval.approvalId, decision });
        });
        try {
          assert.equal((await desk.bridge.runWorkTask({ id: task.id, expectedRevision: task.revision, completionCheck: true })).ok, true);
          await waitFor(() => desk.bridge.snapshot().state.kind === "idle");
        } finally {
          off();
        }
        const cur = await desk.bridge.getWorkTask(task.id);
        assert.ok(cur.ok);
        return cur.value;
      };

      const delivered = await runTask(created.value);
      assert.equal(workTaskPhase(delivered), "awaiting_acceptance");
      assert.deepEqual(delivered.acceptance.map((x) => x.status), ["passed", "passed", "not_run"]);
      const refInput = { id: delivered.id, expectedRevision: delivered.revision };
      const draft = await desk.bridge.getWorkTaskDeliveryDraft({ ...refInput, threadId: "forged" } as never);
      assert.equal(draft.ok && draft.value.artifacts[0]?.path, "report.md");
      const cont = await desk.bridge.getWorkTaskContinuation(refInput);
      assert.equal(cont.ok && cont.value.latestRun?.runId, delivered.runIds.at(-1));
      const art1 = await desk.bridge.getWorkTaskArtifact({ ...refInput, path: "report.md" });
      assert.equal(art1.ok && art1.value.matchesReceipt, true);
      await writeFile(join(root, "workspace", "report.md"), "tampered\n");
      const art2 = await desk.bridge.getWorkTaskArtifact({ ...refInput, path: "report.md" });
      assert.equal(art2.ok && art2.value.matchesReceipt, false);
      assert.equal((await desk.bridge.getWorkTaskArtifact({ ...refInput, path: "../config.json" })).ok, false);

      const ret = await desk.bridge.requestWorkTaskChanges(refInput);
      assert.ok(ret.ok);
      if (!ret.ok) return;
      assert.equal(workTaskPhase(ret.value), "paused");
      assert.equal(ret.value.acceptance.every((x) => x.status === "not_run"), true);
        await desk.bridge.shutdown();
        activeDesk = undefined;

        const s2 = scriptedModel([
          { name: "read_file", input: { path: "report.md" } },
          { name: "edit_file", input: { path: "report.md", oldText: "tampered", newText: "# Goal\n# Next\nShipped" } },
          { name: "read_file", input: { path: "report.md" } },
          { name: "shell_exec", input: { command: "node check-plan.mjs", cwd: "." } },
        ]);
        activeDesk = await openWorkDesktop(root, s2.model);
        desk = activeDesk;
        const reworked = await runTask(ret.value);
        assert.equal(reworked.runIds.length, 2);
        const accepted = await desk.bridge.recordHumanAcceptance({ id: reworked.id, expectedRevision: reworked.revision, criterionId: "human", decision: "passed" });
        assert.equal(accepted.ok && accepted.value.status, "completed");
        await desk.bridge.shutdown();
        activeDesk = undefined;

        activeDesk = await openWorkDesktop(root, createDemoModel(), "other-thread");
        assert.deepEqual(await activeDesk.bridge.listWorkTasks(), { ok: true, value: [] });
        await activeDesk.bridge.shutdown();
        activeDesk = undefined;

        activeDesk = await openWorkDesktop(root, scriptedModel([]).model, "claim-only");
        const c2 = await activeDesk.bridge.createWorkTask(createInput);
        assert.ok(c2.ok);
        if (c2.ok) {
          await activeDesk.bridge.runWorkTask({ id: c2.value.id, expectedRevision: 1 });
          await waitFor(() => activeDesk!.bridge.snapshot().state.kind === "idle");
          const p2 = await activeDesk.bridge.getWorkTask(c2.value.id);
          if (p2.ok) {
            const sub = await activeDesk.bridge.submitWorkTaskDelivery({ id: p2.value.id, expectedRevision: p2.value.revision, summary: "claim" });
            assert.equal(sub.ok && sub.value.acceptance[0]?.status, "failed");
          }
        }
        await activeDesk.bridge.shutdown();
        activeDesk = undefined;
      } finally {
        await activeDesk?.bridge.shutdown();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("halts on partial write failure with unknown receipt, reconciles abandoned started tools, and flags corrupt task files", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-worktask-fault-")));
    try {
      await mkdir(join(root, "workspace"));
      await mkdir(join(root, "transcripts"));
      await writeFile(join(root, "config.json"), JSON.stringify({
        version: 2,
        authorizedDirectories: [{ path: join(root, "workspace"), access: "readwrite" }],
        modules: { "read-file": { enabled: true } },
      }));
      const targetPath = join(root, "workspace", "report.md");
      const origOpen = fs.promises.open;
      const origUnlink = fs.promises.unlink;
      const desk = await openWorkDesktop(root, scriptedModel([{ name: "write_file", input: { path: "report.md", content: "x" } }]).model);
      t.mock.method(fs.promises, "open", async (...args: Parameters<typeof origOpen>) => {
        const h = await origOpen(...args);
        if (args[0] === targetPath) {
          const wf = h.writeFile.bind(h);
          t.mock.method(h, "writeFile", async () => { await wf("partial"); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
        }
        return h;
      });
      t.mock.method(fs.promises, "unlink", async (...args: Parameters<typeof origUnlink>) => {
        if (args[0] === targetPath) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return origUnlink(...args);
      });
      syncBuiltinESMExports();
      try {
        const created = await desk.bridge.createWorkTask(createInput);
        assert.ok(created.ok);
        if (!created.ok) return;
        await desk.bridge.runWorkTask({ id: created.value.id, expectedRevision: 1 });
        await waitFor(() => !!desk.bridge.snapshot().pendingApproval);
        desk.bridge.confirm({ approvalId: desk.bridge.snapshot().pendingApproval!.approvalId, decision: "allow" });
        await waitFor(() => desk.bridge.snapshot().state.kind === "idle");
        const reviewTask = await desk.bridge.getWorkTask(created.value.id);
        assert.equal(reviewTask.ok && workTaskPhase(reviewTask.value), "needs_review");
        if (reviewTask.ok) {
          assert.equal((await desk.bridge.runWorkTask({ id: created.value.id, expectedRevision: reviewTask.value.revision })).ok, false);
          assert.equal((await desk.bridge.cancelWorkTask({ id: created.value.id, expectedRevision: reviewTask.value.revision })).ok, false);
          const rec = await desk.bridge.reconcileWorkTask({ id: created.value.id, expectedRevision: reviewTask.value.revision, observedOutcome: "not_applied", decision: "continue", note: "checked" });
          assert.equal(rec.ok && workTaskPhase(rec.value), "paused");
        }
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        await desk.bridge.shutdown();
      }

      await writeFile(join(root, "workspace/.runloom/work-tasks.json"), "{bad");
      const corrupt = await openWorkDesktop(root, createDemoModel());
      assert.equal((await corrupt.bridge.listWorkTasks()).ok, false);
      await corrupt.bridge.shutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("automation skills, RSS worker, task inbox, draft session/store, devices, history, notifications, and build identity", () => {
  it("manages pinned Skills, RSS worker readiness, unified task inbox, and persisted draft/steer sessions", async () => {
    assert.notEqual(forwardChannel("current", "getAutomationDiagnostics"), forwardChannel("current", "runSkill"));
    assert.equal(IPC_FORWARDS.current.scheduleSkill, 1);

    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-auto-inbox-")));
    try {
      const ws = join(root, "workspace");
      const skillDir = join(root, "skill");
      await mkdir(ws);
      await mkdir(skillDir);
      await writeFile(join(skillDir, "skill.json"), JSON.stringify({ version: 1, id: "brief", description: "Brief", kind: "text", tools: [] }));
      await writeFile(join(skillDir, "SKILL.md"), "Short brief.");
      await writeFile(join(root, "config.json"), JSON.stringify({
        version: 2,
        authorizedDirectories: [{ path: ws, access: "readwrite" }],
        modules: { task: { enabled: true } },
        automation: { skills: [{ id: "brief", directory: skillDir }], hooks: [{ id: "h1", event: "thread.ready", handler: { type: "skill", id: "brief" } }] },
      }));

      let calls = 0;
      let bgAborted = false;
      const desk = await openWorkDesktop(root, new MockLanguageModelV3({
        doStream: async (opts) => {
          calls += 1;
          if (calls === 1) {
            try { await delay(60_000, undefined, { signal: opts.abortSignal }); }
            finally { bgAborted = opts.abortSignal?.aborted === true; }
          }
          return { stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "ok" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage }] }) };
        },
      }), "skills");
      try {
        await waitFor(() => calls === 1);
        assert.equal(canSubmitComposer(desk.bridge.snapshot().state), true);
        await desk.bridge.run("Preempt startup skill");
        await waitFor(() => desk.bridge.snapshot().state.kind === "idle");
        assert.equal(bgAborted, true);

        const diag = desk.bridge.getAutomationDiagnostics();
        const skill = diag.skills[0]!;
        assert.equal(JSON.stringify(diag).includes(root), false);
        assert.equal((await desk.bridge.runSkill({ id: skill.id, expectedHash: "0".repeat(64) })).ok, false);
        assert.equal((await desk.bridge.scheduleSkill({ id: skill.id, expectedHash: skill.hash, input: "x", runAt: "2099-01-01T00:00:00Z", permissions: ["shell_exec"] } as never)).ok, false);
        const once = await desk.bridge.scheduleSkill({ id: skill.id, expectedHash: skill.hash, input: "x", runAt: "2099-01-01T00:00:00Z" });
        assert.ok(once.ok && once.value.task);
        assert.equal((await desk.bridge.changeAutomationSchedule({ id: once.value.task.id, kind: "once", action: "cancel" })).ok, true);

        let clock = Date.now();
        const tasks = createTaskStore(join(ws, ".runloom/tasks.json"), { now: () => clock });
        const rem = await tasks.create({ prompt: "喝水", runAt: new Date(clock + 1000).toISOString(), arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 } });
        assert.ok(rem.ok);
        if (rem.ok) {
          clock += 2000;
          await tasks.claimNextDue();
          await tasks.finish(rem.value.id, { status: "completed", runId: null, resultText: "提醒：喝水", execution: "deterministic", notification: true });
          assert.equal((await readSavedTaskNotice(desk.bridge))?.resultText, "提醒：喝水");
          assert.equal((await desk.bridge.acknowledgeTaskResult(rem.value.id)).ok, true);
        }
      } finally {
        await desk.bridge.shutdown();
      }

      const envFile = join(root, "worker.env");
      const entry = join(root, "worker.js");
      await writeFile(envFile, "RUNLOOM_MODEL=mock\n");
      await writeFile(entry, "// fixture");
      await mkdir(join(ws, "data"), { recursive: true });
      const wLock = await acquireFlock(join(ws, "data", TASK_WORKER_LOCK_FILE_NAME));
      const nodeBin = await realpath(process.execPath);
      const wArgs = [nodeBin, `--env-file=${envFile}`, entry, "--home", ws, "--workspace", ws, "--notify", "--rss"];
      try {
        await createTaskWorkerHealthWriter(join(ws, "data"), { pid: 123, now: () => new Date("2026-10-10T00:00:00Z") }).heartbeat();
        const worker = createDesktopRssWorker({
          applicationHome: ws, workspace: ws, home: root, workerEntry: entry, platform: "darwin",
          env: { RUNLOOM_WORKER_NODE: nodeBin, RUNLOOM_WORKER_ENV_FILE: envFile },
          runner: async () => ({ exitCode: 0, stdout: `pid = 123\narguments = {\n${wArgs.join("\n")}\n}\n`, stderr: "SECRET" }),
        });
        assert.equal((await worker.automationStatus()).ready, true);
        assert.equal((await worker.setEnabled({ enabled: true, nodePath: "/evil" } as never)).ok, false);
        const symCfg = join(root, "sym-config.json");
        await symlink(join(root, "config.json"), symCfg);
        const symWorker = createDesktopRssWorker({ applicationHome: ws, workspace: ws, configPath: symCfg, home: root, workerEntry: entry, platform: "darwin", env: { RUNLOOM_WORKER_NODE: nodeBin, RUNLOOM_WORKER_ENV_FILE: envFile } });
        assert.match((await symWorker.automationStatus()).message ?? "", /符号链接/);
      } finally {
        await wLock.release();
      }

      const draftDir = join(root, "drafts");
      const dStore = new ConversationDraftStore(draftDir);
      const sc: ConversationDraftScope = { workspaceRoot: ws, directory: join(root, "transcripts"), threadId: "t1" };
      await dStore.saveDraft(sc, { text: "keep", excludeFromMemory: true });
      await assert.rejects(dStore.saveDraft(sc, { text: "长".repeat(23_000), excludeFromMemory: false }), /内容太长/);
      await assert.rejects(dStore.saveTaskDraft(sc, { kind: "instruction", taskId: "__proto__", text: "x" }), /Invalid/);
      assert.equal((await stat(dStore.path)).mode & 0o777, 0o600);

      let curScope = sc;
      let hostState = "running";
      let runRes: GetRunResponse = { ok: true, run: null };
      let steerRes: DesktopSteerResponse = { ok: false, reason: "failed" };
      const fakeHost = {
        info: () => curScope,
        current: { steer: async () => steerRes, snapshot: () => ({ state: { kind: hostState } }), getRun: async () => runRes },
      } as unknown as ConstructorParameters<typeof ConversationDraftSession>[0];
      const session = new ConversationDraftSession(fakeHost, dStore);
      await session.steer({ scope: sc, id: "st-1", expectedRunId: "r-1", text: "补一句", taskId: "task-1" });
      assert.equal((await session.load(sc)).uncertainSteer?.id, "st-1");
      assert.deepEqual(await session.steer({ scope: sc, id: "st-2", expectedRunId: "r-1", text: "x" }), { ok: false, reason: "unresolved" });
      hostState = "idle";
      await session.saveTask(sc, { kind: "instruction", taskId: "task-1", text: "补一句" });
      assert.equal(await session.release(sc, "st-1"), true);
      steerRes = { ok: true, steer: { id: "st-3", runId: "r-1", text: "keep", status: "applied", receivedAt: new Date().toISOString() } };
      await session.steer({ scope: sc, id: "st-3", expectedRunId: "r-1", text: "keep" });
      runRes = { ok: true, run: { runId: "r-1", threadId: "t1", phase: "primary", status: "running", startedAt: "", finishedAt: null, resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [], steers: [steerRes.steer] } };
      assert.equal((await session.acknowledge(sc, "st-3"))?.status, "applied");
      curScope = { ...sc, threadId: "t2" };
      assert.throws(() => session.save(sc, { text: "late", excludeFromMemory: false }), /会话已切换/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("guards Computer/Herdr binaries, Thread history streaming, notification helpers/routes, and build identity", async (t) => {
    const root = await realpath(await mkdtemp("/private/tmp/serika-devices-hist-"));
    try {
      const authDir = join(root, "auth");
      const authDir2 = join(root, "auth2");
      const bin = join(root, "bin");
      const home = join(root, "home");
      await Promise.all([mkdir(authDir), mkdir(authDir2), mkdir(bin), mkdir(home)]);
      const cua = join(bin, "cua-driver");
      const cuaLog = join(root, "cua.log");
      await writeFile(cua, `#!${process.execPath}\nimport {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(cuaLog)}, JSON.stringify({secret:process.env.TEST_API_KEY,bypass:process.env.CUA_DRIVER_AUTO_APPROVE})); console.log(JSON.stringify({apps:[{pid:1,bundle_id:'com.apple.TextEdit',running:true}]}));\n`);
      await chmod(cua, 0o700);
      const evilCua = join(authDir2, "cua-driver");
      await writeFile(evilCua, "#!/bin/sh\nexit 0\n");
      await chmod(evilCua, 0o700);
      const cfgPath = join(root, "config.json");
      await writeFile(cfgPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: authDir, access: "readwrite" }], modules: { computer: { enabled: false }, terminal: { enabled: true } } }));

      const conn = new ComputerConnection({ configPath: cfgPath, cwd: root, env: { HOME: home, PATH: bin, TEST_API_KEY: "sec", CUA_DRIVER_AUTO_APPROVE: "1" }, directory: authDir, authorizedDirectories: [authDir, authDir2], dataDirectory: join(home, "data") });
      assert.deepEqual(await conn.find(), [cua]);
      assert.equal((await conn.check(cua)).ok, true);
      assert.deepEqual(JSON.parse(await readFile(cuaLog, "utf8")), {});
      await assert.rejects(conn.check(evilCua), /授权目录之外/);
      const view = await conn.view();
      await assert.rejects(conn.save({ enabled: true, executable: cua, allowedBundleIds: ["*"], expectedRevision: view.revision }));
      await conn.save({ enabled: true, executable: cua, allowedBundleIds: ["com.apple.TextEdit"], expectedRevision: view.revision });
      if (process.platform === "darwin") {
        await unlink(cua);
        await assert.rejects(resolveTuiModuleConfig({ configPath: cfgPath }, { cwd: root }), ComputerDriverUnavailableError);
        assert.equal(await disableUnavailableComputer({ configPath: cfgPath, cwd: root, confirm: async () => true }), true);
      }

      const herdrBin = join(bin, "herdr");
      await writeFile(herdrBin, `#!${process.execPath}\nconst a=process.argv.slice(2).join(' '); if(process.env.HERDR_SESSION||process.env.TEST_API_KEY)process.exit(9); if(a==='session list --json')console.log(JSON.stringify({sessions:[{name:'s1',running:true}]})); else if(a==='--session s1 pane list')console.log(JSON.stringify({result:{panes:[{pane_id:'p1',terminal_id:'t1',terminal_title_stripped:'Pi'}]}})); else process.exit(3);\n`);
      await chmod(herdrBin, 0o700);
      const evilHerdr = join(authDir2, "herdr");
      await writeFile(evilHerdr, "#!/bin/sh\nexit 0\n");
      await chmod(evilHerdr, 0o700);
      const herdr = new HerdrTargets({ env: { HOME: home, PATH: bin, HERDR_SESSION: "leak", TEST_API_KEY: "sec" }, cwd: root, authorizedDirectory: authDir, authorizedDirectories: [authDir, authDir2] });
      assert.equal((await herdr.sessions())[0]?.name, "s1");
      await assert.rejects(herdr.panes("bad; rm -rf /"), /会话名称无效/);
      await assert.rejects(new HerdrTargets({ env: { HOME: home, PATH: authDir2 }, cwd: root, authorizedDirectory: authDir, authorizedDirectories: [authDir, authDir2] }).sessions(), /授权目录之外/);

      const paths = createResidentPaths(join(root, "res-p"), join(root, "sock", "h.sock"));
      const scope = { applicationHome: join(root, "res-p"), configPath: cfgPath };
      const srv = await startResidentServer({ paths, scope, createRuntime: (send) => DesktopRuntime.create({ applicationHome: scope.applicationHome, cwd: root, env: { HOME: home, PATH: bin, RUNLOOM_CONFIG: cfgPath }, modelAlias: "mock", model: createDemoModel(), send }) });
      const cli = await ResidentClient.connect({ paths, scope, send: () => {} });
      try {
        await cli.setHerdrTarget({ target: { session: "s1", paneId: "p1", terminalId: "t1" }, expected: null });
        assert.equal(cli.info().terminalTarget?.paneId, "p1");
      } finally {
        cli.detach();
        await srv.runtime.shutdown();
        await srv.close();
      }

      const histDir = join(root, "hist");
      await mkdir(histDir);
      const store = new JsonlAgentStore({ directory: histDir });
      await store.save("th1", [{ id: "u", role: "user", parts: [{ type: "text", text: "香蕉计划" }] }]);
      assert.equal((await inspectThread({ threadId: "th1", transcriptDirectory: histDir }, "香蕉")).matchesQuery, true);
      const origParse = JSON.parse;
      let parses = 0;
      const parseSpy = t.mock.method(JSON, "parse", (...a: Parameters<typeof origParse>) => { parses += 1; return origParse(...a); });
      await inspectThread({ threadId: "th1", transcriptDirectory: histDir });
      parseSpy.mock.restore();
      assert.equal(parses, 0);
      const tailFile = join(histDir, `${createHash("sha256").update("tail").digest("hex")}.jsonl`);
      await writeFile(tailFile, `${JSON.stringify({ v: 1, type: "thread.messages.committed", threadId: "tail", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "保存" }] }] })}\n${"x".repeat(1025)}\n`);
      await assert.rejects(async () => { for await (const _ of readCommittedTranscriptLines(tailFile, { maxLineBytes: 1024 })) { /* consume */ } }, /超过/);

      const helperBin = join(root, "dist/native/Serika Notifications.app/Contents/MacOS/SerikaNotifications");
      await mkdir(dirname(helperBin), { recursive: true });
      await writeFile(helperBin, "helper");
      await chmod(helperBin, 0o700);
      const nEnv = { RUNLOOM_NOTIFICATION_HELPER: "/old/helper" };
      await configureBundledNotifications({ resourcesPath: join(root, "res"), desktopRoot: root, packaged: false, env: nEnv, platform: "darwin" });
      assert.equal(nEnv.RUNLOOM_NOTIFICATION_HELPER, await realpath(helperBin));
      assert.equal((await openSystemNotificationSettings(async () => {}, "darwin")).ok, true);
      const readiness = createNotificationReadiness({ workspace: authDir, env: nEnv, platform: "darwin", runner: async () => ({ exitCode: 0, stdout: "  authorization authorized\n", stderr: "SECRET" }) });
      assert.equal((await readiness.status()).authorization, "authorized");
      assert.equal((await createNotificationReadiness({ workspace: root, env: nEnv, platform: "darwin" }).test()).ok, false);

      const tStore = createTaskStore(join(authDir, ".runloom/tasks.json"));
      const tCreated = await tStore.create({ prompt: "r", runAt: new Date(Date.now() + 60_000).toISOString() });
      if (tCreated.ok) {
        assert.equal((await openTaskNotificationResult(taskResultLink(authDir, tCreated.value.id), authDir, (id) => tStore.get(id))).taskId, tCreated.value.id);
        await assert.rejects(openTaskNotificationResult(taskResultLink("/foreign", tCreated.value.id), authDir, (id) => tStore.get(id)), /另一个工作区/);
        await assert.rejects(openTaskNotificationResult(`${taskResultLink(authDir, tCreated.value.id)}&execute=1`, authDir, (id) => tStore.get(id)), /链接无效/);
      }

      const manifest: DesktopBuildManifest = {
        schemaVersion: 1, id: "0123456789abcdef", version: "0.1.0", builtAt: "2026-10-08T00:00:00.000Z",
        frontendSource: { revision: "a".repeat(40), dirty: false }, backendSource: { revision: "b".repeat(40), dirty: false },
        backendDistFingerprint: "c".repeat(64),
      };
      const bDir = mkdtempSync(join(tmpdir(), "serika-build-"));
      try {
        const bPath = join(bDir, "build.json");
        writeFileSync(bPath, JSON.stringify(manifest));
        const readBuild = createLoadedBuildReader(manifest, manifest.backendDistFingerprint, bPath);
        assert.equal(readBuild().diskBuild, "same");
        writeFileSync(bPath, "corrupt");
        assert.equal(readBuild().diskBuild, "unavailable");
        assert.equal(workerBuildStatus({ running: true, processStartedAt: "2026-10-07T00:00:00.000Z" }, manifest)?.warning, true);
        assert.match(buildStatus({ ...readBuild(), host: "resident" }, { ...manifest, id: "fedcba9876543210" }).text, /常驻/);
        mkdirSync(join(bDir, "dist"));
        writeFileSync(join(bDir, "dist", "app.js"), "export const x = 1;");
        const fp = fingerprintBackendDist([join(bDir, "dist")]);
        writeFileSync(join(bDir, "dist", "app.test.js"), "ignored");
        assert.equal(fingerprintBackendDist([join(bDir, "dist")]), fp);
      } finally {
        rmSync(bDir, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
