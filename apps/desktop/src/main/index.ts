import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ComputerDriverUnavailableError,
  assertExperimentalDataPaths,
  createDemoModel,
  parseTaskResultLink,
  readTuiModuleConfig,
  resolveApplicationHome,
  resolveAssistantModel,
} from "@serika/assistant";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  dialog,
  globalShortcut,
  ipcMain as rawIpcMain,
  nativeImage,
  shell,
} from "electron";
import appIconPath from "../../resources/serika-dock.png?asset";
import { rendererUrlArgument } from "../shared/renderer-origin.js";
import { IPC, moduleNotificationCopy, type MainToRenderer, type RestoreResult } from "../shared/ui-contract.js";
import { previewBackup, restoreBackup } from "./backup.js";
import { ConversationDraftSession, ConversationDraftStore } from "./conversation-draft-store.js";
import { disableUnavailableComputer, isDesktopTestMock, loadDesktopEnvironment, safeStartupError } from "./desktop-config.js";
import {
  createTrustedIpcMain,
  installWindowNavigationGuards,
  isDevRendererServerAllowed,
  registerForwardedIpc,
  resolveAllowedRendererTarget,
  type AllowedRendererTarget,
} from "./renderer-security.js";
import {
  RuntimeOwnership,
  configureBundledNotifications,
  createDesktopRssWorker,
  createNotificationReadiness,
  installDesktopFrontmostHint,
  openSystemNotificationSettings,
  openTaskNotificationResult,
} from "./runtime-ownership.js";
import { userDataPathFromEnv } from "./user-data-path.js";

const TOGGLE_SHORTCUT = "Alt+Space";
const SLUG_GOAL = "修复这个项目的 slug 空格处理，保留已有行为，交付代码和回归测试";
const SLUG_COMMAND = "node --test test/slug.test.mjs";
const SMOKE_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

function toolNamesAfter(prompt: readonly { role: string; content: unknown }[], lastUser: number): string[] {
  return prompt.slice(lastUser + 1).flatMap((message) => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return [];
    return message.content.flatMap((part) =>
      part !== null && typeof part === "object" && "type" in part && part.type === "tool-result" && "toolName" in part && typeof part.toolName === "string"
        ? [part.toolName]
        : [],
    );
  });
}

function scriptedDesktopTask(text: string, names: readonly string[]): { toolName: string; input: Record<string, unknown> } | { text: string } | undefined {
  if (text.includes("记录一个任务") && text.includes("slug")) {
    if (!names.includes("read_file")) return { toolName: "read_file", input: { path: "request.md" } };
    if (!names.includes("work_task_create")) {
      return {
        toolName: "work_task_create",
        input: {
          goal: SLUG_GOAL,
          constraints: ["只修改 src/slug.mjs 和 test/slug.test.mjs", "现有测试必须原样保留"],
          acceptance: [
            { id: "slug", description: "写入并读回 src/slug.mjs", method: "automatic", required: true, verification: { kind: "artifact_exists", path: "src/slug.mjs", requireReadback: true } },
            { id: "test", description: `修改后测试成功：${SLUG_COMMAND}`, method: "automatic", required: true, verification: { kind: "shell_exit_zero", command: SLUG_COMMAND, cwd: "." } },
            { id: "scope", description: "改动范围可接受", method: "human", required: true, verification: { kind: "human" } },
          ],
        },
      };
    }
    return { text: "已创建，尚未执行。" };
  }
  if (text.includes("一分钟后") && text.includes("提醒复核")) {
    if (!names.includes("task_write")) {
      return {
        toolName: "task_write",
        input: {
          action: "create",
          prompt: "复核这份改动",
          runAt: new Date(Date.now() + 60_000).toISOString(),
          arrangement: { kind: "reminder", source: "none", notification: "always", declarationVersion: 1 },
        },
      };
    }
    return { text: "" };
  }
  if (text.includes(SLUG_GOAL)) {
    const reads = names.filter((name) => name === "read_file").length;
    if (reads === 0) return { toolName: "read_file", input: { path: "src/slug.mjs" } };
    if (!names.includes("edit_file")) return { toolName: "edit_file", input: { path: "src/slug.mjs", oldText: '.replace(/\\s/, "-")', newText: '.replace(/\\s+/g, "-")' } };
    if (reads < 2) return { toolName: "read_file", input: { path: "src/slug.mjs" } };
    if (!names.includes("shell_exec")) return { toolName: "shell_exec", input: { command: SLUG_COMMAND, cwd: "." } };
    return { text: "程序检查已跑完。人工项仍待审核。" };
  }
  return undefined;
}

function createDesktopSmokeModel() {
  return new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      const text = prompt.flatMap((m) => (m.role === "system" ? [m.content] : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])))).join("\n");
      const eligible = /Eligible user IDs: (\[[^\n]*\])/.exec(text)?.[1];
      const ids: string[] = eligible ? JSON.parse(eligible) : [];
      const response = process.env.RUNLOOM_SMOKE_EXTRACTION_FAILURE === "1"
        ? "SMOKE_INVALID_EXTRACTION_JSON"
        : eligible
          ? JSON.stringify({ proposals: [], outcomes: ids.map((messageId) => ({ messageId, status: "no_memory" })) })
          : JSON.stringify({ merge: null });
      return { content: [{ type: "text", text: response }], finishReason: { unified: "stop", raw: undefined }, warnings: [], usage: SMOKE_USAGE };
    },
    doStream: async ({ prompt, tools }) => {
      let lastUser = prompt.length - 1;
      while (lastUser >= 0 && prompt[lastUser]?.role !== "user") {
        lastUser -= 1;
      }
      const user = prompt[lastUser];
      const text = user?.role === "user" ? user.content.find((part) => part.type === "text")?.text ?? "" : "";
      let input: Record<string, unknown> | undefined;
      let toolName = "memory_write";
      let piAnswer: string | undefined;
      if (text.startsWith("S2 pi ")) {
        const results = prompt.slice(lastUser + 1).flatMap((message) => (message.role === "tool" ? message.content : []));
        const failed = results.some((r) => r.type === "tool-result" && (r.output.type === "error-text" || r.output.type === "error-json" ||
          (r.output.type === "json" && typeof r.output.value === "object" && r.output.value !== null && "ok" in r.output.value && r.output.value.ok === false)));
        const names = results.flatMap((result) => (result.type === "tool-result" ? [result.toolName] : []));
        if (!failed && (tools?.some((tool) => tool.name === "herdr_pi_discover") ?? false) === names.includes("herdr_pi_discover")) {
          throw new Error("Smoke Pi discovery contract does not match Run adoption");
        }
        if (failed) piAnswer = "S2_PI_STOPPED";
        else if (!names.includes("herdr_pi_discover")) {
          toolName = "herdr_pi_discover";
          input = {};
        } else if (!names.includes("herdr_pi_control")) {
          toolName = "herdr_pi_control";
          input = { action: "prompt", text };
        } else if (!names.includes("herdr_pi_read")) {
          toolName = "herdr_pi_read";
          input = { action: "read" };
        } else if (!names.includes("read_file")) {
          toolName = "read_file";
          input = { path: "answer.json" };
        } else {
          piAnswer = "S2_PI_DONE";
        }
      }
      if (!text.startsWith("S2 pi ") && !prompt.slice(lastUser + 1).some((message) => message.role === "tool")) {
        if (text.startsWith("S1 shell ")) {
          input = { command: text.slice(9) };
          toolName = "shell_exec";
        }
        if (text.startsWith("记住 ")) {
          input = { operation: "add", text: text.slice(3), category: "preference", scope: "user", sourceQuote: text, identity: { subject: "user", attribute: "smoke_preference", value: text.slice(3) } };
        }
        if (text.startsWith("记住项目 ")) {
          input = { operation: "add", text: text.slice(5), category: "note", scope: "project", sourceQuote: text, identity: { subject: "project", attribute: "smoke_note", value: text.slice(5) } };
        }
        if (text.startsWith("读取记忆 ")) {
          input = JSON.parse(text.slice(5));
          toolName = "memory_read";
        }
        if (text === "撤销刚才记住的内容") {
          const results = prompt.flatMap((message) => (message.role === "tool" ? message.content : []));
          for (const result of [...results].reverse()) {
            if (result.type !== "tool-result" || result.toolName !== "memory_write" || result.output.type !== "json") continue;
            const output = result.output.value as { ok?: boolean; value?: { id: string; revision: number }[] };
            const entry = output.ok && output.value?.[0];
            if (entry) {
              input = { operation: "retract", id: entry.id, expectedRevision: entry.revision, sourceQuote: text };
              break;
            }
          }
          if (!input) throw new Error("Smoke provider has no saved memory receipt");
        }
      }
      const afterNames = toolNamesAfter(prompt, lastUser);
      const scripted = scriptedDesktopTask(text, afterNames);
      if (scripted && "toolName" in scripted) {
        toolName = scripted.toolName;
        input = scripted.input;
      }
      const scriptedAnswer = scripted && "text" in scripted ? scripted.text : undefined;
      const context = prompt.flatMap((message) =>
        message.role === "system"
          ? []
          : message.content.flatMap((part) => {
              if (part.type !== "text") return [];
              const marker = "Host context captured with this message:\n";
              const suffix = part.text.indexOf(marker);
              return /^(?:Fixed Memory snapshot:|Memory document index \(read with memory_read\):|Memory updates supersede the fixed snapshot:)/u.test(part.text)
                ? [part.text]
                : suffix >= 0 ? [part.text.slice(suffix + marker.length)] : [];
            }),
      );
      const answer = scriptedAnswer !== undefined ? scriptedAnswer : piAnswer ?? (text.startsWith("检查项目上下文") ? `SMOKE_CONTEXT:${JSON.stringify(context)}` : "离线冒烟回复完成。");
      const callId = toolName === "memory_write" ? "smoke-memory" : text.startsWith("S2 pi ") ? `s2-${toolName}` : `smoke-${toolName}-${afterNames.length}`;
      const chunks = input
        ? [{ type: "tool-call" as const, toolCallId: callId, toolName, input: JSON.stringify(input) }]
        : scriptedAnswer === ""
          ? []
          : [{ type: "text-start" as const, id: "answer" }, { type: "text-delta" as const, id: "answer", delta: answer }, { type: "text-end" as const, id: "answer" }];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...chunks,
            { type: "finish" as const, finishReason: { unified: input ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage: SMOKE_USAGE },
          ],
        }),
      };
    },
  });
}

function installTrayAndLifecycle(window: BrowserWindow, isQuitting: () => boolean, onQuit: () => void) {
  const draw = (size: number): Buffer => {
    const buffer = Buffer.alloc(size * size * 4, 0);
    const center = (size - 1) / 2;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const d = Math.hypot(x - center, y - center);
        buffer[(y * size + x) * 4 + 3] = d <= size * 0.42 && d >= size * 0.2 ? 255 : 0;
      }
    }
    return buffer;
  };
  const icon = nativeImage.createFromBitmap(draw(16), { width: 16, height: 16, scaleFactor: 1 });
  icon.addRepresentation({ buffer: draw(32), width: 32, height: 32, scaleFactor: 2 });
  icon.setTemplateImage(true);
  const toggle = () => {
    if (window.isVisible() && window.isFocused()) {
      window.hide();
      return;
    }
    window.show();
    window.focus();
  };
  const tray = new Tray(icon);
  tray.setToolTip("Serika");
  const menu = Menu.buildFromTemplate([
    { label: "显示 / 隐藏", click: toggle },
    { type: "separator" },
    { label: `切换窗口  ${TOGGLE_SHORTCUT.replace("Alt", "⌥")}`, enabled: false },
    { type: "separator" },
    { label: "退出 Serika", click: onQuit },
  ]);
  tray.on("click", toggle);
  tray.on("right-click", () => tray.popUpContextMenu(menu));
  if (!globalShortcut.register(TOGGLE_SHORTCUT, toggle)) {
    tray.setToolTip(`Serika（${TOGGLE_SHORTCUT} 被占用）`);
  }
  window.on("close", (event) => {
    if (isQuitting()) return;
    event.preventDefault();
    window.hide();
  });
  app.on("activate", () => window.show());
  return () => {
    globalShortcut.unregister(TOGGLE_SHORTCUT);
    tray.destroy();
  };
}

const here = fileURLToPath(new URL(".", import.meta.url));
let pendingTaskResultLink: string | null = null;
let taskResultAvailable: (() => void) | undefined;

app.on("open-url", (event, url) => {
  if (parseTaskResultLink(url) === null) return;
  event.preventDefault();
  pendingTaskResultLink = url;
  taskResultAvailable?.();
});

const homeFlags = process.argv.flatMap((value, index) => (value === "--home" ? [process.argv[index + 1]] : []));
if (homeFlags.length > 1 || homeFlags.some((value) => !value || value.startsWith("--"))) {
  throw new Error("--home requires one directory");
}
const applicationHome = resolveApplicationHome({
  home: homeFlags[0],
  env: process.env,
  cwd: process.cwd(),
  userHome: process.env.RUNLOOM_DESKTOP_TEST === "1" ? process.env.HOME : app.getPath("home"),
});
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
    ...(process.platform === "darwin" ? { titleBarStyle: "hidden" as const, trafficLightPosition: { x: 16, y: 20 } } : { frame: false }),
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
  window.on("page-title-updated", (event) => event.preventDefault());
  installWindowNavigationGuards(window.webContents, rendererTarget.allowedUrl);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  if (rendererTarget.kind === "url") void window.loadURL(rendererTarget.url);
  else void window.loadFile(rendererTarget.filePath);
  return window;
}

async function main(): Promise<void> {
  let activeWindow: BrowserWindow | undefined;
  app.on("second-instance", (_event, argv) => {
    const link = argv.find((value) => parseTaskResultLink(value) !== null);
    if (link) {
      pendingTaskResultLink = link;
      taskResultAvailable?.();
    }
    if (!activeWindow || activeWindow.isDestroyed()) return;
    if (activeWindow.isMinimized()) activeWindow.restore();
    activeWindow.show();
    activeWindow.focus();
  });
  await app.whenReady();
  if (process.platform === "darwin") app.dock?.setIcon(appIconPath);
  let quitting = false;
  let shuttingDown = false;
  const rendererTarget = resolveAllowedRendererTarget({
    allowDevServerUrl: isDevRendererServerAllowed({ isViteDevBuild: import.meta.env.DEV, isPackaged: app.isPackaged, env: process.env }),
    envRendererUrl: process.env["ELECTRON_RENDERER_URL"],
    rendererHtmlPath: join(here, "../renderer/index.html"),
  });
  const window = createWindow(rendererTarget);
  const ipcMain = createTrustedIpcMain(rawIpcMain, { allowedRendererUrl: rendererTarget.allowedUrl, expectedSender: window.webContents });
  activeWindow = window;
  const send = (message: MainToRenderer): void => {
    if (window.isDestroyed()) return;
    window.webContents.send(IPC.message, message);
    if (message.type === "module-notification" && (!window.isVisible() || !window.isFocused()) && Notification.isSupported()) {
      const shown = new Notification(moduleNotificationCopy(message.moduleId, message.message.trim()));
      shown.on("click", () => {
        window.show();
        window.focus();
      });
      shown.show();
    }
  };
  taskResultAvailable = () => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    send({ type: "task-result-available" });
  };
  const disposeTray = installTrayAndLifecycle(window, () => quitting, () => {
    quitting = true;
    app.quit();
  });
  ipcMain.handle(IPC.hide, () => window.hide());

  let host!: RuntimeOwnership;
  let frontmostHint: ReturnType<typeof installDesktopFrontmostHint> | undefined;
  let resolveStartup!: () => void;
  let rejectStartup!: (error: Error) => void;
  const startup = new Promise<void>((res, rej) => {
    resolveStartup = res;
    rejectStartup = rej;
  });
  void startup.catch(() => undefined);
  ipcMain.handle(IPC.info, async () => {
    await startup;
    return host.info();
  });
  ipcMain.handle(IPC.taskResultOpen, async () => {
    await startup;
    const link = pendingTaskResultLink;
    pendingTaskResultLink = null;
    return link === null ? null : openTaskNotificationResult(link, host.applicationHome, (id) => host.current.getScheduledTask(id));
  });

  try {
    await loadDesktopEnvironment();
    await configureBundledNotifications({ resourcesPath: process.resourcesPath, desktopRoot: join(here, "../.."), packaged: app.isPackaged, env: process.env });
    const initialConfig = await readTuiModuleConfig(resolve(process.cwd(), process.env.RUNLOOM_CONFIG?.trim() || join(applicationHome, "config.json"))).catch(() => undefined);
    const { modelAlias, model, modelId } = resolveAssistantModel(
      process.env.RUNLOOM_DESKTOP_TEST === "1" ? createDesktopSmokeModel : createDemoModel,
      process.env,
      { ...(initialConfig?.models ? { models: initialConfig.models } : {}), useMock: isDesktopTestMock(process.env) },
    );
    const workerEntry = fileURLToPath(import.meta.resolve("@serika/assistant/task-worker-entry"));
    const makeWorker = (workspace?: string, configPath?: string) =>
      createDesktopRssWorker({
        applicationHome: host?.applicationHome ?? applicationHome,
        workspace,
        ...(configPath ? { configPath } : {}),
        home: app.getPath("home"),
        env: process.env,
        workerEntry,
        todoist: !!process.env.TODOIST_API_TOKEN?.trim(),
      });
    host = await RuntimeOwnership.create({
      env: process.env,
      applicationHome,
      cwd: process.cwd(),
      home: app.getPath("home"),
      hostEntry: join(here, "resident-entry.js"),
      modelAlias,
      model,
      modelId,
      send,
      taskAutomation: {
        status: (ws, cfg) => makeWorker(ws, cfg).automationStatus(),
        enable: (ws, cfg) => makeWorker(ws, cfg).enableArrangement(),
      },
    });
    frontmostHint = installDesktopFrontmostHint(window, () => join(host.applicationHome, "data"));
    const rssWorker = () => makeWorker(host.info().workspaceRoot ?? undefined, host.info().configPath ?? undefined);
    ipcMain.handle(IPC.rssWorkerStatus, () => rssWorker().status());
    ipcMain.handle(IPC.rssWorkerEnabled, (_event, enabled: unknown) => rssWorker().setEnabled(enabled));
    const notificationScopes = new Map<string, ReturnType<typeof createNotificationReadiness>>();
    const notifications = () => {
      const workspace = host.applicationHome;
      if (!notificationScopes.has(workspace)) notificationScopes.set(workspace, createNotificationReadiness({ workspace, env: process.env }));
      return notificationScopes.get(workspace)!;
    };
    ipcMain.handle(IPC.notificationStatus, () => notifications().status());
    ipcMain.handle(IPC.notificationTest, () => notifications().test());
    ipcMain.handle(IPC.notificationSettings, () => openSystemNotificationSettings((url) => shell.openExternal(url)));
  } catch (error) {
    let startupError = error;
    if (error instanceof ComputerDriverUnavailableError) {
      try {
        const recovered = await disableUnavailableComputer({
          configPath: error.configPath,
          cwd: process.cwd(),
          confirm: async () => {
            const choice = await dialog.showMessageBox(window, {
              type: "warning",
              title: "电脑控制驱动不可用",
              message: "配置的驱动程序失踪或无法访问。",
              detail: "可以退出后恢复驱动，或停用电脑控制并重新启动。停用不会安装驱动、启动服务、授予权限或重做任务。",
              buttons: ["保留配置，手动恢复驱动", "停用电脑控制并重新启动"],
              defaultId: 0,
              cancelId: 0,
            });
            return choice.response === 1;
          },
        });
        if (recovered) {
          app.relaunch();
          app.exit(0);
          return;
        }
      } catch (recoveryError) {
        startupError = recoveryError;
      }
    }
    const message = safeStartupError(startupError, process.env);
    rejectStartup(new Error(message));
    const report = (): void => send({ type: "error", message });
    if (window.webContents.isLoading()) window.webContents.once("did-finish-load", report);
    else report();
    app.on("before-quit", () => {
      quitting = true;
      disposeTray();
    });
    return;
  }

  let drafts = new ConversationDraftSession(host, new ConversationDraftStore(join(host.applicationHome, "desktop")));
  registerForwardedIpc(ipcMain, host);
  ipcMain.handle(IPC.draftLoad, (_event, scope) => drafts.load(scope));
  ipcMain.handle(IPC.draftSave, (_event, scope, draft) => drafts.save(scope, draft));
  ipcMain.handle(IPC.taskDraftSave, (_event, scope, update) => drafts.saveTask(scope, update));
  ipcMain.handle(IPC.steerAcknowledge, (_event, scope, id) => drafts.acknowledge(scope, id));
  ipcMain.handle(IPC.steerRelease, (_event, scope, id) => drafts.release(scope, id));
  ipcMain.handle(IPC.pickDirectory, async (_event, raw: unknown) => {
    const options = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { title?: unknown; defaultPath?: unknown }) : {};
    const title = typeof options.title === "string" && options.title.trim() ? options.title.trim().slice(0, 120) : "选择文件夹";
    const defaultPath = typeof options.defaultPath === "string" && isAbsolute(options.defaultPath.trim()) ? options.defaultPath.trim() : undefined;
    const selected = await dialog.showOpenDialog(window, { title, properties: ["openDirectory"], ...(defaultPath ? { defaultPath } : {}) });
    return selected.canceled || !selected.filePaths[0] ? null : selected.filePaths[0];
  });
  ipcMain.handle(IPC.backupData, async () => {
    if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行或整理结束，再备份");
    const selected = await dialog.showSaveDialog(window, {
      title: "备份 Serika 数据",
      defaultPath: `Serika-${new Date().toISOString().replace(/[:.]/g, "-")}.serika-backup`,
      filters: [{ name: "Serika 数据备份", extensions: ["serika-backup"] }],
    });
    return selected.canceled || !selected.filePath ? null : host.exportBackup(selected.filePath);
  });

  let restoreSelection: { id: string; source: string; fingerprint: string; expires: number; scope: string | null; result?: RestoreResult } | undefined;
  let restoreWorking = false;
  const withRestoreLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (restoreWorking) throw new Error("正在处理恢复，请稍候");
    restoreWorking = true;
    try {
      return await fn();
    } finally {
      restoreWorking = false;
    }
  };

  ipcMain.handle(IPC.previewRestoreData, () =>
    withRestoreLock(async () => {
      if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行结束，再恢复副本");
      const scope = host.info().workspaceRoot;
      const selected = await dialog.showOpenDialog(window, {
        title: "选择 Serika 备份",
        properties: ["openFile"],
        filters: [{ name: "Serika 数据备份", extensions: ["serika-backup"] }],
      });
      if (selected.canceled || !selected.filePaths[0]) return null;
      const preview = await previewBackup(selected.filePaths[0]);
      if (scope !== host.info().workspaceRoot || host.current.snapshot().state.kind !== "idle") throw new Error("工作区或执行状态已改变，请重新选择备份");
      const id = randomUUID();
      restoreSelection = { id, source: selected.filePaths[0], fingerprint: preview.fingerprint, expires: Date.now() + 30 * 60_000, scope };
      const { fingerprint: _fingerprint, ...display } = preview;
      return { ...display, id };
    }),
  );
  ipcMain.handle(IPC.restoreData, (_event, id: unknown) =>
    withRestoreLock(async () => {
      const selection = restoreSelection;
      if (typeof id !== "string" || selection?.id !== id || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot) {
        throw new Error("请先选择备份并核对预览，过期或切换工作区后需重新选择");
      }
      if (selection.result) throw new Error("此备份已恢复；可直接接回，不会重复创建目录");
      if (host.current.snapshot().state.kind !== "idle") throw new Error("请等待当前执行结束，再恢复副本");
      const location = await dialog.showOpenDialog(window, { title: "选择恢复副本的保存位置（不会覆盖日用数据）", properties: ["openDirectory", "createDirectory"] });
      if (location.canceled || !location.filePaths[0]) return null;
      if (restoreSelection !== selection || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot) throw new Error("恢复预览已过期或工作区改变，请重新选择");
      if (host.current.snapshot().state.kind !== "idle") throw new Error("助手已开始执行；恢复未开始，请稍后重试");
      const restored = await restoreBackup(selection.source, location.filePaths[0], selection.fingerprint);
      selection.result = restored;
      shell.showItemInFolder(restored.path);
      return restored;
    }),
  );
  ipcMain.handle(IPC.activateRestoreData, (_event, id: unknown) =>
    withRestoreLock(async () => {
      const selection = restoreSelection;
      if (id !== null && (typeof id !== "string" || selection?.id !== id || !selection.result || selection.expires <= Date.now() || selection.scope !== host.info().workspaceRoot)) {
        throw new Error("恢复副本未准备好或工作区已改变，请重新核对");
      }
      if (id === null && !host.info().recoveryWorkspace) throw new Error("当前不在恢复工作区");
      const scope = host.info().workspaceRoot;
      await drafts.flush();
      if (scope !== host.info().workspaceRoot || (id !== null && (selection !== restoreSelection || selection!.expires <= Date.now()))) {
        throw new Error("工作区或恢复预览已改变，请重新核对");
      }
      await host.activateRecovery(id === null ? null : selection!.result!.path);
      drafts = new ConversationDraftSession(host, new ConversationDraftStore(join(host.applicationHome, "desktop")));
      restoreSelection = undefined;
    }),
  );
  ipcMain.handle(IPC.steer, (_event, input) => drafts.steer(input));
  resolveStartup();

  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    shuttingDown = true;
    quitting = true;
    disposeTray();
    void Promise.resolve(frontmostHint?.stop())
      .catch(() => undefined)
      .then(() => drafts.flush().catch(() => undefined))
      .then(() => host.shutdown())
      .finally(() => app.quit());
  });
}

if (app.requestSingleInstanceLock()) void main();
else app.quit();
