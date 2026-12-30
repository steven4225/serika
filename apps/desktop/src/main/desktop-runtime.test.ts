import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  ExecutionRecordStore, acquireFlock, createAssistantController, createDemoModel, createPomodoroService,
  createRuntimeApp, defaultContextBudget, formatHome, resolveApplicationHome,
  type AssistantController, type ExecutionRunRecord, type RuntimeApp,
} from "@serika/assistant";
import { DEFAULT_CONTEXT_BUDGET_CONFIG, EXECUTION_RECORD_FILE, createMemoryStore, readDesktopFrontmost } from "@serika/assistant/testing";
import { JsonlAgentStore } from "@serika/core";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { completedOutcome, runStatusLabel, toGetRunResponse, toListRunsResponse, toolStatusLabel, wrapExecutionQuery } from "../shared/execution-records.js";
import {
  IPC, IPC_FORWARDS, canSubmitComposer, contextInputBudget, forwardChannel,
  type ForwardTarget, type MainToRenderer,
} from "../shared/ui-contract.js";
import { restoreBackup } from "./backup.js";
import { ConversationDraftStore } from "./conversation-draft-store.js";
import {
  DESKTOP_DEFAULT_SHELL_TIMEOUT_MS,
  DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS,
  changeAutonomySetting,
  changeDirectorySettings,
  changeModuleSetting,
  defaultDesktopConfig,
  enableDesktopMemory,
  loadDesktopEnvironment,
  resolveDesktopConfig,
  safeStartupError,
  withDesktopTimeouts,
} from "./desktop-config.js";
import { createDesktopThread, inspectThread, listDesktopThreads, registerDesktopThread, resolveDesktopIdentity, selectDesktopThread } from "./desktop-identity.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { registerForwardedIpc } from "./renderer-security.js";
import { resolveResidentPaths, type ResidentServiceState } from "./resident-service.js";
import { ResidentClient, createResidentPaths, startResidentServer } from "./resident-transport.js";
import { RuntimeBridge, TeeOutput, assistantEventToRenderer } from "./runtime-bridge.js";
import {
  RuntimeOwnership,
  installDesktopFrontmostHint,
  readResidentStartup,
  residentStartup,
  saveResidentStartup,
  type FrontmostWindow,
} from "./runtime-ownership.js";
import { TelegramStore } from "./telegram-store.js";
import { userDataPathFromEnv } from "./user-data-path.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function response(toolName?: string, input?: unknown, text = "收到。", callId = toolName ?? "call-1") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(toolName
          ? [{ type: "tool-call" as const, toolCallId: callId, toolName, input: JSON.stringify(input) }]
          : [{ type: "text-start" as const, id: "text" }, { type: "text-delta" as const, id: "text", delta: text }, { type: "text-end" as const, id: "text" }]),
        { type: "finish" as const, finishReason: { unified: toolName ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage },
      ],
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for desktop state");
    await delay(10);
  }
}

async function openBridge(root: string, model: LanguageModel = createDemoModel(), thread = "desktop-test") {
  const messages: MainToRenderer[] = [];
  const send = (msg: MainToRenderer) => { messages.push(msg); };
  const output = new TeeOutput(send);
  const configPath = join(root, "config.json");
  const app = await createRuntimeApp({
    directory: join(root, "transcripts"),
    assistant: { dataDirectory: join(dirname(configPath), "workspace/.runloom"), threadId: thread, configPath },
    modelAlias: "mock",
    model,
    output,
    env: {},
    cwd: root,
    onModuleNotification: (n) => output.moduleNotification(n),
  });
  const controller = createAssistantController(app);
  output.attach(controller);
  const bridge = new RuntimeBridge(app, controller, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, output, send);
  return { app, controller, bridge, messages };
}

describe("desktop config, environment, identity, and module/directory settings", () => {
  it("validates userData, env files, config defaults/upgrades, identity persistence, and CAS module/directory settings", async () => {
    assert.equal(resolveApplicationHome({ env: {}, cwd: "/", userHome: "/tmp/serika-test-user" }), `${realpathSync("/tmp")}/serika-test-user/.serika`);
    assert.equal(userDataPathFromEnv({ RUNLOOM_USER_DATA: "  " }), undefined);
    assert.equal(userDataPathFromEnv({ RUNLOOM_USER_DATA: "/tmp/runloom-profile" }), "/tmp/runloom-profile");
    assert.throws(() => userDataPathFromEnv({ RUNLOOM_USER_DATA: "relative/profile" }), /absolute path/);
    await assert.rejects(loadDesktopEnvironment({ RUNLOOM_ENV_FILE: "relative.env" }), /绝对路径/);

    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-cfg-suite-")));
    try {
      const envPath = join(root, ".env");
      await writeFile(envPath, 'RUNLOOM_MODEL=command-code\nCOMMAND_CODE_API_KEY="env-secret"\n');
      const env: NodeJS.ProcessEnv = { RUNLOOM_ENV_FILE: envPath, RUNLOOM_MODEL: "mock" };
      await loadDesktopEnvironment(env);
      assert.equal(env.RUNLOOM_MODEL, "mock");
      assert.equal(env.COMMAND_CODE_API_KEY, "env-secret");
      assert.equal(safeStartupError(new Error("env-secret failed"), env).includes("env-secret"), false);
      await writeFile(envPath, `COMMAND_CODE_API_KEY=${"x".repeat(70 * 1024)}`);
      await assert.rejects(loadDesktopEnvironment({ RUNLOOM_ENV_FILE: envPath }), /无法加载/);

      const v1Home = join(root, "v1-home");
      await mkdir(v1Home);
      const v1Raw = JSON.stringify({ version: 1, authorizedDirectory: v1Home, modules: {} });
      await writeFile(join(v1Home, "config.json"), v1Raw);
      await assert.rejects(resolveDesktopConfig({ env: {}, applicationHome: v1Home }), (err) => {
        assert.ok(err instanceof Error);
        assert.equal(safeStartupError(err, {}), `Runtime 无法启动：配置为 v1，请运行 '${process.execPath}' '${fileURLToPath(new URL("../../../../packages/assistant/scripts/config-upgrade.mjs", import.meta.url))}' '--config' '${join(v1Home, "config.json")}' '--upgrade' 升级`);
        return true;
      });
      assert.equal(await readFile(join(v1Home, "config.json"), "utf8"), v1Raw);

      const brokenHome = join(root, "broken-home");
      await mkdir(brokenHome);
      await writeFile(join(brokenHome, "config.json"), "{broken");
      await assert.rejects(resolveDesktopConfig({ env: {}, applicationHome: brokenHome }), /refusing to replace/);

      const defCfg = defaultDesktopConfig("/tmp/ws");
      assert.equal((defCfg.run as { totalTimeoutMs: number }).totalTimeoutMs, DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS);
      assert.equal((defCfg.modules as { shell: { timeoutMs: number } }).shell.timeoutMs, DESKTOP_DEFAULT_SHELL_TIMEOUT_MS);
      assert.equal(withDesktopTimeouts({ version: 2, modules: { shell: { enabled: true, timeoutMs: 45_000 } }, run: { maxSteps: 8 } }).patched, true);

      const raceHome = join(root, "race-home");
      await mkdir(join(raceHome, "a"), { recursive: true });
      await mkdir(join(raceHome, "b"), { recursive: true });
      const created = await Promise.all([
        resolveDesktopConfig({ env: { RUNLOOM_WORKSPACE: join(raceHome, "a") }, applicationHome: raceHome, cwd: root }),
        resolveDesktopConfig({ env: { RUNLOOM_WORKSPACE: join(raceHome, "b") }, applicationHome: raceHome, cwd: root }),
      ]);
      assert.equal(created.filter((r) => r.generated).length, 1);

      const ws = join(root, "ws");
      const ws2 = join(root, "ws2");
      await mkdir(ws);
      await mkdir(ws2);
      const cfgPath = join(root, "settings.json");
      await writeFile(cfgPath, JSON.stringify({
        version: 2,
        projectDirectory: ws,
        authorizedDirectories: [{ path: ws, access: "readwrite" }],
        modules: { memory: { enabled: false }, pomodoro: { enabled: true }, shell: { enabled: true, timeoutMs: 45_000 } },
        contextCompaction: { ...DEFAULT_CONTEXT_BUDGET_CONFIG, enabled: false },
      }), { mode: 0o600 });
      await Promise.all([
        enableDesktopMemory(cfgPath, root),
        changeModuleSetting(cfgPath, { id: "pomodoro", enabled: false, expectedEnabled: true }, { cwd: root }),
      ]);
      assert.equal((await stat(cfgPath)).mode & 0o777, 0o600);
      await assert.rejects(changeModuleSetting(cfgPath, { id: "pomodoro", enabled: false, expectedEnabled: true }, { cwd: root }), /配置已变化/);
      await assert.rejects(changeModuleSetting(cfgPath, { id: "computer", enabled: true, expectedEnabled: false }, { cwd: root }), /驱动路径/);
      await assert.rejects(changeModuleSetting(cfgPath, { id: "bad" as never, enabled: true, expectedEnabled: false }, { cwd: root }), /参数无效/);

      const held = await acquireFlock(`${cfgPath}.lock`);
      const staleWrite = assert.rejects(changeModuleSetting(cfgPath, { id: "shell", enabled: false, expectedEnabled: true }, { cwd: root }), /配置已变化/);
      const mutated = JSON.parse(await readFile(cfgPath, "utf8"));
      mutated.modules.shell.enabled = false;
      await writeFile(cfgPath, JSON.stringify(mutated));
      await held.release();
      await staleWrite;

      await rm(`${cfgPath}.lock`, { force: true });
      const sentinel = join(root, "sentinel");
      await writeFile(sentinel, "safe");
      await symlink(sentinel, `${cfgPath}.lock`);
      await assert.rejects(changeModuleSetting(cfgPath, { id: "shell", enabled: true, expectedEnabled: false }, { cwd: root }));
      await rm(`${cfgPath}.lock`, { force: true });

      const origDirs = [{ path: ws, access: "readwrite" as const }];
      const nextDirs = [...origDirs, { path: ws2, access: "read" as const }];
      const undoDirs = await changeDirectorySettings(cfgPath, { directories: nextDirs, expectedDirectories: origDirs }, { cwd: root });
      await assert.rejects(changeDirectorySettings(cfgPath, { directories: [], expectedDirectories: origDirs }, { cwd: root }), /目录授权已变化/);
      await undoDirs();
      await assert.rejects(changeDirectorySettings(cfgPath, { directories: [{ path: "rel", access: "read" }], expectedDirectories: origDirs }, { cwd: root }), /绝对路径/);
      const origParent = join(root, "orig-p");
      const foreignParent = join(root, "foreign-p");
      await mkdir(join(origParent, "g"), { recursive: true });
      await mkdir(join(foreignParent, "g"), { recursive: true });
      await rename(origParent, join(root, "moved-p"));
      await symlink(foreignParent, origParent);
      await assert.rejects(changeDirectorySettings(cfgPath, { directories: [{ path: join(origParent, "g"), access: "readwrite" }], expectedDirectories: origDirs }, { cwd: root }), /目录.*变化|规范路径/);

      const idOpts = { applicationHome: join(root, "id-home"), configPath: cfgPath, workspaceRoot: ws, cwd: root, env: {} };
      const id1 = await resolveDesktopIdentity(idOpts);
      assert.deepEqual(await resolveDesktopIdentity({ ...idOpts, workspaceRoot: ws2 }), { ...id1, workspaceRoot: ws2 });
      const explicit = await resolveDesktopIdentity({ ...idOpts, env: { RUNLOOM_THREAD: "exp", RUNLOOM_TRANSCRIPTS: "exp-dir" } });
      assert.equal(explicit.identitySource, "explicit");
      const id2 = await createDesktopThread(idOpts);
      await selectDesktopThread(idOpts, id2.threadId);
      assert.deepEqual((await listDesktopThreads(idOpts)).map((t) => t.threadId), [id1.threadId, id2.threadId]);
      await assert.rejects(registerDesktopThread(idOpts, { threadId: id1.threadId, transcriptDirectory: join(root, "wrong") }), /different directory/);
      const idFile = join(root, "id-home", "desktop", "desktop-identity.json");
      await writeFile(idFile, "{bad");
      await assert.rejects(resolveDesktopIdentity(idOpts), /refusing to reset/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("RuntimeBridge, IPC forwards, flows, steer, background preemption, and frontmost hint", () => {
  it("registers disjoint arity-bounded IPC forwards, maps events/queries, and handles frontmost hints safely", async () => {
    const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
    const calls: { label: string; method: string; args: unknown[] }[] = [];
    const rec = (label: string) => new Proxy({} as Record<string, unknown>, {
      get: (t, m) => t[String(m)] ?? ((...args: unknown[]) => { calls.push({ label, method: String(m), args }); return `${label}:${String(m)}`; }),
    });
    const host = rec("host") as unknown as RuntimeOwnership;
    (host as unknown as { current: unknown }).current = rec("first");
    registerForwardedIpc({ handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => { assert.equal(handlers.has(ch), false); handlers.set(ch, fn); } } as never, host);
    const expected = (Object.keys(IPC_FORWARDS) as ForwardTarget[]).flatMap((t) => Object.keys(IPC_FORWARDS[t]).map((m) => forwardChannel(t, m as never)));
    assert.deepEqual([...handlers.keys()].sort(), expected.sort());
    for (const ch of expected) assert.equal(new Set<string>(Object.values(IPC)).has(ch), false);
    assert.notEqual(IPC.steer, forwardChannel("current", "run"));
    (host as unknown as { current: unknown }).current = rec("second");
    await handlers.get(forwardChannel("current", "run"))!({}, "a", "b", "dropped");
    assert.deepEqual(calls.at(-1), { label: "second", method: "run", args: ["a", "b"] });

    assert.equal(assistantEventToRenderer({ type: "run-result", phase: "skill", result: { runId: "r", threadId: "t", status: "completed", text: "ok", steps: 1, usage: {} } })?.type, "result");
    assert.deepEqual(assistantEventToRenderer({ type: "memory-updated", reason: "write" }), { type: "memory-updated", reason: "write" });
    assert.equal(toListRunsResponse(await wrapExecutionQuery(async (): Promise<ExecutionRunRecord[]> => { throw new Error("FILE_INVALID"); })).ok, false);
    const missingRun = toGetRunResponse(await wrapExecutionQuery(async () => null));
    assert.equal(missingRun.ok && missingRun.run === null, true);

    const passthrough = new RuntimeBridge(
      {} as RuntimeApp,
      { subscribe: () => () => undefined, getContextDiagnostics: async () => ({ ok: false as const, error: { code: "ERR", message: "bad" } }) } as unknown as AssistantController,
      { modelAlias: "m", temporaryThread: false, temporaryDirectory: false },
      new TeeOutput(() => {}),
      () => {},
    );
    assert.equal((await passthrough.getContextDiagnostics()).ok, false);

    const hintDir = await mkdtemp(join(tmpdir(), "serika-hint-"));
    try {
      const listeners = new Map<string, () => void>();
      let focused = true;
      let minimized = false;
      const win: FrontmostWindow = { isDestroyed: () => false, isVisible: () => true, isFocused: () => focused, isMinimized: () => minimized, on: (e, fn) => { listeners.set(e, fn); } };
      const hint = installDesktopFrontmostHint(win, () => hintDir, { schedule: () => () => undefined });
      await hint.settled();
      assert.equal(await readDesktopFrontmost(hintDir), true);
      minimized = true;
      listeners.get("minimize")?.();
      await hint.settled();
      assert.equal(await readDesktopFrontmost(hintDir), false);
      focused = false;
      await hint.stop();
      await chmod(hintDir, 0o555);
      const roHint = installDesktopFrontmostHint({ ...win, isFocused: () => true, isMinimized: () => false }, () => hintDir, { schedule: () => () => undefined });
      await roHint.settled();
      await roHint.stop();
      await chmod(hintDir, 0o755);
    } finally {
      await rm(hintDir, { recursive: true, force: true });
    }
  });

  it("preserves write receipts, crash-unknown Shell status, same-Run Steer, background preemption, and idle ports", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-bridge-flows-")));
    const workspace = join(root, "workspace");
    const transcripts = join(root, "transcripts");
    await mkdir(workspace);
    await mkdir(transcripts);
    await writeFile(join(root, "config.json"), JSON.stringify({
      version: 2,
      authorizedDirectories: [{ path: workspace, access: "readwrite" }],
      modules: { "read-file": { enabled: true }, shell: { enabled: true, timeoutMs: 8_000 }, memory: { enabled: true, autoConsolidate: true }, pomodoro: { enabled: true } },
      contextCompaction: { enabled: false, contextWindowTokens: 32768, maxOutputTokens: 4096, safetyMarginTokens: 1024, summaryMaxOutputTokens: 1024, keepRecentTokens: 8192 },
      run: { totalTimeoutMs: 15_000 },
    }));
    let active: Awaited<ReturnType<typeof openBridge>> | undefined;
    try {
      let step = 0;
      const flowModel = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) return response("write_file", { path: "notes.md", content: "old" }, "", "w1");
          if (step === 2) return response("write_file", { path: "notes.md", content: "steered" }, "", "w2");
          throw new Error("forced failure after write");
        },
      });
      const first = (active = await openBridge(root, flowModel));
      const started = await first.bridge.run("Write notes.md", { memoryConsolidation: "exclude" });
      assert.ok(started.ok);
      if (!started.ok) return;
      await until(() => first.bridge.snapshot().pendingApproval !== null);
      const oldApproval = first.bridge.snapshot().pendingApproval!;
      assert.equal(first.bridge.confirm({ approvalId: "stale", decision: "allow" }).accepted, false);
      const steerReq = { expectedRunId: started.runId, id: "s-1", text: "改为 steered" };
      assert.equal((await first.bridge.steer({ ...steerReq, permissions: ["write_file"], decision: "allow" } as never)).ok, true);
      await until(() => first.bridge.snapshot().pendingApproval !== null && first.bridge.snapshot().pendingApproval?.approvalId !== oldApproval.approvalId);
      assert.equal(first.bridge.confirm({ approvalId: oldApproval.approvalId, decision: "allow" }).accepted, false);
      assert.equal((await first.bridge.steer(steerReq)).ok, true);
      assert.equal((await first.bridge.steer({ ...steerReq, text: "mismatch" })).ok, false);
      assert.equal(first.bridge.confirm({ approvalId: first.bridge.snapshot().pendingApproval!.approvalId, decision: "allow" }).accepted, true);
      await until(() => first.bridge.snapshot().state.kind === "idle");
      assert.equal(await readFile(join(workspace, "notes.md"), "utf8"), "steered");
      const failedRun = await first.bridge.getRun(started.runId);
      assert.ok(failedRun.ok && failedRun.run);
      assert.equal(failedRun.run.status, "failed");
      assert.equal(failedRun.run.tools[0]?.status, "not_started");
      assert.equal(completedOutcome(failedRun.run.tools[1]!), "ok:true");
      assert.equal(failedRun.run.steers?.[0]?.status, "applied");

      assert.equal((await first.bridge.command("/capabilities")).ok, true);
      assert.equal((await first.bridge.command("/pomodoro status")).ok, true);
      assert.equal(first.messages.some((m) => m.type === "module-notification" && m.moduleId === "pomodoro"), true);

      const memEntry = await first.app.memoryStore!.add({ scope: { kind: "user" }, text: "复盘先给结论" });
      assert.ok(memEntry.ok);
      if (memEntry.ok) {
        assert.equal((await first.bridge.listMemories({ limit: 100 } as never)).ok, false);
        assert.equal((await first.bridge.updateMemory({ id: memEntry.entry.id, expectedRevision: 1, pinned: true, scope: { kind: "workspace" } } as never)).ok, false);
        assert.equal((await first.bridge.updateMemory({ id: memEntry.entry.id, expectedRevision: 1, pinned: true })).ok, true);
        const conflict = await first.bridge.updateMemory({ id: memEntry.entry.id, expectedRevision: 1, text: "x" });
        assert.equal(!conflict.ok && conflict.error.code, "MEMORY_REVISION_CONFLICT");
      }
      const recipe = await first.app.recipes!.save({ id: "r1", description: "desc", command: "true", cwd: "." }, { threadId: first.app.threadId, runId: "r", toolCallId: "tc" }, 0, new AbortController().signal);
      assert.equal((await first.bridge.changeRecipe({ id: recipe.id, expectedRevision: 1, action: "disable", command: "rm" } as never)).ok, false);
      assert.equal((await first.bridge.changeRecipe({ id: recipe.id, expectedRevision: 1, action: "disable" })).ok, true);
      await first.bridge.shutdown();
      active = undefined;

      const marker = join(workspace, "starts.txt");
      const hangCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('started'); setTimeout(()=>{},1500)`)}`;
      const shellDesk = (active = await openBridge(root, new MockLanguageModelV3({ doStream: async () => response("shell_exec", { command: hangCmd }, "", "sh-1") }), "crash-thread"));
      const shRun = await shellDesk.bridge.run("Hang", { memoryConsolidation: "exclude" });
      assert.ok(shRun.ok);
      await until(() => shellDesk.bridge.snapshot().pendingApproval !== null);
      shellDesk.bridge.confirm({ approvalId: shellDesk.bridge.snapshot().pendingApproval!.approvalId, decision: "allow" });
      await until(async () => {
        if (!shRun.ok) return false;
        const r = await shellDesk.bridge.getRun(shRun.runId);
        return r.ok && r.run?.tools[0]?.status === "started";
      });
      const crashSnap = await readFile(join(transcripts, EXECUTION_RECORD_FILE));
      await shellDesk.bridge.shutdown();
      active = undefined;
      await writeFile(join(transcripts, EXECUTION_RECORD_FILE), crashSnap);
      const reopened = (active = await openBridge(root, createDemoModel(), "crash-thread"));
      const crashRuns = await reopened.bridge.listRuns();
      assert.ok(crashRuns.ok);
      assert.equal(runStatusLabel(crashRuns.runs[0]!.status), "已中断");
      assert.equal(toolStatusLabel(crashRuns.runs[0]!.tools[0]!.status), "需人工核对");
      await reopened.bridge.shutdown();
      active = undefined;

      await writeFile(join(transcripts, EXECUTION_RECORD_FILE), "{corrupt");
      const corrupt = (active = await openBridge(root, createDemoModel(), "crash-thread"));
      assert.equal((await corrupt.bridge.listRuns()).ok, false);
      await corrupt.bridge.shutdown();
      active = undefined;
      await rm(join(transcripts, EXECUTION_RECORD_FILE), { force: true });

      let bgCalls = 0;
      let bgAborted = false;
      const bgDesk = (active = await openBridge(root, new MockLanguageModelV3({
        doGenerate: async (opts) => {
          bgCalls += 1;
          try { await delay(60_000, undefined, { signal: opts.abortSignal }); }
          finally { bgAborted = opts.abortSignal?.aborted === true; }
          throw new DOMException("cancelled", "AbortError");
        },
        doStream: async () => {
          bgCalls += 1;
          if (bgCalls === 3) assert.equal(bgAborted, true);
          return response(undefined, undefined, "收到".repeat(2000));
        },
      }), "bg-thread"));
      await bgDesk.bridge.run("我习惯先看结论，再看行动步骤。".repeat(250));
      await until(() => bgCalls === 2);
      assert.equal(bgDesk.bridge.snapshot().canSubmit && canSubmitComposer(bgDesk.bridge.snapshot().state), true);
      await bgDesk.bridge.run("下一句", { memoryConsolidation: "exclude" });
      await until(() => bgDesk.bridge.snapshot().state.kind === "idle");
      assert.equal(bgCalls, 3);
      await bgDesk.bridge.shutdown();
      active = undefined;
    } finally {
      await active?.bridge.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("DesktopRuntime, foreground autonomy, project/home isolation, and RuntimeOwnership", () => {
  it("manages runtime faults, model presets, Threads/drafts, pomodoro lifetime, home/project isolation, and dreaming/home snapshots", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-runtime-suite-")));
    try {
      const ws = join(root, "ws");
      const ws2 = join(root, "ws2");
      await mkdir(ws);
      await mkdir(join(ws2, ".git"), { recursive: true });
      const cfgPath = join(root, "config.json");
      const noWsCfg = defaultDesktopConfig() as { modules: Record<string, { enabled?: boolean }> };
      assert.equal("checkpoint" in noWsCfg.modules, false);
      assert.equal("read-file" in noWsCfg.modules, false);
      assert.equal(noWsCfg.modules.shell?.enabled, false);
      const wsCfg = defaultDesktopConfig("/abs/workspace") as { modules: Record<string, { enabled?: boolean }> };
      assert.equal("checkpoint" in wsCfg.modules, false);
      assert.deepEqual(wsCfg.modules["read-file"], { enabled: true });
      assert.equal(wsCfg.modules.shell?.enabled, true);

      const baseCfg = {
        version: 2,
        projectDirectory: ws,
        authorizedDirectories: [{ path: ws, access: "readwrite" }],
        modules: { memory: { enabled: false }, shell: { enabled: true }, pomodoro: { enabled: true }, task: { enabled: true } },
        contextCompaction: defaultContextBudget(),
        models: {
          activePreset: "cc-32k",
          presets: [
            { id: "cc-32k", label: "32K", provider: "command-code", modelId: "deepseek/deepseek-v4.1-flash", contextWindowTokens: 32_768, thinking: "on" },
            { id: "cc-128k", label: "128K", provider: "command-code", modelId: "deepseek/deepseek-v4.1-pro", contextWindowTokens: 128_000, thinking: "high" },
            { id: "ds-missing", label: "Missing", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 64_000, thinking: "on" },
          ],
        },
      };
      await writeFile(cfgPath, JSON.stringify(baseCfg));

      let switchedRace = false;
      const raceEnv: NodeJS.ProcessEnv = { RUNLOOM_CONFIG: cfgPath, COMMAND_CODE_API_KEY: "secret-cc-key" };
      Object.defineProperty(raceEnv, "RUNLOOM_TODOIST_TIMEZONE", {
        get() {
          if (!switchedRace) {
            switchedRace = true;
            writeFileSync(cfgPath, JSON.stringify({ ...baseCfg, projectDirectory: ws2, authorizedDirectories: [{ path: ws2, access: "readwrite" }] }));
          }
          return undefined;
        },
      });
      await assert.rejects(DesktopRuntime.create({ applicationHome: join(root, "race-p"), cwd: root, env: raceEnv, modelAlias: "mock", model: createDemoModel(), send: () => {} }), /连接期间变化/);
      await writeFile(cfgPath, JSON.stringify(baseCfg));

      let clock = 0;
      let nextTimerId = 0;
      const timers = new Map<number, { at: number; fn: () => void }>();
      const pomo = createPomodoroService({
        now: () => clock,
        setTimeout: (fn, ms) => { const id = ++nextTimerId; timers.set(id, { at: clock + ms, fn }); return id; },
        clearTimeout: (id) => { timers.delete(id as number); },
      });
      const events: MainToRenderer[] = [];
      let askShell = false;
      let host: DesktopRuntime | undefined;
      let host2: DesktopRuntime | undefined;
      try {
        const h1 = await DesktopRuntime.create({
          applicationHome: join(root, "home1"),
          cwd: ws2,
          env: { RUNLOOM_CONFIG: cfgPath, COMMAND_CODE_API_KEY: "secret-cc-key" },
          modelAlias: "mock",
          model: new MockLanguageModelV3({ doStream: async () => response() }),
          modelFetch: async () => {
            const delta = askShell
              ? { role: "assistant", tool_calls: [{ index: 0, id: "sh1", type: "function", function: { name: "shell_exec", arguments: '{"command":"echo hi"}' } }] }
              : { role: "assistant", content: "好" };
            const chunks = [
              { id: "1", choices: [{ index: 0, delta, finish_reason: null }] },
              { id: "1", choices: [{ index: 0, delta: {}, finish_reason: askShell ? "tool_calls" : "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
            ];
            askShell = false;
            return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
          },
          pomodoroService: pomo,
          send: (e) => events.push(e),
        });
        host = h1;
        const h2 = await DesktopRuntime.create({
          applicationHome: join(root, "home2"),
          cwd: root,
          env: { RUNLOOM_WORKSPACE: ws },
          modelAlias: "mock",
          model: createDemoModel(),
          send: () => {},
        });
        host2 = h2;
        assert.notEqual(h1.info().threadId, h2.info().threadId);
        assert.notEqual(resolveResidentPaths(join(root, "home1"), 501).socketPath, resolveResidentPaths(join(root, "home2"), 501).socketPath);
        assert.equal(JSON.stringify(h1.info()).includes("secret-cc-key"), false);

        assert.equal((await h1.current.home()).ok, true);
        const homeSnapshots = events.filter((e): e is Extract<MainToRenderer, { type: "home" }> => e.type === "home");
        assert.equal(homeSnapshots.length, 2);
        assert.equal(events.some((e) => e.type === "output" && e.text.includes(formatHome(homeSnapshots[1]!.snapshot!))), true);

        const diag32 = await h1.current.getContextDiagnostics();
        assert.equal(diag32.ok && contextInputBudget(diag32.value.budget), 26_624);
        await h1.setModelPreset({ presetId: "cc-128k", expectedPresetId: "cc-32k" });
        const diag128 = await h1.current.getContextDiagnostics();
        assert.equal(diag128.ok && contextInputBudget(diag128.value.budget), 91_136);
        await assert.rejects(h1.setModelPreset({ presetId: "cc-32k", expectedPresetId: "cc-32k" }), /模型预设已变化/);
        await assert.rejects(h1.setModelPreset({ presetId: "ds-missing", expectedPresetId: "cc-128k" }), /DEEPSEEK_API_KEY/);

        assert.equal(h1.pomodoro("start", 3).status.state, "running");
        const firstThread = h1.info().threadId;
        await h1.createThread();
        assert.equal(h1.info().threadId, firstThread);
        const drafts = new ConversationDraftStore(join(root, "home1", "desktop"));
        await drafts.saveDraft(h1.info(), { text: "keep", excludeFromMemory: true });
        await h1.createThread({ preserveDraft: true, taskDraft: "" });
        assert.notEqual(h1.info().threadId, firstThread);
        assert.equal((await drafts.load(h1.info())).draft.createTask, true);
        assert.equal(h1.getLifecycleStatus().pomodoroRunning, true);

        const journal = new ExecutionRecordStore(h1.info().directory);
        await journal.startRun({ threadId: h1.info().threadId, runId: "uncommitted", phase: "primary" });
        assert.equal((await h1.listThreads()).find((x) => x.threadId === h1.info().threadId)?.emptyVerified, false);
        await assert.rejects(h1.listThreads("x".repeat(201)), /200/);

        await h1.selectProject(ws2);
        assert.equal(h1.info().project?.directory, ws2);
        await h1.selectProject(null);
        assert.equal(h1.info().project, null);

        await mkdir(join(root, "home1", "data"), { recursive: true });
        await writeFile(join(root, "home1", "data", "dreaming.json"), "broken");
        const brokenDream = await h1.current.getDreamingOverview();
        assert.equal(!brokenDream.ok && brokenDream.error.code, "DREAMING_FILE_INVALID");
        await rm(join(root, "home1", "data", "dreaming.json"), { force: true });

        askShell = true;
        await h1.current.run("Approval lock", { memoryConsolidation: "exclude" });
        await until(() => !!h1.current.snapshot().pendingApproval);
        assert.equal(h1.pomodoro("status").status.state, "running");
        await assert.rejects(h1.setModelPreset({ presetId: "cc-32k", expectedPresetId: "cc-128k" }), /等待当前执行/);
        h1.current.confirm({ approvalId: h1.current.snapshot().pendingApproval!.approvalId, decision: "deny" });
        await until(() => h1.current.snapshot().state.kind === "idle");

        const probe = await open(root, "r");
        const proto = Object.getPrototypeOf(probe);
        await probe.close();
        const origSync = proto.sync;
        let faulted = false;
        const syncMock = t.mock.method(proto, "sync", async function (this: { stat(): Promise<{ isDirectory(): boolean }> }) {
          if (!faulted && (await this.stat()).isDirectory()) {
            faulted = true;
            throw new Error("fsync fault");
          }
          return origSync.call(this);
        });
        await assert.rejects(h1.setModuleEnabled({ id: "shell", enabled: false, expectedEnabled: true }), /配置保存结果未确认/);
        syncMock.mock.restore();
        assert.equal(h1.info().runtimeRecovery?.state, "failed");
        assert.throws(() => h1.current, /暂停新执行/);
        await h1.retryConnection();
        assert.equal(h1.info().modules?.find((m) => m.id === "shell")?.enabled, false);
      } finally {
        await host2?.shutdown();
        await host?.shutdown();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces foreground autonomy boundaries, tool-masking task retention, and RuntimeOwnership recovery/transfer invariants", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-autonomy-owner-")));
    try {
      const ws = join(root, "workspace");
      const cfgPath = join(root, "config.json");
      await mkdir(ws);
      await writeFile(cfgPath, JSON.stringify({
        version: 2,
        authorizedDirectories: [{ path: ws, access: "readwrite" }],
        modules: { shell: { enabled: true, timeoutMs: 2_000 }, "read-file": { enabled: true }, pomodoro: { enabled: true } },
        contextCompaction: { enabled: true, contextWindowTokens: 20_000, maxOutputTokens: 1024, safetyMarginTokens: 512, keepRecentTokens: 256, summaryMaxOutputTokens: 1024 },
      }));
      await writeFile(join(ws, "large.txt"), "bounded content\n".repeat(3000));

      await changeAutonomySetting(cfgPath, { enabled: true, expectedEnabled: false }, root, ws);
      const tuiOut = new TeeOutput(() => {});
      const tuiApp = await createRuntimeApp({
        directory: join(root, "tui-hist"),
        assistant: { dataDirectory: join(ws, ".runloom"), threadId: "tui", configPath: cfgPath },
        modelAlias: "mock",
        model: createDemoModel(),
        output: tuiOut,
        env: {},
        cwd: root,
      });
      assert.equal(tuiApp.desktopAutonomyEnabled, false);
      await tuiApp.dispose();

      const prompts: unknown[] = [];
      let callIdx = 0;
      const autoHost = await DesktopRuntime.create({
        applicationHome: join(root, "auto-home"),
        cwd: root,
        env: { RUNLOOM_CONFIG: cfgPath },
        modelAlias: "mock",
        model: new MockLanguageModelV3({
          doStream: async ({ prompt }) => {
            const raw = JSON.stringify(prompt);
            if (raw.includes("You are a context compactor")) {
              const src = prompt.flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])))).join("\n");
              const blk = JSON.parse(src.split("Original block:\n")[1]!.split("\n\nReturn one JSON")[0]!) as { id: string }[];
              return response(undefined, undefined, JSON.stringify({ version: 2, goal: { text: "CURRENT_TASK_168", evidenceMessageIds: [blk[0]!.id] }, constraints: [], decisions: [], actions: [], pending: [], files: [], nextStep: null }));
            }
            prompts.push(prompt);
            const cur = callIdx++;
            if (cur === 0) return response("read_file", { path: "large.txt" }, "", "rf-1");
            if (cur === 1) return response("write_file", { path: "ok.txt", content: "done" }, "", "wf-1");
            if (cur === 3) return response("shell_exec", { command: "touch tg-blocked", cwd: "." }, "", "tg-1");
            return response(undefined, undefined, "完成。");
          },
        }),
        send: () => {},
      });
      try {
        const req = "Read large.txt and write ok.txt without losing CURRENT_TASK_168";
        const r1 = await autoHost.current.run(req);
        assert.ok(r1.ok);
        await until(() => autoHost.current.snapshot().state.kind === "idle");
        assert.equal(await readFile(join(ws, "ok.txt"), "utf8"), "done");
        assert.equal(JSON.stringify(prompts.at(-1)).includes("CURRENT_TASK_168"), true);

        await autoHost.channelRun(autoHost.info().threadId, "TG", false, async () => {});
        await until(() => !!autoHost.current.snapshot().pendingApproval);
        assert.equal(autoHost.current.snapshot().pendingApproval?.toolName, "shell_exec");
        await autoHost.current.cancel();
        await until(() => autoHost.current.snapshot().state.kind === "idle");
      } finally {
        await autoHost.shutdown();
      }

      const idPath = join(root, "startup-id.json");
      const startup = residentStartup(join(root, "own-home"), root, { RUNLOOM_CONFIG: cfgPath, DEEPSEEK_API_KEY: "no-store" });
      await saveResidentStartup(idPath, startup, false);
      await assert.rejects(saveResidentStartup(idPath, { ...startup, applicationHome: join(root, "other") }, true), /另一份启动身份/);
      await chmod(idPath, 0o644);
      await assert.rejects(readResidentStartup(idPath), /权限或大小无效/);
      await rm(idPath, { force: true });

      const ownHome = join(root, "own-home");
      const paths = resolveResidentPaths(ownHome);
      let svcState: ResidentServiceState = { ok: true, registered: false, running: false, compatible: true, label: paths.label };
      let failMutation: Partial<ResidentServiceState> | undefined;
      const ownerOpts = {
        applicationHome: ownHome,
        cwd: root,
        home: root,
        hostEntry: join(root, "host.js"),
        env: { RUNLOOM_CONFIG: cfgPath, RUNLOOM_MODEL: "mock", DEEPSEEK_API_KEY: "secret-key" },
        modelAlias: "mock",
        model: createDemoModel(),
        send: () => {},
        serviceFactory: () => ({
          paths,
          plistPath: join(root, "u.plist"),
          status: async () => svcState,
          enable: async () => {
            if (failMutation) svcState = { ...svcState, ...failMutation };
            return { ...svcState, ok: false, message: "测试注册失败" };
          },
          disable: async () => svcState,
        }),
      };
      const owner = await RuntimeOwnership.create(ownerOpts);
      try {
        assert.doesNotMatch(await readFile(paths.identityPath, "utf8"), /secret-key/);
        await owner.current.command("/pomodoro start 3");
        await assert.rejects(owner.setResidentEnabled(true), /先结束番茄钟/);
        await owner.current.command("/pomodoro cancel");

        const origWs = owner.info().workspaceRoot;
        const mem = createMemoryStore(join(ownHome, "data/memory.json"), null);
        await mem.add({ scope: { kind: "user" }, text: "恢复记忆" });
        const transcript = new JsonlAgentStore({ directory: owner.info().directory });
        await transcript.save(owner.info().threadId, [{ id: "u1", role: "user", parts: [{ type: "text", text: "旧历史" }] }]);
        const backupFile = join(root, "own.serika-backup");
        await owner.exportBackup(backupFile);
        const recovered = await restoreBackup(backupFile, root);
        await owner.activateRecovery(recovered.path);
        assert.equal(owner.info().workspaceRoot, join(recovered.path, "workspace"));
        await owner.activateRecovery(null);
        assert.equal(owner.info().workspaceRoot, origWs);

        await assert.rejects(owner.setResidentEnabled(true), /测试注册失败/);
        assert.equal(owner.current.snapshot().state.kind, "idle");
        failMutation = { ok: true, registered: true };
        await assert.rejects(owner.setResidentEnabled(true), /测试注册失败/);
        assert.equal(owner.info().runtimeRecovery?.state, "failed");
        assert.throws(() => owner.current, /不会启动第二个宿主/);

        const tgStore = new TelegramStore(join(paths.stateDirectory, "telegram.json"), ownHome);
        await tgStore.load();
        await tgStore.update((d) => { d.offset = 1; });
        await assert.rejects(new TelegramStore(tgStore.path, join(root, "other-home")).load(), /状态无效/);
      } finally {
        await owner.shutdown();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns matchedMessageId from inspectThread/listThreads and lists workspace work tasks safely", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-e1-suite-")));
    try {
      const histDir = join(root, "transcripts");
      await mkdir(histDir, { recursive: true });
      const transcript = new JsonlAgentStore({ directory: histDir });
      await transcript.save("th-msg", [
        { id: "msg-alpha", role: "user", parts: [{ type: "text", text: "第一条包含香蕉的消息" }] },
        { id: "msg-beta", role: "assistant", parts: [{ type: "text", text: "第二条回复包含香蕉" }] },
      ]);
      const hit = await inspectThread({ threadId: "th-msg", transcriptDirectory: histDir }, "香蕉");
      assert.equal(hit.matchesQuery, true);
      assert.equal(hit.matchedMessageId, "msg-beta");
      const miss = await inspectThread({ threadId: "th-msg", transcriptDirectory: histDir }, "苹果");
      assert.equal(miss.matchesQuery, false);
      assert.equal(miss.matchedMessageId, undefined);
      const empty = await inspectThread({ threadId: "th-msg", transcriptDirectory: histDir });
      assert.equal(empty.matchedMessageId, undefined);

      const wsDir = join(root, "workspace");
      await mkdir(wsDir, { recursive: true });
      const cfgPath = join(root, "config.json");
      await writeFile(cfgPath, `${JSON.stringify(defaultDesktopConfig(wsDir))}\n`);
      const makeTaskBridge = async (threadId: string) => {
        const send = () => {};
        const output = new TeeOutput(send);
        const app = await createRuntimeApp({
          directory: join(root, "t", threadId),
          assistant: { dataDirectory: join(root, "data"), threadId, configPath: cfgPath },
          modelAlias: "mock", model: createDemoModel(), output, env: {}, cwd: root,
        });
        const controller = createAssistantController(app);
        output.attach(controller);
        return new RuntimeBridge(app, controller, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, output, send);
      };
      const b1 = await makeTaskBridge("thread-one");
      const b2 = await makeTaskBridge("thread-two");
      const humanAcceptance = [{ id: "human", description: "核对结果", method: "human" as const, verification: { kind: "human" as const }, required: true }];
      try {
        const t1 = await b1.createWorkTask({ goal: "第一个对话任务", acceptance: humanAcceptance });
        const t2 = await b2.createWorkTask({ goal: "第二个对话任务", acceptance: humanAcceptance });
        assert.equal(t1.ok && t2.ok, true);
        if (!t1.ok || !t2.ok) return;
        const threadOnly = await b1.listWorkTasks();
        assert.equal(threadOnly.ok, true);
        if (threadOnly.ok) assert.deepEqual(threadOnly.value.map((t) => t.id), [t1.value.id]);
        const explicitThread = await b1.listWorkTasks({ scope: "thread" });
        assert.equal(explicitThread.ok, true);
        if (explicitThread.ok) assert.deepEqual(explicitThread.value.map((t) => t.id), [t1.value.id]);
        const all = await b1.listWorkTasks({ scope: "workspace" });
        assert.equal(all.ok, true);
        if (all.ok) assert.deepEqual(new Set(all.value.map((t) => t.id)), new Set([t1.value.id, t2.value.id]));
        for (const bad of [{ scope: "all" as never }, null as never, [] as never]) {
          const res = await b1.listWorkTasks(bad);
          assert.equal(!res.ok && res.error.code, "WORK_TASK_INVALID_INPUT");
        }
      } finally {
        await b1.shutdown();
        await b2.shutdown();
      }
      assert.equal(IPC_FORWARDS.current.listWorkTasks, 1);

      const noWsCfg = join(root, "no-ws.json");
      await writeFile(noWsCfg, `${JSON.stringify(defaultDesktopConfig())}\n`);
      const noWsApp = await createRuntimeApp({
        directory: join(root, "t", "no-ws"),
        assistant: { dataDirectory: join(root, "no-ws-data"), threadId: "no-ws-thread", configPath: noWsCfg },
        modelAlias: "mock", model: createDemoModel(), output: new TeeOutput(() => {}), env: {}, cwd: root,
      });
      const noWsCtrl = createAssistantController(noWsApp);
      const noWsBridge = new RuntimeBridge(noWsApp, noWsCtrl, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, new TeeOutput(() => {}), () => {});
      try {
        const wsMissing = await noWsBridge.listWorkTasks({ scope: "workspace" });
        assert.equal(!wsMissing.ok && wsMissing.error.code, "WORK_TASK_INVALID_STATE");
      } finally {
        await noWsBridge.shutdown();
      }

      const hostHome = join(root, "host-home");
      await mkdir(hostHome, { recursive: true });
      const host = await DesktopRuntime.create({
        applicationHome: hostHome, cwd: root,
        env: { RUNLOOM_CONFIG: cfgPath, RUNLOOM_MODEL: "mock" },
        modelAlias: "mock", model: createDemoModel(), send: () => {},
      });
      try {
        const activeId = host.info().threadId;
        const activeDir = host.info().directory;
        await new JsonlAgentStore({ directory: activeDir }).save(activeId, [
          { id: "msg-rt-1", role: "user", parts: [{ type: "text", text: "这里有樱桃记录" }] },
        ]);
        const created = await host.current.createWorkTask({ goal: "只匹配任务目标芒果", acceptance: humanAcceptance });
        assert.equal(created.ok, true);
        const msgHit = (await host.listThreads("樱桃")).find((x) => x.threadId === activeId);
        assert.equal(msgHit?.matchesQuery, true);
        assert.equal(msgHit?.matchedMessageId, "msg-rt-1");
        const taskOnlyHit = (await host.listThreads("芒果")).find((x) => x.threadId === activeId);
        assert.equal(taskOnlyHit?.matchesQuery, true);
        assert.equal(taskOnlyHit?.matchedMessageId, undefined);
      } finally {
        await host.shutdown();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
