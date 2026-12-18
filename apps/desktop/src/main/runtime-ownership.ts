import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import {
  assertWorkerPathSafe,
  createTaskStore,
  createTaskWorkerService,
  parseTaskResultLink,
  readTaskWorkerHealth,
  resolveTuiModuleConfig,
  taskResultWorkspaceKey,
  writeDesktopFrontmost,
  type AutomationResult,
  type ServiceCommandRunner,
  type TaskAutomationHost,
  type TaskRecordV4,
} from "@serika/assistant";
import type {
  AppInfo,
  NotificationReadinessStatus,
  NotificationTestResult,
  ResidentServiceState,
  RssWorkerResponse,
} from "../shared/ui-contract.js";
import { resolveDesktopConfig } from "./desktop-config.js";
import { registerDesktopThread, selectDesktopThread } from "./desktop-identity.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { createResidentService, parseLaunchctlArguments, resolveResidentPaths } from "./resident-service.js";
import {
  RESIDENT_HOST_METHODS,
  ResidentClient,
  type RemoteRuntimeMethods,
  type ResidentPaths,
  type ResidentScope,
} from "./resident-transport.js";

export type { NotificationReadinessStatus, NotificationTestResult };

export interface FrontmostWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  on(event: "focus" | "blur" | "show" | "hide" | "minimize" | "restore", listener: () => void): void;
}

export function installDesktopFrontmostHint(
  window: FrontmostWindow,
  workspace: () => string | null,
  options: { schedule?: (run: () => void) => () => void } = {},
): { stop(): Promise<void>; settled(): Promise<void> } {
  let stopped = false;
  let hinted: string | null = null;
  let pending = Promise.resolve();
  const publish = (clear = false): Promise<void> => {
    pending = pending.catch(() => undefined).then(async () => {
      try {
        if (stopped && !clear) return;
        let root: string | null = null;
        try {
          root = workspace();
        } catch {
          root = null;
        }
        const focused = !clear && root !== null && !window.isDestroyed() && window.isVisible() && window.isFocused() && !window.isMinimized();
        if (hinted && hinted !== root) {
          const previous = hinted;
          await writeDesktopFrontmost(previous, false).catch(() => undefined);
          if (hinted === previous) hinted = null;
        }
        if (!root) return;
        if (!focused) {
          if (hinted === root) {
            await writeDesktopFrontmost(root, false);
            hinted = null;
          }
          return;
        }
        await writeDesktopFrontmost(root, true);
        hinted = root;
      } catch { /* advisory hint; write failure never rejects desktop process */ }
    });
    return pending;
  };
  const schedule = options.schedule ?? ((run: () => void) => {
    const timer = setInterval(run, 2_000);
    timer.unref?.();
    return () => clearInterval(timer);
  });
  const tracked = (clear = false) => void publish(clear).catch(() => undefined);
  const stopTimer = schedule(() => tracked());
  for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"] as const) {
    window.on(event, () => tracked());
  }
  tracked();
  return {
    settled: () => pending,
    stop() {
      stopped = true;
      stopTimer();
      return publish(true);
    },
  };
}

export async function configureBundledNotifications(options: {
  resourcesPath: string;
  desktopRoot: string;
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<void> {
  if ((options.platform ?? process.platform) !== "darwin") return;
  const root = options.packaged ? options.resourcesPath : join(options.desktopRoot, "dist/native");
  const executable = join(root, "Serika Notifications.app/Contents/MacOS/SerikaNotifications");
  try {
    await access(executable, constants.X_OK);
    options.env.RUNLOOM_NOTIFICATION_HELPER = await realpath(executable);
  } catch {
    throw new Error("Serika 原生通知组件缺失，请重新运行 pnpm install:local；无需安装 terminal-notifier。");
  }
}

export async function openTaskNotificationResult(
  link: string,
  workspaceRoot: string | null,
  getTask: (id: string) => Promise<AutomationResult<TaskRecordV4>>,
) {
  const route = parseTaskResultLink(link);
  if (!route || !workspaceRoot || route.workspaceKey !== taskResultWorkspaceKey(workspaceRoot)) {
    throw new Error("这条通知属于另一个工作区或链接无效；不会自动切换或读取它。");
  }
  const task = await getTask(route.taskId);
  if (!task.ok) throw new Error(`通知结果不可用：${task.error.code}`);
  return { taskId: route.taskId, workspaceRoot };
}

export async function openSystemNotificationSettings(
  openExternal: (url: string) => Promise<void>,
  platform: string = process.platform,
): Promise<{ ok: boolean; message: string }> {
  if (platform !== "darwin") return { ok: false, message: "请在操作系统的通知设置中允许 Serika 通知。" };
  try {
    await openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
    return { ok: true, message: "已请求打开系统通知设置，请亲自选择通知权限；这不会开启后台或重做任务。" };
  } catch {
    return { ok: false, message: "未能打开系统设置。请手动进入系统设置 → 通知 → Serika 通知。" };
  }
}

const runHelper: ServiceCommandRunner = (file, args) =>
  new Promise((resolveResult, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), args[0] === "-diagnose" ? 5_000 : 120_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(0, 4096);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(0, 4096);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      resolveResult({ exitCode, stdout, stderr });
    });
  });

export function createNotificationReadiness(options: {
  workspace: string | undefined;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runner?: ServiceCommandRunner;
}) {
  const runner = options.runner ?? runHelper;
  let testing = false;
  const unknown = (helperConfigured: boolean, message: string): NotificationReadinessStatus => ({
    helperConfigured,
    authorization: "unknown",
    message,
  });
  async function helper(): Promise<string> {
    if ((options.platform ?? process.platform) !== "darwin") throw new Error("UNSUPPORTED");
    const path = options.env.RUNLOOM_NOTIFICATION_HELPER;
    if (!path || !isAbsolute(path) || path.length > 4096 || /[\0\r\n]/.test(path)) throw new Error("NOT_CONFIGURED");
    const target = await realpath(path);
    if (options.workspace) {
      const workspace = await realpath(options.workspace);
      const requested = resolve(path);
      const configured = resolve(options.workspace);
      const within = (candidate: string, base: string) => candidate === base || candidate.startsWith(base + sep);
      if (within(target, workspace) || within(requested, workspace) || within(requested, configured)) {
        throw new Error("WORKSPACE_HELPER");
      }
    }
    if (!(await lstat(target)).isFile()) throw new Error("NOT_EXECUTABLE");
    await access(target, constants.X_OK);
    return target;
  }
  return {
    async status(): Promise<NotificationReadinessStatus> {
      if ((options.platform ?? process.platform) !== "darwin") return unknown(false, "系统通知目前仅支持 macOS。");
      if (!options.env.RUNLOOM_NOTIFICATION_HELPER) return unknown(false, "Serika 原生通知组件未就绪，请重新构建应用。");
      if (testing) return unknown(true, "正在发送测试通知；请先处理系统提示，再刷新权限状态。");
      try {
        const result = await runner(await helper(), ["-diagnose"]);
        const auth = /^\s*authorization\s+([^\r\n]+?)\s*$/m.exec(result.stdout)?.[1];
        if (auth === "authorized" && result.exitCode === 0) {
          return { helperConfigured: true, authorization: "authorized", message: "系统已允许通知；专注模式或系统通知设置仍可能隐藏弹窗。" };
        }
        if (auth === "not requested yet" && result.exitCode === 3) {
          return { helperConfigured: true, authorization: "not_requested", message: "尚未申请通知权限。发送一次测试通知，在 macOS 提示中自行选择允许。" };
        }
        if (auth === "denied" && result.exitCode === 3) {
          return { helperConfigured: true, authorization: "denied", message: "系统通知已被拒绝。请在系统设置 → 通知中允许「Serika 通知」，再刷新。" };
        }
        return unknown(true, "无法确认通知权限；请检查系统通知设置。不会把工具退出成功当作已授权。");
      } catch {
        return unknown(false, "Serika 原生通知组件不可用，请重新构建应用。不会执行工作区内的程序。");
      }
    },
    async test(): Promise<NotificationTestResult> {
      if (testing) return { ok: false, message: "测试通知正在发送，请勿重复点击。" };
      testing = true;
      try {
        const result = await runner(await helper(), ["-request-authorization", "-title", "Serika", "-message", "通知测试：看到此消息说明系统已显示通知。此测试不会执行任务。"]);
        if (result.exitCode === 0) return { ok: true, submitted: true, message: "测试通知已提交给系统。请亲眼确认是否出现；提交成功不代表已经看到。" };
        if (result.exitCode === 3) return { ok: false, message: "系统未允许通知，请处理 macOS 提示或系统设置后再刷新。" };
        return { ok: false, message: "未确认测试通知提交。请检查系统提示和通知中心；这不证明通知没有发送。" };
      } catch {
        return { ok: false, message: "Serika 原生通知组件不可用或提交未确认。请检查通知中心，不要盲目重复发送。" };
      } finally {
        testing = false;
      }
    },
  };
}

export function createDesktopRssWorker(options: {
  applicationHome: string;
  workspace: string | undefined;
  home: string;
  env: NodeJS.ProcessEnv;
  workerEntry: string;
  platform?: NodeJS.Platform;
  configPath?: string;
  todoist?: boolean;
  runner?: ServiceCommandRunner;
}) {
  let busy = false;
  async function loadedWorkerStart(running: boolean, stdout: string): Promise<string | null> {
    if (!running) return null;
    const health = await readTaskWorkerHealth(join(options.applicationHome, "data"), createTaskStore(join(options.applicationHome, "data/tasks.json")));
    const pid = Number(/^\s*pid\s*=\s*(\d+)\s*$/m.exec(stdout)?.[1]);
    return health.ownership === "held" && health.heartbeat?.pid === pid && health.heartbeat.stoppedAt === null ? health.heartbeat.startedAt : null;
  }

  async function service() {
    if ((options.platform ?? process.platform) !== "darwin") throw new Error("后台服务目前仅支持 macOS。");
    const nodePath = options.env.RUNLOOM_WORKER_NODE;
    const envFile = options.env.RUNLOOM_WORKER_ENV_FILE ?? options.env.RUNLOOM_ENV_FILE;
    if (!nodePath || !envFile || !isAbsolute(nodePath) || !isAbsolute(envFile)) {
      throw new Error("启用前请在主进程环境配置绝对路径 RUNLOOM_WORKER_NODE 和 RUNLOOM_WORKER_ENV_FILE（或 RUNLOOM_ENV_FILE）。不会把当前进程密钥复制到服务。");
    }
    const text = await readFile(envFile, "utf8");
    if (Buffer.byteLength(text) > 64 * 1024) throw new Error("后台环境文件超过 64 KiB。");
    const workerEnv = parseEnv(text);
    if (!workerEnv.RUNLOOM_MODEL?.trim()) throw new Error("后台环境文件必须显式写 RUNLOOM_MODEL；launchd 不继承桌面启动命令里的模型选择。");
    const todoistConfigured = options.todoist === true && !!workerEnv.TODOIST_API_TOKEN?.trim();
    const configuredHelper = options.env.RUNLOOM_NOTIFICATION_HELPER;
    if (configuredHelper !== undefined && !isAbsolute(configuredHelper)) throw new Error("RUNLOOM_NOTIFICATION_HELPER 必须是可信的绝对路径。");
    const notificationHelperPath = configuredHelper === undefined ? undefined : await realpath(configuredHelper);
    if (options.configPath !== undefined && !isAbsolute(options.configPath)) throw new Error("后台配置必须使用可信绝对路径。");
    const configPath = options.configPath === undefined ? undefined : resolve(options.configPath);
    if (configPath !== undefined) {
      try {
        await assertWorkerPathSafe(configPath);
      } catch (error) {
        if (error instanceof Error && error.message.includes("symlink")) {
          throw new Error("后台配置路径含符号链接；请使用工作区外的非符号链接配置。前台可读取此配置，但后台不会改写它的相对工作区含义或自动启用服务。");
        }
        throw error;
      }
      await realpath(configPath);
    }
    const trustedNodePath = await realpath(nodePath);
    const trustedEnvFile = await realpath(envFile);
    const expectedArguments = [
      trustedNodePath,
      `--env-file=${trustedEnvFile}`,
      resolve(options.workerEntry),
      "--home",
      resolve(options.applicationHome),
      ...(options.workspace ? ["--workspace", resolve(options.workspace)] : []),
      ...(configPath === undefined ? [] : ["--config", configPath]),
      "--notify",
      ...(notificationHelperPath === undefined ? [] : ["--notification-helper", notificationHelperPath]),
      ...(todoistConfigured ? ["--todoist"] : []),
      "--rss",
    ];
    return {
      todoistConfigured,
      notificationHelperPath,
      configPath,
      expectedArguments,
      worker: createTaskWorkerService({
        applicationHome: options.applicationHome,
        workspace: options.workspace,
        nodePath: trustedNodePath,
        envFile: trustedEnvFile,
        workerEntryPath: options.workerEntry,
        workingDirectory: dirname(dirname(dirname(dirname(options.workerEntry)))),
        launchAgentsDirectory: join(options.home, "Library/LaunchAgents"),
        uid: process.getuid!(),
        rss: true,
        notify: true,
        platform: options.platform ?? process.platform,
        ...(notificationHelperPath === undefined ? {} : { notificationHelperPath }),
        ...(configPath === undefined ? {} : { configPath }),
        todoist: todoistConfigured,
        ...(options.runner ? { runner: options.runner } : {}),
      }),
    };
  }

  async function query(action?: boolean): Promise<RssWorkerResponse> {
    if (busy) return { ok: false, message: "后台服务操作正在进行，请稍后刷新。" };
    busy = true;
    try {
      const { worker, notificationHelperPath, expectedArguments } = await service();
      const status = action === undefined ? await worker.status() : action ? await worker.enable() : await worker.disable();
      if (!status.registered && status.command.exitCode !== 113) throw new Error("无法确认后台服务状态，不代表服务未运行。");
      const loadedArgs = parseLaunchctlArguments(status.command.stdout);
      const setupReady = !status.registered || JSON.stringify(loadedArgs) === JSON.stringify(expectedArguments);
      if (action === true && status.registered && !setupReady) throw new Error("后台服务当前加载的参数与可信配置不一致，请显式停用后再启用；不会自动替换。");
      const args = status.command.stdout.split("\n").map((line) => line.trim());
      const helperIndex = args.indexOf("--notification-helper");
      const notifyEnabled = status.registered && /^\s*--notify\s*$/m.test(status.command.stdout);
      return {
        ok: true,
        registered: status.registered,
        running: status.running,
        processStartedAt: await loadedWorkerStart(status.running, status.command.stdout),
        rssEnabled: status.registered && /^\s*--rss\s*$/m.test(status.command.stdout),
        notifyEnabled,
        notificationRoutingEnabled: notifyEnabled && notificationHelperPath !== undefined && helperIndex >= 0 && args[helperIndex + 1] === notificationHelperPath,
        setupReady,
        ...(!setupReady ? { configurationMessage: "已注册的后台服务与当前可信配置不一致；请先停用再启用。安排可以保存，但暂不能依赖执行或通知，不会自动替换服务。" } : {}),
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "后台服务操作失败。" };
    } finally {
      busy = false;
    }
  }

  async function automationStatus(): Promise<Awaited<ReturnType<TaskAutomationHost["status"]>>> {
    try {
      const { worker, todoistConfigured, notificationHelperPath, configPath, expectedArguments } = await service();
      const status = await worker.status();
      if (!status.registered && status.command.exitCode !== 113) throw new Error("无法确认后台服务状态");
      const unavailable = (message: string) => ({ available: false, registered: true, running: status.running, todoistPlanningAvailable: false, message });
      if (status.registered && !/^\s*--notify\s*$/m.test(status.command.stdout)) {
        return unavailable("已有后台服务未配置通知；安排可以保存，但请显式停用并重新启用服务后再依赖通知。");
      }
      const args = parseLaunchctlArguments(status.command.stdout) ?? [];
      const configIndex = args.indexOf("--config");
      if (status.registered && configPath !== undefined && (configIndex < 0 || args[configIndex + 1] !== configPath)) {
        return unavailable("已有后台服务绑定的配置与当前工作区配置不一致；安排可保存但不会执行，请显式停用后重新启用。不会自动替换服务。");
      }
      const helperIndex = args.indexOf("--notification-helper");
      if (status.registered && notificationHelperPath && (helperIndex < 0 || args[helperIndex + 1] !== notificationHelperPath)) {
        return unavailable("已有后台服务没有通知点击路由；请显式停用后重新启用，不会自动替换。");
      }
      if (status.registered && JSON.stringify(args) !== JSON.stringify(expectedArguments)) {
        return unavailable("已有后台服务当前加载的 Node、执行入口、环境文件或 RSS/Todoist 开关与可信配置不一致；安排可以保存，请显式停用后重新启用。不会自动替换服务。");
      }
      const todoistPlanningAvailable = todoistConfigured && (!status.registered || args.includes("--todoist"));
      return {
        available: true,
        registered: status.registered,
        running: status.running,
        ready: (await loadedWorkerStart(status.running, status.command.stdout)) !== null,
        todoistPlanningAvailable,
        ...(options.todoist && !todoistPlanningAvailable ? { message: "已有服务未配置 Todoist；请在后台服务中显式停用后重新启用。" } : {}),
      };
    } catch (error) {
      return { available: false, registered: false, running: false, todoistPlanningAvailable: false, message: error instanceof Error ? error.message : "后台服务配置不可用" };
    }
  }

  return {
    status: () => query(),
    automationStatus,
    enableArrangement: async () => {
      const before = await automationStatus();
      if (!before.available) return { enabled: false, message: before.message ?? "后台服务不可用" };
      const result = await query(true);
      return result.ok
        ? { enabled: result.registered, ...(!result.registered ? { message: "安排已保存，但后台服务尚未注册" } : {}) }
        : { enabled: false, message: result.message };
    },
    setEnabled: async (enabled: unknown): Promise<RssWorkerResponse> => {
      if (typeof enabled !== "boolean") return { ok: false, message: "启用开关必须是布尔值。" };
      if (enabled) {
        const before = await automationStatus();
        if (!before.available) return { ok: false, message: before.message ?? "后台服务不可用。" };
      }
      return query(enabled);
    },
  };
}

const IDENTITY_KEYS = [
  "SERIKA_HOME",
  "RUNLOOM_CONFIG",
  "RUNLOOM_WORKSPACE",
  "RUNLOOM_THREAD",
  "RUNLOOM_TRANSCRIPTS",
  "RUNLOOM_DESKTOP_TEST",
  "RUNLOOM_MODEL",
  "RUNLOOM_NOTIFICATION_HELPER",
] as const;

export function retainResidentEnvironmentSource(env: NodeJS.ProcessEnv, execArgs: readonly string[]): void {
  const argument = execArgs.find((value) => value.startsWith("--env-file="));
  if (argument && !env.RUNLOOM_ENV_FILE) {
    const path = argument.slice("--env-file=".length);
    if (!isAbsolute(path)) throw new Error("常驻助手环境文件必须使用可信绝对路径");
    env.RUNLOOM_ENV_FILE = path;
  }
}

export interface ResidentStartup {
  version: 1;
  applicationHome: string;
  cwd: string;
  env: Record<string, string>;
}

export function residentStartup(applicationHome: string, cwd: string, env: NodeJS.ProcessEnv): ResidentStartup {
  if (!isAbsolute(applicationHome) || !isAbsolute(cwd)) throw new Error("助手启动身份必须使用绝对路径");
  return {
    version: 1,
    applicationHome,
    cwd,
    env: Object.fromEntries(IDENTITY_KEYS.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]!]]))),
  };
}

function validateStartup(value: unknown): ResidentStartup {
  const item = value as ResidentStartup;
  if (!item || item.version !== 1 || typeof item.applicationHome !== "string" || !isAbsolute(item.applicationHome) ||
    typeof item.cwd !== "string" || !isAbsolute(item.cwd) || !item.env || typeof item.env !== "object" ||
    Array.isArray(item.env) || Object.entries(item.env).some(([k, v]) => !IDENTITY_KEYS.includes(k as (typeof IDENTITY_KEYS)[number]) || typeof v !== "string")) {
    throw new Error("常驻助手启动身份无效，不会猜测或重建对话身份");
  }
  return item;
}

export async function readResidentStartup(path: string): Promise<ResidentStartup> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0 || info.size > 64 * 1024) {
    throw new Error("常驻助手启动身份权限或大小无效");
  }
  return validateStartup(JSON.parse(await readFile(path, "utf8")));
}

export async function saveResidentStartup(path: string, value: ResidentStartup, registered: boolean): Promise<void> {
  validateStartup(value);
  if (registered) {
    if (JSON.stringify(await readResidentStartup(path)) !== JSON.stringify(value)) {
      throw new Error("常驻助手使用另一份启动身份；请先停用，再从当前入口重新启用");
    }
    return;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

export interface RecoverySelection {
  version: 1;
  sourceConfigPath: string;
  sourceWorkspace: string;
  configPath: string;
  workspaceRoot: string;
  recoveryRoot: string;
}

async function readPrivateJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024 || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error("恢复入口权限或内容无效；未切换工作区");
    }
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function writePrivateJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    renamed = true;
    const directory = await open(resolve(path, ".."), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (renamed) throw new Error("恢复入口保存结果未确认，请核对后重新连接；不会重做任务", { cause: error });
    throw error;
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function validateRecoveryRoot(root: string): Promise<{ threads: string[]; originWorkspace: string }> {
  if (!isAbsolute(root) || (await realpath(root)) !== root) throw new Error("请选择可信的恢复目录，不允许符号链接");
  const info = await lstat(root);
  if (!info.isDirectory() || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid())) throw new Error("恢复目录权限无效");
  const marker = await readPrivateJson(join(root, "recovery.json"));
  if (marker.version !== 1 || marker.futureExecutionDisabled !== true || typeof marker.originWorkspace !== "string" ||
    !isAbsolute(marker.originWorkspace) || !Array.isArray(marker.threads) || marker.threads.length > 100 ||
    marker.threads.some((id: unknown) => typeof id !== "string" || !id || id.length > 256) || new Set(marker.threads).size !== marker.threads.length) {
    throw new Error("恢复目录清单无效");
  }
  for (const child of ["data", "workspace", "transcripts"]) {
    if ((await realpath(join(root, child))) !== join(root, child)) throw new Error("恢复数据路径含符号链接");
  }
  return marker;
}

export async function readRecoverySelection(applicationHome: string, sourceConfigPath: string): Promise<RecoverySelection | null> {
  let selection: RecoverySelection;
  try {
    selection = await readPrivateJson(join(applicationHome, "desktop", "recovery-selection.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if ((selection as unknown as { version?: unknown; inactive?: unknown }).version === 1 && (selection as unknown as { inactive?: unknown }).inactive === true) {
    return null;
  }
  if (!selection || selection.version !== 1 ||
    [selection.sourceConfigPath, selection.sourceWorkspace, selection.configPath, selection.workspaceRoot, selection.recoveryRoot].some((p) => typeof p !== "string" || !isAbsolute(p)) ||
    selection.configPath !== join(selection.recoveryRoot, "recovery-config.json") || selection.workspaceRoot !== join(selection.recoveryRoot, "workspace")) {
    throw new Error("恢复入口无效；不会悄悄生成新对话");
  }
  if (selection.sourceConfigPath !== sourceConfigPath) return null;
  await validateRecoveryRoot(selection.recoveryRoot);
  const config = await readPrivateJson(selection.configPath);
  if ((config.projectDirectory ?? config.authorizedDirectories?.[0]?.path) !== selection.workspaceRoot) {
    throw new Error("恢复配置工作区不匹配；未混合数据");
  }
  return selection;
}

export async function saveRecoverySelection(applicationHome: string, selection: RecoverySelection | null) {
  await mkdir(join(applicationHome, "desktop"), { recursive: true });
  await writePrivateJson(join(applicationHome, "desktop", "recovery-selection.json"), selection ?? { version: 1, inactive: true });
}

export async function prepareRecoveryProfile(options: {
  root: string;
  applicationHome: string;
  cwd: string;
  sourceConfigPath: string;
  sourceWorkspace: string;
}) {
  const marker = await validateRecoveryRoot(options.root);
  const configPath = join(options.root, "recovery-config.json");
  const workspaceRoot = join(options.root, "workspace");
  try {
    const existing = await readPrivateJson(configPath);
    if ((existing.projectDirectory ?? existing.authorizedDirectories?.[0]?.path) !== workspaceRoot) throw new Error("已有恢复配置归属不匹配");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writePrivateJson(configPath, {
      version: 2,
      projectDirectory: workspaceRoot,
      authorizedDirectories: [{ path: workspaceRoot, access: "readwrite" }],
      modules: {
        "read-file": { enabled: true },
        memory: { enabled: true, autoConsolidate: false },
        shell: { enabled: false },
        task: { enabled: true },
        checkpoint: { enabled: true },
        pomodoro: { enabled: true },
      },
    });
  }
  const scope = { applicationHome: options.root, cwd: options.cwd, configPath, workspaceRoot };
  for (const threadId of marker.threads) {
    await registerDesktopThread(scope, { threadId, transcriptDirectory: join(options.root, "transcripts") });
  }
  if (marker.threads[0]) await selectDesktopThread(scope, marker.threads[0]);
  return {
    version: 1 as const,
    sourceConfigPath: options.sourceConfigPath,
    sourceWorkspace: options.sourceWorkspace,
    configPath,
    workspaceRoot,
    recoveryRoot: options.root,
  };
}

type Runtime = DesktopRuntime | (ResidentClient & RemoteRuntimeMethods);
type Options = Parameters<typeof DesktopRuntime.create>[0] & {
  home: string;
  hostEntry: string;
  serviceFactory?: typeof createResidentService;
};

export interface RuntimeOwnership extends RemoteRuntimeMethods {}

export class RuntimeOwnership {
  #host: Runtime | undefined;
  #lastInfo?: AppInfo;
  #error: string | undefined;
  #switching = false;
  #transition: Promise<void> | undefined;
  #service: ReturnType<typeof createResidentService>;
  #paths: ResidentPaths;
  #scope: ResidentScope;
  #startup: ResidentStartup;
  #sourceOptions!: Options;
  #recovery: RecoverySelection | null = null;
  #restartRequired = false;

  private constructor(private options: Options, scope: ResidentScope, workspace: string | null) {
    this.#scope = scope;
    const paths = resolveResidentPaths(scope.applicationHome);
    this.#paths = { directory: paths.stateDirectory, token: join(paths.stateDirectory, "auth-token"), socket: paths.socketPath };
    this.#startup = residentStartup(options.applicationHome, options.cwd, { ...options.env, RUNLOOM_CONFIG: scope.configPath });
    this.#service = (options.serviceFactory ?? createResidentService)({
      home: options.home,
      applicationHome: scope.applicationHome,
      ...(workspace ? { workspace } : {}),
      hostEntry: options.hostEntry,
      identityPath: paths.identityPath,
      env: options.env,
    });
    for (const method of RESIDENT_HOST_METHODS) {
      if (method === "retryConnection") continue;
      Object.defineProperty(this, method, {
        value: (...args: unknown[]) => (Reflect.get(this.#active(), method) as (...a: unknown[]) => unknown).apply(this.#active(), args),
      });
    }
  }

  static async create(sourceOptions: Options, ignoreRecoverySelection = false): Promise<RuntimeOwnership> {
    const sourceConfigPath = resolve(sourceOptions.cwd, sourceOptions.env.RUNLOOM_CONFIG?.trim() || join(sourceOptions.applicationHome, "config.json"));
    const explicit = [sourceOptions.env.RUNLOOM_WORKSPACE, sourceOptions.env.RUNLOOM_THREAD, sourceOptions.env.RUNLOOM_TRANSCRIPTS].some((v) => v?.trim());
    const recovery = ignoreRecoverySelection || explicit ? null : await readRecoverySelection(sourceOptions.applicationHome, sourceConfigPath);
    const options = recovery
      ? { ...sourceOptions, applicationHome: recovery.recoveryRoot, env: { ...sourceOptions.env, RUNLOOM_CONFIG: recovery.configPath, RUNLOOM_WORKSPACE: undefined, RUNLOOM_THREAD: undefined, RUNLOOM_TRANSCRIPTS: undefined } }
      : sourceOptions;
    const selected = await resolveDesktopConfig(options);
    const config = await resolveTuiModuleConfig({ dataDirectory: join(options.applicationHome, "data"), configPath: selected.configPath }, { cwd: options.cwd });
    if (!config.configPath) throw new Error("桌面助手需要固定的工作区与配置");
    const owner = new RuntimeOwnership(options, { applicationHome: options.applicationHome, configPath: config.configPath }, config.workspaceRoot);
    owner.#sourceOptions = sourceOptions;
    owner.#recovery = recovery;
    const state = await owner.#service.status();
    if (!state.ok && process.platform === "darwin") throw new Error(state.message ?? "无法确认助手宿主状态，不会启动第二个执行宿主");
    if (state.registered) {
      if (!state.compatible) throw new Error(state.message ?? "常驻助手配置不匹配");
      await saveResidentStartup(owner.#service.paths.identityPath, owner.#startup, true);
      owner.#host = await owner.#connect();
    } else {
      await saveResidentStartup(owner.#service.paths.identityPath, owner.#startup, false);
      owner.#host = await DesktopRuntime.create(options);
    }
    owner.#lastInfo = owner.#host.info();
    return owner;
  }

  get applicationHome() {
    return this.options.applicationHome;
  }

  get current() {
    if (this.#switching || !this.#host || this.#error) throw new Error(this.#error ?? "正在切换助手宿主，请稍候");
    return this.#host.current;
  }

  async snapshot() {
    const active = this.#active();
    if (active instanceof ResidentClient) await active.refresh();
    if (active !== this.#active()) throw new Error("助手宿主已切换，请重新读取状态");
    return active.current.snapshot();
  }

  info(): AppInfo {
    const info = this.#host?.info() ?? this.#lastInfo;
    if (!info) throw new Error("助手尚未启动");
    const visible = {
      ...info,
      ...(info.build ? { build: { ...info.build, host: this.#host instanceof ResidentClient ? ("resident" as const) : ("desktop" as const) } } : {}),
      ...(this.#recovery ? { recoveryWorkspace: { originalWorkspace: this.#recovery.sourceWorkspace } } : {}),
    };
    return this.#error ? { ...visible, runtimeRecovery: { state: "failed", message: this.#error } } : visible;
  }

  #active() {
    if (this.#switching || !this.#host || this.#error) throw new Error(this.#error ?? "助手宿主暂不可用");
    return this.#host;
  }

  async #withSwitch<T>(notifyOnExit: boolean, fn: () => Promise<T>): Promise<T> {
    this.#switching = true;
    let finish!: () => void;
    this.#transition = new Promise((r) => {
      finish = r;
    });
    try {
      return await fn();
    } finally {
      this.#switching = false;
      finish();
      this.#transition = undefined;
      if (notifyOnExit) this.options.send({ type: "identity-changed", info: this.info(), reason: "modules" });
    }
  }

  async activateRecovery(root: string | null) {
    const host = this.#active();
    if ([this.#sourceOptions.env.RUNLOOM_WORKSPACE, this.#sourceOptions.env.RUNLOOM_THREAD, this.#sourceOptions.env.RUNLOOM_TRANSCRIPTS].some((v) => v?.trim())) {
      throw new Error("当前入口显式指定了工作区或对话；请从正常日用入口打开后再接回恢复副本，不会覆盖显式身份");
    }
    if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行、整理和确认结束，再切换恢复工作区");
    return this.#withSwitch(true, async () => {
      let next: RuntimeOwnership | undefined;
      let stopped = false;
      try {
        if (host instanceof ResidentClient || (await this.#service.status()).registered) {
          throw new Error("请先显式关闭常驻助手，再切换恢复工作区；不会留下两份主执行宿主");
        }
        if ((await host.getLifecycleStatus()).pomodoroRunning) throw new Error("请先结束番茄钟，再切换恢复工作区；不会丢失计时");
        const sourceConfigPath = resolve(this.#sourceOptions.cwd, this.#sourceOptions.env.RUNLOOM_CONFIG?.trim() || join(this.#sourceOptions.applicationHome, "config.json"));
        const selection = root === null
          ? null
          : await prepareRecoveryProfile({
              root,
              applicationHome: this.options.applicationHome,
              cwd: this.options.cwd,
              sourceConfigPath,
              sourceWorkspace: this.#recovery?.sourceWorkspace ?? this.info().workspaceRoot ?? this.#scope.applicationHome,
            });
        const nextOptions = selection
          ? { ...this.#sourceOptions, applicationHome: selection.recoveryRoot, env: { ...this.#sourceOptions.env, RUNLOOM_CONFIG: selection.configPath, RUNLOOM_THREAD: undefined, RUNLOOM_TRANSCRIPTS: undefined, RUNLOOM_WORKSPACE: undefined } }
          : this.#sourceOptions;
        next = await RuntimeOwnership.create(nextOptions, true);
        if (selection && !(await next.current.listMemories()).ok) throw new Error("恢复副本的记忆无法读取；原工作区未切换，请核对备份");
        this.#lastInfo = this.info();
        stopped = true;
        this.#host = undefined;
        await host.shutdown();
        await saveRecoverySelection(this.#sourceOptions.applicationHome, selection);
        this.#host = next.#host;
        next.#host = undefined;
        this.options = next.options;
        this.#scope = next.#scope;
        this.#paths = next.#paths;
        this.#service = next.#service;
        this.#startup = next.#startup;
        this.#recovery = selection;
        this.#error = undefined;
      } catch (error) {
        if (stopped) {
          this.#host = undefined;
          this.#restartRequired = true;
          this.#error = "恢复入口切换未确认，请退出重开核对已保存的工作区；不会重做旧任务。";
        }
        await next?.shutdown();
        throw error;
      }
    });
  }

  async #connect() {
    const deadline = Date.now() + 10_000;
    do {
      try {
        return await ResidentClient.connect({
          paths: this.#paths,
          scope: this.#scope,
          send: (m) => this.options.send(m.type === "identity-changed" && m.info.build ? { ...m, info: { ...m.info, build: { ...m.info.build, host: "resident" } } } : m),
        });
      } catch {
        if (Date.now() >= deadline) throw new Error("常驻助手已启用，但连接尚未恢复；请重新连接，不会另开执行宿主");
      }
      await new Promise((r) => setTimeout(r, 250));
    } while (true);
  }

  async residentStatus(): Promise<ResidentServiceState> {
    return this.#service.status();
  }

  async setResidentEnabled(enabled: unknown): Promise<ResidentServiceState> {
    if (typeof enabled !== "boolean") throw new Error("常驻模式参数无效");
    const host = this.#active();
    this.#lastInfo = host.info();
    return this.#withSwitch(true, async () => {
      try {
        if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行、整理或确认结束，再切换常驻模式");
        if ((await host.getLifecycleStatus()).pomodoroRunning) throw new Error("请先结束番茄钟，再切换常驻模式；不会悄悄重置计时");
        this.options.send({ type: "state", state: { kind: "command", name: "resident-switch" } });
        const before = await this.#service.status();
        if (!before.ok) throw new Error(before.message ?? "无法确认常驻助手状态");
        if (enabled) {
          await saveResidentStartup(this.#service.paths.identityPath, this.#startup, before.registered);
          if (host instanceof ResidentClient) return before;
          if (before.registered) throw new Error("已有助手宿主，请先核对连接，不会接管当前执行");
          this.#host = undefined;
          await host.shutdown();
          const state = await this.#service.enable();
          if (!state.ok || !state.registered || !state.compatible) throw new Error(state.message ?? "常驻助手未能启用");
          this.#host = await this.#connect();
        } else {
          if (host instanceof ResidentClient) {
            this.#host = undefined;
            try {
              await host.requestStop();
            } finally {
              host.detach();
            }
          } else if (!before.registered) {
            return before;
          } else {
            throw new Error("已有另一份助手宿主，不会在当前入口强制停止它");
          }
          const state = await this.#service.disable();
          if (!state.ok || state.registered) throw new Error(state.message ?? "尚未确认助手服务已停止");
          this.#host = await DesktopRuntime.create(this.options);
        }
        this.#error = undefined;
        return await this.#service.status();
      } catch (error) {
        if (!this.#host) {
          const status = await this.#service.status();
          if (status.ok && !status.registered) {
            try {
              this.#host = await DesktopRuntime.create(this.options);
            } catch { /* retain explicit unavailable state */ }
          }
          if (!this.#host) this.#error = "助手连接未恢复。请重新连接；不会自动重做任务，也不会启动第二个宿主。";
        }
        throw error;
      }
    });
  }

  async retryConnection() {
    if (this.#switching) throw new Error("正在切换宿主，请稍候");
    if (this.#restartRequired) throw new Error(this.#error);
    return this.#withSwitch(false, async () => {
      if (this.#host instanceof ResidentClient) {
        await this.#host.reconnect();
        await this.#host.retryConnection();
      } else if (this.#error || !this.#host) {
        const state = await this.#service.status();
        if (!state.ok) throw new Error(state.message ?? "无法确认助手宿主状态");
        if (state.registered) {
          if (!state.compatible) throw new Error(state.message ?? "常驻助手身份不匹配");
          await saveResidentStartup(this.#service.paths.identityPath, this.#startup, true);
          this.#host = await this.#connect();
        } else {
          this.#host = await DesktopRuntime.create(this.options);
        }
      } else {
        await this.#host.retryConnection();
      }
      this.#error = undefined;
      this.options.send({ type: "identity-changed", info: this.info(), reason: "modules" });
    });
  }

  async shutdown() {
    await this.#transition;
    if (this.#host instanceof ResidentClient) this.#host.detach();
    else await this.#host?.shutdown();
  }
}
