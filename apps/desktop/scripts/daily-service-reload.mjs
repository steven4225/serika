import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const RESIDENT_VERSION = 3;
const HEALTH_MAX_BYTES = 4096;
const PRIVATE_CONFIG_MAX_BYTES = 64 * 1024;
const WORK_TASK_MAX_BYTES = 512 * 1024;
const TELEGRAM_STORE_MAX_BYTES = 8 * 1024 * 1024;
const EXECUTION_RECORD_MAX_BYTES = 8 * 1024 * 1024;
const EXECUTION_RECORD_SQLITE_MAX_BYTES = EXECUTION_RECORD_MAX_BYTES * 2;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
const TASK_FILE_MAX_BYTES = 16 * 1024 * 1024;
const SERVICE_STOP_TIMEOUT_MS = 5_000;

function cleanAbsolutePath(value, label) {
  if (typeof value !== "string" || !value.trim() || !isAbsolute(value) || /[\0\r\n]/.test(value)) {
    throw new Error(`${label}必须是有效的绝对路径。`);
  }
  return resolve(value);
}

export async function assertNoSymlinkPath(targetPath) {
  const target = cleanAbsolutePath(targetPath, "服务路径");
  let current = parse(target).root;
  for (const part of target.slice(current.length).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) throw new Error(`拒绝包含符号链接的服务路径：${current}`);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
  }
}

export async function writePrivateFileAtomic(filePath, text) {
  await assertNoSymlinkPath(filePath);
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(filePath);
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readRegularJsonIfExists(filePath, maxBytes, label) {
  await assertNoSymlinkPath(filePath);
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) {
      throw new Error(`${label}不是普通文件或超出大小上限（${filePath}）。`);
    }
    try {
      return JSON.parse(await handle.readFile("utf8"));
    } catch {
      throw new Error(`${label}内容损坏，无法安全确认服务空闲状态（${filePath}）。`);
    }
  } finally {
    await handle.close();
  }
}

async function readRegularExecutionRunsIfExists(directory) {
  const sqlitePath = join(directory, "execution-records.sqlite");
  await assertNoSymlinkPath(sqlitePath);
  await assertNoSymlinkPath(`${sqlitePath}-wal`);
  await assertNoSymlinkPath(`${sqlitePath}-shm`);
  let sqliteStats;
  try {
    sqliteStats = await lstat(sqlitePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    sqliteStats = null;
  }
  if (sqliteStats !== null) {
    if (!sqliteStats.isFile() || sqliteStats.size < SQLITE_HEADER.length || sqliteStats.size > EXECUTION_RECORD_SQLITE_MAX_BYTES) {
      throw new Error(`执行回执 execution-records.sqlite 不是普通文件或内容无效（${directory}）。`);
    }
    const handle = await open(sqlitePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(SQLITE_HEADER.length);
      const { bytesRead } = await handle.read(header, 0, SQLITE_HEADER.length, 0);
      if (bytesRead !== SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
        throw new Error(`execution-records.sqlite 文件头无效（${directory}）。`);
      }
    } finally {
      await handle.close();
    }
    let walStats = null;
    try {
      walStats = await lstat(`${sqlitePath}-wal`);
      if (!walStats.isFile() || walStats.size > EXECUTION_RECORD_SQLITE_MAX_BYTES) {
        throw new Error(`执行回执 WAL 不是普通文件或超出上限（${directory}）。`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    let db;
    try {
      if (walStats !== null && walStats.size > 0) {
        db = new DatabaseSync(sqlitePath, { readOnly: true });
      } else {
        const immutableUrl = pathToFileURL(sqlitePath);
        immutableUrl.searchParams.set("immutable", "1");
        db = new DatabaseSync(immutableUrl.href, { readOnly: true });
      }
      const schemaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      if (schemaRow?.value !== "2") throw new Error("unsupported schema version");
      const rows = db.prepare("SELECT run_id, status, payload FROM runs ORDER BY ord ASC").all();
      return rows.map((row) => {
        if (typeof row?.payload !== "string") throw new Error("invalid payload");
        const parsed = JSON.parse(row.payload);
        if (!parsed || typeof parsed !== "object" || parsed.runId !== row.run_id || parsed.status !== row.status) {
          throw new Error("mismatched run row");
        }
        return parsed;
      });
    } catch {
      throw new Error(`execution-records.sqlite 内容损坏，无法安全确认服务空闲状态（${directory}）。`);
    } finally {
      try { db?.close(); } catch { /* ignore close error on corrupt db */ }
    }
  }
  const execDoc = await readRegularJsonIfExists(join(directory, "execution-records.json"), EXECUTION_RECORD_MAX_BYTES, "执行回执 execution-records.json");
  if (execDoc === null) return null;
  if (!Array.isArray(execDoc.runs)) throw new Error(`execution-records.json 格式无效（${directory}）。`);
  return execDoc.runs;
}

export function resolveDailyServicePaths({
  userHome = homedir(),
  applicationHome = process.env.SERIKA_HOME ?? join(userHome, ".serika"),
  launchAgentsDirectory = join(userHome, "Library/LaunchAgents"),
  uid = process.getuid?.() ?? 0,
  platform = process.platform,
  socketRoot,
} = {}) {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("服务用户 UID 无效。");
  const home = cleanAbsolutePath(applicationHome, "SERIKA_HOME");
  const agentsDir = cleanAbsolutePath(launchAgentsDirectory, "LaunchAgents 目录");
  const hash = createHash("sha256").update(home).digest("hex").slice(0, 20);
  const residentLabel = `dev.serika.assistant-host.${hash}`;
  const workerLabel = `dev.runloom.task-worker.${hash}`;
  const resolvedSocketRoot = socketRoot === undefined
    ? `${platform === "darwin" ? "/private/tmp" : "/tmp"}/serika-host-${uid}`
    : cleanAbsolutePath(socketRoot, "常驻服务套接字根目录");
  const residentStateDirectory = join(home, "resident");
  const dataDirectory = join(home, "data");
  return {
    applicationHome: home,
    uid,
    domain: `gui/${uid}`,
    launchAgentsDirectory: agentsDir,
    resident: {
      label: residentLabel,
      target: `gui/${uid}/${residentLabel}`,
      plistPath: join(agentsDir, `${residentLabel}.plist`),
      socketRoot: resolvedSocketRoot,
      socketDirectory: join(resolvedSocketRoot, hash),
      socketPath: join(resolvedSocketRoot, hash, "host.sock"),
      stateDirectory: residentStateDirectory,
      identityPath: join(residentStateDirectory, "identity.json"),
      tokenPath: join(residentStateDirectory, "auth-token"),
      lockPath: join(residentStateDirectory, "transport.lock"),
      telegramPath: join(residentStateDirectory, "telegram.json"),
    },
    worker: {
      label: workerLabel,
      target: `gui/${uid}/${workerLabel}`,
      plistPath: join(agentsDir, `${workerLabel}.plist`),
      dataDirectory,
      lockPath: join(dataDirectory, "task-worker.lock"),
      healthPath: join(dataDirectory, "task-worker-health.json"),
      tasksPath: join(dataDirectory, "tasks.json"),
      workTasksPath: join(dataDirectory, "work-tasks.json"),
    },
  };
}

export function parseLaunchctlArguments(stdout) {
  const lines = String(stdout ?? "").split("\n").map(line => line.trim());
  const start = lines.findIndex(line => /^arguments\s*=\s*\{$/.test(line));
  const end = lines.findIndex((line, index) => index > start && line === "}");
  return start < 0 || end < 0 ? null : lines.slice(start + 1, end);
}

function unescapeXml(value) {
  return value
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function parsePlistProgramArguments(plistXml) {
  const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plistXml);
  if (!match) return null;
  const values = [...match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map(item => unescapeXml(item[1]));
  return values.length > 0 ? values : null;
}

const defaultCommandRunner = (file, args) => new Promise((resolveResult, reject) => {
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), SERVICE_STOP_TIMEOUT_MS);
  child.stdout.on("data", chunk => { stdout = (stdout + chunk.toString("utf8")).slice(0, 65536); });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(0, 8192); });
  child.once("error", error => { clearTimeout(timer); reject(error); });
  child.once("close", exitCode => { clearTimeout(timer); resolveResult({ exitCode, stdout, stderr }); });
});

export async function defaultIsFlockFree(lockPath) {
  await assertNoSymlinkPath(lockPath);
  let stats;
  try {
    stats = await lstat(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  if (!stats.isFile()) throw new Error(`锁路径不是普通文件：${lockPath}`);
  const file = process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
  const args = process.platform === "darwin"
    ? ["-t", "0", "-k", lockPath, process.execPath, "-e", ""]
    : ["-n", lockPath, process.execPath, "-e", ""];
  return new Promise((resolveFree, reject) => {
    const child = spawn(file, args, { stdio: "ignore" });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`探测文件锁超时：${lockPath}`)); }, 3_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal !== null) reject(new Error(`探测文件锁异常终止（${signal}）：${lockPath}`));
      else resolveFree(code === 0);
    });
  });
}

async function communicateWithResident({ socketPath, tokenPath, identityPath, applicationHome, mode }) {
  const identity = await readRegularJsonIfExists(identityPath, PRIVATE_CONFIG_MAX_BYTES, "常驻助手启动身份");
  if (!identity || identity.version !== 1 || typeof identity.applicationHome !== "string") {
    throw new Error("常驻助手正在运行，但缺少有效的 resident/identity.json，拒绝盲目停止。");
  }
  await assertNoSymlinkPath(tokenPath);
  const tokenStats = await lstat(tokenPath).catch(error => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!tokenStats || !tokenStats.isFile() || (tokenStats.mode & 0o077) !== 0) {
    throw new Error("常驻助手凭据文件缺失或权限不安全（resident/auth-token），拒绝盲目停止。");
  }
  const token = (await readFile(tokenPath, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("常驻助手凭据格式无效，拒绝盲目停止。");
  const configPath = typeof identity.env?.RUNLOOM_CONFIG === "string" && identity.env.RUNLOOM_CONFIG.trim()
    ? resolve(identity.env.RUNLOOM_CONFIG)
    : join(applicationHome, "config.json");

  return new Promise((resolveProbe, rejectProbe) => {
    const socket = createConnection(socketPath);
    let settled = false;
    let buffer = "";
    let step = "hello";
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(rejectProbe, new Error("连接常驻助手套接字超时，拒绝强杀。")), 3_000);
    timer.unref?.();

    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ type: "hello", version: RESIDENT_VERSION, token, scope: { applicationHome, configPath } })}\n`);
    });
    socket.on("error", error => {
      finish(rejectProbe, new Error(`常驻助手进程已注册运行但套接字不可连接（${error?.code ?? error?.message ?? "unknown"}），拒绝强杀。`));
    });
    socket.on("close", () => {
      if (!settled) finish(rejectProbe, new Error("常驻助手连接在核对完成前断开，拒绝强杀。"));
    });
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const rawLine = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!rawLine.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(rawLine);
        } catch {
          finish(rejectProbe, new Error("常驻助手返回了损坏的状态帧，拒绝强杀。"));
          return;
        }
        if (frame?.type === "rejected") {
          finish(rejectProbe, new Error(`常驻助手拒绝状态核对：${String(frame.error ?? "身份不匹配")}。`));
          return;
        }
        if (step === "hello" && frame?.type === "ready") {
          const kind = frame.state?.snapshot?.state?.kind;
          if (kind !== "idle") {
            finish(rejectProbe, new Error(`常驻助手当前处于忙碌状态（${String(kind ?? "unknown")}），存在运行中执行或待确认项，拒绝强杀。`));
            return;
          }
          if (mode === "stop") {
            step = "stop";
            socket.write(`${JSON.stringify({ type: "request", id: "1", target: "state", method: "stopHost", args: [] })}\n`);
          } else {
            step = "lifecycle";
            socket.write(`${JSON.stringify({ type: "request", id: "1", target: "host", method: "getLifecycleStatus", args: [] })}\n`);
          }
          continue;
        }
        if (step === "lifecycle" && frame?.type === "response" && frame.id === "1") {
          if (!frame.ok) {
            finish(rejectProbe, new Error(`常驻助手生命周期查询失败：${String(frame.error ?? "未知错误")}。`));
            return;
          }
          if (frame.value?.pomodoroRunning === true) {
            finish(rejectProbe, new Error("常驻助手当前有正在运行的番茄钟，拒绝强杀中断计时；请先结束番茄钟后再操作。"));
            return;
          }
          finish(resolveProbe, { idle: true });
          return;
        }
        if (step === "stop" && frame?.type === "response" && frame.id === "1") {
          if (!frame.ok) {
            finish(rejectProbe, new Error(`常驻助手拒绝停止：${String(frame.error ?? "当前正忙")}。`));
            return;
          }
          finish(resolveProbe, { stopped: true });
          return;
        }
      }
    });
  });
}

function inspectTasksList(tasks, sourceLabel) {
  if (!Array.isArray(tasks)) throw new Error(`${sourceLabel}格式无效：tasks 不是数组。`);
  for (const task of tasks) {
    if (!task || typeof task !== "object") throw new Error(`${sourceLabel}包含无效任务项。`);
    const id = typeof task.id === "string" && task.id ? task.id : "unknown";
    if (task.status === "running" || (Array.isArray(task.attempts) && task.attempts.some(attempt => attempt?.status === "running"))) {
      throw new Error(`检测到活跃运行中的任务（${id}），忙时拒绝强杀；请等待当前任务执行结算后再操作。`);
    }
    if (task.status === "needs_review" || task.effectReviewRequired === true) {
      throw new Error(`检测到尚未人工核对未知副作用的交办任务（${id} needs_review），拒绝切版重载；请先在桌面完成核对。`);
    }
    if (task.pendingOutcome !== null && task.pendingOutcome !== undefined) {
      throw new Error(`检测到尚未落盘结算的任务结果（${id} pendingOutcome），拒绝中断服务。`);
    }
    if (typeof task.retryAt === "string" && task.retryAt.length > 0) {
      throw new Error(`检测到等待瞬时重试结算的定时任务（${id}），请等待重试结束后再操作。`);
    }
    if (task.notification?.status === "pending" || (task.notification?.status === "failed" && typeof task.notification?.nextAttemptAt === "string")) {
      throw new Error(`检测到尚未投递结算的任务通知（${id}），请等待通知投递完成后再操作。`);
    }
  }
}

export async function inspectHomeActivity({ paths, residentRegistered, residentRunning, workerRegistered, isLockFree = defaultIsFlockFree, residentCommunicator = communicateWithResident }) {
  await assertNoSymlinkPath(paths.applicationHome);

  if (!residentRegistered && !(await isLockFree(paths.resident.lockPath))) {
    throw new Error("检测到未通过 launchd 托管的常驻助手进程仍持有锁（resident/transport.lock），拒绝强杀或双写；请先正常退出该进程。");
  }
  if (!workerRegistered && !(await isLockFree(paths.worker.lockPath))) {
    throw new Error("检测到独立运行的 task-worker 进程仍持有锁（data/task-worker.lock），拒绝强杀或双写；请先正常停止该进程。");
  }
  if (residentRegistered && residentRunning) {
    await residentCommunicator({
      socketPath: paths.resident.socketPath,
      tokenPath: paths.resident.tokenPath,
      identityPath: paths.resident.identityPath,
      applicationHome: paths.applicationHome,
      mode: "check",
    });
  }

  const health = await readRegularJsonIfExists(paths.worker.healthPath, HEALTH_MAX_BYTES, "task-worker 健康心跳");
  if (health !== null) {
    if (health.version !== 1 || !Number.isSafeInteger(health.pid) || health.pid <= 0) {
      throw new Error("task-worker 健康心跳格式无效（data/task-worker-health.json），无法确认空闲状态。");
    }
    if (health.stoppedAt === null && typeof health.currentTaskId === "string" && health.currentTaskId.length > 0) {
      throw new Error(`后台 task-worker 正在执行任务（${health.currentTaskId}），忙时拒绝强杀；请等待任务执行结束。`);
    }
  }

  const taskDoc = await readRegularJsonIfExists(paths.worker.tasksPath, TASK_FILE_MAX_BYTES, "任务存储 data/tasks.json");
  if (taskDoc !== null) inspectTasksList(taskDoc.tasks, "data/tasks.json");

  const workTaskDoc = await readRegularJsonIfExists(paths.worker.workTasksPath, WORK_TASK_MAX_BYTES, "交办任务存储 data/work-tasks.json");
  if (workTaskDoc !== null) inspectTasksList(workTaskDoc.tasks, "data/work-tasks.json");

  const telegramDoc = await readRegularJsonIfExists(paths.resident.telegramPath, TELEGRAM_STORE_MAX_BYTES, "Telegram 状态存储 resident/telegram.json");
  if (telegramDoc !== null) {
    if (telegramDoc.version !== undefined && ![1, 2, 3, 4, 5].includes(telegramDoc.version)) {
      throw new Error(`resident/telegram.json 版本无效（${String(telegramDoc.version)}），无法确认通道结算状态。`);
    }
    if (telegramDoc.version === 5 && (!Array.isArray(telegramDoc.accounts) || !Array.isArray(telegramDoc.bindings))) {
      throw new Error("resident/telegram.json v5 缺少 accounts 或 bindings 数组，无法确认通道结算状态。");
    }
    if (!Array.isArray(telegramDoc.inputs) || !Array.isArray(telegramDoc.deliveries)) {
      throw new Error("resident/telegram.json 格式无效，无法确认通道结算状态。");
    }
    for (const input of telegramDoc.inputs) {
      if (["received", "reserved", "bound"].includes(input?.state)) {
        throw new Error(`检测到 Telegram 私聊有未结算的活跃入站执行（${String(input.key ?? "unknown")}: ${input.state}），忙时拒绝强杀。`);
      }
      if (input?.state === "unknown" && !input.reviewReport) {
        throw new Error(`检测到 Telegram 私聊有结果未知待核对的入站记录（${String(input.key ?? "unknown")}），请先核对后再重载。`);
      }
    }
    for (const delivery of telegramDoc.deliveries) {
      if (["pending", "sending"].includes(delivery?.state) || (Array.isArray(delivery?.parts) && delivery.parts.some(part => part?.state === "sending"))) {
        throw new Error(`检测到 Telegram 有正在发送或排队待投递的消息（${String(delivery?.key ?? "unknown")}: ${String(delivery?.state)}），请等待投递结算。`);
      }
      if (delivery?.state === "unknown" && !delivery.reviewReport) {
        throw new Error(`检测到 Telegram 有发送结果未知待核对的投递记录（${String(delivery.key ?? "unknown")}），请先填写观察报告核对后再重载。`);
      }
    }
  }

  const transcriptDirectories = new Set([join(paths.applicationHome, "transcripts")]);
  const desktopIdentity = await readRegularJsonIfExists(
    join(paths.applicationHome, "desktop", "desktop-identity.json"),
    PRIVATE_CONFIG_MAX_BYTES,
    "桌面会话身份 desktop/desktop-identity.json",
  );
  if (desktopIdentity && Array.isArray(desktopIdentity.profiles)) {
    for (const profile of desktopIdentity.profiles) {
      for (const thread of Array.isArray(profile?.threads) ? profile.threads : []) {
        if (typeof thread?.transcriptDirectory === "string" && isAbsolute(thread.transcriptDirectory) && !/[\0\r\n]/.test(thread.transcriptDirectory)) {
          transcriptDirectories.add(resolve(thread.transcriptDirectory));
        }
      }
    }
  }
  for (const directory of transcriptDirectories) {
    const runs = await readRegularExecutionRunsIfExists(directory);
    if (runs === null) continue;
    for (const run of runs) {
      if (run?.status === "running") {
        throw new Error(`检测到活跃运行中的执行记录（Run ${String(run.runId ?? "unknown")}），忙时拒绝切版或强杀服务。`);
      }
    }
  }
}

async function queryLaunchctlService(runner, target, labelText) {
  const command = await runner("/bin/launchctl", ["print", target]);
  if (command.exitCode !== 0 && command.exitCode !== 113) {
    throw new Error(`无法确认${labelText}状态（launchctl 退出码 ${String(command.exitCode)}），拒绝盲目操作。`);
  }
  const registered = command.exitCode === 0;
  const running = registered && /^\s*pid\s*=\s*\d+\s*$/m.test(command.stdout);
  return { registered, running, stdout: command.stdout };
}

async function readRegisteredArguments(serviceStatus, plistPath, labelText) {
  await assertNoSymlinkPath(plistPath);
  const fromLaunchctl = parseLaunchctlArguments(serviceStatus.stdout);
  if (fromLaunchctl && fromLaunchctl.length > 0) return fromLaunchctl;
  const plistText = await readFile(plistPath, "utf8").catch(() => null);
  const fromPlist = plistText ? parsePlistProgramArguments(plistText) : null;
  if (fromPlist && fromPlist.length > 0) return fromPlist;
  throw new Error(`已注册的${labelText}缺少可解析的 ProgramArguments，拒绝自动改写服务定义。`);
}

async function buildResidentReloadSpec({ paths, currentArgs, targetBundleInfo }) {
  if (currentArgs.length !== 7 || !currentArgs[1]?.startsWith("--env-file=") || currentArgs[3] !== "--identity" || currentArgs[5] !== "--socket") {
    throw new Error("已注册的常驻助手参数结构不符合受控格式，拒绝自动改写服务定义。");
  }
  const nodePath = await realpath(cleanAbsolutePath(currentArgs[0], "常驻助手 Node 路径"));
  const trustedEnv = cleanAbsolutePath(currentArgs[1].slice("--env-file=".length), "常驻助手环境文件");
  const identityPath = cleanAbsolutePath(currentArgs[4], "常驻助手启动身份");
  if (identityPath !== paths.resident.identityPath) {
    throw new Error("已注册的常驻助手身份路径与当前 SERIKA_HOME 不匹配，拒绝跨目录改写。");
  }
  for (const checkPath of [trustedEnv, targetBundleInfo.hostEntry, identityPath]) await assertNoSymlinkPath(checkPath);
  for (const checkPath of [nodePath, trustedEnv, targetBundleInfo.hostEntry, identityPath]) {
    const stat = await lstat(checkPath);
    if (!stat.isFile()) throw new Error(`常驻助手依赖文件不是普通文件：${checkPath}`);
    if (checkPath === trustedEnv && (stat.uid !== paths.uid || (stat.mode & 0o077) !== 0)) {
      throw new Error("常驻助手环境文件必须属于当前用户且权限为 600。");
    }
    if (checkPath === identityPath && (stat.uid !== paths.uid || (stat.mode & 0o022) !== 0)) {
      throw new Error("常驻助手启动身份权限不安全。");
    }
  }
  await access(nodePath, constants.X_OK);
  const envText = await readFile(trustedEnv, "utf8");
  if (Buffer.byteLength(envText, "utf8") > PRIVATE_CONFIG_MAX_BYTES || !parseEnv(envText).RUNLOOM_MODEL?.trim()) {
    throw new Error("常驻助手环境文件无效或缺少显式 RUNLOOM_MODEL。");
  }
  const args = [
    nodePath,
    `--env-file=${trustedEnv}`,
    targetBundleInfo.hostEntry,
    "--identity",
    paths.resident.identityPath,
    "--socket",
    paths.resident.socketPath,
  ];
  const workingDirectory = dirname(targetBundleInfo.hostEntry);
  const plist =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0"><dict><key>Label</key><string>${escapeXml(paths.resident.label)}</string>` +
    `<key>ProgramArguments</key><array>${args.map(arg => `<string>${escapeXml(arg)}</string>`).join("")}</array>` +
    `<key>WorkingDirectory</key><string>${escapeXml(workingDirectory)}</string>` +
    `<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>` +
    `<key>Umask</key><integer>63</integer></dict></plist>\n`;
  return { args, plist };
}

async function buildWorkerReloadSpec({ paths, currentArgs, targetBundleInfo }) {
  if (currentArgs.length < 4) throw new Error("已注册的后台 task-worker 参数过短，拒绝自动改写服务定义。");
  const nodePath = await realpath(cleanAbsolutePath(currentArgs[0], "task-worker Node 路径"));
  const hasEnvFlag = currentArgs[1]?.startsWith("--env-file=");
  const envFile = hasEnvFlag ? cleanAbsolutePath(currentArgs[1].slice("--env-file=".length), "task-worker 环境文件") : undefined;
  const entryIndex = hasEnvFlag ? 2 : 1;
  const tail = [...currentArgs.slice(entryIndex + 1)];
  const homeIndex = tail.indexOf("--home");
  if (homeIndex < 0 || !tail[homeIndex + 1] || resolve(tail[homeIndex + 1]) !== paths.applicationHome) {
    throw new Error("已注册的后台 task-worker --home 与当前 SERIKA_HOME 不一致，拒绝跨目录改写。");
  }
  const helperPath = await realpath(targetBundleInfo.notificationHelper);
  const helperIndex = tail.indexOf("--notification-helper");
  if (helperIndex >= 0) {
    if (!tail[helperIndex + 1]) throw new Error("已注册的后台 task-worker --notification-helper 参数缺失。");
    tail[helperIndex + 1] = helperPath;
  }
  for (const checkPath of [paths.applicationHome, nodePath, targetBundleInfo.workerEntry, targetBundleInfo.repoRoot, ...(envFile ? [envFile] : []), ...(helperIndex >= 0 ? [helperPath] : [])]) {
    await assertNoSymlinkPath(checkPath);
  }
  if (!(await lstat(nodePath)).isFile()) throw new Error(`task-worker Node 不是普通文件：${nodePath}`);
  await access(nodePath, constants.X_OK);
  if (envFile !== undefined) {
    if (!(await lstat(envFile)).isFile()) throw new Error(`task-worker 环境文件不是普通文件：${envFile}`);
    await access(envFile, constants.R_OK);
  }
  const args = [
    nodePath,
    ...(envFile === undefined ? [] : [`--env-file=${envFile}`]),
    targetBundleInfo.workerEntry,
    ...tail,
  ];
  const workingDirectory = targetBundleInfo.repoRoot;
  const plist =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0"><dict><key>Label</key><string>${escapeXml(paths.worker.label)}</string>` +
    `<key>ProgramArguments</key><array>${args.map(arg => `<string>${escapeXml(arg)}</string>`).join("")}</array>` +
    `<key>WorkingDirectory</key><string>${escapeXml(workingDirectory)}</string>` +
    `<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>` +
    `<key>ThrottleInterval</key><integer>10</integer></dict></plist>\n`;
  return { args, plist };
}

async function ensurePrivateSocketDirs(residentPaths, uid) {
  for (const directory of [residentPaths.socketRoot, residentPaths.socketDirectory]) {
    await assertNoSymlinkPath(directory);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stats = await lstat(directory);
    if (!stats.isDirectory() || stats.uid !== uid) throw new Error(`常驻服务套接字目录归属异常：${directory}`);
    if ((stats.mode & 0o077) !== 0) await chmod(directory, 0o700);
  }
}

async function updateResidentStartupIdentity({ identityPath, targetBundleInfo, previousDesktop }) {
  const existing = await readRegularJsonIfExists(identityPath, PRIVATE_CONFIG_MAX_BYTES, "常驻助手启动身份");
  if (!existing || existing.version !== 1 || typeof existing.cwd !== "string" || !existing.env || typeof existing.env !== "object") {
    throw new Error("常驻助手启动身份文件无效，拒绝自动改写 resident/identity.json。");
  }
  const nextEnv = { ...existing.env };
  if (typeof nextEnv.RUNLOOM_NOTIFICATION_HELPER === "string") {
    nextEnv.RUNLOOM_NOTIFICATION_HELPER = await realpath(targetBundleInfo.notificationHelper);
  }
  let nextCwd = existing.cwd;
  if (previousDesktop) {
    const oldDesktop = resolve(previousDesktop);
    const oldRepoRoot = resolve(oldDesktop, "../..");
    const resolvedCwd = resolve(existing.cwd);
    if (resolvedCwd === oldDesktop) nextCwd = targetBundleInfo.desktop;
    else if (resolvedCwd === oldRepoRoot) nextCwd = targetBundleInfo.repoRoot;
  }
  await writePrivateFileAtomic(identityPath, JSON.stringify({ ...existing, cwd: nextCwd, env: nextEnv }));
}

async function stopRegisteredService({ runner, target, lockPath, labelText, isLockFree }) {
  const bootout = await runner("/bin/launchctl", ["bootout", target]);
  if (bootout.exitCode !== 0) {
    throw new Error(`停止${labelText}失败（launchctl bootout 退出码 ${String(bootout.exitCode)}），未强杀进程、保留原服务定义。`);
  }
  const deadline = Date.now() + SERVICE_STOP_TIMEOUT_MS;
  let current = await queryLaunchctlService(runner, target, labelText);
  let lockFree = !current.registered && await isLockFree(lockPath);
  while ((current.registered || !lockFree) && Date.now() < deadline) {
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
    current = await queryLaunchctlService(runner, target, labelText);
    lockFree = !current.registered && await isLockFree(lockPath);
  }
  if (current.registered || !lockFree) {
    throw new Error(`等待${labelText}平滑退出超时，拒绝强杀；请确认进程与文件锁释放后再试。`);
  }
}

export async function prepareDailyServiceReload({
  applicationHome,
  targetBundleInfo,
  previousDesktop,
  userHome = homedir(),
  launchAgentsDirectory = join(userHome, "Library/LaunchAgents"),
  uid = process.getuid?.() ?? 0,
  platform = process.platform,
  socketRoot,
  runner = defaultCommandRunner,
  isLockFree = defaultIsFlockFree,
  residentCommunicator = communicateWithResident,
}) {
  if (platform !== "darwin") throw new Error("常驻服务平滑重载目前仅支持 macOS launchd。");
  const paths = resolveDailyServicePaths({ applicationHome, userHome, launchAgentsDirectory, uid, platform, socketRoot });
  const residentStatus = await queryLaunchctlService(runner, paths.resident.target, "常驻助手服务");
  const workerStatus = await queryLaunchctlService(runner, paths.worker.target, "后台 task-worker 服务");

  await inspectHomeActivity({
    paths,
    residentRegistered: residentStatus.registered,
    residentRunning: residentStatus.running,
    workerRegistered: workerStatus.registered,
    isLockFree,
    residentCommunicator,
  });

  const residentSpec = residentStatus.registered
    ? await buildResidentReloadSpec({
        paths,
        currentArgs: await readRegisteredArguments(residentStatus, paths.resident.plistPath, "常驻助手服务"),
        targetBundleInfo,
      })
    : null;
  const workerSpec = workerStatus.registered
    ? await buildWorkerReloadSpec({
        paths,
        currentArgs: await readRegisteredArguments(workerStatus, paths.worker.plistPath, "后台 task-worker 服务"),
        targetBundleInfo,
      })
    : null;

  return {
    paths,
    residentRegistered: residentStatus.registered,
    workerRegistered: workerStatus.registered,
    async stopBeforeSwitch() {
      if (residentStatus.registered) {
        if (residentStatus.running) {
          await residentCommunicator({
            socketPath: paths.resident.socketPath,
            tokenPath: paths.resident.tokenPath,
            identityPath: paths.resident.identityPath,
            applicationHome: paths.applicationHome,
            mode: "stop",
          });
        }
        await stopRegisteredService({
          runner,
          target: paths.resident.target,
          lockPath: paths.resident.lockPath,
          labelText: "常驻助手服务",
          isLockFree,
        });
      }
      if (workerStatus.registered) {
        await stopRegisteredService({
          runner,
          target: paths.worker.target,
          lockPath: paths.worker.lockPath,
          labelText: "后台 task-worker 服务",
          isLockFree,
        });
      }
    },
    async startAfterSwitch() {
      const reloaded = [];
      if (residentSpec) {
        await ensurePrivateSocketDirs(paths.resident, paths.uid);
        await updateResidentStartupIdentity({
          identityPath: paths.resident.identityPath,
          targetBundleInfo,
          previousDesktop,
        });
        await writePrivateFileAtomic(paths.resident.plistPath, residentSpec.plist);
        const boot = await runner("/bin/launchctl", ["bootstrap", paths.domain, paths.resident.plistPath]);
        if (boot.exitCode !== 0) {
          throw new Error(`重新加载常驻助手服务失败（launchctl bootstrap 退出码 ${String(boot.exitCode)}）。`);
        }
        const after = await queryLaunchctlService(runner, paths.resident.target, "常驻助手服务");
        if (!after.registered || JSON.stringify(parseLaunchctlArguments(after.stdout)) !== JSON.stringify(residentSpec.args)) {
          throw new Error("常驻助手服务重载后状态或加载参数校验未通过。");
        }
        reloaded.push(paths.resident.label);
      }
      if (workerSpec) {
        await writePrivateFileAtomic(paths.worker.plistPath, workerSpec.plist);
        const boot = await runner("/bin/launchctl", ["bootstrap", paths.domain, paths.worker.plistPath]);
        if (boot.exitCode !== 0) {
          throw new Error(`重新加载后台 task-worker 服务失败（launchctl bootstrap 退出码 ${String(boot.exitCode)}）。`);
        }
        const after = await queryLaunchctlService(runner, paths.worker.target, "后台 task-worker 服务");
        if (!after.registered || JSON.stringify(parseLaunchctlArguments(after.stdout)) !== JSON.stringify(workerSpec.args)) {
          throw new Error("后台 task-worker 服务重载后状态或加载参数校验未通过。");
        }
        reloaded.push(paths.worker.label);
      }
      return reloaded;
    },
  };
}
