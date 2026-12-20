import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import type { ServiceCommandRunner } from "@serika/assistant";
import { DEFAULT_CONTEXT_BUDGET_CONFIG } from "@serika/assistant/testing";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { historyPage, type HistoryPageInput } from "../shared/ui-contract.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { createResidentService, ensureResidentSocketDirectory, resolveResidentPaths } from "./resident-service.js";
import { ResidentClient, createResidentPaths, prepareResidentCredentials, readResidentCredentials, startResidentServer } from "./resident-transport.js";
import { residentStartup, retainResidentEnvironmentSource, saveResidentStartup } from "./runtime-ownership.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function response(text = "保持运行的回复。", tool?: { id: string; name: string; input: unknown }) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(tool
          ? [{ type: "tool-call" as const, toolCallId: tool.id, toolName: tool.name, input: JSON.stringify(tool.input) }]
          : [{ type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" }]),
        { type: "finish" as const, finishReason: { unified: tool ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage },
      ],
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting for resident state");
    await new Promise((done) => setTimeout(done, 5));
  }
}

async function transportFixture(
  doStream: () => Promise<ReturnType<typeof response>> = async () => response(),
  options: { onStop?: () => void; memoryEnabled?: boolean; shellEnabled?: boolean } = {},
) {
  const root = await mkdtemp(`${process.platform === "darwin" ? "/private/tmp" : "/tmp"}/serika-transport-`);
  const workspace = join(root, "workspace");
  const applicationHome = join(root, "profile");
  const configPath = join(root, "config.json");
  await mkdir(workspace);
  await writeFile(configPath, JSON.stringify({
    version: 2,
    projectDirectory: workspace,
    authorizedDirectories: [{ path: workspace, access: "readwrite" }],
    modules: { memory: { enabled: options.memoryEnabled === true }, shell: { enabled: options.shellEnabled === true, timeoutMs: 2_000 } },
  }));
  const paths = createResidentPaths(applicationHome, join(root, "socket", "host.sock"));
  const scope = { applicationHome, configPath };
  let creates = 0;
  const createRuntime = async (send: Parameters<typeof DesktopRuntime.create>[0]["send"]) => {
    creates += 1;
    return DesktopRuntime.create({ applicationHome, cwd: root, env: { RUNLOOM_CONFIG: configPath }, modelAlias: "mock", model: new MockLanguageModelV3({ doStream }), send });
  };
  const server = await startResidentServer({ paths, scope, createRuntime, ...(options.onStop ? { onStop: options.onStop } : {}) });
  return {
    root, paths, scope, server, createRuntime, creates: () => creates,
    cleanup: async () => { await server.runtime.shutdown(); await server.close(); await rm(root, { recursive: true, force: true }); },
  };
}

describe("resident socket transport, credentials, inflight detach, service, and headless process", () => {
  it("streams >16 MiB history and >8 MiB attachments, guards socket permissions/auth, redacts secrets, and ignores stale revisions", async (t) => {
    const f = await transportFixture(undefined, { memoryEnabled: true });
    const client = await ResidentClient.connect({ paths: f.paths, scope: f.scope, send: () => {} });
    const prevKey = process.env.SERIKA_TRANSPORT_TEST_API_KEY;
    try {
      assert.equal((await lstat(f.paths.token)).mode & 0o777, 0o600);
      assert.equal((await lstat(f.paths.directory)).mode & 0o777, 0o700);
      assert.equal((await lstat(f.paths.socket)).mode & 0o777, 0o600);
      await assert.rejects(ResidentClient.connect({ paths: f.paths, scope: { ...f.scope, applicationHome: join(f.root, "wrong") }, send: () => {} }), /不匹配/);
      await assert.rejects(startResidentServer({ paths: f.paths, scope: f.scope, createRuntime: f.createRuntime }), /已经运行/);
      const rejected = await new Promise<string>((done, reject) => {
        const sock = createConnection(f.paths.socket);
        sock.once("error", reject);
        sock.once("data", (d) => { sock.destroy(); done(d.toString()); });
        sock.once("connect", () => sock.write(`${JSON.stringify({ type: "hello", version: 1, token: "wrong", scope: f.scope })}\n`));
      });
      assert.match(rejected, /rejected/);
      await chmod(f.paths.token, 0o644);
      await assert.rejects(readResidentCredentials(f.paths), /权限不安全/);
      await chmod(f.paths.token, 0o600);

      const messages = Array.from({ length: 280 }, (_, i) => ({ id: `m-${i}`, role: "assistant" as const, parts: [{ type: "text" as const, text: "x".repeat(64 * 1024) }] }));
      const hMock = t.mock.method(f.server.runtime.current, "history", async () => messages);
      const pMock = t.mock.method(f.server.runtime.current, "historyPage", async (inArg?: HistoryPageInput) => historyPage(messages, f.server.runtime.info().threadId, inArg));
      assert.equal((await client.current.history()).length, 280);
      const page = await client.current.historyPage();
      assert.ok(page.beforeId && Buffer.byteLength(JSON.stringify(page)) < 2 * 1024 * 1024);
      hMock.mock.restore();
      pMock.mock.restore();

      const png = Buffer.alloc(4.5 * 1024 * 1024, 1);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
      const attachments = [1, 2].map((n) => ({ name: `img${n}.png`, mediaType: "image/png" as const, data: png.toString("base64") }));
      const rMock = t.mock.method(f.server.runtime.current, "run", async (_txt: string, opts?: Parameters<typeof f.server.runtime.current.run>[1]) => {
        assert.deepEqual(opts?.attachments, attachments);
        return { ok: true as const, runId: "att-run" };
      });
      assert.deepEqual(await client.current.run("read", { attachments }), { ok: true, runId: "att-run" });
      rMock.mock.restore();

      const secret = "test-provider-secret-value";
      process.env.SERIKA_TRANSPORT_TEST_API_KEY = secret;
      const cMock = mock.method(f.server.runtime.current, "command", () => { throw new Error(`boom ${secret}`); });
      await assert.rejects(client.current.command("/home"), (err) => err instanceof Error && !err.message.includes(secret) && /已隐藏/.test(err.message));
      cMock.mock.restore();

      const lib = await client.current.getMemoryLibrary();
      assert.ok(lib.ok);
      const folderId = randomUUID();
      const docId = randomUUID();
      const folder = await client.current.changeMemoryLibrary({ operation: "create-folder", id: folderId, name: "角色设定", expectedRevision: lib.value.revision });
      assert.ok(folder.ok);
      assert.ok((await client.current.changeMemoryLibrary({ operation: "save-document", id: docId, title: "Character", folderId, text: "# Character\n", entries: [], expectedRevision: folder.value.revision })).ok);
      client.detach();
      await client.reconnect();
      const readDoc = await client.current.readMemoryDocument(docId);
      assert.equal(readDoc.ok && readDoc.value.folderId, folderId);
      const forged = await client.current.changeMemoryLibrary({ operation: "save-document", id: randomUUID(), title: "f", folderId: null, text: "x", entries: [], expectedRevision: folder.value.revision + 1, scope: { kind: "workspace" } } as never);
      assert.equal(forged.ok ? null : forged.error.code, "INVALID_INPUT");

      const racePaths = createResidentPaths(join(f.root, "race"));
      await prepareResidentCredentials(racePaths);
      const baseState = { revision: 0, info: f.server.runtime.info(), snapshot: f.server.runtime.current.snapshot() };
      const seenOut: string[] = [];
      const raceServer = createServer((sock) => {
        let buf = "";
        sock.on("data", (d) => {
          buf += d.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const req = JSON.parse(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            if (req.type === "hello") sock.write(`${JSON.stringify({ type: "ready", state: baseState })}\n`);
            else {
              sock.write(`${JSON.stringify({ type: "event", state: { ...baseState, revision: 2, snapshot: { ...baseState.snapshot, recentOutput: "new" } }, message: { type: "output", text: "new" } })}\n`);
              sock.write(`${JSON.stringify({ type: "response", id: req.id, ok: true, value: null, state: { ...baseState, revision: 1 } })}\n`);
              sock.write(`${JSON.stringify({ type: "event", state: { ...baseState, revision: 1 }, message: { type: "output", text: "stale" } })}\n`);
            }
          }
        });
      });
      await new Promise<void>((done) => raceServer.listen(racePaths.socket, done));
      const raceClient = await ResidentClient.connect({ paths: racePaths, scope: f.scope, send: (m) => { if (m.type === "output") seenOut.push(m.text); } });
      try {
        await raceClient.refresh();
        assert.equal(raceClient.snapshot().recentOutput, "new");
        assert.deepEqual(seenOut, ["new"]);
      } finally {
        raceClient.detach();
        await new Promise<void>((done) => raceServer.close(() => done()));
      }
    } finally {
      if (prevKey === undefined) delete process.env.SERIKA_TRANSPORT_TEST_API_KEY;
      else process.env.SERIKA_TRANSPORT_TEST_API_KEY = prevKey;
      client.detach();
      await f.cleanup();
    }
  });

  it("preserves inflight approvals and Shell Runs across detach, never replays lost mutating calls, and guards shutdown", async () => {
    let modelCalls = 0;
    let stopped = 0;
    const f = await transportFixture(async () => {
      modelCalls += 1;
      if (modelCalls === 1) return response("", { id: "sleep-once", name: "shell_exec", input: { command: "/bin/sleep 0.15" } });
      return response("已完成批准等待。");
    }, { shellEnabled: true, onStop: () => { stopped += 1; } });
    const client = await ResidentClient.connect({ paths: f.paths, scope: f.scope, send: () => {} });
    try {
      const launched = await client.current.run("执行一次 sleep", { memoryConsolidation: "exclude" });
      assert.equal(launched.ok, true);
      if (!launched.ok) return;
      await until(() => f.server.runtime.current.snapshot().pendingApproval !== null);
      const approval = f.server.runtime.current.snapshot().pendingApproval!;
      await assert.rejects(client.requestStop(), /结束当前执行和番茄钟/);
      client.detach();
      await client.reconnect();
      assert.equal(client.current.snapshot().pendingApproval?.approvalId, approval.approvalId);
      assert.deepEqual(await client.current.confirm({ approvalId: approval.approvalId, decision: "allow" }), { accepted: true });
      await until(async () => {
        const cur = await f.server.runtime.current.getRun(launched.runId);
        return cur.ok && cur.run?.tools[0]?.status === "started";
      });
      client.detach();
      await until(() => f.server.runtime.current.snapshot().state.kind === "idle");
      await client.reconnect();
      const finished = await client.current.getRun(launched.runId);
      assert.equal(finished.ok && finished.run?.status, "completed");
      assert.equal(modelCalls, 2);
      assert.deepEqual(await client.current.confirm({ approvalId: approval.approvalId, decision: "allow" }), { accepted: false });

      let releaseCmd!: () => void;
      let invoked = 0;
      const gate = new Promise<void>((done) => { releaseCmd = done; });
      const cmdMock = mock.method(f.server.runtime.current, "command", async () => { invoked += 1; await gate; return { ok: true as const }; });
      const pending = client.current.command("/home");
      const rejected = assert.rejects(pending, /可能已执行/);
      await until(() => invoked === 1);
      client.detach();
      await rejected;
      releaseCmd();
      cmdMock.mock.restore();
      await client.reconnect();
      assert.equal(invoked, 1);

      const origShutdown = f.server.runtime.shutdown.bind(f.server.runtime);
      const failMock = mock.method(f.server.runtime, "shutdown", async () => { await origShutdown(); throw new Error("partial dispose error"); });
      await assert.rejects(client.requestStop(), /连接已不可用/);
      await until(() => stopped === 1);
      assert.equal(client.info().runtimeRecovery?.state, "failed");
      await assert.rejects(client.current.run("no new run"), /正在停止/);
      client.detach();
      await assert.rejects(client.reconnect(), /正在停止/);
      failMock.mock.restore();
    } finally {
      client.detach();
      await f.cleanup();
    }
  });

  it("enforces LaunchAgent credential safety, startup env retention, and clean headless process exit", { timeout: 25_000 }, async () => {
    const env: NodeJS.ProcessEnv = { RUNLOOM_MODEL: "command-code" };
    retainResidentEnvironmentSource(env, ["--env-file=/private/config/serika.env"]);
    assert.equal(env.RUNLOOM_ENV_FILE, "/private/config/serika.env");
    assert.throws(() => retainResidentEnvironmentSource({}, ["--env-file=relative.env"]), /绝对路径/);

    const root = await realpath(await mkdtemp(`${process.platform === "darwin" ? "/private/tmp" : "/tmp"}/serika-res-svc-`));
    const workspace = join(root, "workspace");
    const applicationHome = join(root, "profile");
    const hostEntry = join(root, "resident-host.js");
    const identityPath = join(root, "state", "identity.json");
    const envFile = join(root, "host.env");
    const svcPaths = resolveResidentPaths(applicationHome);
    try {
      await mkdir(workspace, { recursive: true });
      await mkdir(join(root, "state"), { recursive: true, mode: 0o700 });
      await writeFile(hostEntry, "// fixture");
      await writeFile(identityPath, '{"version":1}');
      await writeFile(envFile, "RUNLOOM_MODEL=mock\nCOMMAND_CODE_API_KEY=PRIVATE_SECRET\n", { mode: 0o600 });
      const nodeBin = await realpath(process.execPath);
      assert.ok(Buffer.byteLength(svcPaths.socketPath) < 104);
      await ensureResidentSocketDirectory(svcPaths);
      assert.equal((await lstat(svcPaths.socketDirectory)).mode & 0o777, 0o700);

      const unconfiguredSvc = createResidentService({
        home: root, applicationHome, workspace, hostEntry, identityPath, platform: "darwin",
        env: { COMMAND_CODE_API_KEY: "FOREGROUND_SECRET" },
        runner: async () => ({ exitCode: 113, stdout: "", stderr: "" }),
      });
      const st0 = await unconfiguredSvc.status();
      assert.equal(st0.registered === false && !JSON.stringify(st0).includes("FOREGROUND_SECRET"), true);
      assert.equal((await unconfiguredSvc.enable()).ok, false);

      let registered = false;
      let plist = "";
      const loadedOut = `pid = 123\narguments = {\n${[nodeBin, `--env-file=${envFile}`, hostEntry, "--identity", identityPath, "--socket", svcPaths.socketPath].join("\n")}\n}\n`;
      const runner: ServiceCommandRunner = async (_f, args) => {
        if (args[0] === "bootstrap") { plist = await readFile(args[2]!, "utf8"); registered = true; return { exitCode: 0, stdout: "", stderr: "" }; }
        if (args[0] === "bootout") { registered = false; return { exitCode: 0, stdout: "", stderr: "" }; }
        return { exitCode: registered ? 0 : 113, stdout: registered ? loadedOut : "", stderr: "PRIVATE_SECRET" };
      };
      const svc = createResidentService({ home: root, applicationHome, workspace, hostEntry, identityPath, platform: "darwin", env: { RUNLOOM_HOST_NODE: nodeBin, RUNLOOM_HOST_ENV_FILE: envFile }, runner });
      assert.equal((await svc.enable()).ok, true);
      assert.equal(plist.includes("--env-file=") && !/PRIVATE_SECRET|EnvironmentVariables/.test(plist), true);
      assert.equal((await svc.disable()).ok, true);
      await assert.rejects(readFile(svc.plistPath), { code: "ENOENT" });

      await chmod(envFile, 0o644);
      assert.equal((await svc.enable()).ok, false);
      await chmod(envFile, 0o600);
      await rm(svcPaths.socketDirectory, { recursive: true, force: true });
      await symlink(root, svcPaths.socketDirectory);
      assert.equal((await svc.enable()).ok, false);

      const configPath = join(root, "config.json");
      const socket = join(root, "socket", "host.sock");
      await writeFile(configPath, JSON.stringify({
        version: 2, authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { pomodoro: { enabled: true }, shell: { enabled: false }, memory: { enabled: false } },
        contextCompaction: { ...DEFAULT_CONTEXT_BUDGET_CONFIG, contextWindowTokens: 512_000 },
        modelContextWindows: [{ provider: "mock-provider", modelId: "mock-model-id", contextWindowTokens: 512_000 }],
      }));
      await saveResidentStartup(identityPath, residentStartup(applicationHome, root, { RUNLOOM_CONFIG: configPath, RUNLOOM_MODEL: "mock", RUNLOOM_DESKTOP_TEST: "1" }), false);
      const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./resident-entry.ts", import.meta.url)), "--identity", identityPath, "--socket", socket], {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: { ...process.env, RUNLOOM_MODEL: "mock", TELEGRAM_BOT_TOKEN: "123456:offline_process_fixture_token_1234", TELEGRAM_PROXY_URL: "http://127.0.0.1:1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.resume();
      child.stderr.resume();
      const exited = new Promise<{ code: number | null }>((done, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => done({ code }));
      });
      const procPaths = { directory: join(root, "state"), token: join(root, "state", "auth-token"), socket };
      let procClient: Awaited<ReturnType<typeof ResidentClient.connect>> | undefined;
      try {
        const deadline = Date.now() + 8_000;
        while (!procClient) {
          try { procClient = await ResidentClient.connect({ paths: procPaths, scope: { applicationHome, configPath }, send: () => {} }); }
          catch (err) { if (Date.now() > deadline) throw err; await new Promise((r) => setTimeout(r, 25)); }
        }
        await procClient.current.command("/pomodoro start 3");
        assert.equal((await procClient.getLifecycleStatus()).pomodoroRunning, true);
        await assert.rejects(procClient.requestStop(), /番茄钟/);
        await procClient.current.command("/pomodoro cancel");
        await procClient.requestStop();
        assert.equal((await exited).code, 0);
      } finally {
        procClient?.detach();
        if (child.exitCode === null) child.kill("SIGTERM");
      }
    } finally {
      await rm(svcPaths.socketDirectory, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});
