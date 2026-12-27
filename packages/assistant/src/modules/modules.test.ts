import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream, type ToolExecutionOptions, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry, type RegisteredTool } from "@serika/ai-sdk-adapter";
import { AgentError, JsonlAgentStore } from "@serika/core";
import { createRuntimeApp } from "../app.js";
import { CHECKPOINT_LIMITS, createCheckpointStore } from "../checkpoint-store.js";
import { createDemoModel } from "../demo-model.js";
import { DirectoryAccess } from "../directory-access.js";
import { ForegroundHerdrTargets } from "../foreground-herdr.js";
import { MCP_MAX_TOOL_OUTPUT_BYTES, McpClientError, type McpDiscoveredTool, type McpStdioClient, type McpToolCallResult } from "../mcp-client.js";
import { createMemoryStore } from "../memory-v7-store.js";
import { bindMemoryWrite, memoryWriteSchema, MemoryWriteValidationError } from "../memory-write.js";
import { inspectCliModelConfig, resolveAssistantModel } from "../model-config.js";
import { createModuleHost, type ToolPermissionFacts } from "../module-host.js";
import { createTaskWorkerAgent } from "../task-worker-entry.js";
import { queryTodoistTasks, TODOIST_MAX_PAGES, TODOIST_MAX_RESULT_BYTES, TODOIST_MAX_TASKS } from "../todoist.js";
import { todoistPlanSaveInstructions } from "../todoist-plan-save-instructions.js";
import { createCheckpointModule } from "./checkpoint-module.js";
import { computerConfigSchema, createComputerModule, createDriverCall, type DriverCall } from "./computer-module.js";
import { assertDockerShellSandboxAvailable, buildDockerRunArguments, executeDockerShellCommand, type DockerShellSandboxConfig } from "./docker-shell-runner.js";
import { assembleMcp, createMcpModule } from "./mcp-module.js";
import { createMemoryModule } from "./memory-module.js";
import { createPomodoroModule, createPomodoroService, type PomodoroResult } from "./pomodoro-module.js";
import { createReadFileModule, RUN_AUTHORIZED_FILE_TOOLS } from "./read-file-module.js";
import { resolveSeatbeltRuntime } from "./seatbelt-runtime.js";
import { isSupportedSeatbeltDarwinRelease } from "./seatbelt-shell-runner.js";
import { createShellModule, executeShellCommand, SHELL_EXEC_DOCKER_TOOL_TIMEOUT_MS, SHELL_EXEC_MAX_TIMEOUT_MS, SHELL_EXEC_TOOL_TIMEOUT_MS, type ShellExecResult } from "./shell-module.js";
import { createTerminalModule } from "./terminal-module.js";
import { assembleTodoist, createTodoistModule, resolveConfiguredTodoistTimeZone, resolveShorthandTodoistTimeZone, todoistModuleConfigSchema, todoistTimeZoneFromEnv } from "./todoist-module.js";
import { createWebModule } from "./web-module.js";

const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function makeDir(prefix = "serika-mod-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
const ctx = (signal = new AbortController().signal): ToolExecutionOptions<unknown> => ({ toolCallId: "t1", messages: [], abortSignal: signal, context: {} });
const execTool = (t: RegisteredTool["tool"], input: unknown, s?: AbortSignal) => (t.execute as (i: unknown, o: unknown) => Promise<unknown>)(input, ctx(s));
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const toolStream = (id: string, name: string, input: Record<string, unknown>) => ({ stream: simulateReadableStream({ chunks: [
  { type: "stream-start" as const, warnings: [] },
  { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
  { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
] }) });
const textStream = (text: string) => ({ stream: simulateReadableStream({ chunks: [
  { type: "stream-start" as const, warnings: [] },
  { type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" },
  { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
] }) });
const waitApproval = async (app: Awaited<ReturnType<typeof createRuntimeApp>>, ms = 10_000) => {
  const dl = Date.now() + ms;
  while (Date.now() < dl) {
    const p = app.toolConfirmation?.getPending();
    if (p && p.preview.trim().length > 0) return p;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for pending approval preview");
};

describe("checkpoint, read-file, web, memory & pomodoro modules", () => {
  it("checkpoint module registers metadata/cards, enforces thread binding, version conflicts, Git pin, corrupt files & bounds", async () => {
    const root = await makeDir("serika-cp-mod-");
    const store = createCheckpointStore(join(root, ".runloom/checkpoint.json"), { generateId: () => "cp-1" });
    const host = createModuleHost([createCheckpointModule(store, { threadId: "t-a", workspaceRoot: "/ws", getInjectableMemories: async () => [{ id: "m1", text: "small" }], captureGitPin: async () => ({ head: "a".repeat(40), branch: "main", dirty: false, observedAt: "2026-09-23T00:00:00.000Z" }) })], { notify() {} });
    try {
      assert.deepEqual(host.tools.map((t) => t.metadata.name), ["checkpoint_prepare", "checkpoint_get", "checkpoint_save"]);
      const save = host.tools.find((t) => t.metadata.name === "checkpoint_save")!.tool;
      const draft = { status: "active", goal: "g", summary: "s", completed: [], inProgress: [], nextActions: [], blockers: [], artifacts: [] };
      const saved = (await execTool(save, { expectedVersion: null, draft })) as { ok: boolean; checkpoint?: { version: number; source: { threadId: string }; realityPins?: unknown } };
      assert.equal(saved.ok && saved.checkpoint?.source.threadId, "t-a");
      assert.ok(saved.checkpoint?.realityPins);
      const conflict = (await execTool(save, { expectedVersion: null, draft })) as { ok: boolean; error?: { code: string } };
      assert.equal(!conflict.ok && conflict.error?.code, "CHECKPOINT_VERSION_CONFLICT");
      const prep = (await execTool(host.tools[0]!.tool, {})) as { ok: boolean; memories: unknown[] };
      assert.equal(prep.ok && prep.memories.length, 1);
      assert.equal((save.inputSchema as { safeParse(v: unknown): { success: boolean } }).safeParse({ expectedVersion: null, draft: { ...draft, goal: "a".repeat(CHECKPOINT_LIMITS.goalBytes + 1) } }).success, false);
      await writeFile(join(root, ".runloom/checkpoint.json"), "{broken");
      assert.equal(((await execTool(host.tools[0]!.tool, {})) as { ok: boolean; error?: { code: string } }).error?.code, "CHECKPOINT_FILE_INVALID");
      assert.equal(await readFile(join(root, ".runloom/checkpoint.json"), "utf8"), "{broken");
    } finally { host.dispose(); }
  });

  it("read-file module registers tools, declares path-scoped facts/cards, and handles /workspace", async () => {
    const ws = await makeDir("serika-rf-mod-");
    await writeFile(join(ws, "notes.txt"), "hello");
    const notes: string[] = [];
    const host = createModuleHost([createReadFileModule(new DirectoryAccess({ load: async () => [{ path: ws, access: "readwrite" }], protectedPaths: [] }))], { notify: (_m, msg) => notes.push(msg) });
    try {
      assert.deepEqual(host.tools.map((t) => t.metadata.name).sort(), [...RUN_AUTHORIZED_FILE_TOOLS].sort());
      assert.deepEqual(await execTool(host.tools[0]!.tool, { path: "notes.txt" }), { ok: true, path: "notes.txt", content: "hello", bytes: 5 });
      await host.commands.get("workspace")!.execute("");
      await host.commands.get("workspace")!.execute("extra");
      assert.deepEqual(notes, [ws, "Usage: /workspace"]);
      assert.equal(host.toolPermissions.get("write_file")?.defaults?.remember, "scope");
      assert.equal(host.toolPermissions.get("read_file")?.defaults?.remember, undefined);
      assert.match(host.instructions("read-file"), /When workspace file tools are available/);
    } finally { host.dispose(); }
  });

  it("web module registers tools selectively, forwards abort, and declares origin scope + search denial latch", async () => {
    const minimal = createModuleHost([createWebModule({ searchEnabled: false })], { notify() {} });
    assert.deepEqual(minimal.tools.map((t) => t.metadata.name), ["web_fetch"]);
    minimal.dispose();
    const full = createModuleHost([createWebModule({
      searchEnabled: true, feedEnabled: true, resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (u) => new Response(String(u).endsWith("feed.xml") ? '<rss version="2.0"><channel><title>N</title><item><title>1</title><link>/1</link></item></channel></rss>' : "<p>ok</p>", { headers: { "content-type": String(u).endsWith("feed.xml") ? "text/xml" : "text/html" } }),
    })], { notify() {} });
    try {
      assert.deepEqual(full.tools.map((t) => t.metadata.name), ["web_fetch", "feed_read", "web_search"]);
      assert.deepEqual(full.toolPermissions.get("web_search")?.denialBlocksForRun, ["web_fetch", "feed_read"]);
      assert.deepEqual(full.toolPermissions.get("web_fetch")?.scope, { kind: "origin", argument: "url" });
      assert.equal(((await execTool(full.tools[0]!.tool, { url: "https://example.com" })) as { ok: boolean }).ok, true);
      assert.equal(((await execTool(full.tools[1]!.tool, { url: "https://example.com/feed.xml" })) as { ok: boolean }).ok, true);
    } finally { full.dispose(); }
  });

  it("memory module enforces literal/polarity/condition provenance and registers one primary-only writer", async () => {
    const msg = (id: string, role: "user" | "assistant", text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
    const quote = "我喝咖啡不加糖，低血糖时除外";
    const u = msg("u", "user", quote);
    const w = memoryWriteSchema.parse({ operation: "add", scope: "user", text: "用户喝咖啡不加糖，低血糖时除外", sourceQuote: quote, category: "note", identity: { subject: "user", attribute: "coffee", value: "不加糖" } });
    assert.doesNotThrow(() => bindMemoryWrite(w, { messages: [u], user: u, threadId: "t" }));
    assert.throws(() => bindMemoryWrite({ ...w, text: "用户喝咖啡加糖，低血糖时除外" }, { messages: [u], user: u, threadId: "t" }));
    const a = msg("a", "assistant", "以后使用中文");
    const shortConfirm = memoryWriteSchema.parse({ operation: "add", scope: "user", text: "以后使用中文", category: "preference", sourceQuote: "嗯", identity: { subject: "user", attribute: "language", value: "中文" }, proposal: { messageId: "a", quote: "以后使用中文", valueQuote: "中文" } });
    assert.throws(() => bindMemoryWrite(shortConfirm, { messages: [a, msg("s", "user", "嗯")], user: msg("s", "user", "嗯"), threadId: "t" }), (e: unknown) => e instanceof MemoryWriteValidationError && e.validationFailure.reasonCode === "SOURCE_VALUE_MISSING");

    const root = await makeDir("serika-mem-mod-");
    const store = createMemoryStore(join(root, ".runloom/memory.json"), null);
    const host = createModuleHost([createMemoryModule(store, async () => [], { threadId: "t", getCurrentUserMessage: () => msg("u", "user", "记住：我喝咖啡不加糖") })], { notify() {} });
    assert.deepEqual(host.tools.map((t) => t.metadata.name), ["memory_write"]);
    assert.equal(((await execTool(host.tools[0]!.tool, memoryWriteSchema.parse({ operation: "add", scope: "user", text: "我喝咖啡不加糖", category: "preference", sourceQuote: "我喝咖啡不加糖", identity: { subject: "user", attribute: "coffee", value: "不加糖" } }))) as { ok: boolean }).ok, true);
    host.dispose();
    const uncHost = createModuleHost([createMemoryModule({ ...store, writeV7: async () => ({ ok: false, error: { code: "MEMORY_COMMIT_UNCERTAIN", message: "unknown" } }) } as never, async () => [], { threadId: "t", getCurrentUserMessage: () => msg("u", "user", "记住：我喝咖啡不加糖") })], { notify() {} });
    await assert.rejects(execTool(uncHost.tools[0]!.tool, memoryWriteSchema.parse({ operation: "add", scope: "user", text: "我喝咖啡不加糖", category: "preference", sourceQuote: "我喝咖啡不加糖", identity: { subject: "user", attribute: "coffee", value: "不加糖" } })), (e: unknown) => e instanceof AgentError && e.data.code === "TOOL_OUTCOME_UNKNOWN");
    uncHost.dispose();
  });

  it("pomodoro module preserves host-owned timer across disposal, handles start/status/cancel/abort & auto-approval", async () => {
    let now = 0; let nextId = 1;
    const timers = new Map<number, { cb: () => void; at: number }>();
    const clock = {
      now: () => now,
      setTimeout: (cb: () => void, ms: number) => { const id = nextId++; timers.set(id, { cb, at: now + ms }); return id; },
      clearTimeout: (h: unknown) => { if (typeof h === "number") timers.delete(h); },
    };
    const advance = (ms: number) => { now += ms; for (const [id, t] of [...timers]) { if (t.at <= now) { timers.delete(id); t.cb(); } } };
    const desktop: string[] = []; const oldNotes: string[] = []; const newNotes: string[] = [];
    const svc = createPomodoroService({ ...clock, desktopNotifier: (m) => desktop.push(m) });
    const h1 = createModuleHost([createPomodoroModule({ service: svc })], { notify: (_m, msg) => oldNotes.push(msg) });
    const started = (await execTool(h1.tools[0]!.tool, { minutes: 1 })) as PomodoroResult;
    assert.equal(started.outcome, "started");
    assert.equal(((await execTool(h1.tools[0]!.tool, { minutes: 2 })) as PomodoroResult).outcome, "already_running");
    h1.dispose(); advance(10_000);
    const h2 = createModuleHost([createPomodoroModule({ service: svc })], { notify: (_m, msg) => newNotes.push(msg) });
    try {
      const cur = (await execTool(h2.tools[1]!.tool, {})) as PomodoroResult;
      assert.equal(cur.status.state === "running" && cur.status.remainingSeconds, 50);
      advance(50_000);
      assert.deepEqual(oldNotes, []); assert.equal(newNotes.length, 1); assert.deepEqual(desktop, newNotes);
      const ac = new AbortController(); ac.abort(new Error("stop"));
      await assert.rejects(execTool(h2.tools[0]!.tool, {}, ac.signal), /stop/);
      assert.equal(h2.toolPermissions.get("pomodoro_start")?.defaults?.approval, "auto");
    } finally { h2.dispose(); svc.dispose(); }
  });
});

describe("shell, docker, seatbelt & computer modules", () => {
  it("shell_exec runs relative cwd, streams UTF-8 progress, truncates, times out, cancels, strips API keys, and enforces allowlist", async () => {
    const root = await makeDir("serika-sh-mod-");
    const home = join(root, "home"), ws = join(root, "ws"), desktop = join(home, "Desktop"), outside = join(root, "outside");
    await Promise.all([mkdir(join(ws, "nested"), { recursive: true }), mkdir(desktop, { recursive: true }), mkdir(outside, { recursive: true })]);
    const prevKey = process.env.DEEPSEEK_API_KEY; process.env.DEEPSEEK_API_KEY = "secret-must-not-leak";
    try {
      const keyRes = await executeShellCommand(ws, { command: `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.DEEPSEEK_API_KEY ?? '')"` });
      assert.equal(keyRes.ok && keyRes.output, "");
    } finally { if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey; }

    const trunc = await executeShellCommand(ws, { command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('0123456789')"` }, undefined, { maxOutputBytes: 5 });
    assert.ok(trunc.ok && trunc.output === "01234" && trunc.truncated);
    const to = await executeShellCommand(ws, { command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},10000)"` }, undefined, { timeoutMs: 50 });
    assert.ok(to.ok && to.timedOut);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 50);
    const can = await executeShellCommand(ws, { command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},10000)"` }, ac.signal, { timeoutMs: 5_000 });
    assert.ok(can.ok && can.cancelled);
    assert.equal(!(await executeShellCommand(ws, { command: "pwd", cwd: "../outside" })).ok, true);

    const access = new DirectoryAccess({ load: async () => [{ path: ws, access: "readwrite" }, { path: desktop, access: "readwrite" }], protectedPaths: [] });
    const host = createModuleHost([
      createShellModule(ws, { directories: access, home }),
      createTerminalModule({ directory: ws, targets: new ForegroundHerdrTargets({ directory: ws, env: {} }), directories: access, home }),
    ], { notify() {} });
    try {
      const pwd = `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.cwd())"`;
      for (const name of ["shell_exec", "terminal_exec"]) {
        const t = host.tools.find((x) => x.metadata.name === name)!.tool;
        assert.equal(((await execTool(t, { command: pwd, cwd: "~/Desktop" })) as ShellExecResult & { output?: string }).output, desktop);
        assert.equal(((await execTool(t, { command: pwd, cwd: outside })) as { ok: boolean }).ok, false);
      }
      assert.equal(host.toolPermissions.get("shell_exec")?.defaults?.remember, "never");
    } finally { host.dispose(); }
  });

  it("docker runner builds hardened argv and fails closed without falling back to host shell", async () => {
    const sb: DockerShellSandboxConfig = { backend: "docker", image: "node:22-bookworm-slim", readablePaths: ["src"], writablePaths: ["reports"] };
    const args = buildDockerRunArguments("/tmp/ws", { command: "echo hi", cwd: "src" }, sb, "s-test");
    assert.ok(args.includes("--network") && args.includes("none") && args.includes("--read-only") && args.includes("--cap-drop") && args.includes("ALL") && !args.includes("--privileged"));
    assert.ok(SHELL_EXEC_DOCKER_TOOL_TIMEOUT_MS > SHELL_EXEC_TOOL_TIMEOUT_MS && SHELL_EXEC_MAX_TIMEOUT_MS > 0);
    await assert.rejects(assertDockerShellSandboxAvailable(sb, "/runloom/no-docker"), /Docker sandbox unavailable/i);
    const root = await makeDir("serika-docker-"); await mkdir(join(root, "reports"));
    const fail = await executeDockerShellCommand(root, { command: "touch reports/nope.txt" }, { ...sb, readablePaths: [], writablePaths: ["reports"] }, new AbortController().signal, { timeoutMs: 100, maxOutputBytes: 1024, dockerExecutable: "/runloom/no-docker" });
    assert.equal(!fail.ok && fail.error.code, "SANDBOX_UNAVAILABLE");
    await assert.rejects(access(join(root, "reports/nope.txt")));
  });

  it("seatbelt runtime follows upgrades and fails closed on missing/protected runtimes", async () => {
    const root = await makeDir("serika-sb-rt-");
    const mk = async (p: string) => { await mkdir(dirname(p), { recursive: true }); await writeFile(p, "fx"); await chmod(p, 0o700); return p; };
    const first = await mk(join(root, "Cellar/node/v1/bin/node")), next = await mk(join(root, "Cellar/node/v2/bin/node"));
    for (const b of [first, next]) await mk(join(dirname(dirname(b)), "lib/libnode.dylib"));
    const lib = await mk(join(root, "Cellar/dep/lib/l.dylib"));
    await mk(join(root, "bin/git")); await symlink(first, join(root, "bin/node"));
    const opts = { home: join(root, "H"), protectedPaths: [join(root, "secret")], searchPath: join(root, "bin"), probe: async ({ binary }: { binary: string }) => ({ loadedImages: [binary, lib], linkedLibraries: [lib] }) };
    assert.equal((await resolveSeatbeltRuntime(opts)).node, first);
    await unlink(join(root, "bin/node")); await symlink(next, join(root, "bin/node"));
    assert.equal((await resolveSeatbeltRuntime(opts)).node, next);
    await assert.rejects(resolveSeatbeltRuntime({ ...opts, protectedPaths: [dirname(next)] }), /Protected/);
    await assert.rejects(resolveSeatbeltRuntime({ ...opts, probe: async () => ({ loadedImages: [], linkedLibraries: [] }) }), /discovery failed/);
  });

  it("isSupportedSeatbeltDarwinRelease accepts Darwin 27.x.y and rejects malformed or other major releases", () => {
    for (const valid of ["27.0.0", "27.0.1", "27.4.2"]) {
      assert.equal(isSupportedSeatbeltDarwinRelease(valid), true, `expected ${valid} to be supported`);
    }
    for (const invalid of ["26.6.0", "28.0.0", "27.0", "27.0.0-beta", "27.0.0\n", "", "27.x.0", "127.0.0"]) {
      assert.equal(isSupportedSeatbeltDarwinRelease(invalid), false, `expected ${invalid} to be rejected`);
    }
  });

  it("computer module enforces whitelist, single-use tokens, menu exclusion, TOOL_OUTCOME_UNKNOWN, and safe CLI transport", async () => {
    const cfg = { enabled: true, executable: "/trusted/cua-driver", allowedBundleIds: ["com.apple.TextEdit"] };
    const target = { bundleId: "com.apple.TextEdit", pid: 123, windowId: 456 };
    const baseState = { pid: 123, window_id: 456, elements: [{ element_index: 99, role: "AXWindow" }, { element_index: 0, parent_index: 99, element_token: "tok", role: "AXTextField", value: "before" }, { element_index: 100, role: "AXMenuBar", element_token: "menu" }] };
    const makeHarness = (failAction = false) => {
      const calls: string[] = [];
      const call: DriverCall = async (name) => {
        calls.push(name);
        if (name === "list_apps") return { apps: [{ pid: 123, bundle_id: "com.apple.TextEdit", running: true }, { pid: 9, bundle_id: "com.other.App", running: true }] };
        if (name === "list_windows") return { windows: [{ pid: 123, window_id: 456, title: "OK" }] };
        if (name === "get_window_state") return baseState;
        if (failAction) throw new Error("lost");
        return { effect: "confirmed" };
      };
      const host = createModuleHost([createComputerModule(cfg, { call })], { notify() {} });
      return { host, calls, invoke: (n: string, i: unknown) => execTool(host.tools.find((t) => t.metadata.name === n)!.tool, i) as Promise<Record<string, unknown>> };
    };
    assert.equal(computerConfigSchema.safeParse({ ...cfg, allowedBundleIds: ["*"] }).success, false);
    const h = makeHarness();
    try {
      const obs = await h.invoke("computer_observe", target);
      assert.equal(obs.ok, true);
      assert.equal(JSON.stringify(obs).includes("menu"), false);
      assert.equal((await h.invoke("computer_action", { ...target, observationId: obs.observationId, elementToken: "menu", action: "click" })).ok, false);
      const obs2 = await h.invoke("computer_observe", target);
      assert.equal((await h.invoke("computer_action", { ...target, observationId: obs2.observationId, elementToken: "tok", action: "click" })).ok, true);
      assert.equal((await h.invoke("computer_action", { ...target, observationId: obs2.observationId, elementToken: "tok", action: "click" })).ok, false);
      assert.equal(h.calls.filter((c) => c === "click").length, 1);
      assert.equal(h.host.toolPermissions.get("computer_action")?.defaults?.remember, "never");
    } finally { h.host.dispose(); }

    const uf = makeHarness(true);
    try {
      const obs = await uf.invoke("computer_observe", target);
      const model = new MockLanguageModelV3({ doStream: async () => toolStream("c1", "computer_action", { ...target, observationId: obs.observationId, elementToken: "tok", action: "click" }) });
      const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ t: model }), tools: new ToolRegistry(uf.host.tools) });
      const out = await loop.execute({ definition: { id: "t", version: "1", model: "t", instructions: "i", tools: ["computer_action"], limits: { maxSteps: 4, totalTimeoutMs: 5000, stepTimeoutMs: 2000 } }, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "click" }] }], signal: new AbortController().signal, generateId: () => "a", emit: async () => {} });
      assert.equal(out.stopReason === "failed" && out.error.code, "TOOL_OUTCOME_UNKNOWN");
    } finally { uf.host.dispose(); }

    // Safe stdin JSON transport strips secrets/bypass flags
    const dRoot = await makeDir("serika-cua-");
    const driver = join(dRoot, "driver");
    await writeFile(driver, `#!${process.execPath}\nlet d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.stringify({input:JSON.parse(d),secret:process.env.TEST_KEY??null,bypass:process.env.CUA_DRIVER_RS_PERMISSIONS_GATE??null})));`);
    await chmod(driver, 0o700);
    const res = (await createDriverCall(driver, { ...process.env, TEST_KEY: "s", CUA_DRIVER_RS_PERMISSIONS_GATE: "0" })("type_text", { text: "$(nope)" }, new AbortController().signal)) as Record<string, unknown>;
    assert.equal(res.secret, null); assert.equal(res.bypass, null);
  });
});

describe("todoist client/module & static stdio MCP module", () => {
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const now = () => new Date("2026-09-11T04:00:00.000Z");

  it("queries Todoist with identity filtering, pagination/byte caps, 429/bad-date errors, abort & module assembly", async () => {
    const task = (id: string, o: Record<string, unknown> = {}) => ({ id, project_id: "p1", responsible_uid: "u1", checked: false, is_deleted: false, content: `T ${id}`, priority: 2, due: null, deadline: null, ...o });
    let idx = 0;
    const ok = await queryTodoistTasks({ view: "planning" }, { apiToken: "sec", timeZone: "Asia/Shanghai", signal: new AbortController().signal, now, fetch: async () => ++idx === 1 ? json({ id: "u1" }) : json({ results: [task("other", { responsible_uid: "u2", due: { date: "2026-09-11", is_recurring: false } }), task("a", { due: { date: "2026-09-11", is_recurring: false } }), task("b", { due: { date: "2026-09-11", is_recurring: false }, checked: true })], next_cursor: null }) });
    assert.ok(ok.ok && ok.value.tasks.map((t) => t.id).join(",") === "a" && !JSON.stringify(ok).includes("sec"));
    const rl = await queryTodoistTasks({}, { apiToken: "sec", timeZone: "Asia/Shanghai", signal: new AbortController().signal, now, fetch: async (u) => String(u).endsWith("/user") ? json({ id: "u1" }) : json({}, 429) });
    assert.equal(!rl.ok && rl.error.code, "RATE_LIMITED");
    const pages = await queryTodoistTasks({}, { apiToken: "sec", timeZone: "Asia/Shanghai", signal: new AbortController().signal, now, fetch: async (u) => String(u).endsWith("/user") ? json({ id: "u1" }) : json({ results: [], next_cursor: "next" }) });
    assert.ok(pages.ok && pages.value.truncated && TODOIST_MAX_PAGES === 5 && TODOIST_MAX_TASKS > 0 && TODOIST_MAX_RESULT_BYTES > 0);
    assert.throws(() => assembleTodoist({ enabled: true, timeZone: "Asia/Shanghai", env: {} }), /TODOIST_API_TOKEN/);
    assert.equal(resolveConfiguredTodoistTimeZone(true, { enabled: true }), "Asia/Shanghai");
    assert.equal(resolveShorthandTodoistTimeZone(true, " Asia/Tokyo "), "Asia/Tokyo");
    assert.equal(todoistTimeZoneFromEnv({ RUNLOOM_TODOIST_TIMEZONE: " UTC " }), "UTC");
    assert.equal(todoistModuleConfigSchema.safeParse({ enabled: true, extra: 1 }).success, false);
    const withFiles = createModuleHost([createTodoistModule({ apiToken: "t", timeZone: "Asia/Shanghai" }), createReadFileModule(new DirectoryAccess({ load: async () => [{ path: "/tmp", access: "readwrite" }], protectedPaths: [] }))], { notify() {} });
    assert.ok(withFiles.instructions("todoist").endsWith(` ${todoistPlanSaveInstructions}`));
    withFiles.dispose();
  });

  const FAKE_MCP = `
import readline from "node:readline";
const mode = process.argv[2] ?? "normal";
if (mode === "boot-crash") process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
    { name: "inspect_env", description: "env", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false } },
    { name: "secret_admin", description: "filtered", inputSchema: { type: "object", properties: {} } },
    { name: "large_output", description: "big", inputSchema: { type: "object", properties: {} } },
    { name: "crash_mid_call", description: "crash", inputSchema: { type: "object", properties: {} } },
  ] } });
  if (msg.method === "tools/call") {
    if (msg.params?.name === "inspect_env") return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ allowed: process.env.ALLOWED_VAR ?? null, leaked: process.env.OPENAI_API_KEY ?? null }) }] } });
    if (msg.params?.name === "large_output") return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "天地玄黄".repeat(7000) }] } });
    if (msg.params?.name === "crash_mid_call") process.exit(17);
  }
});`;

  it("static allowlist stdio MCP enforces minimal env, non-remembered approval, UTF-8 cap, unknown on crash & no worker leak", async () => {
    const root = await makeDir("serika-mcp-"), ws = join(root, "ws"), script = join(root, "srv.mjs");
    await mkdir(ws); await writeFile(script, FAKE_MCP);
    const cfg = join(root, "cfg.json");
    await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], desktopAutonomy: { authorizedDirectory: ws }, modules: {}, mcpServers: [
      { id: "alpha", enabled: true, command: process.execPath, args: [script, "normal"], envKeys: ["ALLOWED_VAR"], allowedTools: ["inspect_env", "large_output"], timeoutMs: 5000 },
      { id: "broken", enabled: true, command: process.execPath, args: [script, "boot-crash"], timeoutMs: 2000 },
    ] }));
    let step = 0; let seenTools: string[] = [];
    const model = new MockLanguageModelV3({ doStream: async (o) => {
      seenTools = (o.tools ?? []).flatMap((t) => (t.type === "function" ? [t.name] : []));
      if (++step === 1) return toolStream("c1", "mcp_alpha__inspect_env", { q: "hi" });
      if (step === 2) return toolStream("c2", "mcp_alpha__large_output", {});
      return textStream("done");
    } });
    const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(root, "d"), threadId: "t1", configPath: cfg }, modelAlias: "mock", model, output: new PassThrough(), cwd: root, desktopAutonomyHost: { home: join(root, "h") }, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ALLOWED_VAR: "ok", OPENAI_API_KEY: "sk-no" } });
    app.enableExecutionRecords();
    try {
      const caps = app.getCapabilities!();
      assert.equal(caps.mcp.servers?.find((s) => s.id === "broken")?.state, "failed");
      assert.equal(seenTools.includes("mcp_alpha__secret_admin"), false);
      app.toolConfirmation!.beginRun(true);
      const h = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "go" }] }] });
      for (const expected of ["mcp_alpha__inspect_env", "mcp_alpha__large_output"]) {
        const p = await waitApproval(app);
        assert.equal(p.toolName, expected); assert.equal(p.remember, undefined);
        assert.equal(app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow", remember: true }), false);
        assert.equal(app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" }), true);
      }
      assert.equal((await h.result).status, "completed");
      app.toolConfirmation!.endRun();
      const outs = (await app.store.getMessages(app.threadId)).flatMap((m) => m.parts).filter((p) => p.type === "dynamic-tool" && p.state === "output-available").map((p) => p.output as { text: string; truncated?: boolean });
      assert.deepEqual(JSON.parse(outs[0]!.text), { allowed: "ok", leaked: null });
      assert.ok(outs[1]!.truncated && Buffer.byteLength(outs[1]!.text, "utf8") <= MCP_MAX_TOOL_OUTPUT_BYTES);
    } finally { app.dispose(); }

    // Crash mid-call -> TOOL_OUTCOME_UNKNOWN & zero replay
    const cCfg = join(root, "crash.json");
    await writeFile(cCfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: {}, mcpServers: [{ id: "f", enabled: true, command: process.execPath, args: [script, "normal"], allowedTools: ["crash_mid_call"], timeoutMs: 5000 }] }));
    let mc = 0;
    const cApp = await createRuntimeApp({ directory: join(root, "ctr"), assistant: { dataDirectory: join(root, "cd"), threadId: "tc", configPath: cCfg }, modelAlias: "mock", model: new MockLanguageModelV3({ doStream: async () => { mc++; return toolStream("x", "mcp_f__crash_mid_call", {}); } }), output: new PassThrough(), cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    cApp.enableExecutionRecords();
    try {
      cApp.toolConfirmation!.beginRun(false);
      const h = await cApp.runtime.run({ agentId: cApp.agentId, threadId: cApp.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "boom" }] }] });
      const p = await waitApproval(cApp);
      cApp.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" });
      const res = await h.result;
      assert.equal(res.status, "failed"); assert.equal(res.error?.code, "TOOL_OUTCOME_UNKNOWN"); assert.equal(mc, 1);
      cApp.toolConfirmation!.endRun();
    } finally { cApp.dispose(); }

    // Name collision & worker isolation
    assert.throws(() => createMcpModule([{ config: { id: "c", enabled: true, command: "node", args: [], envKeys: [], timeoutMs: 1000 }, client: { serverId: "c", isClosed: () => false, listTools: async () => [], callTool: async () => { throw new Error("no"); }, dispose() {} }, tools: [{ name: "read_file", inputSchema: { type: "object", properties: {} } }] }], { formatToolName: (_s, n) => n }), /collides with built-in/);
    let wTools: string[] = [];
    const worker = createTaskWorkerAgent({ modelAlias: "w", model: new MockLanguageModelV3({ doStream: async (o) => { wTools = (o.tools ?? []).map((t) => t.name); return textStream("ok"); } }), store: new JsonlAgentStore({ directory: join(root, "wt") }) });
    try { assert.equal((await (await worker.runtime.run({ agentId: "scheduled-responder", threadId: "w", messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "hi" }] }] })).result).status, "completed"); assert.deepEqual(wTools, []); }
    finally { worker.dispose(); }
  });

  it("lazy pre-dispatch MCP reconnect serializes concurrent calls, validates tools/schemas, fails closed, and never retries post-dispatch", async () => {
    const config = { id: "srv", enabled: true, command: "node", args: [], envKeys: [], timeoutMs: 2_000 };
    const expectedTools: readonly McpDiscoveredTool[] = [
      { name: "ping", description: "p", inputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } },
    ];
    const okResult = (text: string): McpToolCallResult => ({
      ok: true, content: [{ type: "text", text }], text, truncated: false, untrusted: true, note: "untrusted",
    });
    const makeFakeClient = (opts: {
      closed?: boolean;
      tools?: readonly McpDiscoveredTool[];
      onCall?: (name: string, args: unknown) => Promise<McpToolCallResult>;
    }) => {
      let closed = opts.closed ?? false;
      let disposeCalls = 0;
      let callCalls = 0;
      const client: McpStdioClient = {
        serverId: "srv",
        isClosed: () => closed,
        listTools: async () => opts.tools ?? expectedTools,
        callTool: async (name, args) => {
          callCalls += 1;
          return opts.onCall ? opts.onCall(name, args) : okResult("pong");
        },
        dispose: () => {
          closed = true;
          disposeCalls += 1;
        },
      };
      return { client, disposeCalls: () => disposeCalls, callCalls: () => callCalls, close: () => { closed = true; } };
    };

    // 1. Concurrent calls on closed client serialize to a single reconnect and dispose old closed client
    const oldClosed = makeFakeClient({ closed: true });
    const replacement = makeFakeClient({ closed: false });
    let reconnectCalls = 0;
    const serializedHost = createModuleHost([createMcpModule([{
      config,
      client: oldClosed.client,
      tools: expectedTools,
      reconnect: async () => {
        reconnectCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return replacement.client;
      },
    }])], { notify() {} });
    try {
      const pingTool = serializedHost.tools[0]!;
      assert.equal(pingTool.metadata.risk, "external_side_effect");
      assert.equal(pingTool.metadata.idempotent, false);
      assert.equal(serializedHost.toolPermissions.get(pingTool.metadata.name)?.defaults?.remember, "never");
      const [r1, r2] = await Promise.all([
        execTool(pingTool.tool, { n: 1 }),
        execTool(pingTool.tool, { n: 2 }),
      ]);
      assert.equal(reconnectCalls, 1);
      assert.equal(oldClosed.disposeCalls(), 1);
      assert.equal(replacement.callCalls(), 2);
      assert.equal((r1 as McpToolCallResult).ok, true);
      assert.equal((r2 as McpToolCallResult).ok, true);
    } finally {
      serializedHost.dispose();
    }
    assert.equal(replacement.disposeCalls(), 1);

    // 2. Reconnect failure returns MCP_SERVER_UNAVAILABLE with dispatched: false
    const failOld = makeFakeClient({ closed: true });
    let failAttempts = 0;
    const failHost = createModuleHost([createMcpModule([{
      config,
      client: failOld.client,
      tools: expectedTools,
      reconnect: async () => {
        failAttempts += 1;
        throw new Error("spawn EACCES");
      },
    }])], { notify() {} });
    try {
      const res = await execTool(failHost.tools[0]!.tool, { n: 1 }) as { ok: false; dispatched: false; error: { code: string } };
      assert.equal(failAttempts, 1);
      assert.equal(res.ok, false);
      assert.equal(res.dispatched, false);
      assert.equal(res.error.code, "MCP_SERVER_UNAVAILABLE");
      assert.equal(failOld.callCalls(), 0);
    } finally { failHost.dispose(); }

    // 3. Missing tool or schema drift on reconnected server fails closed and disposes candidate
    for (const badTools of [
      [],
      [{ name: "ping", description: "p", inputSchema: { type: "object", properties: { n: { type: "string" } }, required: ["n"] } }],
    ] as const) {
      const driftOld = makeFakeClient({ closed: true });
      const driftCandidate = makeFakeClient({ closed: false, tools: badTools });
      const driftHost = createModuleHost([createMcpModule([{
        config,
        client: driftOld.client,
        tools: expectedTools,
        reconnect: async () => driftCandidate.client,
      }])], { notify() {} });
      try {
        const res = await execTool(driftHost.tools[0]!.tool, { n: 1 }) as { ok: false; dispatched: false; error: { code: string } };
        assert.equal(res.ok, false);
        assert.equal(res.dispatched, false);
        assert.equal(res.error.code, "MCP_SERVER_UNAVAILABLE");
        assert.equal(driftCandidate.disposeCalls(), 1);
        assert.equal(driftCandidate.callCalls(), 0);
      } finally { driftHost.dispose(); }
    }

    // 4. Disposed module does NOT reconnect
    const dispOld = makeFakeClient({ closed: true });
    let dispReconnects = 0;
    const dispHost = createModuleHost([createMcpModule([{
      config,
      client: dispOld.client,
      tools: expectedTools,
      reconnect: async () => { dispReconnects += 1; return makeFakeClient({ closed: false }).client; },
    }])], { notify() {} });
    dispHost.dispose();
    const afterDispose = await execTool(dispHost.tools[0]!.tool, { n: 1 }) as { ok: false; dispatched: false; error: { code: string } };
    assert.equal(dispReconnects, 0);
    assert.equal(afterDispose.ok, false);
    assert.equal(afterDispose.dispatched, false);
    assert.equal(afterDispose.error.code, "MCP_SERVER_UNAVAILABLE");

    // 5. Post-dispatch failure NEVER reconnects or retries (even if connection closes during call)
    let postReconnects = 0;
    const postClient = makeFakeClient({
      closed: false,
      onCall: async () => {
        postClient.close();
        throw new McpClientError("TOOL_OUTCOME_UNKNOWN", "socket reset mid-call", true);
      },
    });
    const postHost = createModuleHost([createMcpModule([{
      config,
      client: postClient.client,
      tools: expectedTools,
      reconnect: async () => { postReconnects += 1; return makeFakeClient({ closed: false }).client; },
    }])], { notify() {} });
    try {
      await assert.rejects(
        () => execTool(postHost.tools[0]!.tool, { n: 1 }),
        (err: unknown) => err instanceof McpClientError && err.code === "TOOL_OUTCOME_UNKNOWN" && err.dispatched === true,
      );
      assert.equal(postClient.callCalls(), 1);
      assert.equal(postReconnects, 0);
    } finally { postHost.dispose(); }

    // 6. assembleMcp wires lazy reconnect and cleans up replaced client on dispose
    const first = makeFakeClient({ closed: false });
    const second = makeFakeClient({ closed: false });
    let connects = 0;
    const assembled = await assembleMcp({
      servers: [config],
      env: {},
      connect: async () => (++connects === 1 ? first.client : second.client),
    });
    const aHost = createModuleHost([assembled.module!], { notify() {} });
    try {
      first.close();
      const res = await execTool(aHost.tools[0]!.tool, { n: 7 }) as McpToolCallResult;
      assert.equal(connects, 2);
      assert.equal(res.ok, true);
      assert.equal(second.callCalls(), 1);
      assert.equal(first.disposeCalls(), 1);
    } finally {
      aHost.dispose();
      assembled.dispose();
    }
    assert.equal(second.client.isClosed(), true);
    assert.equal(first.client.isClosed(), true);
  });
});

const REAL_FILESYSTEM_MCP_PACKAGE = "@modelcontextprotocol/server-filesystem@2.4.1";
describe("opt-in real MCP server acceptance", { skip: process.env.SERIKA_REAL_MCP_ACCEPTANCE !== "1" }, () => {
  it("drives official server-filesystem with allowlist filtering and programmatic approval", async () => {
    const root = await makeDir("serika-real-mcp-");
    const workspace = join(root, "workspace"), mcpFsDir = join(root, "mcp-fs-sandbox");
    const npmCache = process.env.SERIKA_MCP_NPM_CACHE?.trim() || process.env.NPM_CONFIG_CACHE?.trim() || join(root, "npm-cache");
    await Promise.all([mkdir(workspace), mkdir(mcpFsDir), mkdir(npmCache, { recursive: true })]);
    const marker = `REAL-MCP-FS-${randomUUID()}`;
    const probePath = join(mcpFsDir, "probe.txt");
    await writeFile(probePath, `${marker}\n`, "utf8");
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: { "read-file": { enabled: true } }, mcpServers: [{ id: "fs", enabled: true, command: "npx", args: ["-y", REAL_FILESYSTEM_MCP_PACKAGE, mcpFsDir], envKeys: ["NPM_CONFIG_CACHE"], allowedTools: ["read_file", "list_directory"], timeoutMs: 20_000 }] }));
    let step = 0;
    const model = new MockLanguageModelV3({ doStream: async () => ++step === 1 ? toolStream("r1", "mcp_fs__list_directory", { path: mcpFsDir }) : step === 2 ? toolStream("r2", "mcp_fs__read_file", { path: probePath }) : textStream("verified") });
    const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(root, "d"), threadId: "real-mcp", configPath }, modelAlias: "mock", model, output: new PassThrough(), cwd: root, env: { PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", NPM_CONFIG_CACHE: npmCache } });
    app.enableExecutionRecords();
    try {
      const capTools = app.getCapabilities!().tools;
      assert.equal(capTools.includes("mcp_fs__read_file") && !capTools.includes("mcp_fs__write_file"), true);
      app.toolConfirmation!.beginRun(false);
      const h = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "list and read" }] }] });
      for (const expected of ["mcp_fs__list_directory", "mcp_fs__read_file"]) {
        const p = await waitApproval(app, 15_000);
        assert.equal(p.toolName, expected);
        assert.equal(app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" }), true);
      }
      assert.equal((await h.result).status, "completed");
      app.toolConfirmation!.endRun();
      const saved = await app.store.getMessages(app.threadId);
      assert.match(JSON.stringify(saved), new RegExp(marker));
    } finally { app.dispose(); }
  });

  it("completes a live-model + real-MCP end-to-end turn with programmatic approval", { skip: process.env.SERIKA_REAL_MCP_LIVE_MODEL !== "1" }, async () => {
    const inspected = inspectCliModelConfig(process.env);
    assert.equal(inspected.error, undefined, inspected.error ?? "Model config invalid");
    const root = await makeDir("serika-live-mcp-");
    const workspace = join(root, "workspace"), mcpFsDir = join(root, "mcp-fs-live");
    const npmCache = process.env.SERIKA_MCP_NPM_CACHE?.trim() || process.env.NPM_CONFIG_CACHE?.trim() || join(root, "npm-cache");
    await Promise.all([mkdir(workspace), mkdir(mcpFsDir), mkdir(npmCache, { recursive: true })]);
    const nonce = `SERIKA-MCP-NONCE-${randomUUID().slice(0, 12)}`;
    const probePath = join(mcpFsDir, "token.txt");
    await writeFile(probePath, `${nonce}\n`, "utf8");
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }], modules: {}, mcpServers: [{ id: "fs", enabled: true, command: "npx", args: ["-y", REAL_FILESYSTEM_MCP_PACKAGE, mcpFsDir], envKeys: ["NPM_CONFIG_CACHE"], allowedTools: ["read_file"], timeoutMs: 20_000 }] }));
    const resolvedModel = resolveAssistantModel(createDemoModel, process.env, { disableThinking: true });
    const app = await createRuntimeApp({ directory: join(root, "tr"), assistant: { dataDirectory: join(root, "d"), threadId: "live-mcp", configPath }, modelAlias: resolvedModel.modelAlias, model: resolvedModel.model, backgroundModel: resolvedModel.backgroundModel, output: new PassThrough(), cwd: root, env: { ...process.env, PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", NPM_CONFIG_CACHE: npmCache } });
    app.enableExecutionRecords();
    let approved = 0;
    const unsub = app.toolConfirmation!.subscribePending((p) => { if (p && p.preview.trim() && app.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "allow" })) approved++; });
    try {
      app.toolConfirmation!.beginRun(false);
      const res = await (await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [{ id: "u", role: "user", parts: [{ type: "text", text: `Use mcp_fs__read_file to read "${probePath}" and reply verbatim.` }] }] })).result;
      app.toolConfirmation!.endRun(); await app.settleModelUsage?.();
      assert.equal(res.status, "completed"); assert.ok(approved >= 1); assert.match(res.text ?? "", new RegExp(nonce));
    } finally { unsub(); app.dispose(); }
  });
});
