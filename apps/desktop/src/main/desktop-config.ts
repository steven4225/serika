import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  BUILTIN_MODULE_IDS,
  ConfigUpgradeRequiredError,
  HerdrClient,
  acquireFlock,
  computerConfigSchema,
  defaultContextBudget,
  discoverComputerApps,
  herdrTargetSchema,
  isPathWithin,
  resolveTuiModuleConfig,
  type BuiltinModuleId,
  type HerdrTarget,
  type TelegramAutonomyGrant,
} from "@serika/assistant";
import type {
  ComputerConnectionInput,
  ComputerConnectionView,
  DirectoryAuthorization,
  DirectorySettingsInput,
  HerdrPane,
  HerdrSession,
  HerdrTargetInput,
  ModelPresetSelectionInput,
  TelegramAutonomySettingInput,
} from "../shared/ui-contract.js";

export const DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS = 600_000;
export const DESKTOP_DEFAULT_SHELL_TIMEOUT_MS = 300_000;
export interface DesktopConfigResolution {
  configPath: string;
  generated: boolean;
  patched: boolean;
}
export interface ModuleSettingInput {
  id: BuiltinModuleId;
  enabled: boolean;
  expectedEnabled: boolean;
}
export interface AutonomySettingInput {
  enabled: boolean;
  expectedEnabled: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOnlyKeys = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  isRecord(v) && Object.keys(v).every((k) => keys.includes(k));
const sha256Text = (text: string) => createHash("sha256").update(text).digest("hex");
const formatConfigJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function isDesktopTestMock(env: NodeJS.ProcessEnv): boolean {
  return env.RUNLOOM_MODEL === "mock" || (env.RUNLOOM_DESKTOP_TEST === "1" && !env.RUNLOOM_MODEL);
}

export async function loadDesktopEnvironment(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = env.RUNLOOM_ENV_FILE?.trim();
  if (!path) return;
  if (!isAbsolute(path)) throw new Error("RUNLOOM_ENV_FILE 必须是受信任环境文件的绝对路径");
  let parsed: Record<string, string | undefined>;
  try {
    const text = await readFile(path, "utf8");
    if (Buffer.byteLength(text) > 64 * 1024) throw new Error("oversized");
    parsed = parseEnv(text);
    if (Object.keys(parsed).length === 0) throw new Error("empty");
  } catch {
    throw new Error("无法加载 RUNLOOM_ENV_FILE：请检查文件存在、可读且包含有效配置（最多 64 KiB）");
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined && value !== undefined) env[key] = value;
  }
}

export function safeStartupError(error: unknown, env: NodeJS.ProcessEnv): string {
  let text = error instanceof Error ? error.message : "未知启动错误";
  const secrets = Object.entries(env)
    .filter(([k, v]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)/i.test(k) && v)
    .map(([, v]) => v!)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    text = text.split(secret).join("[已隐藏]");
  }
  return `Runtime 无法启动：${text.slice(0, 1000)}`;
}

export function withDesktopTimeouts(
  config: Record<string, unknown>,
  workspace?: string,
  configPath?: string,
): { config: Record<string, unknown>; patched: boolean } {
  if (config.version === 1) throw new ConfigUpgradeRequiredError(configPath);
  let patched = false;
  const run = isRecord(config.run) ? { ...config.run } : {};
  if (typeof run.totalTimeoutMs !== "number") {
    run.totalTimeoutMs = DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS;
    patched = true;
  }
  const modules = isRecord(config.modules) ? { ...config.modules } : {};
  const prevShell = isRecord(modules.shell) ? modules.shell : {};
  const enabled = typeof prevShell.enabled === "boolean" ? prevShell.enabled : workspace !== undefined;
  const timeoutMs = typeof prevShell.timeoutMs === "number" ? prevShell.timeoutMs : DESKTOP_DEFAULT_SHELL_TIMEOUT_MS;
  if (typeof prevShell.timeoutMs !== "number" || typeof prevShell.enabled !== "boolean") patched = true;
  modules.shell = { ...prevShell, enabled, timeoutMs };
  return {
    config: {
      ...config,
      ...(workspace !== undefined && config.authorizedDirectories === undefined ? { authorizedDirectories: [{ path: workspace, access: "readwrite" }] } : {}),
      run,
      modules,
    },
    patched,
  };
}

export function defaultDesktopConfig(workspace?: string): Record<string, unknown> {
  return {
    version: 2,
    projectDirectory: workspace ?? null,
    ...(workspace === undefined ? {} : { authorizedDirectories: [{ path: workspace, access: "readwrite" }] }),
    modules: {
      pomodoro: { enabled: true },
      memory: { enabled: true, autoConsolidate: true },
      task: { enabled: true },
      shell: { enabled: workspace !== undefined, timeoutMs: DESKTOP_DEFAULT_SHELL_TIMEOUT_MS },
      ...(workspace === undefined ? {} : { "read-file": { enabled: true } }),
    },
    run: { totalTimeoutMs: DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS },
    contextCompaction: defaultContextBudget(),
  };
}

export class ConfigCommitUncertainError extends Error {
  constructor(cause: unknown) {
    super("配置保存结果未确认，已暂停新执行。请重新连接并核对实际模块开关；不会自动重做任务。", { cause });
  }
}

async function readConfig(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("配置必须是常规文件，且不超过 64 KiB");
    return { text: await file.readFile("utf8"), mode: info.mode & 0o777 };
  } finally {
    await file.close();
  }
}

async function locked<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const file = await open(lockPath, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error("配置锁必须是常规文件");
  } finally {
    await file.close();
  }
  const lock = await acquireFlock(lockPath);
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    await lock.release().catch(() => {});
    throw error;
  }
  try {
    await lock.release();
  } catch (error) {
    throw new ConfigCommitUncertainError(error);
  }
  return result;
}

async function replaceConfig(
  path: string,
  expected: string | undefined,
  content: string,
  mode: number,
  cwd: string,
  validation: false | { dataDirectory?: string; expectedDirectories?: readonly DirectoryAuthorization[] },
) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    try {
      await file.writeFile(content, "utf8");
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    if (validation) {
      const resolved = await resolveTuiModuleConfig({ ...validation, configPath: temporary }, { cwd });
      if (validation.expectedDirectories && JSON.stringify(resolved.authorizedDirectories) !== JSON.stringify(validation.expectedDirectories)) {
        throw new Error("目录规范路径已变化，未保存，请重新选择后核对");
      }
    }
    let current: string | undefined;
    try {
      current = (await readConfig(path)).text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (current !== expected) throw new Error("配置已被其他程序修改，未覆盖，请重新加载");
    await rename(temporary, path);
    renamed = true;
    const directory = await open(dirname(path), constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (renamed) throw new ConfigCommitUncertainError(error);
    throw error;
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function updateDesktopConfig(
  configPath: string,
  cwd: string,
  mutate: (text: string | undefined, path: string) => Promise<string | undefined>,
  options: { allowCreate?: boolean; dataDirectory?: string; expectedDirectories?: readonly DirectoryAuthorization[] } = {},
): Promise<{ changed: boolean; rollback?: () => Promise<void> }> {
  try {
    const info = await lstat(configPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("配置必须是常规文件，且不超过 64 KiB");
  } catch (error) {
    if (!options.allowCreate || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const path = join(await realpath(dirname(configPath)), basename(configPath));
  return locked(path, async () => {
    let before: Awaited<ReturnType<typeof readConfig>> | undefined;
    try {
      before = await readConfig(path);
    } catch (error) {
      if (!options.allowCreate || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const next = await mutate(before?.text, path);
    if (next === undefined || next === before?.text) return { changed: false };
    if (Buffer.byteLength(next) > 64 * 1024) throw new Error("修改后的配置超过 64 KiB");
    await replaceConfig(path, before?.text, next, before?.mode ?? 0o600, cwd, options);
    const previous = before;
    return {
      changed: true,
      ...(previous ? { rollback: () => locked(path, () => replaceConfig(path, next, previous.text, previous.mode, cwd, false)) } : {}),
    };
  });
}

async function mutateConfig(
  configPath: string,
  cwd: string,
  mutate: (text: string, path: string) => Promise<string>,
  options: { dataDirectory?: string; expectedDirectories?: readonly DirectoryAuthorization[] } = {},
): Promise<() => Promise<void>> {
  const result = await updateDesktopConfig(configPath, cwd, (before, path) => mutate(before!, path), options);
  return result.rollback ?? (async () => {});
}

export async function resolveDesktopConfig(options: {
  env: NodeJS.ProcessEnv;
  applicationHome: string;
  cwd?: string;
}): Promise<DesktopConfigResolution> {
  const explicit = options.env.RUNLOOM_CONFIG?.trim();
  if (explicit) return { configPath: explicit, generated: false, patched: false };
  const configPath = join(options.applicationHome, "config.json");
  const workspace = options.env.RUNLOOM_WORKSPACE?.trim() || undefined;
  await mkdir(options.applicationHome, { recursive: true });
  let generated = false;
  let patched = false;
  try {
    await updateDesktopConfig(
      configPath,
      options.cwd ?? process.cwd(),
      async (raw) => {
        if (raw === undefined) {
          generated = true;
          return formatConfigJson(defaultDesktopConfig(workspace));
        }
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) throw new Error("Desktop config must be an object");
        const next = withDesktopTimeouts(parsed, workspace, configPath);
        patched = next.patched;
        return patched ? formatConfigJson(next.config) : undefined;
      },
      { allowCreate: true, dataDirectory: join(options.applicationHome, "data") },
    );
  } catch (error) {
    if (error instanceof ConfigUpgradeRequiredError) throw error;
    throw new Error(`Cannot read or update desktop config ${configPath}; refusing to replace it`, { cause: error });
  }
  return { configPath, generated, patched };
}

export async function enableDesktopMemory(configPath: string, cwd = process.cwd(), dataDirectory?: string): Promise<() => Promise<void>> {
  return mutateConfig(
    configPath,
    cwd,
    async (before) => {
      const config = JSON.parse(before);
      if (!isRecord(config) || (config.modules !== undefined && !isRecord(config.modules))) throw new Error("无法读取模块配置");
      const modules = isRecord(config.modules) ? config.modules : {};
      const memory = isRecord(modules.memory) ? modules.memory : {};
      return formatConfigJson({ ...config, modules: { ...modules, memory: { ...memory, enabled: true, autoConsolidate: true } } });
    },
    dataDirectory ? { dataDirectory } : {},
  );
}

export async function changeModuleSetting(
  configPath: string,
  input: ModuleSettingInput,
  options: { cwd: string; dataDirectory?: string },
): Promise<() => Promise<void>> {
  if (!input || !BUILTIN_MODULE_IDS.includes(input.id) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean") {
    throw new Error("模块开关参数无效");
  }
  const { cwd, dataDirectory } = options;
  return mutateConfig(
    configPath,
    cwd,
    async (text, path) => {
      const config = JSON.parse(text);
      const enabled = input.id === "computer" && !input.enabled
        ? computerConfigSchema.parse(config.modules?.computer ?? { enabled: false }).enabled
        : (await resolveTuiModuleConfig({ ...(dataDirectory ? { dataDirectory } : {}), configPath: path }, { cwd })).enabled[input.id];
      if (enabled !== input.expectedEnabled) throw new Error("模块配置已变化，请重新加载后再操作");
      const saved = config.modules?.[input.id];
      if (saved === undefined && input.id === "computer") throw new Error("本机应用控制需要先配置驱动路径和允许控制的应用");
      const declaration = saved ?? { enabled: false };
      if (!isRecord(declaration)) throw new Error("模块配置无效");
      return formatConfigJson({ ...config, modules: { ...config.modules, [input.id]: { ...declaration, enabled: input.enabled } } });
    },
    dataDirectory ? { dataDirectory } : {},
  );
}

export async function changeModelPresetSetting(
  configPath: string,
  input: ModelPresetSelectionInput,
  options: { cwd: string; dataDirectory?: string },
): Promise<() => Promise<void>> {
  if (!hasOnlyKeys(input, ["presetId", "expectedPresetId"]) || typeof input.presetId !== "string" || !input.presetId.trim() ||
    !(input.expectedPresetId === null || typeof input.expectedPresetId === "string")) {
    throw new Error("模型预设参数无效");
  }
  const { cwd, dataDirectory } = options;
  return mutateConfig(
    configPath,
    cwd,
    async (text, path) => {
      const current = await resolveTuiModuleConfig({ ...(dataDirectory ? { dataDirectory } : {}), configPath: path }, { cwd });
      if (!current.models || current.models.presets.length === 0) throw new Error("当前配置未声明模型预设");
      if ((current.models.activePreset ?? null) !== input.expectedPresetId) throw new Error("模型预设已变化，请刷新后再切换");
      if (!current.models.presets.some((item) => item.id === input.presetId)) throw new Error("未找到所选模型预设");
      const config = JSON.parse(text);
      return formatConfigJson({ ...config, models: { ...config.models, activePreset: input.presetId } });
    },
    dataDirectory ? { dataDirectory } : {},
  );
}

export async function changeDirectorySettings(
  configPath: string,
  input: DirectorySettingsInput,
  options: { cwd: string; dataDirectory?: string },
): Promise<() => Promise<void>> {
  const validDirs = (value: unknown): value is DirectoryAuthorization[] =>
    Array.isArray(value) && value.every((item) => hasOnlyKeys(item, ["path", "access"]) && typeof item.path === "string" && isAbsolute(item.path) && (item.access === "read" || item.access === "readwrite"));
  if (!hasOnlyKeys(input, ["directories", "expectedDirectories"]) || !validDirs(input.directories) || !validDirs(input.expectedDirectories)) {
    throw new Error("目录授权参数无效，请使用绝对路径并选择读或读写");
  }
  return mutateConfig(
    configPath,
    options.cwd,
    async (text, path) => {
      const current = await resolveTuiModuleConfig({ configPath: path, ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}) }, { cwd: options.cwd });
      if (JSON.stringify(current.authorizedDirectories) !== JSON.stringify(input.expectedDirectories)) throw new Error("目录授权已变化，请重新加载后再操作");
      const config = JSON.parse(text);
      config.authorizedDirectories = input.directories;
      config.projectDirectory = current.projectDirectory;
      return formatConfigJson(config);
    },
    { ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}), expectedDirectories: input.directories },
  );
}

export async function changeAutonomySetting(configPath: string, input: AutonomySettingInput, cwd: string, directory: string | null): Promise<() => Promise<void>> {
  if (!hasOnlyKeys(input, ["enabled", "expectedEnabled"]) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean") {
    throw new Error("自主执行开关参数无效");
  }
  return mutateConfig(configPath, cwd, async (before, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path }, { cwd });
    if (!directory || current.projectDirectory !== directory) throw new Error("工作区已变化，请重新连接后核对授权");
    if ((!!current.desktopAutonomy && !current.shellSandbox) !== input.expectedEnabled) throw new Error("自主执行配置已变化，请刷新后再操作");
    if (input.enabled && current.shellSandbox) throw new Error("本机自主执行需要本机 Shell 模式；不会替换 Docker 配置");
    const config = JSON.parse(before);
    delete config.desktopAutonomy;
    if (input.enabled) config.desktopAutonomy = { authorizedDirectory: directory };
    return formatConfigJson(config);
  });
}

export async function changeTelegramAutonomySetting({ configPath, input, cwd, binding, state, isDefaultAccount = true }: {
  configPath: string;
  input: TelegramAutonomySettingInput;
  cwd: string;
  binding: TelegramAutonomyGrant;
  state: { enabled: boolean; paused: boolean; activeThreadId?: string | undefined; ownerThreadId?: string | undefined };
  isDefaultAccount?: boolean;
}): Promise<() => Promise<void>> {
  const targetMessageThreadId = binding.messageThreadId ?? null;
  if (!hasOnlyKeys(input, ["enabled", "expectedEnabled", "expectedOwner", "botId", "messageThreadId"]) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean" ||
    !input.expectedOwner || typeof input.expectedOwner !== "object" || Array.isArray(input.expectedOwner) ||
    Object.keys(input.expectedOwner).some((key) => !["userId", "chatId", "threadId"].includes(key)) ||
    input.expectedOwner.userId !== binding.userId || input.expectedOwner.chatId !== binding.chatId ||
    (input.botId !== undefined && (!Number.isSafeInteger(input.botId) || input.botId <= 0 || input.botId !== binding.botId)) ||
    (input.messageThreadId !== undefined && (
      (input.messageThreadId !== null && (!Number.isSafeInteger(input.messageThreadId) || input.messageThreadId <= 0)) ||
      (input.messageThreadId ?? null) !== targetMessageThreadId
    )) ||
    (input.expectedOwner.threadId !== undefined && (typeof input.expectedOwner.threadId !== "string" || !input.expectedOwner.threadId ||
      (input.expectedOwner.threadId !== state.activeThreadId && input.expectedOwner.threadId !== state.ownerThreadId && input.expectedOwner.threadId !== binding.threadId)))) {
    throw new Error("Telegram 绑定已变化或授权参数无效，请刷新后核对");
  }
  return mutateConfig(configPath, cwd, async (before, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path }, { cwd });
    if (current.projectDirectory !== binding.directory) throw new Error("工作区已变化，请重新连接后核对授权");
    const grants = [
      ...(current.telegramAutonomy ? [current.telegramAutonomy] : []),
      ...(current.telegramAutonomyBindings ?? []),
    ];
    const enabled = !state.paused && !current.shellSandbox && grants.some((saved) =>
      saved.directory === binding.directory &&
      saved.botId === binding.botId &&
      saved.userId === binding.userId &&
      saved.chatId === binding.chatId &&
      (saved.messageThreadId ?? null) === targetMessageThreadId &&
      (saved.threadId === undefined || saved.threadId === state.activeThreadId));
    if (enabled !== input.expectedEnabled || state.enabled !== input.expectedEnabled) throw new Error("Telegram 自主执行配置已变化，请刷新后再操作");
    if (input.enabled && current.shellSandbox) throw new Error("本机自主执行需要本机 Shell 模式；不会替换 Docker 配置");
    const config = JSON.parse(before);
    if (isDefaultAccount && targetMessageThreadId === null) {
      delete config.telegramAutonomy;
      if (input.enabled) {
        config.telegramAutonomy = {
          authorizedDirectory: binding.directory,
          botId: binding.botId,
          userId: binding.userId,
          chatId: binding.chatId,
        };
      }
      if (Array.isArray(config.telegramAutonomyBindings)) {
        const rest = config.telegramAutonomyBindings.filter(
          (entry: Record<string, unknown>) =>
            !(entry.botId === binding.botId && entry.chatId === binding.chatId && (entry.messageThreadId ?? null) === null),
        );
        if (rest.length > 0) config.telegramAutonomyBindings = rest;
        else delete config.telegramAutonomyBindings;
      }
    } else {
      const existing = Array.isArray(config.telegramAutonomyBindings) ? config.telegramAutonomyBindings : [];
      const rest = existing.filter(
        (entry: Record<string, unknown>) =>
          !(entry.botId === binding.botId && entry.chatId === binding.chatId && (entry.messageThreadId ?? null) === targetMessageThreadId),
      );
      if (input.enabled) {
        rest.push({
          authorizedDirectory: binding.directory,
          botId: binding.botId,
          userId: binding.userId,
          chatId: binding.chatId,
          ...(targetMessageThreadId !== null ? { messageThreadId: targetMessageThreadId } : {}),
        });
      }
      if (rest.length > 0) config.telegramAutonomyBindings = rest;
      else delete config.telegramAutonomyBindings;
    }
    return formatConfigJson(config);
  });
}

export async function removeTelegramAutonomyBinding({ configPath, cwd, directory, botId, chatId, messageThreadId }: {
  configPath: string;
  cwd: string;
  directory: string;
  botId: number;
  chatId: number;
  messageThreadId: number;
}): Promise<() => Promise<void>> {
  if (!Number.isSafeInteger(botId) || botId <= 0 || !Number.isSafeInteger(chatId) || chatId <= 0 ||
    !Number.isSafeInteger(messageThreadId) || messageThreadId <= 0) {
    throw new Error("Telegram 话题解绑参数无效");
  }
  return mutateConfig(configPath, cwd, async (before, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path }, { cwd });
    if (current.projectDirectory !== directory) throw new Error("工作区已变化，请重新连接后核对授权");
    const config = JSON.parse(before);
    if (!Array.isArray(config.telegramAutonomyBindings)) return formatConfigJson(config);
    const rest = config.telegramAutonomyBindings.filter(
      (entry: Record<string, unknown>) =>
        !(entry.botId === botId && entry.chatId === chatId && (entry.messageThreadId ?? null) === messageThreadId),
    );
    if (rest.length === config.telegramAutonomyBindings.length) return formatConfigJson(config);
    if (rest.length > 0) config.telegramAutonomyBindings = rest;
    else delete config.telegramAutonomyBindings;
    return formatConfigJson(config);
  });
}

export class ComputerConnection {
  constructor(private readonly options: {
    configPath: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    directory: string | null;
    authorizedDirectories?: readonly string[] | undefined;
    dataDirectory: string;
  }) {}

  async view(): Promise<ComputerConnectionView> {
    let view!: ComputerConnectionView;
    await updateDesktopConfig(this.options.configPath, this.options.cwd, async (text) => {
      const computer = computerConfigSchema.parse(JSON.parse(text!).modules?.computer ?? { enabled: false });
      view = { enabled: computer.enabled, executable: computer.executable ?? "", allowedBundleIds: computer.allowedBundleIds ?? [], revision: sha256Text(text!) };
      return undefined;
    });
    return view;
  }

  async #executable(path: string) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("请选择驱动程序的绝对路径");
    let executable: string;
    try {
      executable = await realpath(path);
      await access(executable, constants.X_OK);
      if (!(await stat(executable)).isFile()) throw new Error("not file");
    } catch {
      throw new Error("驱动程序不存在或不可执行");
    }
    const roots = [...(this.options.directory !== null ? [this.options.directory] : []), ...(this.options.authorizedDirectories ?? [])];
    for (const root of roots) {
      const resolvedRoot = await realpath(root).catch((error) => {
        if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) return resolve(root);
        throw error;
      });
      if (isPathWithin(resolvedRoot, executable) || isPathWithin(resolvedRoot, path)) {
        throw new Error("驱动必须位于授权目录之外");
      }
    }
    return executable;
  }

  async find() {
    const paths = [...(this.options.env.PATH ?? "/usr/bin:/bin").split(delimiter), ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [])];
    const found = new Set<string>();
    for (const path of paths.filter(isAbsolute)) {
      try {
        found.add(await this.#executable(resolve(path, "cua-driver")));
      } catch { /* skip absent/untrusted directories */ }
    }
    return [...found];
  }

  async check(path: string) {
    const executable = await this.#executable(path);
    const result = await discoverComputerApps(executable, this.options.env);
    return { ...result, executable, permissions: "not_checked" as const };
  }

  async save(input: ComputerConnectionInput) {
    if (!hasOnlyKeys(input, ["enabled", "executable", "allowedBundleIds", "expectedRevision"]) || typeof input.expectedRevision !== "string" ||
      typeof input.enabled !== "boolean" || typeof input.executable !== "string" || !Array.isArray(input.allowedBundleIds)) {
      throw new Error("电脑控制设置无效");
    }
    const declaration = computerConfigSchema.parse(
      input.enabled
        ? { enabled: true, executable: await this.#executable(input.executable), allowedBundleIds: input.allowedBundleIds }
        : { enabled: false, executable: input.executable || undefined, allowedBundleIds: input.allowedBundleIds.length ? input.allowedBundleIds : undefined },
    );
    const result = await updateDesktopConfig(
      this.options.configPath,
      this.options.cwd,
      async (text) => {
        if (sha256Text(text!) !== input.expectedRevision) throw new Error("配置已变化，请刷新后重新确认");
        const config = JSON.parse(text!);
        return formatConfigJson({ ...config, modules: { ...config.modules, computer: declaration } });
      },
      { dataDirectory: this.options.dataDirectory },
    );
    return result.rollback;
  }
}

export async function disableUnavailableComputer(options: { configPath: string; cwd: string; confirm: () => Promise<boolean> }) {
  let expected = "";
  await updateDesktopConfig(options.configPath, options.cwd, async (text) => {
    expected = text!;
    return undefined;
  });
  if (!(await options.confirm())) return false;
  await updateDesktopConfig(options.configPath, options.cwd, async (text) => {
    if (text !== expected) throw new Error("配置已变化，未停用电脑控制；请重新启动并核对");
    const config = JSON.parse(text!);
    const computer = computerConfigSchema.parse(config.modules?.computer);
    if (!computer.enabled) throw new Error("电脑控制状态已变化");
    return formatConfigJson({ ...config, modules: { ...config.modules, computer: { ...computer, enabled: false } } });
  });
  return true;
}

export class HerdrTargets {
  readonly #client: HerdrClient;
  constructor(private readonly options: { env: NodeJS.ProcessEnv; cwd: string; authorizedDirectory: string | null; authorizedDirectories?: readonly string[] | undefined }) {
    this.#client = new HerdrClient(options);
  }
  sessions(): Promise<HerdrSession[]> {
    return this.#client.sessions();
  }
  panes(session: string): Promise<HerdrPane[]> {
    return this.#client.panes(session);
  }
  async bind(configPath: string, input: HerdrTargetInput): Promise<() => Promise<void>> {
    if (!isRecord(input)) throw new Error("Herdr 返回的元数据无效");
    if (!hasOnlyKeys(input, ["target", "expected"]) || !("expected" in input) || !("target" in input)) throw new Error("Herdr 绑定参数无效");
    const expected = input.expected === null ? null : herdrTargetSchema.parse(input.expected);
    let target: HerdrTarget | undefined;
    if (input.target !== null) {
      if (!isRecord(input.target)) throw new Error("Herdr 返回的元数据无效");
      if (!hasOnlyKeys(input.target, ["session", "paneId", "terminalId"])) throw new Error("Herdr 目标参数无效");
      const session = herdrTargetSchema.shape.session.parse(input.target.session);
      const pane = (await this.panes(session)).find((value) => value.paneId === input.target!.paneId);
      if (!pane || pane.terminalId !== input.target.terminalId) throw new Error("Herdr 终端已关闭或替换，请刷新后重新选择");
      target = herdrTargetSchema.parse({ authorizedDirectory: this.options.authorizedDirectory, session, paneId: pane.paneId, terminalId: pane.terminalId });
    }
    return mutateConfig(configPath, this.options.cwd, async (before, path) => {
      const current = await resolveTuiModuleConfig({ configPath: path }, { cwd: this.options.cwd });
      if (!this.options.authorizedDirectory || current.projectDirectory !== this.options.authorizedDirectory) throw new Error("授权目录已变化，请重新连接");
      if (!current.enabled.terminal || current.shellSandbox) throw new Error("请先开启本地终端控制；Docker 模式不能接管宿主终端");
      if (JSON.stringify(current.terminalTarget ?? null) !== JSON.stringify(expected)) throw new Error("Herdr 目标已变化，请刷新后重新选择");
      const config = JSON.parse(before);
      delete config.modules.terminal.target;
      if (target) config.modules.terminal.target = target;
      return formatConfigJson(config);
    });
  }
}
