import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simulateReadableStream, tool, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import type { AfterToolCallInput, AgentDefinition, AgentEvent, BeforeToolExecute, BeforeToolExecuteInput, RunHandle, RunResult } from "@serika/core";
import { createRuntimeApp, PRIMARY_AGENT_ID, type RuntimeApp } from "./app.js";
import { assertAssemblyCombination } from "./assembly.js";
import { createAssistantController } from "./assistant-controller.js";
import { builtinMemoryHookRules, compileHookRules, hooksConfigSchema, MAX_HOOK_RULES, type HookEvent, type HookRule } from "./automation-hooks.js";
import { capabilityStatus, scrubCapabilityTools } from "./capability-status.js";
import { chatAttachmentParts, validateChatAttachments, type ChatAttachment } from "./chat-attachments.js";
import type { CheckpointSnapshot } from "./checkpoint-store.js";
import { DEFAULT_CONTEXT_BUDGET_CONFIG, estimateMessageTokens } from "./context-budget.js";
import { contextSummaryPrompt } from "./context-compaction.js";
import { createTaskTimeSource } from "./context-sources.js";
import { createDemoModel, isDemoModel } from "./demo-model.js";
import { createExecutionRecordStore, EXECUTION_RECORD_FILE } from "./execution-record-store.js";
import { acquireFlock, tryAcquireFlock } from "./flock.js";
import { renderHome, type HomeOptions } from "./home.js";
import { ModelCallLog } from "./model-call-log.js";
import { createModuleHost, type AgentModule, type ModuleContext } from "./module-host.js";
import { createPomodoroService } from "./modules/pomodoro-module.js";
import { identifyProject, selectProject } from "./project.js";
import { resolveWorkspace } from "./resolve-workspace.js";
import { captureResumeObservation, createResumeContextMessage, formatResumeObservation, RESUME_CONTEXT_MAX_BYTES, RESUME_CONTEXT_MESSAGE_ID, resumeMatchesCheckpoint } from "./resume-observation.js";
import { beginRoundOutputTiming } from "./round-output-timing.js";
import { composeExtensions } from "./runtime-extension.js";
import { createTaskStore, type TaskListInput, type TaskListV3, type TaskStoreResult } from "./task-store.js";
import { createToolConfirmation, type PendingToolApproval } from "./tool-confirmation.js";
import { createWorkTaskStore, workTaskPhase } from "./work-task-store.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function makeDir(prefix = "serika-ctrl-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const usage = {
  inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

function capture(): { output: PassThrough; text(): string } {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer | string) => { text += chunk.toString(); });
  return { output, text: () => text };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for controller state");
    await delay(2);
  }
}

function runResult(runId: string, status: RunResult["status"]): RunResult {
  return { runId, threadId: "controller-thread", status, text: "", steps: 0, usage: {} };
}

function mockHandle(runId: string, pending: { promise: Promise<RunResult>; resolve(value: RunResult): void }, onCancel: () => void): RunHandle {
  return {
    runId,
    events: (async function* (): AsyncGenerator<AgentEvent> {})(),
    result: pending.promise,
    cancel: async () => { onCancel(); pending.resolve(runResult(runId, "cancelled")); },
  };
}

function streamResponse(call?: { id: string; tool: string; input: unknown }, text = "ok") {
  return { stream: simulateReadableStream({ chunks: [
    { type: "stream-start" as const, warnings: [] },
    ...(call
      ? [{ type: "tool-call" as const, toolCallId: call.id, toolName: call.tool, input: JSON.stringify(call.input) }]
      : [{ type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" }]),
    { type: "finish" as const, finishReason: { unified: call ? "tool-calls" as const : "stop" as const, raw: undefined }, usage },
  ] }) };
}

function appWith(overrides: Partial<RuntimeApp> = {}): RuntimeApp {
  return {
    tuiMode: true,
    agentId: PRIMARY_AGENT_ID,
    runtime: { run: async () => { throw new Error("unexpected Run"); } } as unknown as RuntimeApp["runtime"],
    store: { getMessages: async () => [] } as unknown as RuntimeApp["store"],
    executionRecords: {
      claimThread: async () => ({ release: async () => undefined }),
      recoverInterrupted: async () => 0,
      finishRun: async () => undefined,
      listRuns: async () => [],
      getRun: async () => null,
    } as unknown as RuntimeApp["executionRecords"],
    enableExecutionRecords: () => undefined,
    projectExecutionRuns: async (runs) => runs,
    bindNextExecutionWorkTask: () => () => undefined,
    workTasks: undefined,
    workTaskContext: { begin: () => undefined, end: () => undefined },
    threadId: "controller-thread",
    directory: "/private/tmp/controller-transcripts",
    workspaceRoot: undefined,
    projectDirectory: undefined,
    project: null,
    moduleConfig: undefined,
    toolConfirmation: undefined,
    commands: undefined,
    getContextDiagnostics: async () => ({ ok: false, error: { code: "TEST", message: "not configured" } }),
    resume: undefined,
    renderHome: async () => undefined,
    registerNotificationRedraw: () => undefined,
    dispose: () => undefined,
    ...overrides,
  };
}

function regTool(name: string): RegisteredTool {
  return {
    metadata: { name, version: "1", risk: "read", timeoutMs: 1_000, idempotent: true },
    tool: tool({ inputSchema: z.object({}), execute: async () => "ok" }) as ToolSet[string],
  };
}

describe("createRuntimeApp & assembly", () => {
  for (const boundary of ["file", "directory"] as const) {
    it(`receipt ${boundary} sync failure prevents model dispatch and a later Run`, async (t) => {
      const root = await makeDir("serika-sync-fault-");
      let requests = 0;
      const model = new MockLanguageModelV3({ doStream: async () => { requests++; throw new Error("must not dispatch"); } });
      const app = await createRuntimeApp({
        directory: join(root, "transcripts"), assistant: { threadId: "sync-fault" },
        modelAlias: "scripted", model, output: capture().output, env: {}, cwd: root,
      });
      try {
        app.enableExecutionRecords();
        const probe = await open(join(root, "probe"), "w"), proto = Object.getPrototypeOf(probe), orig = proto.sync;
        await probe.close();
        let syncs = 0;
        const injected = t.mock.method(proto, "sync", async function (this: typeof probe) {
          const kind = (await this.stat()).isDirectory() ? "directory" : "file";
          if (kind === boundary && ++syncs === 2) throw new Error("receipt persistence fault");
          return orig.call(this);
        });
        const handle = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }] });
        assert.equal((await handle.result).status, "failed");
        injected.mock.restore();
        assert.equal(requests, 0);
        await assert.rejects(app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u2", role: "user", parts: [{ type: "text", text: "stop" }] }] }), /restart|reconcile/);
        assert.equal(requests, 0);
        assert.deepEqual((await app.executionRecords.getRun(app.threadId, handle.runId))?.tools, []);
      } finally { app.dispose(); }
    });
  }

  it("preserves injected timer, single memory writer, and research delivery checks across assembly configs", async () => {
    const root = await makeDir("serika-app-cfg-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const configPath = join(root, "config.json");
    const service = createPomodoroService({ desktopNotifier: () => undefined });
    const assemble = (thread: string, cfg: object) => writeFile(configPath, JSON.stringify({ version: 2, ...cfg })).then(() =>
      createRuntimeApp({
        directory: join(root, "transcripts"), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: thread, configPath },
        modelAlias: "mock", model: createDemoModel(), output: capture().output, env: {}, cwd: root, pomodoroService: service,
      }));
    let app: RuntimeApp | undefined;
    try {
      app = await assemble("t1", { modules: { pomodoro: { enabled: true } } });
      await app.commands!.get("pomodoro")!.execute("start 3");
      const initial = service.status().status;
      assert.equal(initial.state, "running");
      app.dispose();
      app = await assemble("t2", { modules: { pomodoro: { enabled: false } } });
      assert.equal(app.commands!.has("pomodoro"), false);
      assert.equal(service.status().status.state, "running");
      app.dispose();
      app = await assemble("t3", { modules: { pomodoro: { enabled: true } } });
      const current = service.status().status;
      assert.equal(current.state === "running" && initial.state === "running" && current.endsAt === initial.endsAt, true);
      await app.commands!.get("pomodoro")!.execute("cancel");
      assert.equal(service.status().status.state, "idle");
      app.dispose(); app = undefined;

      for (const cfg of [
        { autoConsolidate: false, web: false, search: false, files: true },
        { autoConsolidate: true, web: true, search: true, files: true },
        { autoConsolidate: false, web: true, search: false, files: false },
      ]) {
        await writeFile(configPath, JSON.stringify({
          version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }],
          modules: { memory: { enabled: true, autoConsolidate: cfg.autoConsolidate }, "read-file": { enabled: cfg.files }, web: { enabled: cfg.web, search: { enabled: cfg.search } } },
        }));
        let names: string[] = []; let system = "";
        const model = new MockLanguageModelV3({ doStream: async (opts) => {
          names = opts.tools?.flatMap((t) => (t.type === "function" ? [t.name] : [])) ?? [];
          system = JSON.stringify(opts.prompt.filter((m) => m.role === "system"));
          return streamResponse();
        } });
        app = await createRuntimeApp({ directory: join(root, `tr-${cfg.autoConsolidate}-${cfg.web}-${cfg.files}`), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: "writer", configPath }, modelAlias: "mock", model, output: capture().output, env: {}, cwd: root });
        const handle = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "Compare sources." }] }] });
        assert.equal((await handle.result).status, "completed");
        assert.deepEqual(names.filter((n) => n.startsWith("memory_")).sort(), ["memory_read", "memory_write"]);
        assert.equal(app.memoryExtraction !== undefined, cfg.autoConsolidate);
        assert.equal(names.includes("web_fetch"), cfg.web);
        assert.equal(names.includes("web_search"), cfg.search);
        assert.equal(names.includes("read_file"), cfg.files);
        if (cfg.web) {
          assert.match(system, /directly supplied URLs without search/);
          if (cfg.files) assert.match(system, /read_file the saved report before final delivery/);
          else assert.doesNotMatch(system, /read_file the saved report/);
        } else {
          assert.doesNotMatch(system, /directly supplied URLs without search/);
        }
        if (cfg.search) assert.match(system, /If web_search is refused/);
        app.dispose(); app = undefined;
      }
    } finally { app?.dispose(); service.dispose(); }
  });

  it("assembles demo & TUI surfaces, enforces run/inactivity timeouts, and streams Shell progress", async () => {
    const root = await makeDir("serika-app-rt-");
    const workspace = join(root, "workspace"); await mkdir(workspace);
    // Two isolated assistants in one process
    const rootB = await makeDir("serika-app-rt-b-");
    const wsB = join(rootB, "workspace"); await mkdir(wsB);
    const cfgA = join(root, "a.json"), cfgB = join(rootB, "b.json");
    await writeFile(cfgA, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { memory: { enabled: true } } }));
    await writeFile(cfgB, JSON.stringify({ version: 2, authorizedDirectories: [{ path: wsB, access: "readwrite" }], modules: { memory: { enabled: true } } }));
    const appA = await createRuntimeApp({ directory: join(root, "ta"), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: "same", configPath: cfgA }, modelAlias: "mock", model: createDemoModel(), demoTools: true, output: capture().output, env: {}, cwd: root });
    const appB = await createRuntimeApp({ directory: join(rootB, "tb"), assistant: { dataDirectory: join(wsB, ".runloom"), threadId: "same", configPath: cfgB }, modelAlias: "mock", model: createDemoModel(), demoTools: true, output: capture().output, env: {}, cwd: rootB });
    try {
      const unsub = appA.toolConfirmation?.subscribePending((p) => { if (p) appA.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" }); });
      assert.equal((await (await appA.runtime.run({ agentId: appA.agentId, threadId: "same", messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "2 + 3" }] }] })).result).status, "completed");
      unsub?.();
      assert.ok((await appA.store.getMessages("same")).length >= 2);
      assert.deepEqual(await appB.store.getMessages("same"), []);
      assert.deepEqual(await readdir(wsB), []);
    } finally { appA.dispose(); appB.dispose(); }

    // Contradictory assembly combination refused before touching disk
    assert.throws(() => assertAssemblyCombination({ configPath: "/c.json", workspace: "/w" }), /--workspace/);
    assert.throws(() => assertAssemblyCombination({ configPath: "/c.json", todoistEnabled: true }), /--todoist/);
    const empty = await makeDir("serika-asm-bad-");
    await assert.rejects(createRuntimeApp({ directory: join(empty, "t"), assistant: { dataDirectory: join(empty, ".runloom"), configPath: join(empty, "missing.json"), workspace: empty }, modelAlias: "mock", model: createDemoModel(), output: new PassThrough(), env: {}, cwd: empty }), /--config cannot be combined/);
    assert.deepEqual(await readdir(empty), []);

    // Demo runtime (non-TUI) vs TUI surfaces
    const demoDir = await makeDir("serika-demo-");
    const demo = await createRuntimeApp({ directory: demoDir, modelAlias: "mock", model: createDemoModel(), output: capture().output, env: {}, cwd: demoDir });
    try {
      assert.equal(demo.tuiMode, false);
      assert.equal(demo.toolConfirmation, undefined);
      assert.equal((await (await demo.runtime.run({ agentId: demo.agentId, threadId: demo.threadId, messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "20 + 22" }] }] })).result).status, "completed");
    } finally { demo.dispose(); demo.dispose(); }

    const tuiOut = capture();
    const tuiCfg = join(root, "tui.json");
    await writeFile(tuiCfg, JSON.stringify({ version: 2, modules: {} }));
    const tui = await createRuntimeApp({ directory: join(root, "tui-tr"), assistant: { dataDirectory: join(root, "tui-data"), threadId: "app-test", configPath: tuiCfg }, modelAlias: "mock", model: createDemoModel(), output: tuiOut.output, env: {}, cwd: root });
    try {
      assert.deepEqual([...tui.commands!.keys()].sort(), ["capabilities", "history", "home", "modules", "permissions"]);
      await tui.commands!.get("modules")!.execute("");
      assert.match(tuiOut.text(), /主 Run 步数上限: 8/);
      assert.equal(tui.moduleConfig?.maxSteps, 8);
    } finally { tui.dispose(); }

    // Model inactivity vs total Run timeout
    const idleCfg = join(root, "idle.json");
    await writeFile(idleCfg, JSON.stringify({ version: 2, modules: {}, run: { modelTimeoutMs: 80, totalTimeoutMs: 240 } }));
    for (const progressing of [false, true]) {
      let timer: ReturnType<typeof setInterval> | undefined;
      const app = await createRuntimeApp({
        directory: join(root, progressing ? "prog" : "stall"),
        assistant: { dataDirectory: join(root, "idle-data"), threadId: "idle", configPath: idleCfg },
        modelAlias: "mock", output: capture().output, env: {}, cwd: root,
        model: new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            c.enqueue({ type: "text-start", id: "a" });
            c.enqueue({ type: "text-delta", id: "a", delta: "x" });
            if (progressing) timer = setInterval(() => c.enqueue({ type: "text-delta", id: "a", delta: "x" }), 20);
          },
          cancel() { clearInterval(timer); },
        }) }) }),
      });
      try {
        const res = await (await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "hi" }] }] })).result;
        assert.equal(res.status, progressing ? "timed_out" : "failed");
        assert.equal(res.error?.code, progressing ? "RUN_TIMEOUT" : "MODEL_TIMEOUT");
      } finally { clearInterval(timer); app.dispose(); }
    }

    // Shell progress streaming before tool result
    const shCfg = join(root, "sh.json");
    await writeFile(shCfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { shell: { enabled: true, timeoutMs: 1_000 } }, run: { totalTimeoutMs: 3_000 } }));
    let calls = 0;
    const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.stdout.write('ready'); setTimeout(() => process.stderr.write('done'), 120)")}`;
    const shApp = await createRuntimeApp({
      directory: join(root, "sh-tr"), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: "sh", configPath: shCfg },
      modelAlias: "mock", output: capture().output, env: {}, cwd: root,
      model: new MockLanguageModelV3({ doStream: async () => ++calls === 1 ? streamResponse({ id: "sp", tool: "shell_exec", input: { command: cmd } }) : streamResponse(undefined, "done") }),
    });
    try {
      let settled = false;
      const progress: Array<{ seq: number; text: string; stream: string; before: boolean }> = [];
      shApp.subscribeShellProgress?.((e) => { progress.push({ seq: e.sequence, text: e.text, stream: e.stream, before: !settled }); });
      const handle = await shApp.runtime.run({ agentId: shApp.agentId, threadId: shApp.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "run" }] }] });
      const rp = handle.result.then((r) => { settled = true; return r; });
      await waitFor(() => shApp.toolConfirmation?.getPending() !== undefined);
      assert.equal(shApp.toolConfirmation!.resolveApproval({ approvalId: shApp.toolConfirmation!.getPending()!.approvalId, decision: "allow" }), true);
      assert.equal((await rp).status, "completed");
      assert.deepEqual(progress.map((p) => p.text), ["ready", "done"]);
      assert.deepEqual(progress.map((p) => p.stream), ["stdout", "stderr"]);
      assert.equal(progress.every((p) => p.before), true);
    } finally { shApp.dispose(); }
  });

  it("supersedes obsolete memory references and reports reference selection failure diagnostics", async () => {
    const root = await makeDir("serika-app-mem-diag-");
    const workspace = join(root, "workspace"); await mkdir(workspace);
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { memory: { enabled: true } }, contextCompaction: { ...DEFAULT_CONTEXT_BUDGET_CONFIG, enabled: true } }));
    const prompts: string[][] = [];
    const model = new MockLanguageModelV3({ doStream: async (opts) => { prompts.push(opts.prompt.map((m) => JSON.stringify(m))); return streamResponse(undefined, "Earlier selected entries: []"); } });
    const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(workspace, ".runloom"), threadId: "cm", configPath }, modelAlias: "mock", model, output: capture().output, env: {}, cwd: root });
    try {
      assert.equal((await (await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "before" }] }] })).result).status, "completed");
      assert.ok((await app.memoryStore!.add({ scope: { kind: "user" }, text: "reports use three steps" })).ok);
      assert.equal((await (await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "m2", role: "user", parts: [{ type: "text", text: "after" }] }] })).result).status, "completed");
      assert.equal(prompts[1]!.filter((m) => m.includes("Memory updates supersede") && m.includes("reports use three steps")).length, 1);
      const saved = await app.store.getMessages(app.threadId);
      assert.deepEqual(saved.find((m) => m.id === "m2")?.parts, [{ type: "text", text: "after" }]);
      await writeFile(join(workspace, ".runloom", "memory.json"), "not JSON");
      assert.equal((await (await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "m3", role: "user", parts: [{ type: "text", text: "broken" }] }] })).result).status, "failed");
      const diag = await app.getContextDiagnostics();
      assert.equal(diag.ok && diag.value.lastPreparation?.outcome, "failed");
      assert.equal(diag.ok && diag.value.lastPreparationSource?.messageId, "m3");
    } finally { app.dispose(); }
  });

  it("runs Computer reads automatically and denies actions before driver dispatch", { skip: process.platform !== "darwin" }, async () => {
    const root = await makeDir("serika-app-computer-");
    const executable = join(root, "driver"), marker = join(root, "must-not-exist"), calls = join(root, "calls.jsonl");
    await writeFile(executable, `#!${process.execPath}\nconst fs=require('node:fs'),n=process.argv[3];fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(n)+'\\n');if(n==='list_apps')console.log(JSON.stringify({apps:[{pid:123,bundle_id:'com.apple.TextEdit',running:true}]}));else if(n==='list_windows')console.log(JSON.stringify({windows:[{pid:123,window_id:456,title:'fx'}]}));else{fs.writeFileSync(${JSON.stringify(marker)},'bad');console.log('{}')}`);
    await chmod(executable, 0o700);
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 2, modules: { computer: { enabled: true, executable, allowedBundleIds: ["com.apple.TextEdit"] } } }));
    let step = 0;
    const model = new MockLanguageModelV3({ doStream: async () => {
      const i = step++;
      if (i === 0) return streamResponse({ id: "c0", tool: "computer_observe", input: { bundleId: "com.apple.TextEdit" } });
      if (i === 1) return streamResponse({ id: "c1", tool: "computer_action", input: { bundleId: "com.apple.TextEdit", pid: 123, windowId: 456, observationId: "inv", elementToken: "inv", action: "click" } });
      return streamResponse(undefined, "done");
    } });
    const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(root, "data"), threadId: "cd", configPath }, modelAlias: "mock", model, output: capture().output, env: {}, cwd: root });
    const handle = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "observe" }] }] });
    try {
      await waitFor(() => app.toolConfirmation?.getPending()?.toolName === "computer_action");
      assert.equal(app.toolConfirmation!.resolveApproval({ approvalId: app.toolConfirmation!.getPending()!.approvalId, decision: "deny" }), true);
      assert.equal((await handle.result).status, "completed");
      await assert.rejects(access(marker));
      assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n").map((l) => JSON.parse(l)), ["list_apps", "list_windows"]);
    } finally { await handle.cancel(); await handle.result; app.dispose(); }
  });
});

describe("AssistantController lifecycle, receipts & WorkTasks", () => {
  it("records confirmation timestamps across restart, drives demo turns, and fails closed on corrupt records", async () => {
    const dir = await makeDir("serika-ctrl-trace-");
    const ctrl = createAssistantController(await createRuntimeApp({ directory: dir, assistant: { threadId: "tc" }, modelAlias: "mock", model: createDemoModel(), output: new PassThrough(), env: {}, cwd: dir }));
    try {
      assert.ok((await ctrl.run("What is 20 + 22?")).ok);
      await waitFor(() => ctrl.getSnapshot().pendingApproval !== null);
      const pending = ctrl.getSnapshot().pendingApproval!;
      assert.equal(pending.toolName, "add");
      assert.equal(ctrl.confirm({ approvalId: pending.approvalId, decision: "allow" }), true);
      await waitFor(() => ctrl.getSnapshot().state.kind === "idle");
      const rec = (await ctrl.runs.list())[0]!;
      assert.ok(rec.tools[0]?.approvalRequestedAt);
      assert.equal(rec.tools[0]?.status, "completed");
      assert.equal((await createExecutionRecordStore(dir).getRun("tc", rec.runId))?.tools[0]?.approvalRequestedAt, rec.tools[0]?.approvalRequestedAt);
    } finally { await ctrl.shutdown(); }

    const badDir = await makeDir("serika-ctrl-bad-");
    const badFile = join(badDir, EXECUTION_RECORD_FILE);
    await writeFile(badFile, "{broken");
    const badCtrl = createAssistantController(await createRuntimeApp({ directory: badDir, modelAlias: "mock", model: createDemoModel(), output: new PassThrough(), env: {}, cwd: badDir }));
    try {
      assert.deepEqual(await badCtrl.run("20 + 22"), { ok: false, reason: "starting" });
      assert.equal(await readFile(badFile, "utf8"), "{broken");
    } finally { await badCtrl.shutdown(); }
  });

  it("enforces WorkTask ownership, reconciliation, shell receipts, verified artifacts, and memory exclusion", async () => {
    const workspace = await makeDir("serika-ctrl-wt-");
    const tA = await makeDir("serika-ctrl-wt-a-"), tB = await makeDir("serika-ctrl-wt-b-");
    const makeStore = (dir: string, ids?: string[]) => createWorkTaskStore(createTaskStore(join(workspace, ".runloom/tasks.json")), {
      workspace, executionRecords: createExecutionRecordStore(dir), ...(ids ? { generateId: () => ids.shift() ?? "x" } : {}),
    });
    const first = createAssistantController(appWith({ directory: tA, workspaceRoot: workspace, workTasks: makeStore(tA), executionRecords: createExecutionRecordStore(tA) }));
    assert.deepEqual(await first.workTasks.list(), { ok: true, value: [] });
    const second = createAssistantController(appWith({ directory: tB, workspaceRoot: workspace, workTasks: makeStore(tB), executionRecords: createExecutionRecordStore(tB) }));
    try {
      const blocked = await second.workTasks.list();
      assert.equal(!blocked.ok && blocked.error.code, "WORK_TASK_INVALID_STATE");
    } finally { await second.shutdown(); await first.shutdown(); }

    // Unknown write run requires explicit reconciliation; no bypass cancel or replay
    const execRec = createExecutionRecordStore(tA);
    const wt = makeStore(tA, ["task-rec", "recon-1"]);
    const created = await wt.create({ threadId: "controller-thread", goal: "Resume", constraints: [], acceptance: [{ id: "h", description: "review", method: "human", verification: { kind: "human" }, required: true }] });
    assert.ok(created.ok);
    await wt.beginRun(created.value.id, { expectedRevision: 1, runId: "run-u" });
    await execRec.startRun({ runId: "run-u", threadId: "controller-thread", workTaskId: created.value.id, phase: "primary" });
    await execRec.recordToolEvent("run-u", { id: "e1", type: "tool.call.requested", runId: "run-u", threadId: "controller-thread", sequence: 1, occurredAt: "2026-09-30T00:00:00.000Z", data: { toolCallId: "w", toolName: "write_file", input: { path: "r.md", content: "x" } } });
    await execRec.recordToolEvent("run-u", { id: "e2", type: "tool.call.started", runId: "run-u", threadId: "controller-thread", sequence: 2, occurredAt: "2026-09-30T00:00:01.000Z", data: { toolCallId: "w", toolName: "write_file" } });
    let modelRuns = 0;
    const rc = createAssistantController(appWith({ directory: tA, workspaceRoot: workspace, workTasks: wt, executionRecords: execRec, runtime: { run: async () => { modelRuns++; throw new Error("no"); } } as unknown as RuntimeApp["runtime"] }));
    try {
      const rec = await rc.workTasks.get(created.value.id);
      assert.equal(rec.ok && workTaskPhase(rec.value), "needs_review");
      if (!rec.ok) return;
      assert.equal((await rc.workTasks.cancel({ id: rec.value.id, expectedRevision: rec.value.revision })).ok, false);
      assert.equal((await rc.workTasks.reconcile({ id: rec.value.id, expectedRevision: rec.value.revision, observedOutcome: "still_unknown", decision: "continue", note: "unclear" })).ok, false);
      const ok = await rc.workTasks.reconcile({ id: rec.value.id, expectedRevision: rec.value.revision, observedOutcome: "not_applied", decision: "continue", note: "checked missing" });
      assert.equal(ok.ok && workTaskPhase(ok.value), "paused");
      assert.equal(modelRuns, 0);
    } finally { await rc.shutdown(); }

    // Pre-existing artifact rejected; task-owned write receipt snapshots sha256; shell zero-exit receipt passes
    await writeFile(join(workspace, "report.md"), "verified\n");
    const wtArt = makeStore(tB, ["task-art"]);
    const artRec = createExecutionRecordStore(tB);
    const aTask = await wtArt.create({ threadId: "controller-thread", goal: "Report", constraints: [], acceptance: [{ id: "a", description: "exists", method: "automatic", verification: { kind: "artifact_exists", path: "report.md" }, required: true }] });
    assert.ok(aTask.ok);
    await wtArt.beginRun(aTask.value.id, { expectedRevision: 1, runId: "run-art" });
    await wtArt.pause(aTask.value.id, 2);
    await artRec.startRun({ runId: "run-art", threadId: "controller-thread", workTaskId: aTask.value.id, phase: "primary" });
    await artRec.finishRun("run-art", runResult("run-art", "completed"));
    const ac = createAssistantController(appWith({ directory: tB, workspaceRoot: workspace, workTasks: wtArt, executionRecords: artRec }));
    try {
      const fail = await ac.workTasks.submitDelivery({ id: aTask.value.id, expectedRevision: 3, summary: "no receipt", artifactRefs: ["report.md"] });
      assert.equal(fail.ok && fail.value.acceptance[0]?.status, "failed");
    } finally { await ac.shutdown(); }

    const tC = await makeDir("serika-ctrl-wt-c-");
    const wtOk = makeStore(tC, ["task-ok"]);
    const okRec = createExecutionRecordStore(tC);
    const oTask = await wtOk.create({ threadId: "controller-thread", goal: "Verify", constraints: [], acceptance: [
      { id: "a", description: "exists", method: "automatic", verification: { kind: "artifact_exists", path: "report.md" }, required: true },
      { id: "s", description: "cmd", method: "automatic", verification: { kind: "shell_exit_zero", command: "pnpm check", cwd: "." }, required: true },
    ] });
    assert.ok(oTask.ok);
    await wtOk.beginRun(oTask.value.id, { expectedRevision: 1, runId: "run-ok" });
    await wtOk.pause(oTask.value.id, 2);
    await okRec.startRun({ runId: "run-ok", threadId: "controller-thread", workTaskId: oTask.value.id, phase: "primary" });
    await okRec.recordToolEvent("run-ok", { id: "w1", type: "tool.call.requested", runId: "run-ok", threadId: "controller-thread", sequence: 1, occurredAt: "2026-09-30T00:00:00.000Z", data: { toolCallId: "w", toolName: "write_file", input: { path: "report.md", content: "verified\n" } } });
    await okRec.recordToolEvent("run-ok", { id: "w2", type: "tool.call.started", runId: "run-ok", threadId: "controller-thread", sequence: 2, occurredAt: "2026-09-30T00:00:01.000Z", data: { toolCallId: "w", toolName: "write_file" } });
    await okRec.recordToolEvent("run-ok", { id: "w3", type: "tool.call.completed", runId: "run-ok", threadId: "controller-thread", sequence: 3, occurredAt: "2026-09-30T00:00:02.000Z", data: { toolCallId: "w", toolName: "write_file", output: { ok: true, path: "report.md" } } });
    await okRec.recordToolEvent("run-ok", { id: "s1", type: "tool.call.requested", runId: "run-ok", threadId: "controller-thread", sequence: 4, occurredAt: "2026-09-30T00:00:03.000Z", data: { toolCallId: "s", toolName: "shell_exec", input: { command: "pnpm check" } } });
    await okRec.recordToolEvent("run-ok", { id: "s2", type: "tool.call.started", runId: "run-ok", threadId: "controller-thread", sequence: 5, occurredAt: "2026-09-30T00:00:04.000Z", data: { toolCallId: "s", toolName: "shell_exec" } });
    await okRec.recordToolEvent("run-ok", { id: "s3", type: "tool.call.completed", runId: "run-ok", threadId: "controller-thread", sequence: 6, occurredAt: "2026-09-30T00:00:05.000Z", data: { toolCallId: "s", toolName: "shell_exec", output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, output: "ok" } } });
    await okRec.finishRun("run-ok", runResult("run-ok", "completed"));
    const oc = createAssistantController(appWith({ directory: tC, workspaceRoot: workspace, workTasks: wtOk, executionRecords: okRec }));
    try {
      const done = await oc.workTasks.submitDelivery({ id: oTask.value.id, expectedRevision: 3, summary: "all verified", artifactRefs: ["report.md"] });
      assert.equal(done.ok && done.value.status, "completed");
      const art = done.ok ? done.value.delivery?.evidence.find((e) => e.kind === "artifact") : undefined;
      assert.equal(art?.kind, "artifact");
      if (art?.kind === "artifact") assert.match(art.sha256, /^[a-f0-9]{64}$/);
    } finally { await oc.shutdown(); }
  });

  it("handles startup cancel, busy commands, approval preview ordering, bounded receipts, unknown errors, and shutdown order", async () => {
    const starting = deferred<RunHandle>(), fin = deferred<RunResult>();
    const order: string[] = [];
    const cmdDone = deferred<void>();
    const c1 = createAssistantController(appWith({
      runtime: { run: async () => starting.promise } as unknown as RuntimeApp["runtime"],
      commands: new Map([["slow", { execute: async () => cmdDone.promise }], ["boom", { execute: async () => { throw new Error("exploded"); } }]]),
      dispose: () => { order.push("dispose"); },
    }));
    const runP = c1.run("work");
    await waitFor(() => c1.getSnapshot().state.kind !== "idle");
    const cancelP = c1.cancel();
    starting.resolve(mockHandle("r1", fin, () => { order.push("cancel"); }));
    await Promise.all([runP, cancelP]);
    await waitFor(() => c1.getSnapshot().state.kind === "idle");
    const slowP = c1.command("/slow");
    await waitFor(() => c1.getSnapshot().state.kind === "command");
    assert.deepEqual(await c1.run("blocked"), { ok: false, reason: "busy" });
    cmdDone.resolve(); await slowP;
    assert.deepEqual(await c1.command("/boom"), { ok: false, reason: "failed", message: "Error: exploded" });
    c1.recordOutput("x".repeat(20 * 1024) + "tail");
    assert.equal(c1.getSnapshot().recentOutput.length, 16 * 1024);
    assert.equal(c1.getSnapshot().outputTruncated, true);
    await c1.shutdown();
    assert.deepEqual(order, ["cancel", "dispose"]);

    // Approval visible before async preview resolves + stale ID rejected
    const preview = deferred<string | undefined>();
    const conf = createToolConfirmation(new PassThrough(), { prompt: () => preview.promise, generateId: () => "ap-async" });
    const c2 = createAssistantController(appWith({ toolConfirmation: conf }));
    const dec = conf.beforeToolExecute({ toolName: "task_reschedule", toolCallId: "c", input: {}, definition: { id: PRIMARY_AGENT_ID } as AgentDefinition, signal: new AbortController().signal });
    assert.equal(c2.getSnapshot().pendingApproval?.approvalId, "ap-async");
    assert.equal(c2.getSnapshot().pendingApproval?.preview, "");
    assert.equal(c2.confirm({ approvalId: "stale", decision: "allow" }), false);
    preview.resolve("Confirm?");
    await waitFor(() => c2.getSnapshot().pendingApproval?.preview === "Confirm?");
    assert.equal(c2.confirm({ approvalId: "ap-async", decision: "deny" }), true);
    assert.deepEqual(await dec, { allow: false, reason: "User denied this tool call" });
    await c2.shutdown();

    // Preserves returned failure & unknown effect + live shell progress only while active
    const err = { code: "TOOL_OUTCOME_UNKNOWN" as const, message: "Lost", retryable: false, phase: "tool" as const };
    let progListener: Parameters<NonNullable<RuntimeApp["subscribeShellProgress"]>>[0] | undefined;
    const c3 = createAssistantController(appWith({
      subscribeShellProgress: (l) => { progListener = l; return () => { progListener = undefined; }; },
      runtime: { run: async () => ({ runId: "u-act", events: (async function* (): AsyncGenerator<AgentEvent> {
        yield { id: "e1", type: "tool.call.completed", runId: "u-act", threadId: "controller-thread", sequence: 1, occurredAt: "2026-10-11T00:00:00Z", data: { toolCallId: "u", toolName: "write_file", output: { diagnostic: "x".repeat(2000), ok: false, error: err } } };
      })(), result: Promise.resolve(runResult("u-act", "completed")), cancel: async () => undefined }) } as unknown as RuntimeApp["runtime"],
    }));
    const seenProg: number[] = [];
    c3.subscribe((e) => { if (e.type === "shell-progress") seenProg.push(e.progress.sequence); });
    progListener?.({ toolCallId: "s", sequence: 1, stream: "stdout", text: "ignored", truncated: false });
    await c3.run("save");
    await waitFor(() => c3.getSnapshot().state.kind === "idle");
    const [act] = c3.getSnapshot().toolActivity;
    assert.equal(act?.status, "failed");
    assert.equal(act?.errorCode, "TOOL_OUTCOME_UNKNOWN");
    assert.equal(act?.outcomeUnknown, true);
    assert.deepEqual(seenProg, []);
    await c3.shutdown();
    assert.equal(progListener, undefined);

    // WorkTask memory exclusion persists across restart without leaking to ordinary chat
    const exRoot = await makeDir("serika-ctrl-mem-ex-");
    const exCfg = join(exRoot, "config.json");
    await writeFile(exCfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: exRoot, access: "readwrite" }], modules: { memory: { enabled: true, autoConsolidate: true } } }));
    const openEx = async () => {
      const c = createAssistantController(await createRuntimeApp({ directory: join(exRoot, "tr"), assistant: { dataDirectory: join(exRoot, "workspace/.runloom"), threadId: "tm", configPath: exCfg }, modelAlias: "mock", model: createDemoModel(), output: new PassThrough(), env: {}, cwd: exRoot }));
      c.subscribe((e) => { if (e.type === "approval") c.confirm({ approvalId: e.approval.approvalId, decision: "deny" }); });
      return c;
    };
    let exCtrl = await openEx();
    try {
      const tk = await exCtrl.workTasks.create({ goal: "Plan needs Goal, Checks, Next", constraints: [], acceptance: [{ id: "q", description: "r", method: "human", verification: { kind: "human" }, required: true }] });
      assert.ok(tk.ok);
      assert.ok((await exCtrl.workTasks.run({ id: tk.value.id, expectedRevision: tk.value.revision, completionCheck: false })).ok);
      await waitFor(() => exCtrl.getSnapshot().state.kind === "idle");
      await exCtrl.shutdown();
      exCtrl = await openEx();
      const hist = await exCtrl.getHistory();
      assert.equal((hist.find((m) => m.role === "user")?.metadata as Record<string, unknown>).memoryConsolidation, "exclude");
      assert.ok((await exCtrl.run("Ordinary chat stays eligible")).ok);
      await waitFor(() => exCtrl.getSnapshot().state.kind === "idle");
      const ord = (await exCtrl.getHistory()).find((m) => m.role === "user" && m.parts.some((p) => p.type === "text" && p.text === "Ordinary chat stays eligible"));
      assert.equal((ord?.metadata as Record<string, unknown>).memoryConsolidation, undefined);
    } finally { await exCtrl.shutdown(); }
  });
});

describe("steering controller", () => {
  async function steerFixture(model: MockLanguageModelV3) {
    const root = await makeDir("serika-steer-");
    const workspace = join(root, "workspace"); await mkdir(join(workspace, "notes"), { recursive: true });
    const config = join(root, "config.json");
    await writeFile(config, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { "read-file": { enabled: true }, memory: { enabled: true, autoConsolidate: false } }, automation: { hooks: [] } }));
    const directory = join(root, "transcripts");
    const openApp = async () => {
      const app = await createRuntimeApp({ directory, assistant: { dataDirectory: join(workspace, ".runloom"), threadId: "steer-test", configPath: config }, modelAlias: "scripted", model, output: new PassThrough().resume(), env: {}, cwd: root });
      const controller = createAssistantController(app);
      await controller.getHistory();
      return { app, controller };
    };
    return { workspace, directory, openApp };
  }

  it("revokes old approval, replans inside same Run, refreshes memory, survives restart, and never rewrites WorkTask acceptance", async () => {
    const prompts: string[] = []; let calls = 0;
    const model = new MockLanguageModelV3({ doStream: async (opts) => {
      prompts.push(JSON.stringify(opts.prompt));
      switch (++calls) {
        case 1: return streamResponse({ id: "old-edit", tool: "edit_file", input: { path: "notes/plan.md", oldText: "原文", newText: "删掉原文" } });
        case 2: return streamResponse({ id: "new-edit", tool: "edit_file", input: { path: "notes/plan.md", oldText: "原文", newText: "原文\n1. 核对" } });
        case 3: return streamResponse({ id: "readback", tool: "read_file", input: { path: "notes/plan.md" } });
        default: return streamResponse(undefined, "done");
      }
    } });
    const f = await steerFixture(model);
    await writeFile(join(f.workspace, "notes/plan.md"), "原文");
    let first = await f.openApp();
    try {
      const mem = await first.app.memoryStore!.add({ scope: { kind: "user" }, text: "复盘喜欢两条行动" }); assert.ok(mem.ok);
      const started = await first.controller.run("修改 notes/plan.md", { memoryConsolidation: "exclude" }); assert.ok(started.ok);
      await waitFor(() => first.controller.getSnapshot().pendingApproval?.toolCallId === "old-edit");
      const old = first.controller.getSnapshot().pendingApproval!;
      assert.deepEqual(await first.controller.steer({ id: "stale", expectedRunId: "prev", text: "no" }), { ok: false, reason: "stale" });
      const inst = { id: "chg", expectedRunId: started.runId, text: "保留原文并追加，按我的复盘偏好" };
      assert.ok((await first.controller.steer(inst)).ok);
      assert.equal(first.controller.confirm({ approvalId: old.approvalId, decision: "allow" }), false);
      await waitFor(() => first.controller.getSnapshot().pendingApproval?.toolCallId === "new-edit");
      assert.equal(await readFile(join(f.workspace, "notes/plan.md"), "utf8"), "原文");
      assert.deepEqual(await first.controller.steer({ ...inst, text: "different" }), { ok: false, reason: "conflict" });
      first.controller.confirm({ approvalId: first.controller.getSnapshot().pendingApproval!.approvalId, decision: "allow" });
      await waitFor(() => first.controller.getSnapshot().pendingApproval?.toolCallId === "readback");
      first.controller.confirm({ approvalId: first.controller.getSnapshot().pendingApproval!.approvalId, decision: "allow" });
      await waitFor(() => first.controller.getSnapshot().state.kind === "idle");
      assert.equal(await readFile(join(f.workspace, "notes/plan.md"), "utf8"), "原文\n1. 核对");
      assert.match(prompts[1]!, /复盘喜欢两条行动/);
      const run = await first.controller.runs.get(started.runId);
      assert.equal(run?.tools[0]?.status, "not_started");
      assert.equal(run?.steers?.[0]?.status, "applied");
      await first.controller.shutdown();
      first = await f.openApp();
      assert.equal(first.controller.getSnapshot().steers[0]?.status, "applied");
      assert.equal(calls, 4);
    } finally { await first.controller.shutdown(); }

    // Startup closes accepted-only steering as interrupted without invoking model
    let mCalls = 0;
    const f2 = await steerFixture(new MockLanguageModelV3({ doStream: async () => { mCalls++; return streamResponse(); } }));
    await mkdir(f2.directory, { recursive: true });
    const recs = createExecutionRecordStore(f2.directory);
    await recs.startRun({ runId: "crashed", threadId: "steer-test", phase: "primary" });
    await recs.recordSteerEvent({ type: "run.steer.accepted", id: "ev", runId: "crashed", threadId: "steer-test", sequence: 1, occurredAt: "2026-10-08T00:00:00.000Z", data: { id: "p", text: "stop" } });
    const c2 = (await f2.openApp()).controller;
    try {
      assert.equal(c2.getSnapshot().steers[0]?.status, "not_applied");
      assert.equal(c2.getSnapshot().steers[0]?.reason, "interrupted");
      assert.equal(mCalls, 0);
    } finally { await c2.shutdown(); }
  });

  it("retains accepted Steer as not_applied when cancelled during model generation", async () => {
    let startedGen = false; let release!: (v: ReturnType<typeof streamResponse>) => void;
    const f = await steerFixture(new MockLanguageModelV3({ doStream: async () => { startedGen = true; return new Promise((r) => { release = r; }); } }));
    const ctrl = (await f.openApp()).controller;
    try {
      const s = await ctrl.run("start", { memoryConsolidation: "exclude" }); assert.ok(s.ok);
      await waitFor(() => startedGen);
      assert.ok((await ctrl.steer({ expectedRunId: s.runId, id: "u", text: "keep me" })).ok);
      await ctrl.cancel(); release(streamResponse());
      await waitFor(() => ctrl.getSnapshot().state.kind === "idle");
      assert.equal(ctrl.getSnapshot().steers[0]?.status, "not_applied");
      assert.equal((await ctrl.runs.get(s.runId))?.steers?.[0]?.text, "keep me");
    } finally { await ctrl.shutdown(); }
  });
});

describe("attachments, idempotency, hooks, module host & extensions", () => {
  const image: ChatAttachment = { name: "pixel.png", mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6xkAAAAASUVORK5CYII=" };
  const doc: ChatAttachment = { name: "notes.md", mediaType: "text/markdown", data: Buffer.from("ATTACHMENT-167").toString("base64") };

  it("validates inline attachments, bounds image token estimates, and persists them through Controller", async () => {
    assert.deepEqual(validateChatAttachments([image, doc]), [image, doc]);
    for (const bad of [
      [{ ...image, name: "../pixel.png" }], [{ ...image, data: "https://example.com/x.png" }],
      [{ ...image, data: "YWJj" }], [{ ...doc, data: Buffer.from([255]).toString("base64") }],
      [{ ...doc, data: Buffer.alloc(128 * 1024 + 1, 65).toString("base64") }], Array(5).fill(image),
    ]) assert.throws(() => validateChatAttachments(bad));
    const small = [{ id: "u", role: "user" as const, parts: chatAttachmentParts([image]) }];
    const large = [{ ...small[0]!, parts: chatAttachmentParts([{ ...image, data: image.data + "A".repeat(1024 * 1024) }]) }];
    assert.equal(estimateMessageTokens(small), estimateMessageTokens(large));
    assert.ok(!contextSummaryPrompt({ messages: small }).includes(image.data));

    const root = await makeDir("serika-att-");
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV3({ doStream: async (opts) => { prompts.push(opts.prompt); return streamResponse(undefined, "ok"); } });
    const ctrl = createAssistantController(await createRuntimeApp({ directory: root, assistant: { threadId: "att" }, modelAlias: "mock", model, output: new PassThrough(), env: {}, cwd: root }));
    try {
      await assert.rejects(ctrl.run("bad", { attachments: [{ ...image, data: "broken" }] }));
      assert.equal((await ctrl.getHistory()).length, 0);
      assert.ok((await ctrl.run("check", { attachments: [image, doc], source: "telegram" })).ok);
      await waitFor(() => ctrl.getSnapshot().state.kind === "idle");
      assert.ok(JSON.stringify(prompts[0]).includes("ATTACHMENT-167"));
      assert.equal(((await ctrl.getHistory()).find((m) => m.role === "user")?.metadata as { memoryConsolidation: string }).memoryConsolidation, "exclude");
    } finally { await ctrl.shutdown(); }
  });

  it("replays task/recurring/work-task creation idempotently and rejects changed payloads", async () => {
    const root = await makeDir("serika-idem-");
    const file = join(root, ".runloom/tasks.json");
    const input = { prompt: "water", runAt: "2026-10-17T01:00:00Z", operationId: "rem-1" };
    const a = createTaskStore(file, { now: () => Date.parse("2026-10-16T00:00:00Z") });
    const b = createTaskStore(file, { now: () => Date.parse("2026-10-16T00:00:00Z") });
    const [r1, r2] = await Promise.all([a.create(input), b.create(input)]);
    assert.ok(r1.ok && r2.ok && r1.value.id === r2.value.id);
    assert.equal((await a.create({ ...input, prompt: "changed" })).ok, false);
    const rec = await a.createRecurring({ prompt: "rev", recurrence: { kind: "daily", time: "09:00", utcOffset: "+08:00" }, operationId: "sch-1" });
    assert.ok(rec.ok);
    assert.equal((await a.create({ prompt: "rev", runAt: "2026-10-17T00:00:00Z", operationId: "sch-1" })).ok, false);

    const wInput = { threadId: "t", goal: "report", operationId: "w-1", acceptance: [{ id: "h", description: "r", method: "human" as const, verification: { kind: "human" as const }, required: true }] };
    const [w1, w2] = await Promise.all([createWorkTaskStore(createTaskStore(file), { workspace: root }).create(wInput), createWorkTaskStore(createTaskStore(file), { workspace: root }).create(wInput)]);
    assert.ok(w1.ok && w2.ok && w1.value.id === w2.value.id);
    assert.equal((await createWorkTaskStore(createTaskStore(file), { workspace: root }).create({ ...wInput, threadId: "other" })).ok, false);
  });

  it("compiles automation hooks immutably without recursion and validates invalid schemas", () => {
    const primary: HookEvent = { event: "primary.completed", threadId: "t", runId: "r", agentId: "calculator", phase: "primary", status: "completed" };
    const rules = builtinMemoryHookRules("memory-consolidation");
    const reg = compileHookRules(rules, ["memory-consolidation"]);
    assert.equal(reg.selectHookRequests(primary).length, 1);
    assert.deepEqual(reg.selectHookRequests({ ...primary, phase: "consolidation" }), []);
    assert.deepEqual(reg.selectHookRequests({ ...primary, status: "failed" }), []);
    assert.deepEqual(compileHookRules([{ ...rules[1]!, match: { agentId: "calc.*" } }], ["memory-consolidation"]).selectHookRequests(primary), []);
    assert.throws(() => compileHookRules(rules, new Set()), /Unknown hook skill/);
    assert.throws(() => compileHookRules([rules[0]!, rules[0]!], ["memory-consolidation"]), /Duplicate hook rule id/);
    assert.equal(hooksConfigSchema.safeParse([{ ...rules[0]!, command: "bad" }]).success, false);
    assert.equal(hooksConfigSchema.safeParse(Array.from({ length: MAX_HOOK_RULES + 1 }, (_, i) => ({ ...rules[0]!, id: `r-${i}` }))).success, false);
    const mutable: HookRule[] = builtinMemoryHookRules("memory-consolidation");
    const snap = compileHookRules(mutable, ["memory-consolidation"]);
    mutable[1]!.enabled = false;
    assert.equal(snap.selectHookRequests(primary)[0]?.skillId, "memory-consolidation");
    assert.equal(Object.isFrozen(snap.rules), true);
  });

  it("manages module host registration, disposal ordering, instruction placement, and extension composition", () => {
    let closed!: ModuleContext; const disposed: string[] = [];
    const host = createModuleHost([
      { id: "unplaced", setup: (c) => { c.registerTool(regTool("u")); c.addInstructions("U"); return () => { disposed.push("unplaced"); throw new Error("e1"); }; } },
      { id: "b2", instructionPlacement: { section: "body", rank: 2 }, setup: (c) => { c.addInstructions(({ autonomous }) => autonomous ? "B2!" : "B2"); return () => { disposed.push("b2"); throw new Error("e2"); }; } },
      { id: "lead", instructionPlacement: { section: "lead", rank: 1 }, setup: (c) => { closed = c; c.addInstructions("L"); c.registerCommand({ name: "c1", execute() {} }); } },
    ], { notify() {} });
    assert.equal(host.sectionInstructions("lead"), "L");
    assert.equal(host.sectionInstructions("body"), "B2U");
    assert.equal(host.sectionInstructions("body", { autonomous: true }), "B2!U");
    assert.throws(() => closed.registerTool(regTool("late")), /registration is closed/);
    assert.throws(() => host.dispose(), (e: unknown) => e instanceof AggregateError && e.errors.length === 2);
    assert.deepEqual(disposed, ["b2", "unplaced"]);
    assert.throws(() => createModuleHost([{ id: "d", setup() {} }, { id: "d", setup() {} }], { notify() {} }), /already registered/);

    const before: BeforeToolExecute = () => ({ allow: true });
    const single = composeExtensions([{ name: "a", beforeToolExecute: before }]);
    assert.equal(single.beforeToolExecute, before);
    const bi = { toolName: "read_file", toolCallId: "1", input: {}, signal: new AbortController().signal } as unknown as BeforeToolExecuteInput;
    const ai = { toolName: "read_file", toolCallId: "1", input: {}, output: {} } as unknown as AfterToolCallInput;
    const asked: string[] = [];
    const comp = composeExtensions([
      { name: "a", beforeToolExecute: () => { asked.push("a"); return { allow: true }; }, afterToolCall: () => { asked.push("aa"); return undefined; } },
      { name: "b", beforeToolExecute: async () => { asked.push("b"); return { allow: false, reason: "no" }; }, afterToolCall: async () => { asked.push("ab"); return { kind: "feedback", text: "wait" }; } },
      { name: "c", beforeToolExecute: () => { asked.push("c"); return { allow: true }; }, afterToolCall: () => { asked.push("ac"); return { kind: "stop", message: "stop" }; } },
    ]);
    assert.throws(() => composeExtensions([{ name: "a", commands: [{ name: "x", execute() {} }] }, { name: "b", commands: [{ name: "x", execute() {} }] }]), /duplicate command/);
    return (async () => {
      assert.deepEqual(await comp.beforeToolExecute!(bi), { allow: false, reason: "no" });
      assert.deepEqual(await comp.afterToolCall!(ai), { kind: "feedback", text: "wait" });
      assert.deepEqual(asked, ["a", "b", "aa", "ab"]);
    })();
  });
});

describe("home, project, flock, demo-model, capability-status, resume-observation & timing", () => {
  it("renders home entrances, isolates corrupt checkpoint/task stores, and binds resume observation", async () => {
    const base: HomeOptions = {
      modelAlias: "deepseek", modelId: "deepseek-chat", workspaceRoot: "/tmp/w", directory: "/tmp/t", threadId: "t-new",
      temporaryDirectory: false, temporaryThread: true, checkpointEnabled: false, taskEnabled: false, now: new Date("2026-09-24T00:00:00.000Z"), timeZone: "Asia/Shanghai",
    };
    const plain = await renderHome(base);
    assert.match(plain, /Thread ID 为本次临时生成/);
    assert.doesNotMatch(plain, /\/resume|\/task inbox/);
    const cp: CheckpointSnapshot = { id: "cp-1", version: 2, status: "active", goal: "M7", summary: "s", completed: [], inProgress: [], nextActions: [], blockers: [], artifacts: [], source: { threadId: "other\nthread" }, createdAt: "2026-09-23T00:00:00.000Z", updatedAt: "2026-09-24T00:00:00.000Z" };
    const calls: TaskListInput[] = [];
    const list = async (inp?: TaskListInput): Promise<TaskStoreResult<TaskListV3>> => {
      calls.push(inp ?? {});
      if (inp?.inbox) return { ok: true, value: { truncated: true, tasks: [{ id: "d", status: "completed", promptPreview: "\x1b[31m喝水\x1b[0m", runAt: "2026-09-24T01:00:00Z", finishedAt: null, resultPreview: "ok", error: null, acknowledgedAt: null }] } };
      return { ok: true, value: { truncated: false, tasks: [] } };
    };
    const rich = await renderHome({ ...base, checkpointEnabled: true, taskEnabled: true, checkpointStore: { getCurrent: async () => ({ ok: false, error: { code: "CHECKPOINT_FILE_INVALID", message: "broken" } }) }, taskStore: { list } });
    assert.match(rich, /读取失败（CHECKPOINT_FILE_INVALID: broken）/);
    assert.doesNotMatch(rich, /\x1b/);
    assert.equal(calls.length, 3);

    const obs = captureResumeObservation(cp, { status: "stale", pin: { head: "a".repeat(40), branch: "main", dirty: false, observedAt: "2026-09-01T00:00:00.000Z" }, current: { head: "b".repeat(40), branch: "main", dirty: false, observedAt: "2026-09-02T00:00:00.000Z" } });
    assert.equal(resumeMatchesCheckpoint(obs, cp), true);
    assert.equal(resumeMatchesCheckpoint(obs, { ...cp, version: 3 }), false);
    assert.match(formatResumeObservation(obs), /Git reconciliation: stale/);
    const msg = createResumeContextMessage(obs)!;
    assert.equal(msg.id, RESUME_CONTEXT_MESSAGE_ID);
    assert.ok(Buffer.byteLength(JSON.stringify([msg])) <= RESUME_CONTEXT_MAX_BYTES);
    assert.equal(resumeMatchesCheckpoint(captureResumeObservation(null, { status: "insufficient_evidence", reason: "missing_pin" }), cp), false);
  });

  it("identifies projects/worktrees, rejects moved selection, resolves workspace, and locks flocks", async () => {
    const root = await makeDir("serika-proj-");
    const git = join(root, "repo"), wt = join(root, "wt"), first = join(root, "first"), data = join(root, "data");
    await mkdir(join(git, "sub"), { recursive: true }); await mkdir(first);
    execFileSync("git", ["init", "-q", git]);
    execFileSync("git", ["-C", git, "-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-q", "--allow-empty", "-m", "fx"]);
    execFileSync("git", ["-C", git, "worktree", "add", "-q", "-b", "fx", wt]);
    assert.deepEqual(await identifyProject(join(git, "sub")), await identifyProject(git));
    assert.notEqual((await identifyProject(git))?.id, (await identifyProject(wt))?.id);
    assert.equal(await identifyProject(null), null);
    await assert.rejects(identifyProject("relative"), /绝对路径/);
    const chosen = await selectProject({ dataDirectory: data, directory: first });
    assert.deepEqual(await selectProject({ dataDirectory: data }), chosen);
    await rename(first, join(root, "moved"));
    await assert.rejects(selectProject({ dataDirectory: data }), /找不到了/);
    const ctx = await createTaskTimeSource(chosen).collect({ messages: [], signal: new AbortController().signal, primary: true, now: new Date(), timeZone: "Asia/Shanghai", user: undefined, query: "" });
    assert.match(JSON.stringify(ctx), /Host-selected project/);

    assert.equal(await resolveWorkspace("wt", root), wt);
    await writeFile(join(root, "f.txt"), "hi");
    await assert.rejects(resolveWorkspace("missing", root), /does not exist/);
    await assert.rejects(resolveWorkspace("f.txt", root), /not a directory/);

    const lock = join(root, "lck");
    const prev = Object.getOwnPropertyDescriptor(process.versions, "electron");
    Object.defineProperty(process.versions, "electron", { value: "test", configurable: true });
    try {
      const held = await acquireFlock(lock);
      try { assert.equal(await tryAcquireFlock(lock), null); } finally { await held.release(); }
    } finally {
      if (prev) Object.defineProperty(process.versions, "electron", prev);
      else delete (process.versions as Record<string, string | undefined>).electron;
    }
  });

  it("checks demo model structured outputs, capability scrubbing, and round output timing", async (t) => {
    const collect = async (prompt: Parameters<ReturnType<typeof createDemoModel>["doStream"]>[0]["prompt"]) => {
      const chunks: Array<{ type: string; delta?: string }> = [];
      for await (const c of (await createDemoModel().doStream({ prompt })).stream) chunks.push(c as { type: string; delta?: string });
      return chunks;
    };
    const ok = await collect([{ role: "user", content: [{ type: "text", text: "20 + 22" }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "add", output: { type: "json", value: { value: 99 } } }] }]);
    assert.equal(ok.filter((c) => c.type === "text-delta").map((c) => c.delta).join(""), "The add tool returned 99.");
    const deny = await collect([{ role: "user", content: [{ type: "text", text: "20 + 22" }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "add", output: { type: "error-text", value: "TOOL_DENIED: not permitted" } }] }]);
    assert.equal(deny.filter((c) => c.type === "text-delta").map((c) => c.delta).join(""), "The add tool was denied.");
    assert.equal(isDemoModel(createDemoModel()), true);
    assert.equal(isDemoModel(new MockLanguageModelV3()), false);

    const tools = ["herdr_pi_discover", "herdr_pi_read", "herdr_pi_control"];
    const status = capabilityStatus({ config: undefined, tools, toolModules: new Map(tools.map((n) => [n, "terminal"])) });
    assert.equal(scrubCapabilityTools(status, tools), status);
    assert.equal(JSON.stringify(scrubCapabilityTools(status, tools.slice(1))).includes("herdr_pi_discover"), false);

    const rows: Parameters<ModelCallLog["round"]>[0][] = [];
    const log = new ModelCallLog("unused");
    t.mock.method(log, "round", async (row: Parameters<ModelCallLog["round"]>[0]) => { rows.push(row); });
    const start = () => beginRoundOutputTiming({ log, threadId: "t", message: { id: "m", role: "user", parts: [], metadata: { receivedAt: new Date(Date.now() - 5000).toISOString() } } });
    const e = (type: string, data: object) => ({ type, data, runId: "r" }) as AgentEvent;
    const t1 = start(); t1.observe(e("tool.call.requested", {})); await t1.finish();
    const t2 = start(); t2.observe(e("message.delta", { text: "" })); await t2.finish();
    const t3 = start(); t3.observe(e("message.delta", { text: "hi" })); await t3.finish();
    assert.deepEqual(rows.map((r) => r.outcome), ["tool_only", "no_output", "text"]);
    assert.ok(rows[2]!.firstVisibleTextMs! >= 5000);
  });
});
