import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, basename, join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { computerConfigSchema, acquireFlock } from "@serika/assistant";
import { BUILTIN_MODULE_IDS, resolveTuiModuleConfig, type BuiltinModuleId } from "@serika/assistant";

import type { DirectoryAuthorization, DirectorySettingsInput, ModelPresetSelectionInput } from "../shared/ui-contract.js";

export interface ModuleSettingInput { id: BuiltinModuleId; enabled: boolean; expectedEnabled: boolean }
export interface AutonomySettingInput { enabled: boolean; expectedEnabled: boolean }

async function readConfig(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("配置必须是常规文件，且不超过 64 KiB");
    return { text: await file.readFile("utf8"), mode: stat.mode & 0o777 };
  } finally { await file.close(); }
}

async function locked<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const file = await open(lockPath, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error("配置锁必须是常规文件");
  } finally { await file.close(); }
  const lock = await acquireFlock(lockPath);
  let result: T;
  try { result = await operation(); }
  catch (error) { await lock.release().catch(() => {}); throw error; }
  try { await lock.release(); }
  catch (error) { throw new ConfigCommitUncertainError(error); }
  return result;
}

export class ConfigCommitUncertainError extends Error {
  constructor(cause: unknown) { super("配置保存结果未确认，已暂停新执行。请重新连接并核对实际模块开关；不会自动重做任务。", { cause }); }
}

async function replace(path: string, expected: string | undefined, content: string, mode: number, cwd: string, validation: false | { dataDirectory?: string; expectedDirectories?: readonly DirectoryAuthorization[] }) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    try { await file.writeFile(content, "utf8"); await file.chmod(mode); await file.sync(); } finally { await file.close(); }
    if (validation) {
      const resolved = await resolveTuiModuleConfig({ ...validation, configPath: temporary }, { cwd });
      if (validation.expectedDirectories && JSON.stringify(resolved.authorizedDirectories) !== JSON.stringify(validation.expectedDirectories)) {
        throw new Error("目录规范路径已变化，未保存，请重新选择后核对");
      }
    }
    let current: string | undefined;
    try { current = (await readConfig(path)).text; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (current !== expected) throw new Error("配置已被其他程序修改，未覆盖，请重新加载");
    // Advisory flock serializes cooperating writers. An editor ignoring it can
    // still race between this comparison and rename; this is not a filesystem CAS.
    await rename(temporary, path); renamed = true;
    const directory = await open(dirname(path), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (renamed) throw new ConfigCommitUncertainError(error);
    throw error;
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

/** Shared by every desktop config writer; caller supplies only a trusted host path. */
export async function updateDesktopConfig(configPath: string, cwd: string, mutate: (text: string | undefined, path: string) => Promise<string | undefined>, options: { allowCreate?: boolean; dataDirectory?: string; expectedDirectories?: readonly DirectoryAuthorization[] } = {}): Promise<{ changed: boolean; rollback?: () => Promise<void> }> {
  try {
    const stat = await lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("配置必须是常规文件，且不超过 64 KiB");
  } catch (error) { if (!options.allowCreate || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Aliased parent directories must use the same advisory lock.
  const path = join(await realpath(dirname(configPath)), basename(configPath));
  return locked(path, async () => {
    let before: Awaited<ReturnType<typeof readConfig>> | undefined;
    try { before = await readConfig(path); }
    catch (error) { if (!options.allowCreate || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const next = await mutate(before?.text, path);
    if (next === undefined || next === before?.text) return { changed: false };
    if (Buffer.byteLength(next) > 64 * 1024) throw new Error("修改后的配置超过 64 KiB");
    await replace(path, before?.text, next, before?.mode ?? 0o600, cwd, options);
    const previous = before;
    return { changed: true, ...(previous ? { rollback: () => locked(path, () => replace(path, next, previous.text, previous.mode, cwd, false)) } : {}) };
  });
}

async function changeConfig(configPath: string, cwd: string, mutate: (text: string, path: string) => Promise<string>): Promise<() => Promise<void>> {
  const result = await updateDesktopConfig(configPath, cwd, (before, path) => mutate(before!, path));
  return result.rollback ?? (async () => {});
}

/** Only the host-resolved external config is writable; renderer paths/authority are rejected. */

/** Enables built-ins using their defaults; never invents credentials or app-control permissions. */
export async function changeModuleSetting(configPath: string, input: ModuleSettingInput, options: { cwd: string; dataDirectory?: string }): Promise<() => Promise<void>> {
  if (!input || !BUILTIN_MODULE_IDS.includes(input.id) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean") throw new Error("模块开关参数无效");
  const { cwd, dataDirectory } = options;
  const result = await updateDesktopConfig(configPath, cwd, async (text, path) => {
    const before = text!;
    const config = JSON.parse(before);
    const enabled = input.id === "computer" && !input.enabled
      ? computerConfigSchema.parse(config.modules?.computer ?? { enabled: false }).enabled
      : (await resolveTuiModuleConfig({ ...(dataDirectory ? { dataDirectory } : {}), configPath: path }, { cwd })).enabled[input.id];
    if (enabled !== input.expectedEnabled) throw new Error("模块配置已变化，请重新加载后再操作");
    const saved = config.modules?.[input.id];
    if (saved === undefined && input.id === "computer") throw new Error("本机应用控制需要先配置驱动路径和允许控制的应用");
    const declaration = saved ?? { enabled: false };
    if (typeof declaration !== "object" || declaration === null || Array.isArray(declaration)) throw new Error("模块配置无效");
    return JSON.stringify({ ...config, modules: { ...config.modules, [input.id]: { ...declaration, enabled: input.enabled } } }, null, 2) + "\n";
  }, dataDirectory ? { dataDirectory } : {});
  return result.rollback ?? (async () => {});
}

export async function changeModelPresetSetting(
  configPath: string,
  input: ModelPresetSelectionInput,
  options: { cwd: string; dataDirectory?: string },
): Promise<() => Promise<void>> {
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).some(key => !["presetId", "expectedPresetId"].includes(key)) ||
    typeof input.presetId !== "string" || input.presetId.trim().length === 0 ||
    !(input.expectedPresetId === null || typeof input.expectedPresetId === "string")
  ) {
    throw new Error("模型预设参数无效");
  }
  const { cwd, dataDirectory } = options;
  const result = await updateDesktopConfig(configPath, cwd, async (text, path) => {
    const current = await resolveTuiModuleConfig({ ...(dataDirectory ? { dataDirectory } : {}), configPath: path }, { cwd });
    if (!current.models || current.models.presets.length === 0) {
      throw new Error("当前配置未声明模型预设");
    }
    const actualPresetId = current.models.activePreset ?? null;
    if (actualPresetId !== input.expectedPresetId) {
      throw new Error("模型预设已变化，请刷新后再切换");
    }
    if (!current.models.presets.some(item => item.id === input.presetId)) {
      throw new Error("未找到所选模型预设");
    }
    const config = JSON.parse(text!);
    return JSON.stringify({ ...config, models: { ...config.models, activePreset: input.presetId } }, null, 2) + "\n";
  }, dataDirectory ? { dataDirectory } : {});
  return result.rollback ?? (async () => {});
}

export async function changeDirectorySettings(configPath: string, input: DirectorySettingsInput, options: { cwd: string; dataDirectory?: string }): Promise<() => Promise<void>> {
  const validDirectories = (value: unknown): value is DirectoryAuthorization[] => Array.isArray(value) && value.every(item => item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).every(key => ["path", "access"].includes(key)) && typeof item.path === "string" && isAbsolute(item.path) && (item.access === "read" || item.access === "readwrite"));
  if (!input || typeof input !== "object" || Object.keys(input).some(key => !["directories", "expectedDirectories"].includes(key)) || !validDirectories(input.directories) || !validDirectories(input.expectedDirectories)) throw new Error("目录授权参数无效，请使用绝对路径并选择读或读写");
  const result = await updateDesktopConfig(configPath, options.cwd, async (text, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path, ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}) }, { cwd: options.cwd });
    if (JSON.stringify(current.authorizedDirectories) !== JSON.stringify(input.expectedDirectories)) throw new Error("目录授权已变化，请重新加载后再操作");
    const config = JSON.parse(text!);
    config.authorizedDirectories = input.directories;
    config.projectDirectory = current.projectDirectory;
    return JSON.stringify(config, null, 2) + "\n";
  }, { ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}), expectedDirectories: input.directories });
  return result.rollback ?? (async () => {});
}

/** Directory binding is captured from the host, never a renderer path. */
export async function changeAutonomySetting(configPath: string, input: AutonomySettingInput, cwd: string, directory: string | null): Promise<() => Promise<void>> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["enabled", "expectedEnabled"].includes(key)) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean") throw new Error("自主执行开关参数无效");
  return changeConfig(configPath, cwd, async (before, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path }, { cwd });
    if (!directory || current.projectDirectory !== directory) throw new Error("工作区已变化，请重新连接后核对授权");
    const enabled = !!current.desktopAutonomy && !current.shellSandbox;
    if (enabled !== input.expectedEnabled) throw new Error("自主执行配置已变化，请刷新后再操作");
    if (input.enabled && current.shellSandbox) throw new Error("本机自主执行需要本机 Shell 模式；不会替换 Docker 配置");
    const config = JSON.parse(before);
    delete config.desktopAutonomy;
    if (input.enabled) config.desktopAutonomy = { authorizedDirectory: directory };
    return JSON.stringify(config, null, 2) + "\n";
  });
}

/** Identity comes from the resident gateway, never from renderer-supplied destinations. */
export async function changeTelegramAutonomySetting({ configPath, input, cwd, binding, state }: {
  configPath: string; input: import("../shared/telegram.js").TelegramAutonomySettingInput; cwd: string;
  binding: import("@serika/assistant").TelegramAutonomyGrant; state: { enabled: boolean; paused: boolean; activeThreadId?: string | undefined; ownerThreadId?: string | undefined };
}): Promise<() => Promise<void>> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["enabled", "expectedEnabled", "expectedOwner"].includes(key)) || typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean" || !input.expectedOwner ||
      typeof input.expectedOwner !== "object" || Array.isArray(input.expectedOwner) ||
      Object.keys(input.expectedOwner).some(key => !["userId", "chatId", "threadId"].includes(key)) ||
      input.expectedOwner.userId !== binding.userId || input.expectedOwner.chatId !== binding.chatId ||
      (input.expectedOwner.threadId !== undefined && (typeof input.expectedOwner.threadId !== "string" || !input.expectedOwner.threadId ||
        (input.expectedOwner.threadId !== state.activeThreadId && input.expectedOwner.threadId !== state.ownerThreadId && input.expectedOwner.threadId !== binding.threadId)))) throw new Error("Telegram 绑定已变化或授权参数无效，请刷新后核对");
  return changeConfig(configPath, cwd, async (before, path) => {
    const current = await resolveTuiModuleConfig({ configPath: path }, { cwd });
    if (current.projectDirectory !== binding.directory) throw new Error("工作区已变化，请重新连接后核对授权");
    const saved = current.telegramAutonomy;
    const enabled = !state.paused && !!saved && !current.shellSandbox &&
      saved.directory === binding.directory && saved.botId === binding.botId && saved.userId === binding.userId && saved.chatId === binding.chatId &&
      (saved.threadId === undefined || saved.threadId === state.activeThreadId);
    if (enabled !== input.expectedEnabled || state.enabled !== input.expectedEnabled) throw new Error("Telegram 自主执行配置已变化，请刷新后再操作");
    if (input.enabled && current.shellSandbox) throw new Error("本机自主执行需要本机 Shell 模式；不会替换 Docker 配置");
    const config = JSON.parse(before);
    delete config.telegramAutonomy;
    if (input.enabled) config.telegramAutonomy = { authorizedDirectory: binding.directory, botId: binding.botId, userId: binding.userId, chatId: binding.chatId };
    return JSON.stringify(config, null, 2) + "\n";
  });
}
