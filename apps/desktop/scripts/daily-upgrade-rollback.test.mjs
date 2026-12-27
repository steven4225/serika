import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  assertNoSymlinkPath,
  defaultIsFlockFree,
  parsePlistProgramArguments,
  prepareDailyServiceReload,
  resolveDailyServicePaths,
} from "./daily-service-reload.mjs";
import {
  installLocalLauncher,
  parseInstallCliArgs,
  readLauncherRollbackState,
  rollbackLocalLauncher,
  verifyManagedBundle,
} from "./install-local.mjs";

async function createIsolatedWorkspace() {
  const baseTmp = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await realpath(await mkdtemp(join(baseTmp, "serika-up-")));
  const applicationsDirectory = join(root, "Applications");
  const userHome = join(root, "user-home");
  const applicationHome = join(userHome, ".serika");
  const launchAgentsDirectory = join(userHome, "Library/LaunchAgents");
  const socketRoot = join(root, "s");
  await mkdir(join(applicationHome, "data"), { recursive: true, mode: 0o700 });
  await mkdir(join(applicationHome, "resident"), { recursive: true, mode: 0o700 });
  await mkdir(join(applicationHome, "transcripts"), { recursive: true, mode: 0o700 });
  await mkdir(launchAgentsDirectory, { recursive: true, mode: 0o700 });
  await mkdir(socketRoot, { recursive: true, mode: 0o700 });

  async function makeRelease(name, { electronVersion = "44.4.5", buildId }) {
    const repoRoot = join(root, name);
    const desktop = join(repoRoot, "apps/desktop");
    const bundle = join(desktop, "dist", `local-${electronVersion}`, "Serika.app");
    const helperDir = join(bundle, "Contents/Resources/Serika Notifications.app/Contents/MacOS");

    await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
    await mkdir(join(bundle, "Contents/Resources/app"), { recursive: true });
    await mkdir(helperDir, { recursive: true });
    await mkdir(join(desktop, "out/main"), { recursive: true });
    await mkdir(join(desktop, "out/preload"), { recursive: true });
    await mkdir(join(desktop, "out/renderer"), { recursive: true });
    await mkdir(join(repoRoot, "packages/assistant/dist"), { recursive: true });
    await mkdir(join(repoRoot, "packages/core/dist"), { recursive: true });
    await mkdir(join(repoRoot, "packages/ai-sdk-adapter/dist"), { recursive: true });

    await writeFile(join(bundle, "Contents/Info.plist"), "<plist version=\"1.0\"><dict/></plist>\n");
    await writeFile(join(bundle, "Contents/MacOS/Serika"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(join(bundle, "Contents/Resources/app/package.json"), JSON.stringify({ name: "@aisdk-agent/desktop", main: "index.cjs" }));
    await writeFile(join(bundle, "Contents/Resources/app/index.cjs"), "module.exports = {};\n");
    await writeFile(join(helperDir, "SerikaNotifications"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(join(bundle, "Contents/Resources/serika-local.json"), JSON.stringify({ desktop, version: electronVersion }));

    await writeFile(join(desktop, "out/main/index.js"), `export const build = ${JSON.stringify(buildId)};\n`);
    await writeFile(join(desktop, "out/main/resident-entry.js"), `export const resident = ${JSON.stringify(buildId)};\n`);
    await writeFile(join(desktop, "out/preload/index.cjs"), "module.exports = {};\n");
    await writeFile(join(desktop, "out/renderer/index.html"), "<!doctype html><title>Serika</title>\n");
    await writeFile(join(desktop, "out/main/build-identity.json"), JSON.stringify({
      schemaVersion: 1,
      id: buildId,
      version: "0.1.0",
      builtAt: "2026-12-20T00:00:00.000Z",
      frontendSource: { revision: buildId, dirty: false },
      backendSource: { revision: buildId, dirty: false },
      backendDistFingerprint: buildId.repeat(4),
    }));

    await writeFile(join(repoRoot, "packages/assistant/dist/api.js"), "export {};\n");
    await writeFile(join(repoRoot, "packages/assistant/dist/task-worker-entry.js"), "export {};\n");
    await writeFile(join(repoRoot, "packages/core/dist/index.js"), "export {};\n");
    await writeFile(join(repoRoot, "packages/ai-sdk-adapter/dist/index.js"), "export {};\n");

    return {
      repoRoot,
      desktop,
      bundle,
      buildId,
      electronVersion,
      hostEntry: join(desktop, "out/main/resident-entry.js"),
      workerEntry: join(repoRoot, "packages/assistant/dist/task-worker-entry.js"),
      notificationApp: join(bundle, "Contents/Resources/Serika Notifications.app"),
      notificationHelper: join(helperDir, "SerikaNotifications"),
    };
  }

  return {
    root,
    applicationsDirectory,
    userHome,
    applicationHome,
    launchAgentsDirectory,
    socketRoot,
    makeRelease,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function holdRealFlock(lockPath) {
  const file = process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
  const args = process.platform === "darwin"
    ? ["-k", lockPath, process.execPath, "-e", "process.stdin.resume(); process.stdout.write('locked\\n');"]
    : [lockPath, process.execPath, "-e", "process.stdin.resume(); process.stdout.write('locked\\n');"];
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"] });
  const ready = new Promise((resolveReady, rejectReady) => {
    let text = "";
    child.stdout.on("data", chunk => {
      text += chunk.toString("utf8");
      if (text.includes("locked\n")) resolveReady();
    });
    child.once("error", rejectReady);
    child.once("exit", code => rejectReady(new Error(`lock holder exited early: ${String(code)}`)));
  });
  return {
    ready,
    async release() {
      const exited = new Promise(resolveExit => child.once("close", resolveExit));
      child.kill("SIGTERM");
      await exited;
    },
  };
}

async function startFakeResidentSocketServer({ socketPath, expectedToken, applicationHome, configPath, getStatus }) {
  await mkdir(join(socketPath, ".."), { recursive: true, mode: 0o700 });
  let stopRequests = 0;
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        const current = getStatus();
        if (frame.type === "hello") {
          if (frame.version !== 3 || frame.token !== expectedToken || frame.scope?.applicationHome !== applicationHome || frame.scope?.configPath !== configPath) {
            socket.write(`${JSON.stringify({ type: "rejected", error: "身份或凭据不匹配" })}\n`);
            socket.end();
            return;
          }
          socket.write(`${JSON.stringify({
            type: "ready",
            state: { revision: 1, info: { configPath }, snapshot: { state: { kind: current.kind } } },
          })}\n`);
          continue;
        }
        if (frame.type === "request" && frame.method === "getLifecycleStatus") {
          socket.write(`${JSON.stringify({
            type: "response",
            id: frame.id,
            ok: true,
            value: { pomodoroRunning: Boolean(current.pomodoroRunning) },
            state: { revision: 1, info: { configPath }, snapshot: { state: { kind: current.kind } } },
          })}\n`);
          continue;
        }
        if (frame.type === "request" && frame.method === "stopHost") {
          if (current.kind !== "idle" || current.pomodoroRunning) {
            socket.write(`${JSON.stringify({
              type: "response",
              id: frame.id,
              ok: false,
              error: "请先结束当前执行和番茄钟，再停止助手服务",
              state: { revision: 1, info: { configPath }, snapshot: { state: { kind: current.kind } } },
            })}\n`);
            continue;
          }
          stopRequests += 1;
          socket.write(`${JSON.stringify({
            type: "response",
            id: frame.id,
            ok: true,
            value: null,
            state: { revision: 1, info: { configPath }, snapshot: { state: { kind: "idle" } } },
          })}\n`);
        }
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  await chmod(socketPath, 0o600);

  return {
    get stopRequests() { return stopRequests; },
    async close() {
      for (const sock of sockets) sock.destroy();
      if (server.listening) {
        await new Promise(resolveClose => server.close(() => resolveClose()));
      }
      await rm(socketPath, { force: true });
    },
  };
}

test("upgrade validates build integrity, preserves previous rollback pointer across same-version or broken builds, and supports one-click rollback", async () => {
  const w = await createIsolatedWorkspace();
  try {
    const relA = await w.makeRelease("rel-a", { electronVersion: "44.4.4", buildId: "1111111111111111" });
    const relB = await w.makeRelease("rel-b", { electronVersion: "44.4.5", buildId: "2222222222222222" });
    const relBDup = await w.makeRelease("rel-b-dup", { electronVersion: "44.4.5", buildId: "2222222222222222" });
    const relC = await w.makeRelease("rel-c", { electronVersion: "44.4.6", buildId: "3333333333333333" });

    const lsCalls = [];
    const hooks = {
      applicationsDirectory: w.applicationsDirectory,
      verifySignature: () => {},
      register: path => lsCalls.push(["register", path]),
      registerHelper: path => lsCalls.push(["registerHelper", path]),
      unregister: path => lsCalls.push(["unregister", path]),
    };

    // Fresh install has no rollback target yet; rollback must refuse cleanly.
    const first = await installLocalLauncher({ desktop: relA.desktop, bundle: relA.bundle, ...hooks });
    assert.equal(await readlink(first.installedPath), relA.bundle);
    assert.equal(first.rollbackAvailable, false);
    const stateAfterA = await readLauncherRollbackState(w.applicationsDirectory);
    assert.equal(stateAfterA.current.bundle, relA.bundle);
    assert.equal(stateAfterA.previous, null);
    assert.equal((await lstat(join(w.applicationsDirectory, ".serika-launcher-state.json"))).mode & 0o077, 0);
    await assert.rejects(rollbackLocalLauncher(hooks), /未找到上一版有效/);

    // Upgrade relA -> relB (accepting repoRoot in migrateFrom) records relA as rollback target.
    lsCalls.length = 0;
    const upgradedB = await installLocalLauncher({
      desktop: relB.desktop,
      bundle: relB.bundle,
      migrateFrom: relA.repoRoot,
      ...hooks,
    });
    assert.equal(await readlink(first.installedPath), relB.bundle);
    assert.equal(upgradedB.previousBundle, relA.bundle);
    assert.equal(upgradedB.rollbackAvailable, true);
    assert.deepEqual(lsCalls, [
      ["unregister", relA.bundle],
      ["registerHelper", relB.notificationApp],
      ["register", first.installedPath],
    ]);

    // Re-installing exact same bundle OR another clone of identical buildId+electronVersion must NOT overwrite previous (relA).
    await installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, ...hooks });
    assert.equal((await readLauncherRollbackState(w.applicationsDirectory)).previous.bundle, relA.bundle);

    await installLocalLauncher({
      desktop: relBDup.desktop,
      bundle: relBDup.bundle,
      migrateFrom: relB.desktop,
      ...hooks,
    });
    const stateAfterDup = await readLauncherRollbackState(w.applicationsDirectory);
    assert.equal(stateAfterDup.current.bundle, relBDup.bundle);
    assert.equal(stateAfterDup.previous.bundle, relA.bundle);

    // Corrupt target build must be rejected BEFORE mutating Serika.app symlink or rollback pointer.
    const relBroken = await w.makeRelease("rel-broken", { electronVersion: "44.4.6", buildId: "9999999999999999" });
    await rm(join(relBroken.repoRoot, "packages/assistant/dist/task-worker-entry.js"));
    const stateFileBytesBefore = await readFile(join(w.applicationsDirectory, ".serika-launcher-state.json"), "utf8");
    await assert.rejects(
      installLocalLauncher({ desktop: relBroken.desktop, bundle: relBroken.bundle, migrateFrom: relBDup.desktop, ...hooks }),
      /task-worker-entry\.js/,
    );
    assert.equal(await readlink(first.installedPath), relBDup.bundle);
    assert.equal(await readFile(join(w.applicationsDirectory, ".serika-launcher-state.json"), "utf8"), stateFileBytesBefore);

    // Corrupt build-identity.json, 0-byte/symlinked artifacts, non-executable binary, and signature failure negative cases.
    const relBadManifest = await w.makeRelease("rel-bad-manifest", { electronVersion: "44.4.6", buildId: "8888888888888888" });
    await writeFile(join(relBadManifest.desktop, "out/main/build-identity.json"), "");
    await assert.rejects(verifyManagedBundle({ desktop: relBadManifest.desktop, bundle: relBadManifest.bundle, verifySignature: () => {} }), /非空普通文件/);
    await writeFile(join(relBadManifest.desktop, "out/main/build-identity.json"), "{\"schemaVersion\":1");
    await assert.rejects(verifyManagedBundle({ desktop: relBadManifest.desktop, bundle: relBadManifest.bundle, verifySignature: () => {} }), /合法 JSON/);
    await writeFile(join(relBadManifest.desktop, "out/main/index.js"), "");
    await assert.rejects(verifyManagedBundle({ desktop: relBadManifest.desktop, bundle: relBadManifest.bundle, verifySignature: () => {} }), /out\/main\/index\.js/);
    await chmod(join(relBadManifest.bundle, "Contents/MacOS/Serika"), 0o644);
    await writeFile(join(relBadManifest.desktop, "out/main/index.js"), "export {};\n");
    await assert.rejects(verifyManagedBundle({ desktop: relBadManifest.desktop, bundle: relBadManifest.bundle, verifySignature: () => {} }));
    const symBundleLink = join(relBadManifest.desktop, "dist/local-sym/Serika.app");
    await mkdir(join(relBadManifest.desktop, "dist/local-sym"), { recursive: true });
    await symlink(relC.bundle, symBundleLink);
    await assert.rejects(verifyManagedBundle({ desktop: relBadManifest.desktop, bundle: symBundleLink, verifySignature: () => {} }), /real directory/);
    await assert.rejects(
      verifyManagedBundle({
        desktop: relC.desktop,
        bundle: relC.bundle,
        verifySignature: () => { throw new Error("code object is not signed at all"); },
      }),
      /not signed/,
    );

    // If current installed build (relBDup) gets damaged on disk, upgrading to healthy relC heals Serika.app
    // WITHOUT overwriting sole valid rollback pointer relA with broken relBDup.
    await rm(join(relBDup.desktop, "out/main/index.js"));
    const healed = await installLocalLauncher({
      desktop: relC.desktop,
      bundle: relC.bundle,
      migrateFrom: relBDup.desktop,
      ...hooks,
    });
    assert.equal(await readlink(first.installedPath), relC.bundle);
    assert.equal(healed.previousBundle, relA.bundle);
    assert.equal((await readLauncherRollbackState(w.applicationsDirectory)).previous.bundle, relA.bundle);

    // One-click rollback switches back to relA, updates LaunchServices, and blocks accidental double-rollback flip-flop.
    lsCalls.length = 0;
    const rolledBack = await rollbackLocalLauncher(hooks);
    assert.equal(rolledBack.bundle, relA.bundle);
    assert.equal(rolledBack.restoredFrom, relC.bundle);
    assert.equal(await readlink(first.installedPath), relA.bundle);
    assert.deepEqual(lsCalls, [
      ["unregister", relC.bundle],
      ["registerHelper", relA.notificationApp],
      ["register", first.installedPath],
    ]);
    const stateAfterRollback = await readLauncherRollbackState(w.applicationsDirectory);
    assert.equal(stateAfterRollback.current.bundle, relA.bundle);
    assert.equal(stateAfterRollback.previous, null);
    assert.equal(stateAfterRollback.rolledBackFrom.bundle, relC.bundle);

    await assert.rejects(rollbackLocalLauncher(hooks), /已处于回退后版本/);
    assert.equal(await readlink(first.installedPath), relA.bundle);
  } finally {
    await w.cleanup();
  }
});

test("rollback rejects tampered state symlinks, corrupted JSON, or damaged rollback target without touching active symlink", async () => {
  const w = await createIsolatedWorkspace();
  try {
    const relA = await w.makeRelease("rel-a", { electronVersion: "44.4.4", buildId: "aaaaaaaaaaaaaaaa" });
    const relB = await w.makeRelease("rel-b", { electronVersion: "44.4.5", buildId: "bbbbbbbbbbbbbbbb" });
    const hooks = {
      applicationsDirectory: w.applicationsDirectory,
      verifySignature: () => {},
      register: () => {},
      registerHelper: () => {},
      unregister: () => {},
    };
    const installed = await installLocalLauncher({ desktop: relA.desktop, bundle: relA.bundle, ...hooks });
    await installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, ...hooks });

    // 1. Damaged rollback target (missing executable) refuses before touching Serika.app
    await rm(join(relA.bundle, "Contents/MacOS/Serika"));
    await assert.rejects(rollbackLocalLauncher(hooks), /Contents\/MacOS\/Serika/);
    assert.equal(await readlink(installed.installedPath), relB.bundle);
    await writeFile(join(relA.bundle, "Contents/MacOS/Serika"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // 2. State file replaced with symlink refuses (O_NOFOLLOW)
    const statePath = join(w.applicationsDirectory, ".serika-launcher-state.json");
    const savedState = await readFile(statePath, "utf8");
    const externalState = join(w.root, "external-state.json");
    await writeFile(externalState, savedState);
    await rm(statePath);
    await symlink(externalState, statePath);
    await assert.rejects(rollbackLocalLauncher(hooks), /符号链接/);
    assert.equal(await readlink(installed.installedPath), relB.bundle);

    // 3. Truncated JSON state file refuses
    await rm(statePath);
    await writeFile(statePath, "{\"version\":1,", { mode: 0o600 });
    await assert.rejects(rollbackLocalLauncher(hooks), /JSON 损坏/);
    assert.equal(await readlink(installed.installedPath), relB.bundle);

    // 4. Serika.app pointing to unexpected bundle refuses
    await writeFile(statePath, savedState, { mode: 0o600 });
    const relC = await w.makeRelease("rel-c", { electronVersion: "44.4.6", buildId: "cccccccccccccccc" });
    await rm(installed.installedPath);
    await symlink(relC.bundle, installed.installedPath);
    await assert.rejects(rollbackLocalLauncher(hooks), /不一致/);
    assert.equal(await readlink(installed.installedPath), relC.bundle);
  } finally {
    await w.cleanup();
  }
});

test("service reload blocks active or unsettled resident/task-worker states and smoothly reloads on upgrade and rollback when idle", async () => {
  const w = await createIsolatedWorkspace();
  let residentServer;
  let heldLock;
  try {
    const relA = await w.makeRelease("rel-a", { electronVersion: "44.4.5", buildId: "1010101010101010" });
    const relB = await w.makeRelease("rel-b", { electronVersion: "44.4.5", buildId: "2020202020202020" });
    const nodePath = await realpath(process.execPath);
    const envFile = join(w.userHome, "daily.env");
    const configPath = join(w.applicationHome, "config.json");
    const workspaceDir = join(w.userHome, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(envFile, "RUNLOOM_MODEL=command-code\nCOMMAND_CODE_API_KEY=TEST_ONLY_NOT_REAL\n", { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ version: 2, projectDirectory: workspaceDir }), { mode: 0o600 });

    const paths = resolveDailyServicePaths({
      applicationHome: w.applicationHome,
      userHome: w.userHome,
      launchAgentsDirectory: w.launchAgentsDirectory,
      socketRoot: w.socketRoot,
      platform: "darwin",
    });
    assert.match(paths.resident.label, /^dev\.serika\.assistant-host\.[a-f0-9]{20}$/);
    assert.match(paths.worker.label, /^dev\.runloom\.task-worker\.[a-f0-9]{20}$/);

    const token = "ab".repeat(32);
    await writeFile(paths.resident.tokenPath, `${token}\n`, { mode: 0o600 });
    await writeFile(paths.resident.identityPath, JSON.stringify({
      version: 1,
      applicationHome: w.applicationHome,
      cwd: relA.desktop,
      env: {
        RUNLOOM_CONFIG: configPath,
        RUNLOOM_NOTIFICATION_HELPER: await realpath(relA.notificationHelper),
      },
    }), { mode: 0o600 });

    let liveStatus = { kind: "idle", pomodoroRunning: false };
    residentServer = await startFakeResidentSocketServer({
      socketPath: paths.resident.socketPath,
      expectedToken: token,
      applicationHome: w.applicationHome,
      configPath,
      getStatus: () => liveStatus,
    });

    const launchdState = {
      [paths.resident.target]: {
        registered: true,
        pid: 41001,
        args: [nodePath, `--env-file=${envFile}`, relA.hostEntry, "--identity", paths.resident.identityPath, "--socket", paths.resident.socketPath],
      },
      [paths.worker.target]: {
        registered: true,
        pid: 41002,
        args: [
          nodePath,
          `--env-file=${envFile}`,
          relA.workerEntry,
          "--home",
          w.applicationHome,
          "--workspace",
          workspaceDir,
          "--config",
          configPath,
          "--notify",
          "--notification-helper",
          await realpath(relA.notificationHelper),
          "--rss",
        ],
      },
    };
    const launchctlCalls = [];
    const runner = async (_file, args) => {
      launchctlCalls.push(args);
      if (args[0] === "print") {
        const svc = launchdState[args[1]];
        if (!svc?.registered) return { exitCode: 113, stdout: "", stderr: "" };
        return {
          exitCode: 0,
          stdout: `{\n\tpid = ${svc.pid}\n\targuments = {\n${svc.args.map(a => `\t\t${a}`).join("\n")}\n\t}\n}\n`,
          stderr: "",
        };
      }
      if (args[0] === "bootout") {
        const svc = launchdState[args[1]];
        if (svc) svc.registered = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "bootstrap") {
        const plistXml = await readFile(args[2], "utf8");
        const parsedArgs = parsePlistProgramArguments(plistXml);
        const labelMatch = /<key>Label<\/key><string>([^<]+)<\/string>/.exec(plistXml);
        const target = `${args[1]}/${labelMatch[1]}`;
        launchdState[target] = { registered: true, pid: 52000 + launchctlCalls.length, args: parsedArgs };
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected launchctl command: ${args.join(" ")}`);
    };

    const serviceOptions = {
      applicationHome: w.applicationHome,
      userHome: w.userHome,
      launchAgentsDirectory: w.launchAgentsDirectory,
      socketRoot: w.socketRoot,
      platform: "darwin",
      runner,
    };
    const hooks = {
      applicationsDirectory: w.applicationsDirectory,
      verifySignature: () => {},
      register: () => {},
      registerHelper: () => {},
      unregister: () => {},
    };

    // Initial install of relA without reloading services.
    const installed = await installLocalLauncher({ desktop: relA.desktop, bundle: relA.bundle, ...hooks });

    // 1. Busy live resident state (active Run / awaiting tool confirmation) must block BEFORE bootout or symlink change.
    liveStatus = { kind: "awaiting-approval", pomodoroRunning: false };
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /忙碌状态（awaiting-approval）/,
    );
    assert.equal(launchctlCalls.some(args => args[0] === "bootout"), false);
    assert.equal(await readlink(installed.installedPath), relA.bundle);

    // 2. Running Pomodoro must block.
    liveStatus = { kind: "idle", pomodoroRunning: true };
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /番茄钟/,
    );
    liveStatus = { kind: "idle", pomodoroRunning: false };

    // 3. Active task-worker currentTaskId in task-worker-health.json must block.
    await writeFile(paths.worker.healthPath, JSON.stringify({
      version: 1,
      pid: 41002,
      startedAt: "2026-12-20T00:00:00.000Z",
      heartbeatAt: "2026-12-20T00:00:05.000Z",
      stoppedAt: null,
      currentTaskId: "task_brief_9am",
      lastHandled: null,
      recentFailure: null,
    }));
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /task_brief_9am/,
    );
    await writeFile(paths.worker.healthPath, JSON.stringify({
      version: 1,
      pid: 41002,
      startedAt: "2026-12-20T00:00:00.000Z",
      heartbeatAt: "2026-12-20T00:00:06.000Z",
      stoppedAt: null,
      currentTaskId: null,
      lastHandled: { taskId: "task_brief_9am", at: "2026-12-20T00:00:06.000Z" },
      recentFailure: null,
    }));

    // 4. Unsettled WorkTask (needs_review / effectReviewRequired) and unsettled task notification must block;
    //    waiting future scheduled task (pending, error: null) must be allowed.
    for (const [badTask, pattern] of [
      [{ kind: "work", id: "wt_unknown_1", status: "pending", effectReviewRequired: true }, /wt_unknown_1 needs_review/],
      [{ kind: "arrangement", id: "arr_running_1", status: "running", error: null, attempts: [] }, /arr_running_1/],
      [{ kind: "arrangement", id: "arr_notify_1", status: "completed", error: null, pendingOutcome: null, notification: { status: "pending", attempts: 0, nextAttemptAt: null, error: null } }, /arr_notify_1/],
      [{ kind: "arrangement", id: "arr_outcome_1", status: "pending", error: null, pendingOutcome: { status: "completed", runId: null, resultText: "ok" } }, /arr_outcome_1 pendingOutcome/],
    ]) {
      await writeFile(paths.worker.tasksPath, JSON.stringify({ version: 5, tasks: [badTask], recurringTasks: [] }));
      await assert.rejects(
        installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
        pattern,
      );
    }
    // Corrupt tasks.json must also fail closed.
    await writeFile(paths.worker.tasksPath, "{\"version\":5,\"tasks\":[");
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /内容损坏/,
    );
    // Settled + future waiting reminder is allowed.
    await writeFile(paths.worker.tasksPath, JSON.stringify({
      version: 5,
      tasks: [
        { kind: "arrangement", id: "arr_future", status: "pending", error: null, attempts: [], retryAt: null, pendingOutcome: null, notification: null },
        { kind: "arrangement", id: "arr_done", status: "completed", error: null, attempts: [], retryAt: null, pendingOutcome: null, notification: { status: "submitted", attempts: 1, nextAttemptAt: null, error: null } },
      ],
      recurringTasks: [],
    }));

    // 5. Unsettled Telegram delivery (`unknown` without reviewReport) & active ExecutionRunRecord (`running`) must block.
    await writeFile(paths.resident.telegramPath, JSON.stringify({
      version: 4,
      inputs: [{ key: "in_1", state: "finished" }],
      deliveries: [{ key: "del_unknown", state: "unknown" }],
    }));
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /del_unknown/,
    );
    await writeFile(paths.resident.telegramPath, JSON.stringify({
      version: 4,
      inputs: [{ key: "in_1", state: "finished" }],
      deliveries: [{ key: "del_unknown", state: "unknown", reviewReport: "已在手机端确认未重复送达" }],
    }));

    const execRecordsPath = join(w.applicationHome, "transcripts/execution-records.json");
    await writeFile(execRecordsPath, JSON.stringify({ version: 1, runs: [{ runId: "run_live_1", status: "running" }] }));
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /run_live_1/,
    );
    await writeFile(execRecordsPath, JSON.stringify({ version: 1, runs: [{ runId: "run_done_1", status: "completed" }] }));

    // SQLite active-run busy block and corrupt-SQLite fail-closed check
    const execSqlitePath = join(w.applicationHome, "transcripts/execution-records.sqlite");
    const db = new DatabaseSync(execSqlitePath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE runs (ord INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL); CREATE TABLE model_calls (ord INTEGER PRIMARY KEY, call_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);");
    db.prepare("INSERT INTO meta VALUES ('schema_version', '2'), ('dropped_model_calls', '0')").run();
    db.prepare("INSERT INTO runs VALUES (0, 'run_sq_live', 't1', 'running', ?)").run(JSON.stringify({ runId: "run_sq_live", threadId: "t1", status: "running" }));
    db.close();
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /run_sq_live/,
    );
    const dbDone = new DatabaseSync(execSqlitePath);
    dbDone.prepare("UPDATE runs SET status = 'completed', payload = ? WHERE run_id = 'run_sq_live'").run(JSON.stringify({ runId: "run_sq_live", threadId: "t1", status: "completed" }));
    dbDone.close();
    const savedSqlite = await readFile(execSqlitePath);
    await writeFile(execSqlitePath, "not a sqlite file header");
    await assert.rejects(
      installLocalLauncher({ desktop: relB.desktop, bundle: relB.bundle, migrateFrom: relA.desktop, reloadServices: true, serviceOptions, ...hooks }),
      /文件头无效/,
    );
    await writeFile(execSqlitePath, savedSqlite);

    // 6. Unmanaged standalone task-worker holding real OS flock when launchd says unregistered must block!
    launchdState[paths.worker.target].registered = false;
    heldLock = holdRealFlock(paths.worker.lockPath);
    await heldLock.ready;
    assert.equal(await defaultIsFlockFree(paths.worker.lockPath), false);
    await assert.rejects(
      prepareDailyServiceReload({ ...serviceOptions, targetBundleInfo: relB, previousDesktop: relA.desktop }),
      /独立运行的 task-worker 进程仍持有锁/,
    );
    await heldLock.release();
    heldLock = undefined;
    assert.equal(await defaultIsFlockFree(paths.worker.lockPath), true);
    launchdState[paths.worker.target].registered = true;

    assert.equal(launchctlCalls.some(args => args[0] === "bootout"), false);
    assert.equal(await readlink(installed.installedPath), relA.bundle);

    // 7. All idle & settled: upgrade relA -> relB smoothly stops resident + worker, switches bundle, updates plists & identity, and bootstraps!
    const upgraded = await installLocalLauncher({
      desktop: relB.desktop,
      bundle: relB.bundle,
      migrateFrom: relA.desktop,
      reloadServices: true,
      serviceOptions,
      ...hooks,
    });
    assert.equal(residentServer.stopRequests, 1);
    assert.equal(await readlink(installed.installedPath), relB.bundle);
    assert.deepEqual(upgraded.reloadedServices, [paths.resident.label, paths.worker.label]);

    const residentPlistB = await readFile(paths.resident.plistPath, "utf8");
    const workerPlistB = await readFile(paths.worker.plistPath, "utf8");
    assert.equal(residentPlistB.includes("TEST_ONLY_NOT_REAL"), false);
    assert.equal(workerPlistB.includes("TEST_ONLY_NOT_REAL"), false);
    assert.equal(parsePlistProgramArguments(residentPlistB)[2], relB.hostEntry);
    assert.equal(parsePlistProgramArguments(workerPlistB)[2], relB.workerEntry);
    assert.equal(parsePlistProgramArguments(workerPlistB).includes(await realpath(relB.notificationHelper)), true);
    const identityAfterB = JSON.parse(await readFile(paths.resident.identityPath, "utf8"));
    assert.equal(identityAfterB.cwd, relB.desktop);
    assert.equal(identityAfterB.env.RUNLOOM_NOTIFICATION_HELPER, await realpath(relB.notificationHelper));

    // 8. One-click rollback relB -> relA smoothly reloads both services back to relA!
    const rolledBack = await rollbackLocalLauncher({
      reloadServices: true,
      serviceOptions,
      ...hooks,
    });
    assert.equal(residentServer.stopRequests, 2);
    assert.equal(rolledBack.bundle, relA.bundle);
    assert.equal(await readlink(installed.installedPath), relA.bundle);
    assert.deepEqual(rolledBack.reloadedServices, [paths.resident.label, paths.worker.label]);
    assert.equal(parsePlistProgramArguments(await readFile(paths.resident.plistPath, "utf8"))[2], relA.hostEntry);
    assert.equal(parsePlistProgramArguments(await readFile(paths.worker.plistPath, "utf8"))[2], relA.workerEntry);
    const identityAfterRollback = JSON.parse(await readFile(paths.resident.identityPath, "utf8"));
    assert.equal(identityAfterRollback.cwd, relA.desktop);
    assert.equal(identityAfterRollback.env.RUNLOOM_NOTIFICATION_HELPER, await realpath(relA.notificationHelper));
  } finally {
    await heldLock?.release();
    await residentServer?.close();
    await w.cleanup();
  }
});

test("default codesign verification accepts ad-hoc signed bundle and rejects tampered executable, and CLI parser rejects malformed arguments", async () => {
  assert.deepEqual(parseInstallCliArgs(["--rollback", "--reload-services", "--home", "/tmp/h", "--applications-dir", "/tmp/Apps"]), {
    migrateFrom: undefined,
    rollback: true,
    reloadServices: true,
    home: "/tmp/h",
    applicationsDirectory: "/tmp/Apps",
  });
  assert.throws(() => parseInstallCliArgs(["--rollback", "--migrate-from", "/tmp/old"]), /cannot be combined/);
  assert.throws(() => parseInstallCliArgs(["--migrate-from", "relative/path"]), /Usage/);
  assert.throws(() => parseInstallCliArgs(["--home", "relative/home"]), /absolute/);
  assert.throws(() => parseInstallCliArgs(["--unknown"]), /Usage/);
  assert.throws(() => resolveDailyServicePaths({ applicationHome: "relative/serika" }), /绝对路径/);
  assert.throws(() => resolveDailyServicePaths({ applicationHome: "/tmp/bad\nhome" }), /绝对路径/);
  assert.throws(() => resolveDailyServicePaths({ applicationHome: "   " }), /绝对路径/);

  const symCheck = await createIsolatedWorkspace();
  try {
    const symHome = join(symCheck.root, "sym-home");
    await symlink(symCheck.applicationHome, symHome);
    await assert.rejects(assertNoSymlinkPath(join(symHome, "data/tasks.json")), /符号链接/);
  } finally {
    await symCheck.cleanup();
  }

  if (process.platform === "darwin") {
    const w = await createIsolatedWorkspace();
    try {
      const rel = await w.makeRelease("rel-signed", { electronVersion: "44.4.5", buildId: "abcdef0123456789" });
      await writeFile(
        join(rel.bundle, "Contents/Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.serika.desktop.local.test</string>` +
        `<key>CFBundleName</key><string>Serika</string><key>CFBundleExecutable</key><string>Serika</string>` +
        `<key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n`,
      );
      await writeFile(
        join(rel.notificationApp, "Contents/Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.serika.desktop.local.notifications.test</string>` +
        `<key>CFBundleName</key><string>SerikaNotifications</string><key>CFBundleExecutable</key><string>SerikaNotifications</string>` +
        `<key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n`,
      );
      execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", rel.bundle], { stdio: "pipe" });
      const verified = await verifyManagedBundle({ desktop: rel.desktop, bundle: rel.bundle });
      assert.equal(verified.buildId, "abcdef0123456789");

      // Tampering with signed executable must fail real default codesign verification.
      await writeFile(join(rel.bundle, "Contents/MacOS/Serika"), "#!/bin/sh\necho tampered\n", { mode: 0o755 });
      await assert.rejects(verifyManagedBundle({ desktop: rel.desktop, bundle: rel.bundle }));
    } finally {
      await w.cleanup();
    }
  }
});
