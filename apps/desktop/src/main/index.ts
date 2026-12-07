import { ComputerDriverUnavailableError } from "@serika/assistant";
import { disableUnavailableComputer } from "./computer-connection.js";
import { createDesktopSmokeModel } from "./smoke-model.js";
import { resolveApplicationHome, assertExperimentalDataPaths } from "@serika/assistant";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { userDataPathFromEnv } from "./user-data-path.js";
import { app, BrowserWindow, ipcMain as rawIpcMain, Notification, shell, dialog } from "electron";
import { rendererUrlArgument } from "../shared/renderer-origin.js";
import { createTrustedIpcMain, installWindowNavigationGuards, isDevRendererServerAllowed, resolveAllowedRendererTarget, type AllowedRendererTarget } from "./renderer-security.js";
import { createDemoModel, readTuiModuleConfig, resolveAssistantModel } from "@serika/assistant";
import { isDesktopTestMock } from "./desktop-config.js";
import { IPC, type MainToRenderer } from "../shared/ui-contract.js";
import { moduleNotificationCopy } from "../shared/human-title.js";
import { RuntimeOwnership } from "./runtime-ownership.js";
import { registerForwardedIpc } from "./ipc-forwards.js";
import { restoreBackup, previewBackup } from "./backup.js";
import type { RestoreResult } from "../shared/backup.js";
import { ConversationDraftStore } from "./conversation-draft-store.js";
import { ConversationDraftSession } from "./conversation-draft-session.js";
import { installHideOnClose, installTray } from "./tray.js";
import { loadDesktopEnvironment, safeStartupError } from "./desktop-env.js";
import { createDesktopRssWorker } from "./rss-worker-service.js";
import { createNotificationReadiness, openSystemNotificationSettings } from "./notification-readiness.js";
import { configureBundledNotifications } from "./bundled-notifications.js";
import { parseTaskResultLink } from "@serika/assistant";
import { openTaskNotificationResult } from "./task-notification-route.js";
import { installDesktopFrontmostHint } from "./desktop-frontmost-hint.js";
// Native icons need true transparent corners and optical padding. The avatar
// stays full-size in the renderer; do not use its opaque square in the Dock.
import appIconPath from "../../resources/serika-dock.png?asset";

const here = fileURLToPath(new URL(".", import.meta.url));
let pendingTaskResultLink: string | null = null;
let taskResultAvailable: (() => void) | undefined;
// macOS can deliver an open-url before app.whenReady and before React mounts.
app.on("open-url", (event, url) => {
  if (parseTaskResultLink(url) === null) return;
  event.preventDefault();
  pendingTaskResultLink = url;
  taskResultAvailable?.();
});

/**
 * The desktop shell reads the same inputs the TUI takes on its command line,
 * but from environment variables so `electron-vite dev` needs no argv plumbing:
 *
 *   RUNLOOM_MODEL        mock | deepseek | minimax-m3 | command-code
 *   RUNLOOM_ENV_FILE     explicit absolute path to main-process credentials/config
 *   RUNLOOM_CONFIG       path to the TUI --config JSON (must be outside the workspace)
 *   RUNLOOM_WORKSPACE    used only when generating H/config.json
 *   RUNLOOM_TRANSCRIPTS  explicit transcript directory override
 *   RUNLOOM_THREAD       explicit thread id override
 *   RUNLOOM_USER_DATA    absolute Electron userData directory; applied before ready
 * Omitted identity fields use H/desktop startup preferences.
 */

const homeFlags = process.argv.flatMap((value, index) => value === "--home" ? [process.argv[index + 1]] : []);
if (homeFlags.length > 1 || homeFlags.some(value => !value || value.startsWith("--"))) throw new Error("--home requires one directory");
const applicationHome = resolveApplicationHome({ home: homeFlags[0], env: process.env, cwd: process.cwd(), userHome: process.env.RUNLOOM_DESKTOP_TEST === "1" ? process.env.HOME : app.getPath("home") });
const userDataPath = userDataPathFromEnv(process.env) ?? join(applicationHome, "cache", "electron");
assertExperimentalDataPaths([userDataPath]);
app.setPath("userData", userDataPath);
if (process.env.RUNLOOM_DESKTOP_TEST === "1" && process.env.HOME) app.setPath("home", process.env.HOME);
app.setName("Serika");

function createWindow(rendererTarget: AllowedRendererTarget): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 320,
    minHeight: 480,
    title: process.env.RUNLOOM_DESKTOP_TEST === "1" ? "Serika · 隔离测试" : "Serika",
    icon: appIconPath,
    // Keep macOS traffic lights native; close still uses installHideOnClose.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 20 } }
      : { frame: false }),
    transparent: false,
    backgroundColor: "#F9EFEB",
    hasShadow: true,
    show: false,
    webPreferences: {
      preload: join(here, "../preload/index.cjs"),
      additionalArguments: [rendererUrlArgument(rendererTarget.allowedUrl)],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.once("ready-to-show", () => window.show());
  // Keep the native test identity visible; the HTML title must not erase it.
  window.on("page-title-updated", event => event.preventDefault());
  installWindowNavigationGuards(window.webContents, rendererTarget.allowedUrl);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  if (rendererTarget.kind === "url") {
    void window.loadURL(rendererTarget.url);
  } else {
    void window.loadFile(rendererTarget.filePath);
  }
  return window;
}

function notifyIfHidden(window: BrowserWindow, message: MainToRenderer): void {
  if (message.type !== "module-notification") return;
  // Same text the old `[module:id] message` parser produced: the message without surrounding whitespace.
  const notification = { moduleId: message.moduleId, message: message.message.trim() };
  if (window.isVisible() && window.isFocused()) return;
  if (!Notification.isSupported()) return;
  const copy = moduleNotificationCopy(notification.moduleId, notification.message);
  const shown = new Notification({ title: copy.title, body: copy.body });
  shown.on("click", () => {
    window.show();
    window.focus();
  });
  shown.show();
}

async function main(): Promise<void> {
  let activeWindow: BrowserWindow | undefined;
  app.on("second-instance", (_event, argv) => {
    const link = argv.find(value => parseTaskResultLink(value) !== null);
    if (link) { pendingTaskResultLink = link; taskResultAvailable?.(); }
    if (activeWindow === undefined || activeWindow.isDestroyed()) return;
    if (activeWindow.isMinimized()) activeWindow.restore();
    activeWindow.show();
    activeWindow.focus();
  });
  await app.whenReady();
  if (process.platform === "darwin") app.dock?.setIcon(appIconPath);
  let quitting = false;
  let shuttingDown = false;
  const rendererTarget = resolveAllowedRendererTarget({
    allowDevServerUrl: isDevRendererServerAllowed({
      isViteDevBuild: import.meta.env.DEV,
      isPackaged: app.isPackaged,
      env: process.env,
    }),
    envRendererUrl: process.env["ELECTRON_RENDERER_URL"],
    rendererHtmlPath: join(here, "../renderer/index.html"),
  });
  const window = createWindow(rendererTarget);
  const ipcMain = createTrustedIpcMain(rawIpcMain, {
    allowedRendererUrl: rendererTarget.allowedUrl,
    expectedSender: window.webContents,
  });
  activeWindow = window;
  const send = (message: MainToRenderer): void => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC.message, message);
    notifyIfHidden(window, message);
  };
  taskResultAvailable = () => {
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    send({ type: "task-result-available" });
  };

  const quit = (): void => {
    quitting = true;
    app.quit();
  };
  const tray = installTray(window, quit);
  installHideOnClose(window, () => quitting);
  ipcMain.handle(IPC.hide, () => {
    window.hide();
  });

  let host!: RuntimeOwnership;
  let frontmostHint: ReturnType<typeof installDesktopFrontmostHint> | undefined;
  // Renderer can load before disk/config initialization finishes. Keep info waiting
  // for the actual result rather than returning a misleading "no IPC handler" error.
  let resolveStartup!: () => void;
  let rejectStartup!: (error: Error) => void;
  const startup = new Promise<void>((resolve, reject) => { resolveStartup = resolve; rejectStartup = reject; });
  void startup.catch(() => undefined);
  ipcMain.handle(IPC.info, async () => { await startup; return host.info(); });
  ipcMain.handle(IPC.taskResultOpen, async () => {
    await startup;
    const link = pendingTaskResultLink;
    pendingTaskResultLink = null;
    if (link === null) return null;
    return openTaskNotificationResult(link, host.applicationHome, id => host.current.getScheduledTask(id));
  });
  try {
    await loadDesktopEnvironment();
    await configureBundledNotifications({ resourcesPath: process.resourcesPath, desktopRoot: join(here, "../.."), packaged: app.isPackaged, env: process.env });
    const initialConfigPath = resolve(process.cwd(), process.env.RUNLOOM_CONFIG?.trim() || join(applicationHome, "config.json"));
    const initialConfig = await readTuiModuleConfig(initialConfigPath).catch(() => undefined);
    const { modelAlias, model, modelId } = resolveAssistantModel(
      process.env.RUNLOOM_DESKTOP_TEST === "1" ? createDesktopSmokeModel : createDemoModel,
      process.env,
      { ...(initialConfig?.models ? { models: initialConfig.models } : {}), useMock: isDesktopTestMock(process.env) },
    );
    const taskWorkerFor = (workspace: string, configPath?: string) => createDesktopRssWorker({ applicationHome: host?.applicationHome ?? applicationHome, workspace, ...(configPath ? { configPath } : {}), home: app.getPath("home"), env: process.env,
      workerEntry: fileURLToPath(import.meta.resolve("@serika/assistant/task-worker-entry")),
      todoist: !!process.env.TODOIST_API_TOKEN?.trim() });
    host = await RuntimeOwnership.create({
      env: process.env, applicationHome, cwd: process.cwd(),
      home: app.getPath("home"), hostEntry: join(here, "resident-entry.js"),
      modelAlias, model, modelId, send,
      taskAutomation: { status: (workspace, configPath) => taskWorkerFor(workspace, configPath).automationStatus(), enable: (workspace, configPath) => taskWorkerFor(workspace, configPath).enableArrangement() },
    });
    frontmostHint = installDesktopFrontmostHint(window, () => join(host.applicationHome, "data"));
    const rssWorker = () => createDesktopRssWorker({ applicationHome: host?.applicationHome ?? applicationHome, workspace: host.info().workspaceRoot ?? undefined, ...(host.info().configPath ? { configPath: host.info().configPath! } : {}), home: app.getPath("home"), env: process.env,
      workerEntry: fileURLToPath(import.meta.resolve("@serika/assistant/task-worker-entry")), todoist: !!process.env.TODOIST_API_TOKEN?.trim() });
    ipcMain.handle(IPC.rssWorkerStatus, () => rssWorker().status());
    ipcMain.handle(IPC.rssWorkerEnabled, (_event, enabled: unknown) => rssWorker().setEnabled(enabled));
    const notificationScopes = new Map<string, ReturnType<typeof createNotificationReadiness>>();
    const notifications = () => { const workspace = host.applicationHome, key = workspace;
      if (!notificationScopes.has(key)) notificationScopes.set(key, createNotificationReadiness({ workspace, env: process.env }));
      return notificationScopes.get(key)!; };
    ipcMain.handle(IPC.notificationStatus, () => notifications().status());
    ipcMain.handle(IPC.notificationTest, () => notifications().test());
    ipcMain.handle(IPC.notificationSettings, () => openSystemNotificationSettings(url => shell.openExternal(url)));
  } catch (error) {
    let startupError = error;
    if (error instanceof ComputerDriverUnavailableError) {
      try {
        const recovered = await disableUnavailableComputer({ configPath: error.configPath, cwd: process.cwd(), confirm: async () => {
          const choice = await dialog.showMessageBox(window, { type: "warning", title: "电脑控制驱动不可用", message: "配置的驱动程序失踪或无法访问。", detail: "可以退出后恢复驱动，或停用电脑控制并重新启动。停用不会安装驱动、启动服务、授予权限或重做任务。", buttons: ["保留配置，手动恢复驱动", "停用电脑控制并重新启动"], defaultId: 0, cancelId: 0 });
          return choice.response === 1;
        } });
        if (recovered) { app.relaunch(); app.exit(0); return; }
      } catch (recoveryError) { startupError = recoveryError; }
    }
    const message = safeStartupError(startupError, process.env);
    rejectStartup(new Error(message));
    const report = (): void => send({ type: "error", message });
    if (window.webContents.isLoading()) window.webContents.once("did-finish-load", report);
    else report();
    app.on("before-quit", () => { quitting = true; tray.dispose(); });
    return;
  }

  let drafts = new ConversationDraftSession(host, new ConversationDraftStore(join(host.applicationHome, "desktop")));
  // Plain method forwards (see shared/ipc-forwards.ts); registered only after the runtime owner exists.
  registerForwardedIpc(ipcMain, host);
  ipcMain.handle(IPC.draftLoad, (_event, scope) => drafts.load(scope));
  ipcMain.handle(IPC.draftSave, (_event, scope, draft) => drafts.save(scope, draft));
  ipcMain.handle(IPC.taskDraftSave, (_event, scope, update) => drafts.saveTask(scope, update));
  ipcMain.handle(IPC.steerAcknowledge, (_event, scope, id) => drafts.acknowledge(scope, id));
  ipcMain.handle(IPC.steerRelease, (_event, scope, id) => drafts.release(scope, id));
  ipcMain.handle(IPC.pickDirectory, async (_event, raw: unknown) => {
    const options = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as { title?: unknown; defaultPath?: unknown } : {};
    const title = typeof options.title === "string" && options.title.trim() ? options.title.trim().slice(0, 120) : "选择文件夹";
    const defaultPath = typeof options.defaultPath === "string" && isAbsolute(options.defaultPath.trim()) ? options.defaultPath.trim() : undefined;
    const selected = await dialog.showOpenDialog(window, { title, properties: ["openDirectory"], ...(defaultPath ? { defaultPath } : {}) });
    return selected.canceled || !selected.filePaths[0] ? null : selected.filePaths[0];
  });
  ipcMain.handle(IPC.backupData, async () => {
    if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行或整理结束，再备份");
    const selected = await dialog.showSaveDialog(window, { title: "备份 Serika 数据", defaultPath: `Serika-${new Date().toISOString().replace(/[:.]/g, "-")}.serika-backup`, filters: [{ name: "Serika 数据备份", extensions: ["serika-backup"] }] });
    if (selected.canceled || !selected.filePath) return null;
    return host.exportBackup(selected.filePath);
  });
  let restoreSelection: { id: string; source: string; fingerprint: string; expires: number; scope: string | null; result?: RestoreResult } | undefined;
  let restoreWorking = false;
  ipcMain.handle(IPC.previewRestoreData, async () => {
    if (restoreWorking) throw new Error("正在处理恢复，请稍候");
    if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行结束，再恢复副本");
    restoreWorking = true;
    const scope = host.info().workspaceRoot;
    try {
    const selected = await dialog.showOpenDialog(window, { title: "选择 Serika 备份", properties: ["openFile"], filters: [{ name: "Serika 数据备份", extensions: ["serika-backup"] }] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    const preview = await previewBackup(selected.filePaths[0]);
    if (scope !== host.info().workspaceRoot || host.current.snapshot().state.kind !== "idle") throw new Error("工作区或执行状态已改变，请重新选择备份");
    const id = randomUUID();
    restoreSelection = { id, source: selected.filePaths[0], fingerprint: preview.fingerprint, expires: Date.now() + 30 * 60_000, scope };
    const { fingerprint: _fingerprint, ...display } = preview;
    return { ...display, id };
    } finally { restoreWorking = false; }
  });
  ipcMain.handle(IPC.restoreData, async (_event, id: unknown) => {
    if (restoreWorking) throw new Error("正在处理恢复，请稍候");
    const selection = restoreSelection;
    if (typeof id !== "string" || selection?.id !== id || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot) throw new Error("请先选择备份并核对预览，过期或切换工作区后需重新选择");
    if (selection.result) throw new Error("此备份已恢复；可直接接回，不会重复创建目录");
    if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行结束，再恢复副本");
    restoreWorking = true;
    try {
    const location = await dialog.showOpenDialog(window, { title: "选择恢复副本的保存位置（不会覆盖日用数据）", properties: ["openDirectory", "createDirectory"] });
    if (location.canceled || !location.filePaths[0]) return null;
    if (restoreSelection !== selection || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot) throw new Error("恢复预览已过期或工作区改变，请重新选择");
    if (host.current.snapshot().state.kind !== "idle") throw new Error("助手已开始执行；恢复未开始，请稍后重试");
    const restored = await restoreBackup(selection.source, location.filePaths[0], selection.fingerprint);
    selection.result = restored;
    shell.showItemInFolder(restored.path); return restored;
    } finally { restoreWorking = false; }
  });
  ipcMain.handle(IPC.activateRestoreData, async (_event, id: unknown) => {
    if (restoreWorking) throw new Error("正在处理恢复，请稍候");
    const selection = restoreSelection;
    if (id !== null && (typeof id !== "string" || selection?.id !== id || !selection.result || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot)) throw new Error("恢复副本未准备好或工作区已改变，请重新核对");
    if (id === null && !host.info().recoveryWorkspace) throw new Error("当前不在恢复工作区");
    restoreWorking = true;
    const scope = host.info().workspaceRoot;
    try {
    await drafts.flush();
    if (scope !== host.info().workspaceRoot || id !== null && (selection !== restoreSelection || selection!.expires <= Date.now())) throw new Error("工作区或恢复预览已改变，请重新核对");
    await host.activateRecovery(id === null ? null : selection!.result!.path);
    drafts = new ConversationDraftSession(host, new ConversationDraftStore(join(host.applicationHome, "desktop")));
    restoreSelection = undefined;
    } finally { restoreWorking = false; }
  });
  ipcMain.handle(IPC.steer, (_event, input) => drafts.steer(input));
  resolveStartup();

  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    shuttingDown = true;
    quitting = true;
    tray.dispose();
    void Promise.resolve(frontmostHint?.stop()).catch(() => undefined).then(() => drafts.flush().catch(() => undefined)).then(() => host.shutdown()).finally(() => {
      app.quit();
    });
  });
}

if (app.requestSingleInstanceLock()) void main();
else app.quit();
